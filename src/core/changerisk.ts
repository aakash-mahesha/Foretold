// Change-risk memory (item 10): what the team's own history says about a JSM change request, for its approvers.
// Read-only: it never sets JSM's "Change risk" field. Rules only (no AI); every reason quotes or links its source.
//
//   high    the change breaks a written rule that an incident proves (the change checks of items 25/26),
//           or crosses a limit a decision says to revisit at ("more than 8 pods"),
//           or runs a command an incident or postmortem says went wrong before (FLUSHDB … "carts were deleted").
//   medium  past incidents or open promised fixes in the same area, but no rule broken and no limit crossed.
//   low     nothing relevant found.
//
// A change that follows every rule of a page it is about ("CREATE INDEX CONCURRENTLY" with a lock timeout) is not
// blamed for the incidents behind those rules: they happened because the rule was broken, and this change keeps it.
// Pure: the eval scores it offline against seed/feature-labels.json "changeRisk".

import type { Mapped, MatchConfig } from './doc';
import type { RelatedResult } from './match';
import { checkChange } from './change';
import type { Rule } from './change';
import { checkCondition } from './revisit';
import type { DecisionHealth } from './revisit';
import { HARM, distinctive, sentences } from './runbook';

export const CHANGE_RISK_VERSION = 1;

export type RiskLevel = 'high' | 'medium' | 'low';

export interface RiskRef { key: string; title: string; url: string; date?: string }

export interface RiskReason {
  kind: 'rule' | 'limit' | 'harm' | 'incidents' | 'promises' | 'timing';
  level: Exclude<RiskLevel, 'low'>;
  /** One plain sentence. */
  text: string;
  /** The source's own words (a rule, a decision's condition, an incident sentence) or the change's line. */
  quote?: string;
  refs: RiskRef[];
}

export interface ChangeRisk {
  version: number;
  key: string;
  level: RiskLevel;
  headline: string;
  reasons: RiskReason[];
  /** Pages whose rules this change is about and keeps (shown as reassurance). */
  follows: RiskRef[];
  /** Is now a risky time for the service (the deployment-window check of item 26)? Context only, not part of the level. */
  timing?: { verdict: 'hold' | 'caution'; text: string; keys: string[] };
  at: string;
}

/** A decision as stored by the decision pass (only what is needed here). */
export type DecisionFacts = Pick<DecisionHealth, 'page' | 'conditions' | 'incidents' | 'openPromises'>;

export interface ChangeRiskInput {
  change: Mapped;
  /** The match stored for the change request (its panel analysis). */
  related: RelatedResult;
  rules: Rule[];
  /** Incidents and postmortems from candidateIds(), mapped with their text. */
  texts: Mapped[];
  decisions: DecisionFacts[];
  cfg: MatchConfig;
  now?: string;
}

/** A JSM change request (the issue type is "Change"). */
export const isChangeRequest = (doc: Mapped['doc']): boolean => doc.source === 'jira' && doc.subkind === 'change';

/** The items whose text the assessment needs: incidents and postmortems the match found. */
export function candidateIds(res: RelatedResult, max = 12): string[] {
  const ids = [...res.recurrence.items, ...res.related.filter((h) => h.kind === 'incident' || h.kind === 'postmortem'), ...res.postmortems].map((h) => h.id);
  return [...new Set(ids)].slice(0, max);
}

const toks = (s: string) => s.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean);
const opOf = (code: string) => toks(code).slice(0, 2).join(' '); // "CREATE INDEX CONCURRENTLY" -> "create index"
const clip = (s: string, n = 220) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const refOf = (m: Mapped): RiskRef => ({ key: m.doc.key, title: m.doc.title, url: m.doc.url, date: m.doc.occurredAt.slice(0, 10) });
// SQL is judged by the written rules (above); a harm story is about a command (FLUSHDB), a flag or a path.
const SQL_WORDS = new Set(['CREATE', 'INDEX', 'CONCURRENTLY', 'ALTER', 'TABLE', 'COLUMN', 'SELECT', 'UPDATE', 'INSERT', 'DELETE', 'DROP', 'WHERE', 'FROM', 'NULL', 'DEFAULT', 'TYPE', 'INTO', 'VALUES']);

/** The change's code: code blocks, else nothing (rules and harm stories are about commands, not prose). */
function codeOf(c: Mapped): string[] {
  return c.content.codeBlocks.flatMap((b) => b.split('\n')).map((l) => l.trim()).filter(Boolean);
}

/** Pages with a rule about what the change does (it uses the rule's operation), and none of whose rules it breaks. */
function followedPages(lines: string[], rules: Rule[], brokenPages: Set<string>): { pages: Map<string, Rule['page']>; ops: string[] } {
  const lineToks = lines.map((l) => toks(l).join(' '));
  const pages = new Map<string, Rule['page']>();
  for (const r of rules) {
    const op = opOf(r.code);
    if (op.split(' ').length < 2 || brokenPages.has(r.page.id)) continue;
    if (lineToks.some((t) => t.includes(op))) pages.set(r.page.id, r.page);
  }
  const ops = [...new Set(rules.filter((r) => pages.has(r.page.id)).map((r) => opOf(r.code)).filter((o) => o.split(' ').length === 2))];
  return { pages, ops };
}

// Texts that name no key, so they stay true when a viewer cannot open some of the items listed under them.
const incidentsText = (n: number) => `${n === 1 ? 'An incident or review' : `${n} incidents and reviews`} in this area: read how ${n === 1 ? 'it' : 'they'} went before approving.`;
const promisesText = (n: number) => `${n === 1 ? 'A fix' : `${n} fixes`} promised in this area ${n === 1 ? 'is' : 'are'} still open.`;

export function levelOf(reasons: RiskReason[]): RiskLevel {
  return reasons.some((r) => r.level === 'high') ? 'high' : reasons.length ? 'medium' : 'low';
}

export function headline(reasons: RiskReason[], follows: RiskRef[]): string {
  const level = levelOf(reasons);
  if (level === 'low') return follows.length ? `Low risk: follows ${follows.map((f) => f.title).join(' and ')}, and nothing else in your history is about changes like this.` : 'Low risk: nothing in your history is about changes like this.';
  const top = reasons.find((r) => r.level === level)!;
  // "It breaks …" -> "it breaks …"; a key or name at the start ("OPS-35 says …") keeps its case.
  const text = /^[A-Z][a-z]/.test(top.text) ? `${top.text.charAt(0).toLowerCase()}${top.text.slice(1)}` : top.text;
  return `${level === 'high' ? 'High' : 'Medium'} risk: ${text}`;
}

export function assessChange(input: ChangeRiskInput): ChangeRisk {
  const { change, related: res, rules, texts, decisions, cfg } = input;
  const now = input.now ?? new Date().toISOString();
  const lines = codeOf(change);
  const reasons: RiskReason[] = [];
  const cited = new Set<string>();
  const cite = (refs: RiskRef[]) => { for (const r of refs) cited.add(r.key); return refs; };

  // 1. Written rules (items 25/26), backed by the incidents where breaking them caused an outage.
  const incidentTexts = texts.filter((t) => t.doc.kind === 'incident').map((t) => ({ ...refOf(t), date: t.doc.occurredAt.slice(0, 10), text: t.content.text }));
  const check = lines.length ? checkChange(lines.join('\n'), rules, undefined, incidentTexts) : undefined;
  for (const v of check?.violations ?? []) {
    const proven = v.incidents.length > 0;
    reasons.push({
      kind: 'rule', level: proven ? 'high' : 'medium',
      text: proven ? `It breaks a rule your team wrote down, and breaking it caused ${v.incidents.map((i) => i.key).join(', ')}.` : `It breaks a rule your team wrote down (${v.rule.page.title}).`,
      quote: `${v.rule.text} · this change: ${clip(v.line, 140)}`,
      refs: cite([{ key: v.rule.page.id, title: v.rule.page.title, url: v.rule.page.url }, ...v.incidents]),
    });
  }
  const { pages: followed, ops: guarded } = followedPages(lines, rules, new Set((check?.violations ?? []).map((v) => v.rule.page.id)));
  // Incidents and reviews explained by a rule this change keeps.
  const excusedDocs = texts.filter((t) => guarded.some((op) => toks(t.content.text).join(' ').includes(op)));
  // A review of an excused incident tells the same story ("created an index … without CONCURRENTLY").
  const excusedIds = new Set(excusedDocs.map((t) => t.doc.id));
  for (const t of texts) if (t.doc.kind === 'postmortem' && [...t.doc.mentions, ...t.doc.links.map((l) => l.target)].some((x) => excusedIds.has(x))) excusedDocs.push(t);
  const excused = new Set(excusedDocs.map((t) => t.doc.key));

  // 2. Limits a decision says to revisit at, crossed by the change itself ("from 8 to 12 replicas").
  const changeText = { key: change.doc.key, url: change.doc.url, date: change.doc.occurredAt.slice(0, 10), services: change.doc.services, text: `${change.doc.title}.\n${change.content.text}` };
  for (const d of decisions) {
    for (const c of d.conditions.filter((x) => x.threshold)) {
      const met = checkCondition(c.text, [changeText], cfg);
      if (!met.met) continue;
      reasons.push({
        kind: 'limit', level: 'high',
        text: `It goes past a limit in ${d.page.title}, which says to revisit the decision when ${c.text}.`,
        quote: met.evidence?.quote,
        refs: cite([{ key: d.page.key, title: d.page.title, url: d.page.url, date: d.page.date }, ...d.incidents.slice(-3).map((i) => ({ key: i.key, title: i.title, url: i.url, date: i.date }))]),
      });
      const open = d.openPromises.filter((p) => !cited.has(p.key));
      if (open.length) reasons.push({ kind: 'promises', level: 'medium', text: promisesText(open.length), refs: cite(open.map((p) => ({ key: p.key, title: p.title, url: p.url }))) });
      break; // one crossed condition per decision is enough
    }
  }

  // 3. Commands an incident or postmortem says went wrong before.
  const tokens = [...new Set(lines.flatMap((l) => distinctive(l, cfg, '')))].filter((t) => !SQL_WORDS.has(t) && (/^[A-Z]{4,}$/.test(t) || /^(--?[a-z]|\/)/.test(t)));
  for (const t of texts.filter((x) => !excused.has(x.doc.key) && (x.doc.kind === 'incident' || x.doc.kind === 'postmortem'))) {
    const ss = sentences(t.content.text);
    for (let i = 0; i < ss.length; i++) {
      const token = tokens.find((k) => new RegExp(`(^|[^\\w-])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(ss[i]));
      if (!token) continue;
      const window = [ss[i], ss[i + 1] ?? ''].join(' ').trim();
      if (!HARM.test(window)) continue;
      reasons.push({ kind: 'harm', level: 'high', text: `${t.doc.key} says running ${token} went wrong before.`, quote: clip(window, 320), refs: cite([refOf(t)]) });
      break;
    }
  }

  // 4. Past incidents in the same area (not explained by a kept rule, not already cited).
  const incidentHits = [...res.recurrence.items, ...res.related.filter((h) => h.kind === 'incident'), ...res.postmortems]
    .filter((h, i, all) => all.findIndex((x) => x.id === h.id) === i && !excused.has(h.key) && !cited.has(h.key));
  if (incidentHits.length) {
    const refs = incidentHits.slice(0, 5).map((h) => ({ key: h.key, title: h.title, url: h.url, date: h.occurredAt.slice(0, 10) }));
    reasons.push({ kind: 'incidents', level: 'medium', text: incidentsText(refs.length), refs: cite(refs) });
  }

  // 5. Fixes promised in this area that are still open (not for incidents a kept rule explains).
  const promises = res.debt.filter((d) => !cited.has(d.key) && ![...excused].some((k) => (d.via ?? '').includes(k)));
  if (promises.length) {
    const refs = promises.slice(0, 5).map((d) => ({ key: d.key, title: d.title, url: d.url }));
    reasons.push({ kind: 'promises', level: 'medium', text: promisesText(refs.length), refs: cite(refs) });
  }

  const follows = [...followed.values()].map((p) => ({ key: p.id, title: p.title, url: p.url }));
  return { version: CHANGE_RISK_VERSION, key: change.doc.key, level: levelOf(reasons), headline: headline(reasons, follows), reasons, follows, at: now };
}

/** The assessment as one viewer may see it: refs they cannot open are dropped, and a reason left with none goes too. */
export function forViewer(r: ChangeRisk, canSee: (key: string) => boolean): ChangeRisk & { hidden: number } {
  let hidden = 0;
  const reasons = r.reasons.flatMap((x) => {
    const refs = x.refs.filter((ref) => canSee(ref.key));
    hidden += x.refs.length - refs.length;
    if (refs.length === x.refs.length) return [x];
    if (!refs.length) return [];
    if (x.kind === 'incidents') return [{ ...x, refs, text: incidentsText(refs.length) }];
    if (x.kind === 'promises') return [{ ...x, refs, text: promisesText(refs.length) }];
    return []; // a rule, limit or harm reason names what it hides (an incident key, a page title): dropped whole
  });
  const follows = r.follows.filter((f) => canSee(f.key));
  const timing = r.timing && r.timing.keys.every(canSee) ? r.timing : undefined; // its text names the keys
  return { ...r, reasons, follows, timing, level: levelOf(reasons), headline: headline(reasons, follows), hidden };
}
