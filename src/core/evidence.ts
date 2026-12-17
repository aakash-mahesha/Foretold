// Evidence pack: everything Rovo (and later the triage brief and the Confluence banners) needs to explain
// a problem's history, built from one match result. Pure and deterministic, so the eval can score it.
//
// The pack holds facts only, each with an issue key or page and a link, so the agent can cite every claim:
//   pattern       how often, how fast it comes back, the shared error
//   occurrences   each earlier occurrence: how and when it was fixed, by whom, how long until it came back,
//                 which of its follow-ups are still open
//   openPromises  open postmortem action items promised for this problem, and whether it came back while they were open
//   nearbyPromises open action items only reached through a shared document (e.g. both cite the same decision):
//                 worth knowing, but not this problem's promises, so never framed as its fix
//   decisions / runbooks / postmortems / lookalikes
//   fixDidNotStick  signals from the "fix didn't stick" detector (filled in by that detector; empty until then)
//   suggestedActions  next steps the agent may offer, each backed by an action it can call
//
// Format version 1. Agreed shape: add fields, never rename or remove them without bumping `version`.

import type { DebtItem, Hit, RelatedResult } from './match';

export interface EvidenceItem {
  key: string;
  title: string;
  url: string;
  kind: string; // incident, postmortem, adr, rfc, runbook, bug, ...
  date: string; // YYYY-MM-DD when it happened
  status: string;
  why: string[]; // why it matched, in words
}

export interface Occurrence extends EvidenceItem {
  fixedOn?: string;
  daysToFix?: number;
  howFixed?: string; // the team's own resolution text
  handledBy?: string;
  handledById?: string; // Atlassian account id of handledBy
  /** Days until the problem happened again (the next occurrence, or the item being asked about). */
  cameBackAfterDays?: number;
  /** Follow-up action items from this occurrence that are still open. */
  openFollowUps: string[];
}

export interface PromiseItem {
  key: string;
  title: string;
  url: string;
  owner: string;
  ownerId?: string; // Atlassian account id of owner
  openDays: number;
  dueDate?: string;
  overdueDays?: number;
  /** The incident or review it was promised in, when known. */
  fromKey?: string;
  /** True when the problem happened again while this was still open. */
  openDuringRepeat: boolean;
}

export interface NearbyPromise {
  key: string;
  title: string;
  url: string;
  owner: string;
  openDays: number;
  overdueDays?: number;
  /** How it was reached, e.g. 'cites "ADR-003 Application-level Postgres connection pooling"'. */
  why: string;
}

export interface StickSignal {
  kind: string; // e.g. 'recurred-after-fix', 'promise-closed-then-recurred', 'decision-predicted-it'
  text: string;
  keys: string[];
}

export interface SuggestedAction {
  action: 'escalate-action-item' | 'link-related' | 'read';
  target: string; // issue key(s) or page title
  reason: string;
}

export interface EvidencePack {
  version: 1;
  subject: { key: string; title: string; kind: string; date: string; services: string[] };
  pattern?: {
    occurrence: number; // this is the Nth time
    inLast90Days: number;
    firstSeen?: string;
    /** Days between consecutive occurrences, oldest first, ending with the item being asked about. */
    intervalsDays: number[];
    trend: 'accelerating' | 'steady' | 'slowing' | 'too few to tell';
    commonError?: string;
    services: string[];
  };
  occurrences: Occurrence[]; // oldest first
  openPromises: PromiseItem[]; // oldest first; only promises made for this problem or its earlier occurrences
  nearbyPromises: NearbyPromise[]; // oldest first; open work reached only through a shared document
  decisions: EvidenceItem[];
  runbooks: EvidenceItem[];
  postmortems: EvidenceItem[];
  /** Look similar but probably a different cause: name them so nobody chases the wrong fix. */
  lookalikes: EvidenceItem[];
  alsoRelated: EvidenceItem[];
  fixDidNotStick: StickSignal[];
  suggestedActions: SuggestedAction[];
  limits: string[];
}

const DAY = 86_400_000;
const day = (iso?: string) => (iso ? iso.slice(0, 10) : '');
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const SOURCE = /^(?:via|mentioned in) ([A-Z][A-Z0-9]+-\d+)\b/;
const DIFFERENT_CAUSE = 'different error lines: probably a different cause';

function item(h: Hit): EvidenceItem {
  return { key: h.key, title: h.title, url: h.url, kind: h.subkind ?? h.kind, date: day(h.occurredAt), status: h.statusText ?? h.status, why: h.reasons.map((r) => r.text) };
}

function trendOf(intervals: number[]): NonNullable<EvidencePack['pattern']>['trend'] {
  if (intervals.length < 3) return 'too few to tell';
  const last = intervals[intervals.length - 1];
  const earlier = [...intervals.slice(0, -1)].sort((a, b) => a - b);
  const median = earlier[Math.floor(earlier.length / 2)];
  if (last < median * 0.6) return 'accelerating';
  if (last > median * 1.5) return 'slowing';
  return 'steady';
}

/**
 * The error line this item shares with earlier occurrences. Only whole error lines count, never loose word patterns.
 * Most shared first; ties go to lines that read as an error, then to alerts, then to the most recent occurrence
 * (the best description of the problem as it is now). Context lines (routes, hosts) are never returned.
 */
function commonError(items: Hit[]): string | undefined {
  const ERRORISH = /error|exception|timeout|timed out|refused|denied|fail|cannot|too many|\boom\b/i;
  const seen = new Map<string, { n: number; latest: string }>();
  for (const h of items) for (const r of h.reasons) {
    const line = r.kind === 'signature' ? r.text.match(/^same error: `(.+)`$/)?.[1] : undefined;
    if (!line) continue;
    const cur = seen.get(line);
    seen.set(line, { n: (cur?.n ?? 0) + 1, latest: cur && cur.latest > h.occurredAt ? cur.latest : h.occurredAt });
  }
  // 2 = reads as an error, 1 = an alert that fired, 0 = context such as a route or a host: never shown as "the error".
  const rank = (line: string) => (ERRORISH.test(line) ? 2 : /\[FIRING\]|\balert\b/i.test(line) ? 1 : 0);
  const ranked = [...seen.entries()].filter(([l]) => rank(l) > 0).sort(([la, a], [lb, b]) =>
    b.n - a.n || rank(lb) - rank(la) || b.latest.localeCompare(a.latest));
  return ranked[0]?.[0];
}

export function buildEvidence(res: RelatedResult, opts: { limit?: number } = {}): EvidencePack {
  const limit = opts.limit ?? 6;
  const q = res.query;
  const repeats = [...res.recurrence.items].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));

  // Results stored before `promised` existed have no flag: treat those as promised, as they were shown then.
  const promises: PromiseItem[] = res.debt.filter((d) => d.promised !== false)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    .map((d: DebtItem) => {
      // Only "via OPS-23 (...)" and "mentioned in OPS-23" name the source issue; in 'cites "ADR-004 ..."' the key-like text is a page title.
      const fromKey = d.via?.match(SOURCE)?.[1];
      // The problem came back while this was open: the item asked about is itself a repeat, and it happened after the promise.
      const openDuringRepeat = repeats.length > 0 && q.occurredAt > d.occurredAt;
      return { key: d.key, title: d.title, url: d.url, owner: d.assignee?.name ?? 'unassigned', ownerId: d.assignee?.accountId, openDays: d.ageDays, dueDate: d.dueDate, overdueDays: d.overdueDays, fromKey, openDuringRepeat };
    });

  const nearbyPromises: NearbyPromise[] = res.debt.filter((d) => d.promised === false)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    .map((d) => ({ key: d.key, title: d.title, url: d.url, owner: d.assignee?.name ?? 'unassigned', openDays: d.ageDays, overdueDays: d.overdueDays, why: d.via ?? d.reasons[0]?.text ?? 'closely related' }));

  const timeline = [...repeats.map((h) => h.occurredAt), ...(repeats.length ? [q.occurredAt] : [])];
  const occurrences: Occurrence[] = repeats.map((h, i) => {
    const fixedOn = h.resolvedAt ? day(h.resolvedAt) : undefined;
    return {
      ...item(h),
      fixedOn,
      daysToFix: h.resolvedAt ? Math.max(0, daysBetween(h.occurredAt, h.resolvedAt)) : undefined,
      howFixed: h.resolution,
      handledBy: h.assignee?.name,
      handledById: h.assignee?.accountId,
      cameBackAfterDays: timeline[i + 1] ? daysBetween(h.occurredAt, timeline[i + 1]) : undefined,
      openFollowUps: promises.filter((p) => p.fromKey === h.key).map((p) => p.key),
    };
  });

  const intervals = timeline.slice(1).map((t, i) => daysBetween(timeline[i], t));
  const pattern: EvidencePack['pattern'] = res.recurrence.count
    ? {
        occurrence: res.recurrence.count, inLast90Days: res.recurrence.last90Days, firstSeen: day(res.recurrence.firstSeen) || undefined,
        intervalsDays: intervals, trend: trendOf(intervals), commonError: commonError(repeats),
        services: [...new Set([...q.services, ...repeats.flatMap((h) => h.services)])],
      }
    : undefined;

  const isDecision = (h: Hit) => h.kind === 'design';
  const decisions = res.background.filter(isDecision).slice(0, limit).map(item);
  const runbooks = res.background.filter((h) => h.kind === 'runbook').slice(0, limit).map(item);
  const lookalikes = res.related.filter((h) => h.reasons.some((r) => r.text === DIFFERENT_CAUSE)).slice(0, limit).map(item);
  const alsoRelated = [
    ...res.background.filter((h) => !isDecision(h) && h.kind !== 'runbook'),
    ...res.related.filter((h) => !h.reasons.some((r) => r.text === DIFFERENT_CAUSE)),
  ].slice(0, limit).map(item);

  const suggestedActions: SuggestedAction[] = [];
  for (const p of promises) {
    if (p.openDuringRepeat || (p.overdueDays ?? 0) > 0 || p.openDays >= 90) {
      suggestedActions.push({ action: 'escalate-action-item', target: p.key, reason: `${p.openDays} days open${p.overdueDays ? `, ${p.overdueDays} days overdue` : ''}${p.openDuringRepeat ? ', and the problem came back meanwhile' : ''}; owner ${p.owner}` });
    }
  }
  if (occurrences.length) suggestedActions.push({ action: 'link-related', target: occurrences.map((o) => o.key).join(', '), reason: `link ${q.key} to its earlier occurrences so the history stays visible` });
  for (const d of [...decisions.slice(0, 1), ...runbooks.slice(0, 1)]) suggestedActions.push({ action: 'read', target: d.title, reason: d.why[0] ?? 'closely related' });

  const limits = ['Only items the asking user can open are included.', 'Matching is deterministic; fixes and causes are quoted from what the team wrote.'];
  if (!pattern) limits.push('No earlier occurrence of the same cause was found.');
  // recurrence.count includes the item asked about.
  const hidden = res.recurrence.count - 1 - repeats.length;
  if (hidden > 0) limits.push(`${hidden} earlier occurrence(s) are not visible to this user.`);

  return {
    version: 1,
    subject: { key: q.key, title: q.title, kind: q.kind, date: day(q.occurredAt), services: q.services },
    pattern,
    occurrences: occurrences.slice(-10),
    openPromises: promises.slice(0, limit),
    nearbyPromises: nearbyPromises.slice(0, limit),
    decisions, runbooks,
    postmortems: res.postmortems.slice(0, limit).map(item),
    lookalikes, alsoRelated,
    fixDidNotStick: [],
    suggestedActions: suggestedActions.slice(0, 6),
    limits,
  };
}
