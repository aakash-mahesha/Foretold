// The kill switch (cost guardrails). Two ways Déjà Vu stops spending:
//
//   admin pause   a Jira admin clicks "Pause Déjà Vu" on the admin page. Stops all background work (issue and page
//                 events, queue jobs, the weekly digest), every AI call, every analysis a view would start, the
//                 create-screen check and the "Re-check" / "Index everything" buttons. Panels and banners keep
//                 showing what is already stored. Stays until an admin clicks "Resume".
//   SQL budget    when today's SQL writes reach "sqlDailyWriteBudget" (settings; default 50,000; 0 = no limit),
//                 background work stops by itself until midnight UTC (a runaway crawl or event loop). Views keep
//                 working, so people still see their panels.
//
// Kept in its own KVS record, not in the settings JSON, so saving settings never resumes the app by accident.

import { kvs } from '@forge/kvs';
import { getSettings } from './settings';
import { pendingWrites, today, usageOn } from './usage';

export const DEFAULT_SQL_WRITE_BUDGET = 50_000;
const KEY = 'pause';

export interface PauseState {
  paused: boolean;
  /** admin: an admin paused it; budget: today's SQL writes reached the budget (background work only). */
  reason?: 'admin' | 'budget';
  since?: string;
  by?: string; // account id of the admin
  until?: string; // budget pause: the next midnight UTC
  writesToday: number;
  budget: number; // 0 = no limit
}

let memo: { at: number; state: PauseState } | undefined; // one KVS read per run, at most every 15 s

export async function pauseState(fresh = false): Promise<PauseState> {
  if (!fresh && memo && Date.now() - memo.at < 15_000) return memo.state;
  const [manual, settings, usage] = await Promise.all([kvs.get<{ since: string; by: string }>(KEY), getSettings(), usageOn()]);
  const budget = settings.sqlDailyWriteBudget ?? DEFAULT_SQL_WRITE_BUDGET;
  const writesToday = usage.sqlWrites + pendingWrites();
  let state: PauseState;
  if (manual) state = { paused: true, reason: 'admin', since: manual.since, by: manual.by, writesToday, budget };
  else if (budget > 0 && writesToday >= budget) state = { paused: true, reason: 'budget', since: today(), until: `${new Date(Date.parse(today()) + 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`, writesToday, budget };
  else state = { paused: false, writesToday, budget };
  memo = { at: Date.now(), state };
  return state;
}

/** Background work (events, queue jobs, scheduled runs) stops on either pause. */
export async function backgroundPaused(): Promise<boolean> {
  return (await pauseState()).paused;
}

/** Work a person's view or click would start (first-view analyses, AI, Re-check, create-screen check): admin pause only. */
export async function adminPaused(): Promise<boolean> {
  const s = await pauseState();
  return s.paused && s.reason === 'admin';
}

export const PAUSED_MESSAGE = 'Déjà Vu is paused by a Jira admin: nothing new is analysed until it is resumed on the admin page.';

export async function setPaused(paused: boolean, accountId: string): Promise<PauseState> {
  if (paused) await kvs.set(KEY, { since: new Date().toISOString(), by: accountId });
  else await kvs.delete(KEY);
  return pauseState(true);
}
