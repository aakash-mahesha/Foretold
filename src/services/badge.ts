// The issue badge (glance), server side.
//
//   compute  in the queue, after an admin-started crawl or settings change: run the match once, store which earlier repeats,
//            promises and source incidents the badge counts, and set or remove the issue property that makes
//            the glance appear at all (its display condition). No property = no glance = silence.
//   read     on every issue view: one indexed read of that stored row, the current status of what it counts,
//            and one permission check as the viewer. Never a live match. The flyout reads the same row through
//            the same filter, so the badge and the flyout always agree.

import { Queue } from '@forge/events';
import { badgeFacts, badgeFlag, badgeModeOf, badgeText, computeBadgeData, humanSince, lateBy, sourceIncidents } from '../core/badge';
import type { BadgeText } from '../core/badge';
import { findRelated } from '../core/match';
import type { RelatedResult, Stored } from '../core/match';
import { jira } from '../ingest/clients';
import { SqlIndex, badgeStore } from '../store/sql';
import type { BadgeRow } from '../store/sql';
import { getSettings } from '../store/settings';
import { syncGuard } from './guard';
import type { Settings } from '../store/settings';
import { currentProduct } from '../store/product';

/** Issue property the glance's display condition looks for. Its value carries no data. */
export const BADGE_PROPERTY = 'deja-vu-badge';
/** Same queue (and consumer) as the index crawl. */
const QUEUE_KEY = 'deja-vu-index';

const index = new SqlIndex();
const keyOf = (id: string) => id.replace(/^jira:/, '');
const inScope = (s: Settings, project: string) => !s.jiraProjects.length || s.jiraProjects.includes(project);

// ---------- compute (background) ----------

async function syncProperty(issueKey: string, show: boolean): Promise<void> {
  if (show) await jira.setProperty(issueKey, BADGE_PROPERTY, { v: 1 });
  else await jira.deleteProperty(issueKey, BADGE_PROPERTY);
}

/** Remove a ticket's badge and hide its glance. */
export async function clearBadge(issueId: string): Promise<void> {
  const flag = await badgeStore.flagOf(issueId).catch(() => false);
  if (flag === undefined) return; // no badge stored: nothing to delete
  if (flag) await syncProperty(keyOf(issueId), false).catch((e) => console.warn(`deja-vu: could not hide glance on ${issueId}`, e));
  await badgeStore.remove(issueId);
}

/**
 * Recompute one ticket's badge from the index. Returns the match result for incidents, so a trigger that
 * needs it (the "new incident" summary) does not run the match twice.
 */
export async function computeBadge(issueId: string): Promise<RelatedResult | undefined> {
  const [[stored], settings] = await Promise.all([index.load([issueId]), getSettings()]);
  if (!stored || !badgeModeOf(stored.doc) || !inScope(settings, stored.doc.container)) {
    await clearBadge(issueId);
    return undefined;
  }
  // The same call (and options) as the panel's match and the eval: asOf = when the incident happened.
  const res = stored.doc.kind === 'incident' ? await findRelated(stored, index, { asOf: stored.doc.occurredAt }) : undefined;
  const data = await computeBadgeData(stored, res, index);
  if (!data) { await clearBadge(issueId); return res; }

  const status = await badgeStore.statuses(data.refs.map((r) => r.id));
  const want = settings.badgeEnabled !== false && badgeFlag(data, (id) => status[id]);
  const before = !!(await badgeStore.flagOf(issueId));
  let flag = want;
  if (want !== before) {
    // Only on change, so writing the property can never start an update loop. On failure keep the old flag: retried next time.
    try { await syncProperty(stored.doc.key, want); } catch (e) { flag = before; console.warn(`deja-vu: could not ${want ? 'show' : 'hide'} glance on ${stored.doc.key}`, e); }
  }
  await badgeStore.write(data, stored.doc.container, flag);
  if (data.mode === 'promise') await syncGuard(stored.doc.key).catch((e) => console.warn(`deja-vu: guard ${stored.doc.key} failed`, e));
  return res;
}

/** Badges a change to this doc can affect: its own, the incidents it belongs to, and every badge that counts either. */
export async function affectedBadges(stored: Stored): Promise<string[]> {
  const d = stored.doc;
  const ids = new Set<string>();
  if (badgeModeOf(d)) ids.add(d.id);
  if (d.kind === 'action') for (const inc of await sourceIncidents(d, index)) ids.add(inc.id);
  if (d.kind === 'postmortem') for (const l of d.links) if (l.rel === 'review') ids.add(l.target);
  for (const x of await badgeStore.referencing([...ids, d.id])) ids.add(x);
  return [...ids];
}

export interface BadgeJob {
  kind: 'badges';
  /** Specific tickets to recompute; without it, every eligible ticket (paged by `after`). */
  ids?: string[];
  /** 'clear' hides every shown glance (badge switched off) without recomputing. */
  op?: 'compute' | 'clear';
  after?: string;
}

export const isBadgeJob = (j: any): j is BadgeJob => j?.kind === 'badges';

export async function queueBadges(job: Omit<BadgeJob, 'kind'>): Promise<void> {
  if (job.ids && !job.ids.length) return;
  // Badges are Jira issue properties: only the Jira install writes them (the Confluence install has its own copy of
  // the index, and writing them from both would only repeat the same work).
  if (currentProduct() === 'confluence') return;
  await new Queue({ key: QUEUE_KEY }).push({ body: { kind: 'badges', ...job } as any });
}

const BUDGET_MS = 780_000; // head room under the 900 s consumer limit

export async function runBadgeJob(job: BadgeJob): Promise<void> {
  const started = Date.now();
  const out = () => Date.now() - started > BUDGET_MS;
  if (job.ids) {
    for (let i = 0; i < job.ids.length; i++) {
      if (out()) return queueBadges({ ids: job.ids.slice(i) });
      await computeBadge(job.ids[i]).catch((e) => console.warn(`deja-vu: badge ${job.ids![i]} failed`, e));
    }
    return;
  }
  let after = job.after ?? '';
  for (;;) {
    if (out()) return queueBadges({ op: job.op, after });
    const page = job.op === 'clear' ? await badgeStore.flagged(after, 50) : await badgeStore.eligible(after, 50);
    if (!page.length) break;
    for (const id of page) {
      if (job.op === 'clear') {
        try { await syncProperty(keyOf(id), false); await badgeStore.setFlag(id, false); }
        catch (e) { console.warn(`deja-vu: could not hide glance on ${id}`, e); }
      } else await computeBadge(id).catch((e) => console.warn(`deja-vu: badge ${id} failed`, e));
      after = id;
    }
  }
  console.info(`deja-vu: badge ${job.op ?? 'compute'} pass finished`);
}

// ---------- read (every issue view) ----------

export interface BadgeView {
  text?: BadgeText;
  row?: BadgeRow;
  visible: (id: string) => boolean;
}

/**
 * The badge as this viewer may see it. Throws if the permission check cannot run as the viewer;
 * callers treat any error as silence.
 */
export async function readBadge(issueKey: string): Promise<BadgeView> {
  const none: BadgeView = { visible: () => false };
  const settings = await getSettings();
  if (settings.badgeEnabled === false || !inScope(settings, issueKey.split('-')[0])) return none;
  const row = await badgeStore.read(`jira:${issueKey}`);
  if (!row) return none;
  const live = (id: string) => row.status[id] !== undefined;

  let visible: (id: string) => boolean = () => true; // promise mode counts only the ticket the viewer has open
  if (row.data.mode === 'incident') {
    const counted = row.data.refs.filter((r) => (r.role === 'repeat' || (r.role === 'promise' && row.status[r.id] !== 'done')) && live(r.id));
    const keys = counted.map((r) => keyOf(r.id));
    const ok = keys.length ? await jira.visibleKeys(keys) : new Set<string>();
    visible = (id) => ok.has(keyOf(id));
  }
  const facts = badgeFacts(row.data, (id) => row.status[id], visible);
  return { text: facts ? badgeText(facts) : undefined, row, visible };
}

export interface BadgeDetail {
  key: string; // the issue the flyout is open on
  label?: string;
  tone?: BadgeText['tone'];
  mode?: 'incident' | 'promise';
  repeats: { key: string; title: string; url: string; date: string; resolution?: string }[];
  promises: { key: string; title: string; url: string; owner: string; open: string; late?: string; status?: string }[];
  sources: { key: string; title: string; url: string; date: string }[];
  promise?: { due?: string; owner: string; status?: string };
}

/** Flyout content: exactly the items the badge counted for this viewer, plus their details. */
export async function badgeDetail(issueKey: string): Promise<BadgeDetail> {
  const empty: BadgeDetail = { key: issueKey, repeats: [], promises: [], sources: [] };
  const v = await readBadge(issueKey);
  if (!v.row || !v.text) return empty;
  const { row } = v;
  const live = (id: string) => row.status[id] !== undefined;
  const now = Date.now();
  const ids = (role: string) => row.data.refs.filter((r) => r.role === role && live(r.id)).map((r) => r.id);

  if (row.data.mode === 'promise') {
    const sourceIds = ids('source');
    const ok = sourceIds.length ? await jira.visibleKeys(sourceIds.map(keyOf)) : new Set<string>();
    const docs = await index.load([row.data.issueId, ...sourceIds.filter((id) => ok.has(keyOf(id)))]);
    const self = docs.find((d) => d.doc.id === row.data.issueId)?.doc;
    return {
      ...empty, label: v.text.label, tone: v.text.tone, mode: 'promise',
      promise: { due: self?.dueDate, owner: self?.assignee?.name ?? 'Unassigned', status: self?.statusText },
      sources: docs.filter((d) => d.doc.id !== row.data.issueId).map(({ doc }) => ({ key: doc.key, title: doc.title, url: doc.url, date: doc.occurredAt.slice(0, 10) })),
    };
  }

  const repeatIds = ids('repeat').filter(v.visible);
  const promiseIds = ids('promise').filter((id) => row.status[id] !== 'done' && v.visible(id));
  const docs = new Map((await index.load([...repeatIds, ...promiseIds])).map((d) => [d.doc.id, d.doc]));
  return {
    ...empty, label: v.text.label, tone: v.text.tone, mode: 'incident',
    repeats: repeatIds.map((id) => docs.get(id)).filter((d) => !!d)
      .sort((a, b) => b!.occurredAt.localeCompare(a!.occurredAt))
      .map((d) => ({ key: d!.key, title: d!.title, url: d!.url, date: d!.occurredAt.slice(0, 10), resolution: d!.resolution })),
    promises: promiseIds.map((id) => docs.get(id)).filter((d) => !!d).map((d) => ({
      key: d!.key, title: d!.title, url: d!.url, owner: d!.assignee?.name ?? 'Unassigned', status: d!.statusText,
      open: humanSince(d!.occurredAt, now), late: lateBy(d!.dueDate, now),
    })),
  };
}
