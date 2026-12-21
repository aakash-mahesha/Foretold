// Sprint and backlog memory (item 5): "before you start this sprint". For every planned item, what history says about
// the area it touches: incidents that broke the same thing, decisions that need revisiting, rejected ideas it
// re-proposes, and promises still open in that area. Each flag cites the issue or page behind it.
//
// Pure: built from each item's match result plus the stored decision verdicts, so the eval can score it.

import type { DebtItem, Hit, RelatedResult } from './match';
import type { Ref } from './ref';

export type FlagKind = 'incidents' | 'decision' | 'rejected' | 'debt';

export interface PlanFlag {
  kind: FlagKind;
  /** One line without references ("Touches what broke before: 3 incidents"). */
  headline: string;
  /** The issues and pages behind it, one per row. */
  refs: Ref[];
  /** The whole flag as one sentence (for plain-text outputs and the eval). */
  text: string;
  keys: string[];
  urls: string[];
}

export interface PlanItem {
  key: string;
  title: string;
  url: string;
  kind: string;
  status: string;
  risk: 'high' | 'medium' | 'none';
  flags: PlanFlag[];
}

export interface PlanReport {
  items: PlanItem[];
  counts: Record<FlagKind, number>; // items with at least one flag of that kind
  risky: number;
  at: string;
}

export interface DecisionVerdict {
  verdict: 'revisit' | 'watch' | 'quiet';
  headline: string;
}

/** Pages that decide or plan something (not general designs, which every item in an area touches). */
const DECISION = new Set(['adr', 'rfc', 'guide', 'capacity-plan']);
/** Evidence on content (same errors, shared technical terms or text, a link the team made), not just a shared service. */
const strong = (h: Hit) => h.reasons.some((r) => r.kind === 'signature' || r.kind === 'tech' || r.kind === 'text' || r.kind === 'link');
export const PLAN_TUNING = { incident: 0.3, postmortem: 0.11, postmortems: 1, decision: 0.15, decisionWithTerms: 0.13, rejected: 0.2 };
/** The same error lines or the same wording: a planned item names what broke, not just the service it broke in. */
const names = (h: Hit) => h.reasons.some((r) => r.kind === 'signature' || r.kind === 'text' || r.kind === 'link');
const terms = (h: Hit) => h.reasons.some((r) => r.kind === 'signature' || r.kind === 'tech' || r.kind === 'text');

/**
 * Flags for one planned item.
 * @param pmIncidents incidents each postmortem hit is about (postmortem id -> incident hits), resolved by the caller
 * @param verdicts stored decision health by page id
 */
export function flagsFor(res: RelatedResult, pmIncidents: Map<string, Hit[]>, verdicts: Map<string, DecisionVerdict>, laterRepeats: Map<string, Hit[]> = new Map()): PlanFlag[] {
  const flags: PlanFlag[] = [];

  // 1. Incidents that broke the same thing: matched directly on errors/terms, or through their postmortem.
  const inc = new Map<string, { h: Hit; via?: string }>();
  for (const h of [...res.recurrence.items, ...res.related]) if (h.kind === 'incident' && (names(h) || h.score >= PLAN_TUNING.incident) && strong(h)) inc.set(h.key, { h });
  // Only the best-matching postmortem(s): lower ones tend to be about a neighbouring problem.
  for (const pm of [...res.postmortems].sort((a, b) => b.score - a.score).filter((x) => x.score >= PLAN_TUNING.postmortem).slice(0, PLAN_TUNING.postmortems)) {
    for (const h of pmIncidents.get(pm.id) ?? []) if (!inc.has(h.key)) inc.set(h.key, { h, via: pm.title });
  }
  // The same problem's later occurrences belong to the same risk ("OPS-11, and it happened again in OPS-29").
  for (const { h } of [...inc.values()]) for (const r of laterRepeats.get(h.key) ?? []) if (!inc.has(r.key)) inc.set(r.key, { h: r, via: `a repeat of ${h.key}` });
  if (inc.size) {
    const list = [...inc.values()].sort((a, b) => a.h.occurredAt.localeCompare(b.h.occurredAt));
    flags.push({
      kind: 'incidents',
      headline: `Touches what broke before: ${list.length} incident${list.length === 1 ? '' : 's'}`,
      refs: list.map((x) => ({ key: x.h.key, title: x.h.title, url: x.h.url, date: x.h.occurredAt.slice(0, 10), status: x.h.statusText ?? x.h.status, note: x.via ? (x.via.startsWith('a repeat') ? x.via : `from "${x.via}"`) : undefined })),
      text: `Touches what broke in ${list.map((x) => `${x.h.key} (${x.h.occurredAt.slice(0, 10)}${x.via ? `, ${x.via.startsWith('a repeat') ? x.via : `per "${x.via}"`}` : ''})`).join(', ')}.`,
      keys: list.map((x) => x.h.key), urls: list.map((x) => x.h.url),
    });
  }

  // 2. Decisions it builds on that need revisiting (their stated risk has come true).
  for (const d of res.background.filter((h) => DECISION.has(h.subkind ?? '') && /^\d+$/.test(h.key) && (h.score >= PLAN_TUNING.decision || (terms(h) && h.score >= PLAN_TUNING.decisionWithTerms)))) {
    const v = verdicts.get(d.key);
    if (v && v.verdict !== 'quiet') flags.push({ kind: 'decision', headline: `Builds on a decision to revisit: ${v.headline}`, refs: [{ key: d.key, title: d.title, url: d.url, status: v.verdict === 'revisit' ? 'Revisit' : 'Watch' }], text: `Builds on "${d.title}": ${v.headline}`, keys: [d.key], urls: [d.url] });
  }

  // 3. Ideas already rejected: a rejected RFC it matches on substance, not just a shared service.
  for (const r of res.background.filter((h) => h.subkind === 'rfc' && /reject/i.test(h.statusText ?? '') && h.score >= PLAN_TUNING.rejected && strong(h))) {
    flags.push({ kind: 'rejected', headline: 'Resembles an idea that was rejected: read why before building it again', refs: [{ key: r.key, title: r.title, url: r.url, status: r.statusText }], text: `Resembles "${r.title}", which was rejected. Read why before building it again.`, keys: [r.key], urls: [r.url] });
  }

  // 4. Promises still open in this area, oldest first.
  const debt = res.debt.filter((d: DebtItem) => d.status !== 'done').sort((a, b) => b.ageDays - a.ageDays).slice(0, 3);
  if (debt.length) {
    flags.push({
      kind: 'debt',
      headline: `Promises still open in this area: ${debt.length}`,
      refs: debt.map((d) => ({ key: d.key, title: d.title, url: d.url, status: d.statusText ?? d.status, note: `${d.assignee?.name ?? 'unassigned'}, open ${d.ageDays} days${d.overdueDays ? `, ${d.overdueDays} overdue` : ''}` })),
      text: `Open promises in this area: ${debt.map((d) => `${d.key} (${d.assignee?.name ?? 'unassigned'}, ${d.ageDays} days${d.overdueDays ? `, ${d.overdueDays} overdue` : ''})`).join(', ')}.`,
      keys: debt.map((d) => d.key), urls: debt.map((d) => d.url),
    });
  }
  return flags;
}

export function riskOf(flags: PlanFlag[]): PlanItem['risk'] {
  const incidents = flags.find((f) => f.kind === 'incidents')?.keys.length ?? 0;
  if (flags.some((f) => (f.kind === 'decision' && f.text.includes('Revisit')) || f.kind === 'rejected') || incidents >= 2) return 'high';
  return flags.length ? 'medium' : 'none';
}

export interface PlanInput { res: RelatedResult; status: string; pmIncidents: Map<string, Hit[]>; laterRepeats?: Map<string, Hit[]> }

export function planReport(items: PlanInput[], verdicts: Map<string, DecisionVerdict>, now = new Date().toISOString()): PlanReport {
  const out: PlanItem[] = items.map(({ res, status, pmIncidents, laterRepeats }) => {
    const flags = flagsFor(res, pmIncidents, verdicts, laterRepeats);
    return { key: res.query.key, title: res.query.title, url: res.query.url, kind: res.query.kind, status, risk: riskOf(flags), flags };
  });
  const order = { high: 0, medium: 1, none: 2 };
  out.sort((a, b) => order[a.risk] - order[b.risk] || b.flags.length - a.flags.length);
  const counts = { incidents: 0, decision: 0, rejected: 0, debt: 0 } as Record<FlagKind, number>;
  for (const i of out) for (const k of new Set(i.flags.map((f) => f.kind))) counts[k]++;
  return { items: out, counts, risky: out.filter((i) => i.risk !== 'none').length, at: now };
}
