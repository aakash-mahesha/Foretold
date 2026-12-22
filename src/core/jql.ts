// JQL functions (item 4): `issue in repeatsOf("OPS-23")`, `issue in openPromises()` / `openPromises("OPS-23")`,
// `issue in foretold("OPS-23")`. Jira calls the app with the clause and puts the JQL fragment it returns in its place,
// then applies the searcher's own permissions to the result (so returning every matching key leaks nothing).
// Jira caches the fragment per function and arguments (a "precomputation", kept up to 7 days unused); the app
// refreshes them when the history changes (src/services/jql.ts).
//
// Pure: the eval checks the key sets against the planted clusters and promises.

import type { IncidentFact, PromiseFact } from './insights';
import type { RelatedResult } from './match';

export const MAX_KEYS = 1000; // Jira's limit on right-hand side values in a returned fragment
export const ISSUE_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;

export interface Clause { field?: string; operator?: string; arguments?: string[]; functionName?: string }
export type FunctionResult = { jql: string } | { error: string };

/** The issue key argument, upper-cased, or an error a person can act on. */
export function keyArg(c: Clause, fn: string, required: boolean): { key?: string } | { error: string } {
  const raw = (c.arguments?.[0] ?? '').trim().toUpperCase();
  if (!raw) return required ? { error: `${fn}() needs an issue key, for example ${fn}("OPS-23").` } : {};
  if (!ISSUE_KEY.test(raw)) return { error: `${fn}(): "${c.arguments?.[0]}" is not an issue key (like OPS-23).` };
  return { key: raw };
}

/** The fragment for a set of keys, for "in" or "not in" (an empty set matches nothing, or everything for "not in"). */
export function fragment(keys: string[], operator = 'in'): FunctionResult {
  const not = /^not in$/i.test(operator.trim());
  if (!not && !/^in$/i.test(operator.trim())) return { error: `Use "in" or "not in" with Foretold functions (got "${operator}").` };
  const list = [...new Set(keys.filter((k) => ISSUE_KEY.test(k)))].sort().slice(0, MAX_KEYS);
  if (!list.length) return { jql: not ? 'issuekey IS NOT EMPTY' : 'issuekey IS EMPTY' };
  return { jql: `issuekey ${not ? 'not in' : 'in'} (${list.join(', ')})` };
}

/** Every occurrence of the same recurring problem as `key` (itself included; empty when it is not an incident). */
export function repeatsOfKeys(incidents: IncidentFact[], key: string): string[] {
  const me = incidents.find((i) => i.key === key);
  return me ? incidents.filter((i) => i.problem === me.problem).map((i) => i.key) : [];
}

/** Open promised fixes: all of them, or those made for the problem of `key` (an incident). */
export function openPromiseKeys(promises: PromiseFact[], incidents: IncidentFact[], key?: string): string[] {
  const open = promises.filter((p) => p.status !== 'done');
  if (!key) return open.map((p) => p.key);
  const problem = incidents.find((i) => i.key === key)?.problem;
  return problem ? open.filter((p) => p.problem === problem).map((p) => p.key) : [];
}

/** What the panel shows for an issue, as issues: earlier occurrences, promises, reviews and related Jira items. */
export function dejaVuKeys(res: RelatedResult): string[] {
  return [...res.recurrence.items, ...res.debt, ...res.postmortems, ...res.related, ...res.background]
    .filter((h) => h.id.startsWith('jira:')).map((h) => h.key);
}
