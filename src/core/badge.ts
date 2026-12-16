// Issue badge (glance): which tickets get one, what it counts, and what it says.
// Pure rules plus one index walk, shared by the Forge app and the offline eval, so the eval measures
// exactly what the badge shows.
//
// Modes, chosen by ticket type:
//   incident  "Seen 4 times before", or, with open promises attached, "2 open promises · seen 4×" (promise first)
//   promise   "Promised, 9 months late" / "Promised 3 weeks ago"
// Every other ticket (features, epics, stories, subtasks, reviews, done promises) gets nothing.

import type { Doc } from './doc';
import type { IndexReader, RelatedResult, Stored } from './match';

export type BadgeMode = 'incident' | 'promise';
export type RefRole = 'self' | 'repeat' | 'promise' | 'source';

/** What the background job stores per ticket. Statuses and permissions are applied when it is read. */
export interface BadgeData {
  issueId: string;
  mode: BadgeMode;
  createdAt: string;
  dueDate?: string;
  /** Doc ids, with their role: earlier repeats (as measured by the eval), promises linked in Jira, source incidents. */
  refs: { id: string; role: RefRole }[];
}

export interface BadgeFacts {
  mode: BadgeMode;
  priorRepeats: number; // earlier occurrences the viewer can open
  openPromises: number; // open promises the viewer can open
  age?: string; // promise mode: how long since it was made ("3 weeks"; "0 days" = today)
  late?: string; // promise mode: how long past its due date ("9 months")
}

export interface BadgeText {
  label: string;
  tone: 'neutral' | 'warning';
}

/** Which badge mode a ticket can have at all. */
export function badgeModeOf(doc: Doc): BadgeMode | undefined {
  if (doc.source !== 'jira') return undefined;
  if (doc.kind === 'incident' && !/sub-?task/i.test(doc.subkind ?? '')) return 'incident';
  if (doc.kind === 'action') return 'promise';
  return undefined;
}

/** A real pattern starts at this many earlier occurrences; fewer are shown in a neutral colour. */
export const WARNING_REPEATS = 3;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One style for time: the largest whole unit, rounded down. Days under 2 weeks, weeks under 8 weeks,
 * then calendar months under 2 years (1 Feb to 1 Nov is 9 months), then years.
 */
export function humanSince(fromIso: string, now = Date.now()): string {
  const from = new Date(fromIso), to = new Date(now);
  const d = Math.max(0, Math.floor((to.getTime() - from.getTime()) / DAY));
  if (d < 14) return plural(d, 'day');
  if (d < 56) return plural(Math.floor(d / 7), 'week');
  const m = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth()) - (to.getUTCDate() < from.getUTCDate() ? 1 : 0);
  if (m < 24) return plural(Math.max(1, m), 'month');
  return plural(Math.floor(m / 12), 'year');
}

/** The badge text, or undefined for silence. Never "Seen 0×". */
export function badgeText(f: BadgeFacts): BadgeText | undefined {
  if (f.mode === 'promise') {
    if (f.late) return { label: `Promised, ${f.late} late`, tone: 'warning' };
    return { label: !f.age || f.age === '0 days' ? 'Promised today' : `Promised ${f.age} ago`, tone: 'neutral' };
  }
  const r = f.priorRepeats, p = f.openPromises;
  if (p > 0 && r > 0) return { label: `${plural(p, 'open promise')} · seen ${r}×`, tone: 'warning' };
  if (p > 0) return { label: plural(p, 'open promise'), tone: r >= WARNING_REPEATS ? 'warning' : 'neutral' };
  if (r > 0) return { label: `Seen ${plural(r, 'time')} before`, tone: r >= WARNING_REPEATS ? 'warning' : 'neutral' };
  return undefined;
}

/**
 * Promises linked in Jira to any of these incidents: an action item linked to the incident directly
 * ("Action item" or "Relates"), or through the incident's post-incident review. Similarity alone never counts.
 * Done promises are returned too; the reader drops them, so a reopened promise comes back without a recompute.
 */
export async function linkedPromises(incidents: Doc[], index: IndexReader): Promise<string[]> {
  const first = new Set<string>();
  for (const inc of incidents) for (const l of inc.links) if (l.rel === 'action' || l.rel === 'relates' || l.rel === 'review') first.add(l.target);
  const out = new Set<string>();
  const reviews: Doc[] = [];
  for (const { doc } of await index.load([...first])) {
    if (doc.kind === 'action') out.add(doc.id);
    else if (doc.kind === 'postmortem' && doc.links.some((l) => l.rel === 'review' && incidents.some((i) => i.id === l.target))) reviews.push(doc);
  }
  const second = reviews.flatMap((r) => r.links.filter((l) => l.rel === 'action').map((l) => l.target));
  for (const { doc } of await index.load(second)) if (doc.kind === 'action') out.add(doc.id);
  return [...out];
}

/** Incidents a promise was made for: linked to it directly, or through the review that created it. */
export async function sourceIncidents(promise: Doc, index: IndexReader): Promise<Doc[]> {
  const first = await index.load(promise.links.filter((l) => l.rel === 'action' || l.rel === 'relates').map((l) => l.target));
  const direct = first.filter((d) => d.doc.kind === 'incident').map((d) => d.doc);
  const reviews = first.filter((d) => d.doc.kind === 'postmortem').map((d) => d.doc);
  const viaReview = await index.load(reviews.flatMap((r) => r.links.filter((l) => l.rel === 'review').map((l) => l.target)));
  const all = new Map([...direct, ...viaReview.filter((d) => d.doc.kind === 'incident').map((d) => d.doc)].map((d) => [d.id, d]));
  return [...all.values()];
}

/**
 * The stored badge for one ticket, from the same match result the panel and the eval use.
 * Repeats are exactly `res.recurrence.items`: the earlier incidents the eval scores for precision.
 */
export async function computeBadgeData(q: Stored, res: RelatedResult | undefined, index: IndexReader): Promise<BadgeData | undefined> {
  const mode = badgeModeOf(q.doc);
  if (!mode) return undefined;
  const base = { issueId: q.doc.id, mode, createdAt: q.doc.occurredAt, dueDate: q.doc.dueDate };
  if (mode === 'promise') {
    const sources = await sourceIncidents(q.doc, index);
    return { ...base, refs: [{ id: q.doc.id, role: 'self' }, ...sources.map((d) => ({ id: d.id, role: 'source' as const }))] };
  }
  const repeatIds = (res?.recurrence.items ?? []).filter((h) => h.id.startsWith('jira:')).map((h) => h.id);
  const repeatDocs = (await index.load(repeatIds)).map((d) => d.doc);
  const promiseIds = await linkedPromises([q.doc, ...repeatDocs], index);
  return {
    ...base,
    refs: [
      { id: q.doc.id, role: 'self' },
      ...repeatIds.map((id) => ({ id, role: 'repeat' as const })),
      ...promiseIds.map((id) => ({ id, role: 'promise' as const })),
    ],
  };
}

const DAY = 86_400_000;

/** Facts for the badge from stored data, given each referenced doc's current status and what the viewer may open. */
export function badgeFacts(b: BadgeData, statusOf: (id: string) => Doc['status'] | undefined, visible: (id: string) => boolean, now = Date.now()): BadgeFacts | undefined {
  const live = (id: string) => statusOf(id) !== undefined; // deleted from the index: not counted
  if (b.mode === 'promise') {
    const self = statusOf(b.issueId);
    if (!self || self === 'done') return undefined;
    return { mode: 'promise', priorRepeats: 0, openPromises: 0, age: humanSince(b.createdAt, now), late: lateBy(b.dueDate, now) };
  }
  const repeats = b.refs.filter((r) => r.role === 'repeat' && live(r.id) && visible(r.id)).length;
  const promises = b.refs.filter((r) => r.role === 'promise' && live(r.id) && statusOf(r.id) !== 'done' && visible(r.id)).length;
  return { mode: 'incident', priorRepeats: repeats, openPromises: promises };
}

/** How late a due date is, or undefined if it is not past yet (a due date is late from the day after). */
export function lateBy(dueDate: string | undefined, now = Date.now()): string | undefined {
  if (!dueDate) return undefined;
  const due = `${dueDate}T00:00:00Z`;
  return now - new Date(due).getTime() >= DAY ? humanSince(due, now) : undefined;
}

/** Would this ticket show a badge to someone who can open everything? Decides whether the glance is shown at all. */
export function badgeFlag(b: BadgeData | undefined, statusOf: (id: string) => Doc['status'] | undefined): boolean {
  if (!b) return false;
  const f = badgeFacts(b, statusOf, () => true);
  return !!f && !!badgeText(f);
}
