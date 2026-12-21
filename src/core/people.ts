// People graph: who should be asked about a new problem, ranked from the matched history, each with reasons.
//
// Returns the triage contract's Expert shape (src/core/triage.ts), so it replaces interimExperts without changing
// the panel, the Rovo actions or the board. Pure apart from reading the index, so the eval can replay it "as of".
//
// Signals (each person's score is the sum, then scaled so the top expert is 1):
//   same-cause repeats   the assignee of an earlier occurrence; a real fix counts more than a stopgap, recent counts more
//   reviews              the assignee of an earlier occurrence's postmortem review
//   open follow-ups      the owner of an open action item promised for this problem (less for nearby work)
//   related work         the assignee of related incidents and work, by match strength
//   service owner        the configured owner of an affected service (settings.entities), a tiebreak
//   area activity        who has worked on the affected services lately: lowers people the history names who have
//                        stopped working there (not responders: SRE, on-call), and only after such a handover of the
//                        top person adds who does the work now

import type { Doc } from './doc';
import type { IndexReader, RelatedResult } from './match';
import { fixKind } from './stick';
import type { Expert } from './triage';

const DAY = 86_400_000;

export const PEOPLE_TUNING = {
  fix: 3, // assignee of an earlier same-cause occurrence that was really fixed
  stopgap: 2, // ... that was only relieved
  review: 0.8,
  promised: 1.2, // owner of an open follow-up promised for this problem
  nearby: 0.3, // owner of open work reached only through a shared document
  related: 0.6, // × match score
  owner: 0.5,
  areaNewcomer: 1.5, // someone active on the area recently, not named in the history
  recencyDays: 180, // recent work weighs up to twice as much; the extra halves about every four months
  areaWindowDays: 365,
  movedAfterDays: 90, // no work on the area for this long, while someone else has worked on it since
  movedFactor: 0.35,
  max: 3,
};

export interface AreaActivity {
  name: string;
  accountId?: string;
  at: string; // when their latest item on the affected services happened
}

interface Acc { name: string; accountId?: string; score: number; reasons: { w: number; text: string }[] }

const day = (iso?: string) => (iso ?? '').slice(0, 10);
const isPerson = (a?: Doc['assignee']): a is NonNullable<Doc['assignee']> => !!a?.name && a.name.toLowerCase() !== 'unassigned';
const idOf = (p: { name: string; accountId?: string }) => p.accountId ?? `name:${p.name.toLowerCase()}`;

/**
 * Who has worked on the affected services (and shared resources) in the year before `asOf`: one entry per person,
 * their latest item. Reads the index's entity postings, so it costs one candidate query and one load.
 */
export async function areaActivity(res: RelatedResult, index: IndexReader, opts: { asOf?: string; limit?: number } = {}): Promise<AreaActivity[]> {
  const asOf = opts.asOf ?? res.query.occurredAt;
  const [q] = await index.load([res.query.id]);
  const terms = [...new Set([...res.query.services.map((s) => `e:svc:${s}`), ...(q?.doc.resources ?? []).map((r) => `e:res:${r}`)])];
  if (!terms.length) return [];
  const since = new Date(Date.parse(asOf) - PEOPLE_TUNING.areaWindowDays * DAY).toISOString();
  const ids = (await index.candidates(terms, opts.limit ?? 300)).filter((id) => id !== res.query.id);
  const latest = new Map<string, AreaActivity>();
  for (const s of await index.load(ids)) {
    const d = s.doc;
    if (!isPerson(d.assignee) || d.occurredAt > asOf || d.occurredAt < since) continue;
    const k = idOf(d.assignee);
    const prev = latest.get(k);
    if (!prev || d.occurredAt > prev.at) latest.set(k, { name: d.assignee.name, accountId: d.assignee.accountId, at: d.occurredAt });
  }
  return [...latest.values()].sort((a, b) => b.at.localeCompare(a.at));
}

/**
 * Rank experts for a match result. `area` comes from areaActivity; `owners` maps a service to its configured owner's
 * name; `responders` are names or account ids of people who handle incidents on every service (SRE, on-call).
 */
export function rankExperts(res: RelatedResult, opts: { area?: AreaActivity[]; owners?: Record<string, string>; responders?: string[]; asOf?: string } = {}): Expert[] {
  const T = PEOPLE_TUNING;
  const asOf = opts.asOf ?? res.query.occurredAt;
  const now = Date.parse(asOf);
  const recency = (iso?: string) => 1 + Math.exp(-Math.max(0, (now - Date.parse(iso || asOf)) / DAY) / T.recencyDays);
  const by = new Map<string, Acc>();
  const add = (p: { name: string; accountId?: string }, w: number, text: string) => {
    const k = idOf(p);
    const e = by.get(k) ?? { name: p.name, accountId: p.accountId, score: 0, reasons: [] };
    e.accountId ??= p.accountId;
    e.score += w;
    e.reasons.push({ w, text });
    by.set(k, e);
  };

  // Same cause before: who handled each earlier occurrence, and how.
  for (const h of res.recurrence.items) {
    if (!isPerson(h.assignee)) continue;
    const kind = fixKind(h.resolution);
    const when = day(h.resolvedAt ?? h.occurredAt);
    add(h.assignee, (kind === 'fix' ? T.fix : T.stopgap) * recency(h.occurredAt),
      kind === 'fix' ? `fixed ${h.key} (same cause) on ${when}` : kind === 'stopgap' ? `handled ${h.key} (same cause, stopgap) on ${when}` : `handled ${h.key} (same cause) on ${when}`);
  }
  for (const h of res.postmortems) if (h.id.startsWith('jira:') && isPerson(h.assignee)) add(h.assignee, T.review * recency(h.occurredAt), `ran the review ${h.key}`);
  for (const d of res.debt) {
    if (!isPerson(d.assignee)) continue;
    if (d.promised !== false) add(d.assignee, T.promised, `owns open follow-up ${d.key}`);
    else add(d.assignee, T.nearby, `owns nearby open work ${d.key}`);
  }
  for (const h of res.related) {
    if (!isPerson(h.assignee) || (h.kind !== 'incident' && h.kind !== 'work')) continue;
    add(h.assignee, T.related * h.score * recency(h.occurredAt), `worked on related ${h.key}`);
  }
  for (const s of res.query.services) {
    const owner = opts.owners?.[s];
    if (owner) add({ name: owner, accountId: [...by.values()].find((e) => e.name === owner)?.accountId }, T.owner, `owns ${s}`);
  }

  // Area activity: handovers. Someone the history names who has stopped working on these services (while others
  // have worked on them since) is lowered. Responders (SRE, on-call: settings.triageResponders) handle incidents on
  // every service, so a quiet spell on one service says nothing about them and they are never lowered.
  const area = (opts.area ?? []).filter((a) => a.at <= asOf);
  const where = res.query.services.join(', ') || 'this area';
  const responders = new Set((opts.responders ?? []).map((r) => r.toLowerCase()));
  const isResponder = (e: Acc) => responders.has(e.name.toLowerCase()) || (!!e.accountId && responders.has(e.accountId.toLowerCase()));
  const historyTop = [...by.values()].sort((a, b) => b.score - a.score)[0];
  let handover = false;
  if (area.length) {
    const lastOf = new Map(area.map((a) => [idOf(a), a]));
    for (const [k, e] of by) {
      if (isResponder(e)) continue;
      const last = lastOf.get(k);
      const idle = !last || now - Date.parse(last.at) > T.movedAfterDays * DAY;
      const someoneSince = area.some((a) => idOf(a) !== k && (!last || a.at > last.at));
      if (idle && someoneSince) {
        e.score *= T.movedFactor;
        e.reasons.push({ w: -1, text: last ? `no work on ${where} since ${day(last.at)}` : `no recent work on ${where}` });
        if (e === historyTop) handover = true;
      }
    }
    // Only after a handover (the person the history points to most has moved on): add who does the work now.
    if (handover) {
      for (const a of area) {
        if (by.has(idOf(a)) || now - Date.parse(a.at) > T.movedAfterDays * DAY) continue;
        add(a, T.areaNewcomer * recency(a.at), `works on ${where} now (latest ${day(a.at)}), after ${historyTop.name}`);
      }
    }
  }

  const list = [...by.values()].sort((a, b) => b.score - a.score);
  const top = list[0]?.score || 1;
  return list.slice(0, T.max).map((e) => ({
    name: e.name,
    accountId: e.accountId,
    score: Math.round((e.score / top) * 100) / 100,
    reasons: reasonsOf(e),
  }));
}

/** Strongest reasons first (at most 3); a caveat (negative weight) is always kept, last. */
function reasonsOf(e: Acc): string[] {
  const uniq = (xs: string[]) => xs.filter((t, i) => xs.indexOf(t) === i);
  const caveats = uniq(e.reasons.filter((r) => r.w < 0).map((r) => r.text)).slice(0, 1);
  const plus = uniq([...e.reasons].filter((r) => r.w >= 0).sort((a, b) => b.w - a.w).map((r) => r.text));
  return [...plus.slice(0, 3 - caveats.length), ...caveats];
}

/** Convenience for the app: read area activity from the index, then rank. */
export async function findExperts(res: RelatedResult, index: IndexReader, opts: { owners?: Record<string, string>; responders?: string[] } = {}): Promise<Expert[]> {
  const area = await areaActivity(res, index);
  return rankExperts(res, { area, owners: opts.owners, responders: opts.responders });
}
