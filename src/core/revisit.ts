// Living decisions (roadmap item 15): does the history since a decision was written match the risk it named?
//
// A decision page (ADR, RFC, design, guide) usually says what could go wrong ("Consequences and risk") and when to
// look at it again ("Revisit when"). Foretold matches incidents that happened AFTER the page was written against
// those sections only (not the whole page, which would match everything that touches the same service), and checks
// the revisit conditions against the incidents' own words:
//
//   "Revisit when checkout-api needs more than 8 pods"  +  OPS-23: "HPA scales checkout-api from 6 to 12 pods"
//   -> condition met, with the quote and the incident as proof.
//
// Pure and deterministic (no LLM): the eval can score it, and every claim carries an issue key.

import type { Mapped, MatchConfig } from './doc';
import { findEntities } from './doc';
import type { Content } from './content';
import { extractFeatures } from './features';
import type { DebtItem, Hit, IndexReader, RelatedResult, Stored } from './match';
import { findRelated } from './match';

/** Headings of the sections that state a risk or a revisit condition. */
const RISK_HEADING = /risk|consequence|revisit|failure mode|symptom|not decided|known limit|trade-?off/;
const REVISIT_HEADING = /^revisit|^when to revisit|^review when/;

export interface RevisitCondition {
  text: string;
  /** Parsed threshold, when the condition is numeric ("more than 8 pods", "exceeds 50%"). */
  threshold?: { n: number; unit: string };
  met: boolean;
  /** The incident and its own words that meet the condition. */
  evidence?: { key: string; url: string; date: string; quote: string };
  /** Conditions without a number cannot be checked from text; shown so a person checks them. */
  checkable: boolean;
}

export interface DecisionIncident {
  key: string;
  title: string;
  url: string;
  date: string;
  status: string;
  why: string[];
}

export interface DecisionPromise {
  key: string;
  title: string;
  url: string;
  owner: string;
  openDays: number;
  overdueDays?: number;
}

export interface DecisionHealth {
  version: 1;
  page: { id: string; key: string; title: string; url: string; date: string; kind: string; status?: string };
  /** The risk as the page states it (first sentences of its risk section). */
  risk?: string;
  /** What the page says to do when it must be revisited ("introduce PgBouncer"). */
  nextStep?: string;
  conditions: RevisitCondition[];
  /** Incidents after the page was written that match its stated risk, oldest first. */
  incidents: DecisionIncident[];
  /** Open action items promised for those incidents. */
  openPromises: DecisionPromise[];
  /** Incidents per quarter since the page was written (for the chart). */
  byQuarter: { quarter: string; incidents: number }[];
  verdict: 'revisit' | 'watch' | 'quiet';
  headline: string;
  at: string;
  /** "Revisited: 2026-12-22" on the page: only incidents after this day count (the team reviewed the earlier ones). */
  revisitedAt?: string;
}

const day = (iso?: string) => (iso ? iso.slice(0, 10) : '');
const DAY = 86_400_000;

/**
 * The latest "Revisited: 2026-12-22" (also "Reviewed", "Last reviewed", "Revisited on") the page states, not after
 * today. Writing it is how a team says "we looked at this decision again": the incidents up to that day were seen,
 * so the banner clears and returns only for incidents after it. A plain edit does not count (a typo fix would
 * otherwise hide a real risk), and the date stays on the page for every reader.
 */
export function revisitedOn(text: string, now: string): string | undefined {
  const re = /\b(?:last\s+)?(?:revisited|reviewed|re-reviewed)\b\s*(?:on\b)?\s*:?\s*\**\s*(\d{4}-\d{2}-\d{2})\b/gi;
  let best: string | undefined;
  for (const m of text.matchAll(re)) {
    const d = m[1];
    if (Number.isNaN(Date.parse(d)) || d > now.slice(0, 10)) continue;
    if (!best || d > best) best = d;
  }
  return best;
}

/** The moment from which incidents count: the end of the revisit day, or when the page was written. */
const countFrom = (written: string, revisited?: string) => {
  const r = revisited ? `${revisited}T23:59:59.999Z` : undefined;
  return r && r > written ? r : written;
};

/** A decision page: what Foretold treats as a "living decision". */
export function isDecision(doc: Mapped['doc']): boolean {
  return doc.source === 'confluence' && doc.kind === 'design';
}

/** The page's risk and revisit text, or undefined when it states neither. */
export function riskSections(c: Content): { risk: string; revisit: string } | undefined {
  const risk = c.sections.filter((s) => RISK_HEADING.test(s.heading) && !REVISIT_HEADING.test(s.heading)).map((s) => s.text.trim()).join('\n');
  const revisit = c.sections.filter((s) => REVISIT_HEADING.test(s.heading)).map((s) => s.text.trim()).join('\n');
  return risk || revisit ? { risk, revisit } : undefined;
}

/**
 * Split "Revisit when" text into conditions and the advice that follows them.
 *   "- checkout-api needs more than 8 pods, or\n- a batch job needs its own connections.\nAt that point, introduce PgBouncer."
 *   -> conditions [checkout-api needs more than 8 pods, a batch job needs its own connections], next "At that point, …"
 */
export function splitRevisit(text: string): { conditions: string[]; next?: string } {
  const lines = text.split('\n').map((l) => l.trim().replace(/^[-*•]\s*/, '')).filter(Boolean);
  const conditions: string[] = [];
  const rest: string[] = [];
  let open = true; // still reading conditions
  for (const line of lines) {
    if (!open) { rest.push(line); continue; }
    const continues = /(,|\bor|\band)\s*$/.test(line);
    // The first sentence of the line holds the condition(s); later sentences are advice.
    const [first, ...more] = line.split(/(?<=\.)\s+(?=[A-Z])/);
    for (const part of first.replace(/[.,]\s*$/, '').replace(/,?\s*(or|and)\s*$/, '').split(/,\s*or\s+|;\s*or\s+/)) {
      const c = part.trim().replace(/\s*\.$/, '');
      if (c) conditions.push(c);
    }
    if (more.length) rest.push(more.join(' '));
    if (!continues) open = false;
  }
  return { conditions, next: rest.join(' ').trim() || undefined };
}

const UNIT: Record<string, string> = { pod: 'pods', pods: 'pods', replica: 'pods', replicas: 'pods', '%': '%', percent: '%', connection: 'connections', connections: 'connections', gb: 'gb', mb: 'mb', ms: 'ms', s: 's', seconds: 's', second: 's' };
const UNIT_RE = '(pods?|replicas?|%|percent|connections?|gb|mb|ms|seconds?)';

/** "more than 8 pods" -> { n: 8, unit: 'pods' }. "more than half of the connections" -> 50 %. */
export function parseThreshold(condition: string): RevisitCondition['threshold'] {
  const c = condition.toLowerCase();
  const m = new RegExp(`(?:more than|beyond|above|exceeds?|over|greater than|at least)\\s+(\\d+(?:\\.\\d+)?)\\s*${UNIT_RE}`).exec(c);
  if (m) return { n: Number(m[1]), unit: UNIT[m[2]] };
  if (/(more than|over|exceeds?) half/.test(c)) return { n: 50, unit: '%' };
  return undefined;
}

/** Numbers with the given unit in a sentence: "from 6 to 12 pods" -> [6, 12]; "98% of maxmemory" -> [98]. */
function numbersWithUnit(sentence: string, unit: string): number[] {
  const out: number[] = [];
  const re = new RegExp(`(\\d+(?:\\.\\d+)?)(?:\\s*(?:to|-|→)\\s*(\\d+(?:\\.\\d+)?))?\\s*${UNIT_RE}`, 'gi');
  for (const m of sentence.matchAll(re)) {
    if (UNIT[m[3].toLowerCase()] !== unit) continue;
    out.push(Number(m[1]));
    if (m[2]) out.push(Number(m[2]));
  }
  return out;
}

/** Words of a condition that a matching sentence must mention: services, resources and code-like names. */
function anchors(condition: string, cfg: MatchConfig): { entities: string[]; terms: string[] } {
  const entities = findEntities(condition, cfg);
  const terms = [...condition.matchAll(/`([^`]+)`|\b([a-z]+_[a-z_]+|[a-z]+memory|max[a-z_]+)\b/gi)].map((m) => (m[1] ?? m[2]).toLowerCase())
    .filter((t) => !entities.includes(t));
  return { entities, terms };
}

export interface IncidentText {
  key: string;
  url: string;
  date: string;
  services: string[];
  text: string;
}

/**
 * Check one condition against incident texts. A numeric condition is met by a sentence that states a bigger number
 * with the same unit and mentions what the condition is about (a code name in the sentence, or the service the
 * incident is about). Questions ("is 12 pods safe?") never count.
 */
export function checkCondition(condition: string, incidents: IncidentText[], cfg: MatchConfig): RevisitCondition {
  const clean = condition.replace(/`/g, '');
  const threshold = parseThreshold(clean);
  if (!threshold) return { text: clean, met: false, checkable: false };
  const { entities, terms } = anchors(condition, cfg);
  const aliases = (name: string) => [name, ...(cfg.entities[name]?.aliases ?? [])].map((a) => a.toLowerCase());
  for (const inc of [...incidents].sort((a, b) => a.date.localeCompare(b.date))) {
    for (const raw of inc.text.split(/(?<=[.!?])\s+|\n+/)) {
      const s = raw.trim();
      if (!s || s.endsWith('?')) continue;
      const lower = s.toLowerCase();
      const about = terms.some((t) => lower.includes(t))
        || entities.some((e) => aliases(e).some((a) => lower.includes(a)))
        || (!terms.length && entities.some((e) => inc.services.includes(e)));
      if (!about) continue;
      const nums = numbersWithUnit(s, threshold.unit);
      if (nums.some((n) => n > threshold.n)) {
        return { text: clean, threshold, met: true, checkable: true, evidence: { key: inc.key, url: inc.url, date: inc.date, quote: s.length > 200 ? `${s.slice(0, 199)}…` : s } };
      }
    }
  }
  return { text: clean, threshold, met: false, checkable: true };
}

/** The query that stands for "this decision's stated risk": the risk sections only, treated as an incident. */
export function riskQuery(m: Mapped): Stored | undefined {
  const sec = riskSections(m.content);
  if (!sec) return undefined;
  const text = [sec.risk, sec.revisit].filter(Boolean).join('\n');
  const content: Content = {
    text: `${m.doc.title}\n${text}`,
    codeBlocks: [],
    codeSpans: m.content.codeSpans.filter((s) => text.includes(s)),
    sections: [],
    urls: [],
  };
  const doc = { ...m.doc, id: `${m.doc.id}#risk`, kind: 'incident' as const };
  return { doc, f: extractFeatures(doc, content) };
}

/** Verdict and headline from the counts: any condition met or 3+ matching incidents means "revisit". */
function judge(n: number, met: number, superseded: boolean, since: string, now: string, revisited?: string): Pick<DecisionHealth, 'verdict' | 'headline'> {
  const verdict: DecisionHealth['verdict'] = superseded ? 'quiet' : met || n >= 3 ? 'revisit' : n ? 'watch' : 'quiet';
  const months = Math.max(1, Math.round((Date.parse(now) - Date.parse(since)) / DAY / 30));
  const s = n === 1 ? '' : 's', es = n === 1 ? 'es' : '';
  const when = revisited ? `since it was last revisited on ${revisited}` : 'since it was written';
  const headline = verdict === 'revisit'
    ? `Revisit this decision: ${n} incident${s} ${when} match${es} its stated risk${met ? `, and ${met === 1 ? 'a revisit condition is' : `${met} revisit conditions are`} met` : ''}.`
    : verdict === 'watch'
      ? `Watch: ${n} incident${s} ${when} match${es} its stated risk.`
      : superseded ? 'This decision is no longer in force.'
        : revisited ? `No incident since this decision was last revisited on ${revisited} matches its stated risk.`
          : `No incident in the ${months} month${months === 1 ? '' : 's'} since this was written matches its stated risk.`;
  return { verdict, headline };
}

/**
 * The health as one viewer may see it: incidents and promises they cannot open are left out, and the counts,
 * chart and verdict are recomputed from what is left, so nothing they cannot open shows through.
 */
export function forViewer(h: DecisionHealth, visible: Set<string>): DecisionHealth & { hidden: number } {
  const incidents = h.incidents.filter((i) => visible.has(i.key));
  const conditions = h.conditions.map((c) => (c.evidence && !visible.has(c.evidence.key) ? { ...c, met: false, evidence: undefined } : c));
  const counts = new Map<string, number>();
  for (const i of incidents) counts.set(quarterOf(i.date), (counts.get(quarterOf(i.date)) ?? 0) + 1);
  const superseded = h.verdict === 'quiet' && /no longer in force/.test(h.headline);
  return {
    ...h, incidents, conditions,
    openPromises: h.openPromises.filter((p) => visible.has(p.key)),
    byQuarter: h.byQuarter.map((q) => ({ quarter: q.quarter, incidents: counts.get(q.quarter) ?? 0 })),
    ...judge(incidents.length, conditions.filter((c) => c.met).length, superseded, countFrom(h.page.date, h.revisitedAt), h.at, h.revisitedAt),
    hidden: h.incidents.length - incidents.length,
  };
}

function firstSentences(text: string, n: number): string {
  const parts = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+(?=[A-Z*`])/);
  const out = parts.slice(0, n).join(' ').replace(/\*\*/g, '');
  return out.length > 400 ? `${out.slice(0, 399)}…` : out;
}

function quarterOf(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCFullYear()} Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
}

function quarters(fromIso: string, toIso: string): string[] {
  const out: string[] = [];
  const d = new Date(fromIso);
  d.setUTCDate(1); d.setUTCMonth(Math.floor(d.getUTCMonth() / 3) * 3);
  const end = new Date(toIso);
  while (d <= end && out.length < 24) { out.push(quarterOf(d.toISOString())); d.setUTCMonth(d.getUTCMonth() + 3); }
  return out;
}

/** Incidents after the decision whose match to its risk is backed by evidence, not just a shared service. */
export function riskIncidents(res: RelatedResult, since: string): Hit[] {
  return res.recurrence.items.filter((h) => h.kind === 'incident' && h.occurredAt > since)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
}

/** Find what the decision's risk matched (risk sections only, as an incident query). */
export async function matchRisk(m: Mapped, index: IndexReader, now = new Date().toISOString()): Promise<RelatedResult | undefined> {
  const q = riskQuery(m);
  if (!q) return undefined;
  return findRelated(q, index, { asOf: now, now, treatAsIncident: true, limit: 20 });
}

export interface Cited {
  s: Stored;
  why: string;
}

/**
 * Incidents the team itself tied to the decision after it was written: the incident cites the page, or its
 * postmortem (page or review issue) does. This is the team's own judgement, so it needs no text match.
 */
export async function citingIncidents(decisionId: string, since: string, index: IndexReader): Promise<Cited[]> {
  const citing = (await index.load(await index.candidates([`m:${decisionId}`], 60))).filter((c) => c.doc.occurredAt > since);
  const out = new Map<string, Cited>();
  const reviews: { s: Stored; targets: string[] }[] = [];
  for (const c of citing) {
    if (c.doc.kind === 'incident') out.set(c.doc.id, { s: c, why: 'cites this page' });
    else if (c.doc.kind === 'postmortem' || /^post-?mortem\b|post-incident review/i.test(c.doc.title)) reviews.push({ s: c, targets: [...c.doc.links.map((l) => l.target), ...c.doc.mentions].filter((t) => t.startsWith('jira:')) });
  }
  const targets = await index.load([...new Set(reviews.flatMap((r) => r.targets))].filter((t) => !out.has(t)));
  for (const t of targets) {
    if (t.doc.kind !== 'incident' || t.doc.occurredAt <= since) continue;
    const r = reviews.find((x) => x.targets.includes(t.doc.id))!;
    out.set(t.doc.id, { s: t, why: `its postmortem cites this page (${r.s.doc.source === 'jira' ? r.s.doc.key : r.s.doc.title})` });
  }
  return [...out.values()];
}

function citedHit(c: Cited): Hit {
  const d = c.s.doc;
  return {
    id: d.id, key: d.key, title: d.title, url: d.url, kind: d.kind, subkind: d.subkind, status: d.status, statusText: d.statusText,
    occurredAt: d.occurredAt, score: 1, signals: { lex: 0, sig: 0, tech: 0, ent: 0, link: 1 }, reasons: [{ kind: 'link', text: c.why }],
    resolution: d.resolution, resolvedAt: d.resolvedAt, assignee: d.assignee, services: d.services,
  };
}

export function buildDecisionHealth(m: Mapped, res: RelatedResult | undefined, texts: IncidentText[], cfg: MatchConfig, now = new Date().toISOString(), cited: Cited[] = []): DecisionHealth {
  const sec = riskSections(m.content);
  const { conditions, next } = splitRevisit(sec?.revisit ?? '');
  const revisited = revisitedOn(m.content.text, now);
  const since = countFrom(m.doc.occurredAt, revisited);
  const matched = res ? riskIncidents(res, since) : [];
  const byId = new Map(matched.map((h) => [h.id, h]));
  for (const c of cited.filter((x) => x.s.doc.occurredAt > since)) {
    const h = byId.get(c.s.doc.id);
    if (h) h.reasons = [...h.reasons, { kind: 'link', text: c.why }];
    else byId.set(c.s.doc.id, citedHit(c));
  }
  const hits = [...byId.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const keys = new Set(hits.map((h) => h.key));
  const checked = conditions.map((c) => checkCondition(c, texts.filter((t) => keys.has(t.key)), cfg));
  const promises: DecisionPromise[] = (res?.debt ?? []).filter((d: DebtItem) => d.promised !== false).map((d) => ({
    key: d.key, title: d.title, url: d.url, owner: d.assignee?.name ?? 'unassigned', openDays: d.ageDays, overdueDays: d.overdueDays,
  }));
  const counts = new Map<string, number>();
  for (const h of hits) counts.set(quarterOf(h.occurredAt), (counts.get(quarterOf(h.occurredAt)) ?? 0) + 1);
  const byQuarter = quarters(since, now).map((q) => ({ quarter: q, incidents: counts.get(q) ?? 0 }));

  const superseded = /supersed|rejected|deprecated/i.test(m.doc.statusText ?? '');
  const { verdict, headline } = judge(hits.length, checked.filter((c) => c.met).length, superseded, since, now, revisited);

  return {
    version: 1,
    page: { id: m.doc.key, key: m.doc.key, title: m.doc.title, url: m.doc.url, date: day(m.doc.occurredAt), kind: m.doc.subkind ?? m.doc.kind, status: m.doc.statusText },
    risk: sec?.risk ? firstSentences(sec.risk, 2) : undefined,
    nextStep: next,
    conditions: checked,
    incidents: hits.map((h) => ({ key: h.key, title: h.title, url: h.url, date: day(h.occurredAt), status: h.statusText ?? h.status, why: h.reasons.map((r) => r.text) })),
    openPromises: promises,
    byQuarter,
    verdict,
    headline,
    at: now,
    revisitedAt: revisited,
  };
}
