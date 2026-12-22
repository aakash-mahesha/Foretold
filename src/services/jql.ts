// JQL functions (item 4), server side. The rules are in src/core/jql.ts.
//
// Jira calls a handler with { precomputationId, clause } and caches the returned fragment (a "precomputation").
// After the history changes (an incident, action item or review is re-indexed), refreshJqlFunctions recomputes the
// cached fragments over the precomputation API, at most every 10 minutes. That API's reference page could not be
// read when this was built, so the refresh follows Jira's published pattern and only logs when it fails; Jira also
// re-runs a function whose fragment has not been used for 7 days.

import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import { dejaVuKeys, fragment, keyArg, openPromiseKeys, repeatsOfKeys } from '../core/jql';
import type { Clause, FunctionResult } from '../core/jql';
import { adminPaused, PAUSED_MESSAGE } from '../store/pause';
import { computeFacts } from './insights';
import { related } from './related';
import { readAnalysis } from './triage';

type Fn = 'repeatsOf' | 'openPromises' | 'foretold';
const MODULE_OF: Record<string, Fn> = { 'deja-vu-repeats-of': 'repeatsOf', 'deja-vu-open-promises': 'openPromises', 'deja-vu-deja-vu': 'foretold' };
const REFRESHED = 'jql:refreshed-at';
const EVERY_MS = 10 * 60_000;

async function evaluate(fn: Fn, c: Clause): Promise<FunctionResult> {
  if (await adminPaused().catch(() => false)) return { error: PAUSED_MESSAGE };
  const a = keyArg(c, fn, fn !== 'openPromises');
  if ('error' in a) return a;
  if (fn === 'foretold') {
    const res = (await readAnalysis(a.key!))?.result ?? (await related({ issueKey: a.key! }, 'app'));
    return fragment(dejaVuKeys(res), c.operator);
  }
  const facts = await computeFacts({ decisions: false });
  return fragment(fn === 'repeatsOf' ? repeatsOfKeys(facts.incidents, a.key!) : openPromiseKeys(facts.promises, facts.incidents, a.key), c.operator);
}

const handlerFor = (fn: Fn) => async (event: any): Promise<FunctionResult> => {
  try { return await evaluate(fn, event?.clause ?? {}); }
  catch (e: any) { console.error(`deja-vu: JQL ${fn} failed`, e); return { error: `Foretold could not evaluate ${fn}(): ${String(e?.message ?? e)}` }; }
};

export const jqlRepeatsOf = handlerFor('repeatsOf');
export const jqlOpenPromises = handlerFor('openPromises');
export const jqlDejaVu = handlerFor('foretold');

/** Recompute the fragments Jira cached for Foretold's functions (after the history changed). Throttled; never throws. */
export async function refreshJqlFunctions(force = false): Promise<number> {
  try {
    const last = (await kvs.get<number>(REFRESHED)) ?? 0;
    if (!force && Date.now() - last < EVERY_MS) return 0;
    await kvs.set(REFRESHED, Date.now());
    const updates: { id: string; value?: string; error?: string }[] = [];
    for (let startAt = 0; startAt < 1000; startAt += 100) {
      const res = await api.asApp().requestJira(route`/rest/api/3/jql/function/computation?startAt=${startAt}&maxResults=100`, { headers: { Accept: 'application/json' } });
      if (!res.ok) { console.warn(`deja-vu: JQL precomputations not listed: ${res.status}`); break; }
      const page = await res.json();
      for (const p of page.values ?? []) {
        const fn = Object.entries(MODULE_OF).find(([m]) => String(p.functionKey ?? '').endsWith(m))?.[1];
        if (!fn) continue;
        const r = await evaluate(fn, { field: p.field, operator: p.operator, arguments: p.arguments ?? [] });
        updates.push('jql' in r ? { id: String(p.id), value: r.jql } : { id: String(p.id), error: r.error });
      }
      if (page.isLast !== false || !(page.values ?? []).length) break;
    }
    if (updates.length) {
      const res = await api.asApp().requestJira(route`/rest/api/3/jql/function/computation`, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ values: updates }) });
      if (!res.ok) console.warn(`deja-vu: JQL precomputations not updated: ${res.status} ${await res.text()}`);
      else console.info(`deja-vu: refreshed ${updates.length} JQL function result(s)`);
    }
    return updates.length;
  } catch (e) { console.warn('deja-vu: JQL refresh failed', e); return 0; }
}
