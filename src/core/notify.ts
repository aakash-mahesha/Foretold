// Expert notification: whether a new issue's triage case should ping anyone, and whom. Pure (the eval tests it);
// the service (src/services/notify.ts) supplies the facts, checks who can view what, posts and records.
//
// Corporate-safe defaults:
//   - mode "suggest" (default): experts are shown in the panel and on the triage board; nobody is pinged.
//   - mode "notify": pings only on a NEW issue that repeats a known problem (a same-cause occurrence was found),
//     at Highest/High priority, in the listed projects (empty list = every project in scope).
//   - the top expert, plus the second when their score is close; never the reporter or the assignee (they know);
//     only experts with an account id (a mention needs one).
//   - one ping per issue, ever; at most DAILY_CAP pings per person per day.
// The comment itself never carries the brief or the evidence (a comment is readable by everyone who can see the
// issue, while the evidence may come from places they cannot); see notifyText.

import type { Expert } from './triage';

export type NotifyMode = 'suggest' | 'notify';

export const NOTIFY = {
  priorities: ['highest', 'high'],
  closeScore: 0.8, // a second expert is pinged when their score is at least this (the top is 1)
  maxPerIssue: 2,
  dailyCap: 3, // pings per person per UTC day
};

export interface NotifyFacts {
  mode: NotifyMode;
  projects: string[]; // empty = all
  created: boolean; // the event is the issue's creation
  project: string;
  kind: string; // doc kind: only incidents are pinged
  priority?: string;
  repeats: number; // same-cause earlier occurrences found
  experts: Expert[];
  reporterId?: string;
  assigneeId?: string;
  alreadyNotified: boolean;
  sentToday: Record<string, number>; // accountId -> pings today
}

export type NotifyPlan = { ping: Expert[]; skipped?: undefined } | { ping: []; skipped: string };

export function planNotification(f: NotifyFacts): NotifyPlan {
  const skip = (why: string): NotifyPlan => ({ ping: [], skipped: why });
  if (f.mode !== 'notify') return skip('mode is suggest');
  if (!f.created) return skip('not a new issue');
  if (f.alreadyNotified) return skip('already notified');
  if (f.projects.length && !f.projects.map((p) => p.toUpperCase()).includes(f.project.toUpperCase())) return skip(`project ${f.project} not listed`);
  if (f.kind !== 'incident') return skip('not an incident');
  if (!NOTIFY.priorities.includes((f.priority ?? '').toLowerCase())) return skip(`priority ${f.priority ?? 'none'}`);
  if (f.repeats < 1) return skip('no same-cause repeat');
  const knows = (e: Expert) => !!e.accountId && e.accountId !== f.reporterId && e.accountId !== f.assigneeId;
  const candidates = f.experts.filter(knows);
  if (!candidates.length) return skip('no expert to ask besides the people already on it');
  const top = candidates[0];
  const picked = [top, ...candidates.slice(1).filter((e) => e.score >= NOTIFY.closeScore * top.score)].slice(0, NOTIFY.maxPerIssue);
  const ping = picked.filter((e) => (f.sentToday[e.accountId!] ?? 0) < NOTIFY.dailyCap);
  if (!ping.length) return skip('daily limit reached for the experts');
  return { ping };
}

const ISSUE_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;

/**
 * The one line of the comment for one expert: their strongest reason, with issue keys kept only if that person can
 * open them (`canSee`); otherwise the reason is said without the key.
 */
export function notifyReason(e: Expert, canSee: (key: string) => boolean): string {
  const reason = e.reasons[0] ?? 'worked on this problem before';
  const keys = reason.match(ISSUE_KEY) ?? [];
  if (keys.every(canSee)) return reason;
  return reason.replace(ISSUE_KEY, 'an earlier issue');
}
