// Triage: the shared contract for the triage loop, plus the parts that need no storage or network.
//
//   Contract (agreed with the people-graph and case-table side; add fields, never rename without a version bump):
//     Expert, TriageState, ExpertResponse, TriageBrief, FixDraft, TriageCase
//   Deterministic helpers (pure, so the eval can test them):
//     interimExperts   who handled this before, from the evidence pack. Replaced by the people graph when it lands
//                      (same Expert shape), so nothing else has to change.
//     templateBrief    the free brief, used when the LLM is off, over its cap, or fails
//     templateDraft    the free fix-ticket draft, same fallback rule
//     briefPrompt / draftPrompt   what the LLM is asked, grounded only on the evidence pack
//     parseDraft       reads the LLM's JSON draft safely

import type { EvidencePack } from './evidence';

// ---------- contract ----------

export interface Expert {
  accountId?: string; // unknown when only a display name is in the evidence
  name: string;
  score: number; // 0..1, higher = more likely to know this
  reasons: string[]; // e.g. "fixed OPS-42 (same error) on 2026-09-15"
}

/** new → waiting for an expert → waiting for the scrum master → done (or dismissed at any point). */
export type TriageState = 'new' | 'awaiting-expert' | 'awaiting-approval' | 'done' | 'dismissed';

export interface ExpertResponse {
  accountId: string;
  name?: string;
  answer: 'same' | 'related' | 'not-mine';
  suggest?: string; // "not mine, ask <name>"
  at: string;
}

export interface TriageBrief {
  text: string; // markdown-ish plain text, cites issue keys
  source: 'llm' | 'template';
  model?: string;
  at: string;
}

export interface FixDraft {
  title: string;
  description: string;
  steps: string[];
  /** An open promise that already covers this fix: reuse it instead of creating a duplicate ticket. */
  reuseKey?: string;
  source: 'llm' | 'template';
  at: string;
}

export interface TriageCase {
  issueKey: string;
  /** Small summary for lists (the triage board), refreshed whenever the issue is analysed. */
  summary?: { title: string; url: string; kind: string; occurrence: number; openPromises: string[]; services: string[] };
  state: TriageState;
  experts: Expert[];
  brief?: TriageBrief;
  responses: ExpertResponse[];
  draft?: FixDraft;
  /** Who said "same problem, I'll take it": the suggested assignee of the fix ticket. */
  owner?: { accountId: string; name?: string };
  /** Filled by the scrum master's approval. */
  approval?: { by: string; sprintId?: number; assignee?: string; createdKey?: string; at: string };
  createdAt: string;
  updatedAt: string;
}

// ---------- deterministic helpers ----------

const DAY = 86_400_000;

/**
 * Who has handled this before, from the evidence pack alone: whoever fixed earlier occurrences (recent fixes
 * count more) and the owners of open promises. Interim until the people graph ranks experts.
 */
export function interimExperts(pack: EvidencePack, now = Date.now()): Expert[] {
  const by = new Map<string, Expert>();
  const add = (name: string | undefined, weight: number, reason: string, accountId?: string) => {
    if (!name || name === 'unassigned') return;
    const e = by.get(name) ?? { name, accountId, score: 0, reasons: [] };
    e.accountId ??= accountId;
    e.score += weight;
    if (e.reasons.length < 3) e.reasons.push(reason);
    by.set(name, e);
  };
  // Newest first, so each expert's first reason is their most recent work on this problem.
  for (const o of [...pack.occurrences].reverse()) {
    const ageDays = Math.max(0, (now - Date.parse(o.date)) / DAY);
    const recency = Math.exp(-ageDays / 180); // half the weight after about four months
    add(o.handledBy, 1 + recency, o.fixedOn ? `fixed ${o.key} on ${o.fixedOn}` : `handled ${o.key} on ${o.date}`, o.handledById);
  }
  for (const p of pack.openPromises) add(p.owner, 0.5, `owns open follow-up ${p.key}`, p.ownerId);
  const list = [...by.values()].sort((a, b) => b.score - a.score);
  const top = list[0]?.score || 1;
  return list.slice(0, 3).map((e) => ({ ...e, score: Math.round((e.score / top) * 100) / 100 }));
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The free brief: the same structure the LLM brief uses, written from the evidence pack. */
export function templateBrief(pack: EvidencePack, experts: Expert[]): string {
  const lines: string[] = [];
  const p = pack.pattern;
  if (p) {
    const gaps = p.intervalsDays.length ? `, ${p.intervalsDays.join(', ')} days apart` : '';
    lines.push(`Likely a repeat: occurrence #${p.occurrence} since ${p.firstSeen}${gaps} (${p.trend}).${p.commonError ? ` Shared error: ${clip(p.commonError, 120)}.` : ''}`);
  } else {
    lines.push('No earlier occurrence of the same cause was found.');
  }
  const last = pack.occurrences[pack.occurrences.length - 1];
  if (last?.howFixed) lines.push(`Last fix (${last.key}, ${last.fixedOn ?? last.date}): ${clip(last.howFixed, 160)}`);
  const late = pack.openPromises.filter((x) => x.openDuringRepeat || (x.overdueDays ?? 0) > 0);
  if (late.length) lines.push(`Open promises: ${late.map((x) => `${x.key} "${clip(x.title, 60)}" (${x.owner}, ${x.openDays} days open${x.overdueDays ? `, ${x.overdueDays} overdue` : ''})`).join('; ')}.`);
  if (experts.length) lines.push(`Ask: ${experts.map((e) => `${e.name} (${e.reasons[0]})`).join('; ')}.`);
  const read = pack.decisions[0] ?? pack.runbooks[0];
  if (read) lines.push(`Read first: ${read.title}.`);
  if (pack.lookalikes.length) lines.push(`Not the same: ${pack.lookalikes.map((l) => l.key).join(', ')} look similar but have a different cause.`);
  return lines.join('\n');
}

/** The free fix-ticket draft. If an open promise already covers the fix, it says to reuse that instead. */
export function templateDraft(pack: EvidencePack): Omit<FixDraft, 'source' | 'at'> {
  const promise = pack.openPromises.find((x) => x.openDuringRepeat) ?? pack.openPromises[0];
  const service = pack.pattern?.services[0] ?? pack.subject.services[0] ?? 'the service';
  const n = pack.pattern?.occurrence;
  const title = promise ? `Finish ${promise.key}: ${promise.title}` : `Fix the root cause of repeated ${service} incidents${n ? ` (${n} occurrences)` : ''}`;
  const fixes = pack.occurrences.filter((o) => o.howFixed).map((o) => `- ${o.key} (${o.fixedOn ?? o.date}): ${clip(o.howFixed!, 140)}`);
  const description = [
    `${pack.subject.key} is ${n ? `occurrence #${n} of the same problem` : 'a new problem'} in ${service}.`,
    fixes.length ? `Earlier fixes were:\n${fixes.join('\n')}` : '',
    promise ? `${promise.key} (${promise.owner}, ${promise.openDays} days open) was promised to prevent this and is still open.` : '',
    pack.decisions[0] ? `Related decision: ${pack.decisions[0].title}.` : '',
  ].filter(Boolean).join('\n\n');
  const steps = [
    promise ? `Agree with ${promise.owner} whether ${promise.key} still holds or needs re-scoping.` : `Confirm the root cause using ${pack.occurrences.map((o) => o.key).join(', ') || 'the incident'}.`,
    pack.runbooks[0] ? `Update "${pack.runbooks[0].title}" with what was learned.` : 'Write down the mitigation in the runbook.',
    `Link ${pack.subject.key} and the earlier occurrences to this ticket.`,
  ];
  return { title: clip(title, 120), description, steps, reuseKey: promise?.key };
}

// ---------- LLM prompts (grounded only on the evidence pack) ----------

/** Only the fields the model needs: keeps the prompt small (cheaper) and leaves nothing to invent from. */
function compactPack(pack: EvidencePack, experts: Expert[]) {
  return {
    subject: pack.subject,
    pattern: pack.pattern,
    occurrences: pack.occurrences.map((o) => ({ key: o.key, date: o.date, fixedOn: o.fixedOn, howFixed: o.howFixed, handledBy: o.handledBy, cameBackAfterDays: o.cameBackAfterDays })),
    openPromises: pack.openPromises,
    decisions: pack.decisions.map((d) => ({ title: d.title, status: d.status, why: d.why.slice(0, 2) })),
    runbooks: pack.runbooks.map((d) => ({ title: d.title })),
    lookalikes: pack.lookalikes.map((d) => ({ key: d.key, title: d.title })),
    fixDidNotStick: pack.fixDidNotStick,
    experts: experts.map((e) => ({ name: e.name, reasons: e.reasons })),
  };
}

const GROUNDING = 'Use ONLY the facts in the evidence JSON. Cite issue keys exactly as given. Never invent causes, owners, dates, numbers or fixes. If the evidence does not show something, leave it out.';

export function briefPrompt(pack: EvidencePack, experts: Expert[]): { system: string; user: string } {
  return {
    system: `You write triage briefs for an on-call team. ${GROUNDING}`,
    user: `Write a triage brief for ${pack.subject.key} in at most 110 words, as 4 to 6 short lines, no headings, no preamble:
1. Whether this is a repeat (occurrence number, how fast it comes back) and the shared error, if any.
2. Why earlier fixes did not hold, judged from how each was fixed and from open promises (quote a few words with the key).
3. Who to ask, from "experts", with their reason.
4. The one thing to do first.
5. If "lookalikes" is not empty, which items NOT to copy a fix from.

Evidence JSON:
${JSON.stringify(compactPack(pack, experts))}`,
  };
}

export function draftPrompt(pack: EvidencePack, experts: Expert[]): { system: string; user: string } {
  return {
    system: `You draft Jira tickets that fix the root cause of a recurring problem. ${GROUNDING} Answer with JSON only.`,
    user: `Draft ONE fix ticket for the problem behind ${pack.subject.key}.
If an open promise in the evidence already covers the root-cause fix, set "reuseKey" to its key and make the ticket about finishing it.
Return exactly this JSON shape: {"title": string (max 100 chars), "description": string (max 120 words, cites keys), "steps": [3 to 5 short strings], "reuseKey": string or null}

Evidence JSON:
${JSON.stringify(compactPack(pack, experts))}`,
  };
}

/** Reads the model's JSON draft; returns undefined if it is not usable (the caller falls back to the template). */
export function parseDraft(text: string, pack: EvidencePack): Omit<FixDraft, 'source' | 'at'> | undefined {
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  try {
    const d = JSON.parse(json);
    if (typeof d.title !== 'string' || typeof d.description !== 'string' || !Array.isArray(d.steps)) return undefined;
    const known = new Set(pack.openPromises.map((x) => x.key));
    return {
      title: clip(d.title.trim(), 120),
      description: d.description.trim(),
      steps: d.steps.filter((s: unknown) => typeof s === 'string').slice(0, 6),
      // Only accept a reuse key that really is an open promise in the evidence.
      reuseKey: typeof d.reuseKey === 'string' && known.has(d.reuseKey) ? d.reuseKey : undefined,
    };
  } catch {
    return undefined;
  }
}
