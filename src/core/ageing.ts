// Promise ageing alerts (item 30): open action items that are old AND whose problem came back while they waited.
// Pure (the eval tests it); the service (src/services/ageing.ts) re-reads each ticket live, checks who can see what,
// posts and records.
//
// Corporate-safe defaults:
//   - mode "suggest" (default): the aged promises are listed on the admin page; nobody is mentioned.
//   - mode "notify": one comment on the action item itself, mentioning its assignee. Never unassigned items (no one
//     to ask), never items the assignee cannot open.
//   - only items open at least `minDays` AND with at least one incident of the same problem since they were opened:
//     age alone is normal backlog; age plus a repeat is the promise the team is paying for.
//   - one alert per item; again only when the problem has come back once more since the last alert.
//   - at most `maxPerRun` alerts per weekly run, worst first, so turning it on never floods anyone.
//   - mode "off": nothing is listed or posted.
// The comment carries only the age and a count of repeats the assignee can open: no incident titles or keys, since a
// comment is readable by everyone who can see the item.

import type { PromiseFact } from './insights';

export type AgeingMode = 'off' | 'suggest' | 'notify';

export const AGEING = {
  minDays: 90,
  maxPerRun: 10,
};

export interface AgedPromise {
  key: string; title: string; url: string;
  owner: string; ownerId?: string;
  ageDays: number;
  repeats: string[]; // incidents of its problem since it was opened, oldest first
}

const DAY = 86_400_000;

/** Open promises at least `minDays` old whose problem happened again since they were opened; worst first. */
export function agedPromises(promises: PromiseFact[], now: string, minDays = AGEING.minDays): AgedPromise[] {
  return promises
    .filter((p) => p.status !== 'done' && (p.repeatKeys?.length ?? 0) > 0)
    .map((p) => ({ key: p.key, title: p.title, url: p.url, owner: p.owner, ownerId: p.ownerId, ageDays: Math.floor((Date.parse(now) - Date.parse(p.createdAt)) / DAY), repeats: p.repeatKeys ?? [] }))
    .filter((p) => p.ageDays >= minDays)
    .sort((a, b) => b.repeats.length - a.repeats.length || b.ageDays - a.ageDays || a.key.localeCompare(b.key));
}

export interface AgeingPlan {
  alert: AgedPromise[];
  skipped: { key: string; why: string }[];
}

/** Which aged promises to alert this run. `alerted` = repeats count at each item's last alert. */
export function planAgeingAlerts(aged: AgedPromise[], mode: AgeingMode, alerted: Record<string, number>, max = AGEING.maxPerRun): AgeingPlan {
  if (mode !== 'notify') return { alert: [], skipped: aged.map((p) => ({ key: p.key, why: mode === 'off' ? 'alerts are off' : 'mode is suggest' })) };
  const plan: AgeingPlan = { alert: [], skipped: [] };
  for (const p of aged) {
    if (!p.ownerId) plan.skipped.push({ key: p.key, why: 'unassigned' });
    else if (alerted[p.key] !== undefined && p.repeats.length <= alerted[p.key]) plan.skipped.push({ key: p.key, why: 'already alerted; no new repeat since' });
    else if (plan.alert.length >= max) plan.skipped.push({ key: p.key, why: `limit of ${max} alerts per run` });
    else plan.alert.push(p);
  }
  return plan;
}

/** The comment's sentence for the assignee. `visibleRepeats` = repeats the assignee can open (at least 1). */
export function ageingText(p: AgedPromise, visibleRepeats: number): string {
  const times = visibleRepeats === 1 ? 'once' : `${visibleRepeats} times`;
  return ` this action item has been open for ${p.ageDays} days, and the problem it was meant to prevent has happened again ${times} since it was opened.`
    + ' If it is still planned, a date or a short update here helps the team; if it is no longer needed, closing it keeps the list honest.';
}
