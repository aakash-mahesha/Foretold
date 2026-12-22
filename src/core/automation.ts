// Jira Automation action "Déjà Vu (Deja Vu): find related history" (item 22): the match result flattened into the plain
// values Automation can hand to later steps as smart values (only string, integer, number and boolean are allowed,
// so lists are comma-separated keys; and at most 10 outputs per action, forge lint enforces it). Pure, so the eval checks it on the snapshot.

import type { RelatedResult } from './match';

export interface HistoryOutputs {
  isRepeat: boolean; // an earlier occurrence of the same cause was found
  occurrence: number; // this is the Nth time (0 when no earlier occurrence)
  earlierKeys: string; // earlier occurrences, newest first, comma-separated
  lastKey: string; // the most recent earlier occurrence
  lastFix: string; // how that one was resolved, when recorded
  openPromises: number; // open postmortem promises made for this cause
  overduePromises: number;
  promiseKeys: string;
  readFirstUrl: string; // the postmortem or document to read first
  summary: string; // one plain sentence or two, for a comment or a Slack message
}

const MAX_KEYS = 10;
const list = (keys: string[]) => keys.slice(0, MAX_KEYS).join(', ') + (keys.length > MAX_KEYS ? ` and ${keys.length - MAX_KEYS} more` : '');

export function historyOutputs(r: RelatedResult): HistoryOutputs {
  const earlier = [...r.recurrence.items].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  const last = earlier[0];
  const promises = r.debt.filter((d) => d.promised !== false);
  const overdue = promises.filter((d) => (d.overdueDays ?? 0) > 0);
  const read = r.postmortems[0] ?? r.background[0];
  const parts: string[] = [];
  if (last) {
    parts.push(`Déjà Vu: this is occurrence ${r.recurrence.count} of the same problem (first seen ${r.recurrence.firstSeen?.slice(0, 10) ?? last.occurredAt.slice(0, 10)}; last time ${last.key}, ${last.occurredAt.slice(0, 10)}${last.resolution ? `, fixed by: ${last.resolution}` : ''}).`);
  } else {
    parts.push('Déjà Vu: no earlier occurrence of the same problem was found.');
  }
  if (promises.length) parts.push(`${promises.length} follow-up promise(s) from earlier occurrences still open${overdue.length ? `, ${overdue.length} overdue` : ''}: ${list(promises.map((d) => d.key))}.`);
  if (read) parts.push(`Read first: ${read.title} (${read.url}).`);
  return {
    isRepeat: !!last, occurrence: last ? r.recurrence.count : 0,
    earlierKeys: list(earlier.map((h) => h.key)), lastKey: last?.key ?? '', lastFix: last?.resolution ?? '',
    openPromises: promises.length, overduePromises: overdue.length, promiseKeys: list(promises.map((d) => d.key)),
    readFirstUrl: read?.url ?? '',
    summary: parts.join(' '),
  };
}

/** The manifest's declared outputs, in the order they are listed there (the eval checks the two agree). */
export const HISTORY_OUTPUT_NAMES: (keyof HistoryOutputs)[] = [
  'isRepeat', 'occurrence', 'earlierKeys', 'lastKey', 'lastFix', 'openPromises', 'overduePromises', 'promiseKeys', 'readFirstUrl', 'summary',
];
