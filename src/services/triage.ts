// Stored analysis per issue: the match result, the triage brief and the fix-ticket draft.
//
// When it runs (never on a plain view):
//   - the issue trigger calls `analyse` when an issue is created or its content changes;
//   - an issue the trigger never saw (older than the trigger) is analysed once, on its first view, then stored;
//   - the panel's "Re-check" button re-runs it on request.
// Viewing reads the stored record: no match, no SQL, no LLM. Only the viewer's permission check runs
// (Jira and Confluence REST), so nobody sees an item they cannot open.
//
// The brief is written when the issue is analysed and kept until the evidence itself changes (a new repeat,
// a promise closed, a new decision), so a re-analysis after an unrelated edit does not pay for a new LLM call.
// A viewer who cannot open some of the evidence gets a template brief built only from what they can see.

import { createHash } from 'node:crypto';
import { kvs } from '@forge/kvs';
import { buildEvidence } from '../core/evidence';
import type { EvidencePack } from '../core/evidence';
import type { RelatedResult } from '../core/match';
import { briefPrompt, draftPrompt, interimExperts, parseDraft, templateBrief, templateDraft } from '../core/triage';
import type { Expert, FixDraft, TriageBrief } from '../core/triage';
import { index, onlyVisible, related } from './related';
import { findExperts } from '../core/people';
import { getSettings } from '../store/settings';
import { PAUSED_MESSAGE, adminPaused } from '../store/pause';
import { countWork } from '../store/usage';
import { isChangeRequest } from '../core/changerisk';
import { ask } from './llm';
import { boardFor, getCase, openCase } from './cases';
import type { Board } from './cases';
import type { TriageCase } from '../core/triage';

export interface BriefResult { brief: TriageBrief; experts: Expert[]; note?: string }
export interface DraftResult { draft: FixDraft; note?: string }

export interface Analysis {
  at: string;
  result: RelatedResult; // as the app: every match, before the viewer's permission filter
  evidenceFp: string; // what the brief and draft were written from
  brief?: BriefResult;
  draft?: DraftResult;
  /** Ranked by the people graph when the issue was analysed (as the app). Missing in analyses stored before it. */
  experts?: Expert[];
}

/** People graph for a match result; falls back to the evidence-only ranking if it fails. */
async function expertsFor(result: RelatedResult, pack: EvidencePack): Promise<Expert[]> {
  try {
    const settings = await getSettings();
    const owners = Object.fromEntries(Object.entries(settings.entities).filter(([, e]) => e.owner).map(([name, e]) => [name, e.owner as string]));
    return await findExperts(result, index, { owners, responders: settings.triageResponders });
  } catch (e) {
    console.warn(`deja-vu: people graph failed for ${result.query.key}, using the evidence-only ranking`, e);
    return interimExperts(pack);
  }
}

const KEY = (issueKey: string) => `analysis:${issueKey}`;

/** Fingerprint of the evidence that matters for the brief: which items, not how many days they have been open. */
function evidenceFp(pack: EvidencePack): string {
  const stable = {
    p: pack.pattern ? [pack.pattern.occurrence, pack.pattern.commonError] : null,
    o: pack.occurrences.map((o) => [o.key, o.howFixed]),
    pr: pack.openPromises.map((x) => [x.key, x.owner]),
    d: [...pack.decisions, ...pack.runbooks, ...pack.lookalikes].map((x) => x.key),
    s: pack.fixDidNotStick,
  };
  return createHash('sha1').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
}

const hasHistory = (r: RelatedResult) => r.recurrence.count > 0 || r.debt.length > 0;

/** What the triage board lists for a case. */
function caseSummary(pack: EvidencePack, r: RelatedResult): TriageCase['summary'] {
  return { title: pack.subject.title, url: r.query.url, kind: pack.subject.kind, occurrence: pack.pattern?.occurrence ?? 0, openPromises: pack.openPromises.map((x) => x.key), services: pack.subject.services };
}

async function writeBrief(pack: EvidencePack, experts: Expert[]): Promise<BriefResult> {
  const at = new Date().toISOString();
  try {
    const p = briefPrompt(pack, experts);
    const r = await ask(p.system, p.user, 4000); // room for the model's hidden reasoning before the ~150-word answer
    if ('refused' in r) return { brief: { text: templateBrief(pack, experts), source: 'template', at }, experts, note: `Template brief: ${r.refused}.` };
    return { brief: { text: r.text, source: 'llm', model: r.model, at }, experts };
  } catch (e) {
    console.warn(`deja-vu: LLM brief for ${pack.subject.key} failed, using the template`, e);
    return { brief: { text: templateBrief(pack, experts), source: 'template', at }, experts, note: 'Template brief: the AI answer was not usable.' };
  }
}

async function writeDraft(pack: EvidencePack, experts: Expert[]): Promise<DraftResult> {
  const at = new Date().toISOString();
  const fallback = (note: string): DraftResult => ({ draft: { ...templateDraft(pack), source: 'template', at }, note });
  try {
    const p = draftPrompt(pack, experts);
    const r = await ask(p.system, p.user, 5000);
    if ('refused' in r) return fallback(`Template draft: ${r.refused}.`);
    const d = parseDraft(r.text, pack);
    return d ? { draft: { ...d, source: 'llm', at } } : fallback('Template draft: the AI answer was not usable.');
  } catch (e) {
    console.warn(`deja-vu: LLM draft for ${pack.subject.key} failed, using the template`, e);
    return fallback('Template draft: the AI answer was not usable.');
  }
}

export async function readAnalysis(issueKey: string): Promise<Analysis | undefined> {
  return kvs.get<Analysis>(KEY(issueKey));
}

/** A change request gets the change-risk card instead of a triage brief (no AI call is spent on it). */
async function isChange(id: string): Promise<boolean> {
  const [s] = await index.load([id]).catch(() => []);
  return !!s && isChangeRequest(s.doc);
}

/**
 * Analyse one issue as the app and store it. Writes the brief when the issue has history and the evidence
 * changed since the last brief (otherwise the stored brief is kept). The draft is kept only while the evidence is the same.
 */
export async function analyse(issueKey: string, opts: { brief: boolean }): Promise<Analysis> {
  const result = await related({ issueKey }, 'app');
  const pack = buildEvidence(result);
  const fp = evidenceFp(pack);
  const prev = await readAnalysis(issueKey);
  const same = prev?.evidenceFp === fp;
  // Keep AI-written text while the evidence is the same; a template (AI off, capped or failed) is retried.
  const keep = <T extends { brief?: { source: string }; draft?: { source: string } }>(x?: T) => (same && x && (x.brief ?? x.draft)?.source === 'llm' ? x : undefined);
  const experts = hasHistory(result) ? await expertsFor(result, pack) : [];
  const change = await isChange(result.query.id);
  const next: Analysis = { at: new Date().toISOString(), result, evidenceFp: fp, brief: change ? undefined : keep(prev?.brief), draft: keep(prev?.draft), experts };
  if (opts.brief && !change && hasHistory(result) && !next.brief) next.brief = await writeBrief(pack, experts);
  await kvs.set(KEY(issueKey), next);
  if (hasHistory(result)) await openCase(issueKey, experts, caseSummary(pack, result)).catch((e) => console.warn(`deja-vu: could not open the triage case for ${issueKey}`, e));
  console.info(`deja-vu: analysed ${issueKey}: ${result.recurrence.count ? `occurrence #${result.recurrence.count}` : 'no repeat'}, ${result.debt.length} open promises, brief ${next.brief ? (next.brief === prev?.brief ? 'kept' : next.brief.brief.source) : 'none'}`);
  return next;
}

/** The stored analysis as this viewer may see it. Analyses once if the issue was never analysed. */
export async function analysisForViewer(issueKey: string): Promise<{ analysis: Analysis; visible: RelatedResult; hidden: number }> {
  const stored = await readAnalysis(issueKey);
  if (!stored && (await adminPaused().catch(() => false))) throw new Error(PAUSED_MESSAGE);
  if (!stored) countWork('viewAnalyses');
  const analysis = stored ?? (await analyse(issueKey, { brief: false }));
  const visible = await onlyVisible(analysis.result);
  const count = (r: RelatedResult) => r.recurrence.items.length + r.debt.length + r.postmortems.length + r.background.length + r.related.length;
  return { analysis, visible, hidden: count(analysis.result) - count(visible) };
}

/**
 * Stored brief for the viewer. With create=false (the panel opening) it only reads: undefined when there is no
 * brief yet. With create=true (a click) it writes one and stores it.
 */
export async function briefForViewer(issueKey: string, create: boolean): Promise<BriefResult | null | undefined> {
  const { analysis, visible, hidden } = await analysisForViewer(issueKey);
  if (await isChange(analysis.result.query.id)) return null; // not for change requests: they show the change-risk card
  if (hidden > 0) {
    const pack = buildEvidence(visible); const experts = interimExperts(pack);
    return { brief: { text: templateBrief(pack, experts), source: 'template', at: new Date().toISOString() }, experts, note: 'Template brief: some of the evidence is not visible to you.' };
  }
  if (analysis.brief) return analysis.brief;
  if (!create) return undefined;
  const pack = buildEvidence(analysis.result);
  analysis.brief = await writeBrief(pack, analysis.experts ?? (await expertsFor(analysis.result, pack)));
  await kvs.set(KEY(issueKey), analysis);
  return analysis.brief;
}

/** Stored draft for the viewer; written on the first request (a click) and kept while the evidence is the same. */
export async function draftForViewer(issueKey: string): Promise<DraftResult> {
  const { analysis, visible, hidden } = await analysisForViewer(issueKey);
  if (hidden > 0) return { draft: { ...templateDraft(buildEvidence(visible)), source: 'template', at: new Date().toISOString() }, note: 'Template draft: some of the evidence is not visible to you.' };
  if (analysis.draft) return analysis.draft;
  const pack = buildEvidence(analysis.result);
  analysis.draft = await writeDraft(pack, analysis.experts ?? (await expertsFor(analysis.result, pack)));
  await kvs.set(KEY(issueKey), analysis);
  return analysis.draft;
}

/** The triage case for the panel card: opened from the stored analysis if the issue has history and none exists yet. */
export async function caseForViewer(issueKey: string): Promise<TriageCase | undefined> {
  const existing = await getCase(issueKey);
  if (existing?.summary) return existing;
  const { analysis } = await analysisForViewer(issueKey);
  if (!hasHistory(analysis.result)) return existing;
  const pack = buildEvidence(analysis.result);
  return openCase(issueKey, analysis.experts ?? (await expertsFor(analysis.result, pack)), caseSummary(pack, analysis.result));
}

/** The triage board, with summaries filled in for cases opened before summaries existed. */
export async function triageBoard(): Promise<Board> {
  return boardFor(async (c) => (await caseForViewer(c.issueKey)) ?? c);
}
