// Insights (item 29 "this time last year", plus the views each role needs), aggregated from per-item facts.
//
// Facts are stored per incident, promise and decision (refreshed weekly and on request); every view is aggregated
// from only the facts the viewer can open. Pure, so the numbers can be checked offline.
//
// Who reads what:
//   leadership    is the same trouble coming back, how much of it, and is it getting better
//   customers     which services customers feel, what is known and published, what is being fixed
//   planning      promise debt by owner and age, decisions to revisit, what last year says about the coming weeks
//   engineering   the recurring error lines, and the rules the team wrote after outages

import type { Doc } from './doc';

export interface IncidentFact {
  key: string; title: string; url: string;
  date: string; // occurred (ISO)
  resolvedAt?: string;
  status: 'open' | 'inprogress' | 'done';
  services: string[];
  problem: string; // id of its recurring problem (the key of its first occurrence); its own key if one-off
  repeat: boolean; // an earlier occurrence of the same problem exists
  errorLine?: string; // a readable error line from it
}

export interface PromiseFact {
  key: string; title: string; url: string;
  owner: string;
  ownerId?: string; // account id of the assignee (for the ageing alert's mention)
  createdAt: string;
  dueDate?: string;
  status: 'open' | 'inprogress' | 'done';
  doneAt?: string; // when it was resolved (done promises), for the debt-over-time line
  problem?: string;
  repeatedWhileOpen: boolean;
  repeatKeys?: string[]; // incidents of its problem that happened after it was opened (open promises only)
}

export interface DecisionFact { pageId: string; title: string; url: string; verdict: 'revisit' | 'watch' | 'quiet'; headline: string; incidents: string[]; kind: string }

export interface InsightFacts { at: string; incidents: IncidentFact[]; promises: PromiseFact[]; decisions: DecisionFact[] }

export interface ProblemSummary {
  id: string; title: string; url: string; count: number; first: string; last: string; services: string[];
  impactHours: number; keys: string[]; openPromises: string[]; errorLine?: string;
  trend: 'faster' | 'slower' | 'steady' | 'once';
}

export interface Insights {
  at: string;
  kpi: {
    incidents12m: number; repeats12m: number; repeatRate: number; // share of incidents that were a repeat
    impactHours12m: number; repeatImpactHours12m: number;
    openPromises: number; overduePromises: number; promisesRepeatedWhileOpen: number; medianPromiseAgeDays: number;
    decisionsToRevisit: number; recurringProblems: number;
  };
  byMonth: { month: string; kind: 'First time' | 'Repeat'; incidents: number }[];
  byService90: { service: string; incidents: number }[];
  problems: ProblemSummary[];
  promisesByOwner: { owner: string; kind: 'Overdue' | 'Not yet due'; promises: number }[];
  promiseAge: { bucket: string; promises: number }[];
  // Per month, last 12: the share of incidents that were repeats over the 3 months ending then (one month is too few
  // incidents to read), and the promises open and overdue at the month's end (or now, for the current month).
  trend: { month: string; incidents3m: number; repeatRate3m: number; openPromises: number; overduePromises: number }[];
  decisions: DecisionFact[];
  lastYear: { window: string; incidents: IncidentFact[]; yearly: { problem: string; title: string; dates: string[]; expect: string }[] };
}

const DAY = 86_400_000;
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / DAY;
const month = (iso: string) => iso.slice(0, 7);
const hours = (i: IncidentFact) => (i.resolvedAt && Date.parse(i.resolvedAt) > Date.parse(i.date) ? Math.min((Date.parse(i.resolvedAt) - Date.parse(i.date)) / 3_600_000, 72) : 0);
const r1 = (x: number) => Math.round(x * 10) / 10;

/** Group incidents into recurring problems from "B repeats A" edges (union-find); the id is the first occurrence's key. */
export function problemsOf(incidents: { key: string; date: string }[], repeatEdges: [string, string][]): Map<string, string> {
  const parent = new Map(incidents.map((i) => [i.key, i.key]));
  const find = (k: string): string => { let r = k; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(k, r); return r; };
  for (const [a, b] of repeatEdges) {
    if (!parent.has(a) || !parent.has(b)) continue;
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  }
  const date = new Map(incidents.map((i) => [i.key, i.date]));
  const groups = new Map<string, string[]>();
  for (const i of incidents) groups.set(find(i.key), [...(groups.get(find(i.key)) ?? []), i.key]);
  const out = new Map<string, string>();
  for (const keys of groups.values()) {
    const first = [...keys].sort((a, b) => date.get(a)!.localeCompare(date.get(b)!))[0];
    for (const k of keys) out.set(k, first);
  }
  return out;
}

/**
 * One fact per action item (promise). A promise belongs to the problem of the incident it was made for, linked
 * directly or through its post-incident review (`linked` holds the linked docs, by id). Used by the app and the eval.
 */
export function promiseFactsOf(actions: Doc[], linked: Map<string, Doc>, incidents: IncidentFact[]): PromiseFact[] {
  const byKey = new Map(incidents.map((i) => [i.key, i]));
  const jiraKey = (id: string) => id.replace(/^jira:/, '');
  return actions.map((doc) => {
    const direct = doc.links.map((l) => jiraKey(l.target)).find((k) => byKey.has(k));
    const viaReview = doc.links.map((l) => linked.get(l.target)).flatMap((r) => r?.links.filter((l) => l.rel === 'review').map((l) => jiraKey(l.target)) ?? []).find((k) => byKey.has(k));
    const from = direct ?? viaReview;
    const p = from ? byKey.get(from)!.problem : undefined;
    const repeatKeys = p && doc.status !== 'done' ? incidents.filter((i) => i.problem === p && i.date > doc.occurredAt).sort((a, b) => a.date.localeCompare(b.date)).map((i) => i.key) : [];
    return {
      key: doc.key, title: doc.title, url: doc.url, owner: doc.assignee?.name ?? 'Unassigned', ownerId: doc.assignee?.accountId,
      createdAt: doc.occurredAt, dueDate: doc.dueDate, status: doc.status, doneAt: doc.status === 'done' ? doc.resolvedAt : undefined, problem: p, repeatedWhileOpen: repeatKeys.length > 0, repeatKeys,
    };
  });
}

function trendOf(dates: string[]): ProblemSummary['trend'] {
  if (dates.length < 3) return dates.length < 2 ? 'once' : 'steady';
  const gaps = dates.slice(1).map((d, i) => days(dates[i], d));
  const last = gaps[gaps.length - 1], before = gaps.slice(0, -1).reduce((a, b) => a + b, 0) / (gaps.length - 1);
  return last < before * 0.7 ? 'faster' : last > before * 1.4 ? 'slower' : 'steady';
}

export function aggregate(f: InsightFacts, now = new Date().toISOString()): Insights {
  const yearAgo = new Date(Date.parse(now) - 365 * DAY).toISOString();
  const inc12 = f.incidents.filter((i) => i.date >= yearAgo);
  const rep12 = inc12.filter((i) => i.repeat);

  // Monthly: first-time vs repeat, last 12 months.
  const months: string[] = [];
  for (let d = new Date(yearAgo); d <= new Date(now); d.setUTCMonth(d.getUTCMonth() + 1)) months.push(month(d.toISOString()));
  const byMonth = [...new Set(months)].flatMap((m) => (['First time', 'Repeat'] as const).map((kind) => ({
    month: m, kind, incidents: inc12.filter((i) => month(i.date) === m && (kind === 'Repeat') === i.repeat).length,
  })));

  const svc = new Map<string, number>();
  for (const i of f.incidents.filter((x) => days(x.date, now) <= 90)) for (const s of i.services.length ? i.services : ['(no service)']) svc.set(s, (svc.get(s) ?? 0) + 1);
  const byService90 = [...svc.entries()].map(([service, incidents]) => ({ service, incidents })).sort((a, b) => b.incidents - a.incidents).slice(0, 8);

  // Recurring problems: 2+ occurrences, most occurrences first.
  const groups = new Map<string, IncidentFact[]>();
  for (const i of f.incidents) groups.set(i.problem, [...(groups.get(i.problem) ?? []), i]);
  // Open as of `now`, the same rule as the monthly trend: a promise closed after `now` still counts as open then.
  const openP = f.promises.filter((p) => p.status !== 'done' || (!!p.doneAt && p.doneAt >= now));
  const problems: ProblemSummary[] = [...groups.entries()].filter(([, xs]) => xs.length >= 2).map(([id, xs]) => {
    const s = [...xs].sort((a, b) => a.date.localeCompare(b.date));
    const latest = s[s.length - 1];
    return {
      id, title: latest.title, url: latest.url, count: s.length, first: s[0].date.slice(0, 10), last: latest.date.slice(0, 10),
      services: [...new Set(s.flatMap((x) => x.services))], impactHours: r1(s.reduce((a, x) => a + hours(x), 0)), keys: s.map((x) => x.key),
      openPromises: openP.filter((p) => p.problem === id).map((p) => p.key), errorLine: [...s].reverse().find((x) => x.errorLine)?.errorLine,
      trend: trendOf(s.map((x) => x.date)),
    };
  }).sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));

  // Promise debt.
  const overdue = (p: PromiseFact) => !!p.dueDate && Date.parse(`${p.dueDate}T00:00:00Z`) < Date.parse(now);
  const owners = new Map<string, { o: number; n: number }>();
  for (const p of openP) { const x = owners.get(p.owner) ?? { o: 0, n: 0 }; if (overdue(p)) x.o++; else x.n++; owners.set(p.owner, x); }
  const promisesByOwner = [...owners.entries()].sort((a, b) => (b[1].o + b[1].n) - (a[1].o + a[1].n)).slice(0, 8)
    .flatMap(([owner, x]) => [{ owner, kind: 'Overdue' as const, promises: x.o }, { owner, kind: 'Not yet due' as const, promises: x.n }]);
  const ages = openP.map((p) => days(p.createdAt, now)).sort((a, b) => a - b);
  const bucket = (lo: number, hi: number) => ages.filter((a) => a >= lo && a < hi).length;
  const promiseAge = [
    { bucket: 'Under 30 days', promises: bucket(0, 30) }, { bucket: '30 to 90 days', promises: bucket(30, 90) },
    { bucket: '90 to 180 days', promises: bucket(90, 180) }, { bucket: 'Over 180 days', promises: bucket(180, 1e9) },
  ];

  // Over time. A done promise with no resolution date (facts stored before doneAt existed) is left out of the past
  // months rather than guessed; it was already closed by the time the facts were built.
  const monthEnd = (m: string) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo, 1)).toISOString(); };
  const monthList = [...new Set(months)];
  const trend = monthList.map((m) => {
    const end = monthEnd(m) < now ? monthEnd(m) : now;
    const start = new Date(Date.parse(end) - 91 * DAY).toISOString();
    const win = f.incidents.filter((i) => i.date >= start && i.date < end);
    const openAt = f.promises.filter((p) => p.createdAt < end && (p.status !== 'done' ? true : !!p.doneAt && p.doneAt >= end));
    const overdueAt = openAt.filter((p) => !!p.dueDate && Date.parse(`${p.dueDate}T00:00:00Z`) < Date.parse(end));
    return {
      month: m, incidents3m: win.length, repeatRate3m: win.length ? Math.round((win.filter((i) => i.repeat).length / win.length) * 100) : 0,
      openPromises: openAt.length, overduePromises: overdueAt.length,
    };
  });

  // This time last year: what happened in the coming three weeks, a year ago; and problems that come back yearly.
  const from = new Date(Date.parse(now) - 365 * DAY), to = new Date(from.getTime() + 21 * DAY);
  const lastYearIncidents = f.incidents.filter((i) => Date.parse(i.date) >= from.getTime() && Date.parse(i.date) <= to.getTime());
  const yearly = [...groups.entries()].map(([id, xs]) => ({ id, s: [...xs].sort((a, b) => a.date.localeCompare(b.date)) }))
    .filter(({ s }) => s.length >= 2 && s.slice(1).some((x, i) => { const g = days(s[i].date, x.date); return g >= 330 && g <= 400; }))
    .map(({ id, s }) => ({ problem: id, title: s[s.length - 1].title, dates: s.map((x) => x.date.slice(0, 10)), expect: new Date(Date.parse(s[s.length - 1].date) + 365 * DAY).toISOString().slice(0, 10) }));

  return {
    at: f.at,
    kpi: {
      incidents12m: inc12.length, repeats12m: rep12.length, repeatRate: inc12.length ? Math.round((rep12.length / inc12.length) * 100) : 0,
      impactHours12m: r1(inc12.reduce((a, i) => a + hours(i), 0)), repeatImpactHours12m: r1(rep12.reduce((a, i) => a + hours(i), 0)),
      openPromises: openP.length, overduePromises: openP.filter(overdue).length, promisesRepeatedWhileOpen: openP.filter((p) => p.repeatedWhileOpen).length,
      medianPromiseAgeDays: ages.length ? Math.round(ages[Math.floor(ages.length / 2)]) : 0,
      decisionsToRevisit: f.decisions.filter((d) => d.verdict === 'revisit').length, recurringProblems: problems.length,
    },
    byMonth, byService90, problems, promisesByOwner, promiseAge, trend,
    decisions: f.decisions.filter((d) => d.verdict !== 'quiet').sort((a, b) => (a.verdict === b.verdict ? b.incidents.length - a.incidents.length : a.verdict === 'revisit' ? -1 : 1)),
    lastYear: { window: `${from.toISOString().slice(0, 10)} to ${to.toISOString().slice(0, 10)}`, incidents: lastYearIncidents, yearly },
  };
}

/** Only what the viewer can open (and nothing derived from what they cannot). */
export function visibleFacts(f: InsightFacts, visible: Set<string>, visiblePages?: Set<string>): InsightFacts {
  // "Repeat" is recomputed from visible occurrences only, so a hidden earlier incident does not show through.
  const seen = f.incidents.filter((i) => visible.has(i.key));
  const incidents = seen.map((i) => ({ ...i, repeat: seen.some((o) => o.problem === i.problem && o.date < i.date) }));
  return {
    at: f.at, incidents,
    promises: f.promises.filter((p) => visible.has(p.key)),
    decisions: f.decisions.filter((d) => !visiblePages || visiblePages.has(d.pageId)).map((d) => ({ ...d, incidents: d.incidents.filter((k) => visible.has(k)) })),
  };
}
