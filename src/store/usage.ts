// Usage counters for the admin page's cost panel (cost guardrails). Forge does not tell an app what it is billed, so
// the app counts what it does itself: SQL statements (reads and writes), background runs, queue jobs, analyses
// started by a view, and runs skipped while paused.
//
// Counted in memory during one function run and added to one KVS record per UTC day when the run ends
// (flushUsage, called by the entry-point wrappers in src/index.ts). A run that wrote or did background work saves at
// once; a run that only read (the issue badge reads SQL on every issue view) saves only once 50 reads have built up
// in the function instance, so counting never adds a KVS write to every view. Reads still pending when an instance
// ends, and two runs saving at the same moment (KVS has no atomic increment), are lost: these are estimates.

import { kvs, WhereConditions } from '@forge/kvs';

export interface Usage {
  day: string; // YYYY-MM-DD, or YYYY-MM for a month's total
  sqlReads: number;
  sqlWrites: number;
  events: number; // issue and page events handled
  jobs: number; // queue jobs and scheduled runs
  viewAnalyses: number; // analyses a page or panel view started (first view, nobody analysed it yet)
  skipped: number; // background runs skipped while paused
}

type Counter = Exclude<keyof Usage, 'day'>;
const zero = (day: string): Usage => ({ day, sqlReads: 0, sqlWrites: 0, events: 0, jobs: 0, viewAnalyses: 0, skipped: 0 });
const KEY = (day: string) => `usage:${day}`;
export const today = (d = new Date()) => d.toISOString().slice(0, 10);

let pending = zero('');
const READS_PER_SAVE = 50;

/** Count one SQL statement (by its first word). */
export function countSql(statement: string): void {
  if (/^\s*(select|show|explain)\b/i.test(statement)) pending.sqlReads++; else pending.sqlWrites++;
}

export function countWork(kind: 'events' | 'jobs' | 'viewAnalyses' | 'skipped'): void {
  pending[kind]++;
}

/** SQL writes counted in this run and not yet flushed (the budget check adds them). */
export const pendingWrites = () => pending.sqlWrites;

/** Add this run's counts to today's record. */
export async function flushUsage(): Promise<void> {
  const fields = Object.keys(pending).filter((k) => k !== 'day') as Counter[];
  const onlyReads = fields.every((k) => k === 'sqlReads' || pending[k] === 0);
  if (onlyReads && pending.sqlReads < READS_PER_SAVE) return;
  const counts = pending;
  pending = zero('');
  const day = today();
  const cur = (await kvs.get<Usage>(KEY(day))) ?? zero(day);
  for (const k of fields) cur[k] += counts[k];
  await kvs.set(KEY(day), cur);
}

export async function usageOn(day = today()): Promise<Usage> {
  return (await kvs.get<Usage>(KEY(day))) ?? zero(day);
}

/** The month's total (sum of its days) and its days, newest first. */
export async function usageInMonth(month = today().slice(0, 7)): Promise<{ total: Usage; days: Usage[] }> {
  const days: Usage[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(KEY(month))).limit(50);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany<Usage>();
    for (const r of page.results) days.push(r.value);
    cursor = page.nextCursor;
  } while (cursor);
  const total = zero(month);
  for (const d of days) for (const k of Object.keys(total).filter((x) => x !== 'day') as Counter[]) total[k] += d[k] ?? 0;
  return { total, days: days.sort((a, b) => b.day.localeCompare(a.day)) };
}
