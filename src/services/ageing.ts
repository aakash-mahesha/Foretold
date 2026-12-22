// Promise ageing alerts (item 30), run by the weekly digest after the insights facts are rebuilt (or by the admin's
// "Check now"). The rules are in src/core/ageing.ts. Here: read the facts, re-read each chosen item live (the index can
// be days old), keep only assignees who can open the item and at least one of the repeats, post one short comment as
// the app on the item itself, and record it (once per item and repeat count, the audit log, a summary for the admin).
// It only reads action items and comments on them: it never edits, moves or closes anything.

import { kvs } from '@forge/kvs';
import { AGEING, agedPromises, ageingText, planAgeingAlerts } from '../core/ageing';
import type { AgedPromise, AgeingMode } from '../core/ageing';
import type { InsightFacts } from '../core/insights';
import { jira } from '../ingest/clients';
import { audit } from '../store/sql';
import { getSettings } from '../store/settings';

const ALERTED = 'promise-ageing:alerted'; // { [itemKey]: repeats count at the last alert }
const LAST = 'promise-ageing:last';

export interface AgeingRun {
  at: string;
  mode: AgeingMode;
  minDays: number;
  aged: AgedPromise[]; // worst first, at most 25
  alerted: string[];
  skipped: { key: string; why: string }[];
}

export async function checkPromiseAgeing(facts: InsightFacts): Promise<AgeingRun> {
  const settings = await getSettings();
  const mode: AgeingMode = settings.promiseAlerts ?? 'suggest';
  const minDays = settings.promiseAlertDays ?? AGEING.minDays;
  const now = new Date().toISOString();
  const aged = mode === 'off' ? [] : agedPromises(facts.promises, now, minDays);
  const alertedBefore = (await kvs.get<Record<string, number>>(ALERTED)) ?? {};
  const plan = planAgeingAlerts(aged, mode, alertedBefore);
  const run: AgeingRun = { at: now, mode, minDays, aged: aged.slice(0, 25), alerted: [], skipped: [...plan.skipped] };

  for (const p of plan.alert) {
    const why = await alertOne(p).catch((e) => { console.warn(`deja-vu: ageing alert on ${p.key} failed`, e); return 'failed'; });
    if (why) { run.skipped.push({ key: p.key, why }); continue; }
    run.alerted.push(p.key);
    alertedBefore[p.key] = p.repeats.length;
    await kvs.set(ALERTED, alertedBefore); // after each one, so a crash mid-run never alerts the same item twice
  }

  await kvs.set(LAST, run);
  console.info(`deja-vu: promise ageing (${mode}): ${aged.length} aged, ${run.alerted.length} alerted`);
  return run;
}

/** Posts one alert; returns why it was not posted, or undefined when it was. */
async function alertOne(p: AgedPromise): Promise<string | undefined> {
  const live = await jira.issue(p.key, [], 'app');
  const f = live.fields ?? {};
  if (f.status?.statusCategory?.key === 'done') return 'done since the last index';
  const owner = f.assignee ? { accountId: f.assignee.accountId as string, name: f.assignee.displayName as string } : undefined;
  if (!owner?.accountId) return 'unassigned';
  if (!(await jira.userCanView(owner.accountId, p.key).catch(() => false))) return 'assignee cannot open it';
  let visibleRepeats = 0;
  for (const k of p.repeats) if (await jira.userCanView(owner.accountId, k).catch(() => false)) visibleRepeats++;
  if (!visibleRepeats) return 'assignee cannot open any of the repeats';

  await jira.comment(p.key, { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [
      { type: 'mention', attrs: { id: owner.accountId, text: `@${owner.name}` } },
      { type: 'text', text: ageingText(p, visibleRepeats) },
    ] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Posted automatically by Foretold (admin setting promiseAlerts). The Foretold panel on this item shows the history.', marks: [{ type: 'em' }] }] },
  ] }, 'app');
  await audit('app', 'promise-ageing-alert', p.key, { to: owner.accountId, ageDays: p.ageDays, repeats: p.repeats.length, visibleRepeats }).catch((e) => console.warn('deja-vu: audit failed', e));
  return undefined;
}

/** The last run's summary for the admin page (aged items filtered to what this viewer can open). */
export async function lastAgeingRun(): Promise<AgeingRun | undefined> {
  const run = await kvs.get<AgeingRun>(LAST);
  if (!run) return undefined;
  const keys = [...new Set([...run.aged.flatMap((p) => [p.key, ...p.repeats]), ...run.skipped.map((s) => s.key)])];
  const visible = new Set<string>();
  for (let i = 0; i < keys.length; i += 100) for (const k of await jira.visibleKeys(keys.slice(i, i + 100)).catch(() => new Set<string>())) visible.add(k);
  return {
    ...run,
    // A repeat the viewer cannot open is left out (its key would say an incident exists).
    aged: run.aged.filter((p) => visible.has(p.key)).map((p) => ({ ...p, repeats: p.repeats.filter((k) => visible.has(k)) })),
    skipped: run.skipped.filter((s) => visible.has(s.key)),
    alerted: run.alerted.filter((k) => visible.has(k)),
  };
}
