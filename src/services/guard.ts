// Workflow guardrails (item 6). An admin adds these to a workflow in the workflow editor:
//
//   validator      "Déjà Vu: repeat needs a follow-up". Resolving an incident that is a repeat needs a linked follow-up
//                  (an action item, a Problem, or a fix ticket); the message names the occurrence and what to link.
//   condition      "Déjà Vu (Deja Vu): promise still needed". Hides a transition (e.g. "Won't do") on an action item whose problem
//                  came back while it was open. A Jira expression reading the issue property `deja-vu-guard`, which the
//                  app keeps current, so it costs nothing when Jira evaluates it.
//   post function  "Déjà Vu (Deja Vu): follow-up note on resolve". When a repeat incident is resolved, comments the open promises
//                  and the drafted fix ticket, once per resolution.
//
// All three read stored data (the incident's analysis, the guard property): no match runs inside a transition.

import { kvs } from '@forge/kvs';
import type { Doc } from '../core/doc';
import { buildEvidence } from '../core/evidence';
import { sectionsToAdf } from '../core/problem';
import { templateDraft } from '../core/triage';
import { sourceIncidents } from '../core/badge';
import { jira } from '../ingest/clients';
import { mapIssue } from '../ingest/indexer';
import { SqlIndex, audit, badgeStore } from '../store/sql';
import { readAnalysis } from './triage';

export const GUARD_PROPERTY = 'deja-vu-guard';
const index = new SqlIndex();

// ---------- the property behind the condition ----------

/** Does the problem a promise was made for keep coming back while the promise is open? */
export async function promiseGuard(promise: Doc): Promise<{ repeating: boolean; repeats: string[] }> {
  if (promise.kind !== 'action' || promise.status === 'done') return { repeating: false, repeats: [] };
  const sources = await sourceIncidents(promise, index);
  const later = await badgeStore.repeatsOf(sources.map((s) => s.id));
  const docs = (await index.load([...new Set([...later.values()].flat())])).map((s) => s.doc);
  const repeats = docs.filter((d) => d.occurredAt > promise.occurredAt).map((d) => d.key).sort();
  return { repeating: repeats.length > 0, repeats };
}

/** Write or remove the guard property, only when it changes (the app's own write never re-triggers: ignoreSelf). */
export async function syncGuard(promiseKey: string): Promise<void> {
  const [stored] = await index.load([`jira:${promiseKey}`]);
  if (!stored || stored.doc.kind !== 'action') return;
  const g = await promiseGuard(stored.doc);
  const memo = `guard:${promiseKey}`;
  const before = await kvs.get<{ repeating: boolean; repeats: string[] }>(memo);
  if (before && before.repeating === g.repeating && before.repeats.join() === g.repeats.join()) return;
  // Only the flag: issue properties are readable by anyone who can view the issue, so no other issue keys go in it.
  if (g.repeating) await jira.setProperty(promiseKey, GUARD_PROPERTY, { repeating: true });
  else if (before?.repeating) await jira.deleteProperty(promiseKey, GUARD_PROPERTY);
  await kvs.set(memo, g);
  console.info(`deja-vu: guard ${promiseKey}: ${g.repeating ? `came back while open (${g.repeats.join(', ')})` : 'clear'}`);
}

// ---------- validator ----------

/** Links that count as a follow-up: an action item, a Problem, or any open non-incident work item. */
async function followUps(issueKey: string): Promise<string[]> {
  const issue = await jira.issue(issueKey, [], 'app');
  const keys: string[] = (issue.fields.issuelinks ?? []).map((l: any) => (l.inwardIssue ?? l.outwardIssue)?.key).filter(Boolean);
  if (!keys.length) return [];
  const docs = (await index.load(keys.map((k) => `jira:${k}`))).map((s) => s.doc);
  const known = new Set(docs.map((d) => d.key));
  const ok = docs.filter((d) => d.kind === 'action' || /problem/i.test(d.subkind ?? '') || (d.kind === 'work' && d.status !== 'done')).map((d) => d.key);
  // Links to issues not indexed yet (just created) count too: a follow-up created a minute ago is still a follow-up.
  return [...ok, ...keys.filter((k) => !known.has(k))];
}

export async function validateResolve(issueKey: string): Promise<{ result: boolean; errorMessage?: string }> {
  const a = await readAnalysis(issueKey);
  const n = a?.result.recurrence.count ?? 0;
  if (!a || a.result.query.kind !== 'incident' || n < 2) return { result: true };
  if ((await followUps(issueKey)).length) return { result: true };
  const open = a.result.debt.filter((d) => d.promised !== false).map((d) => d.key);
  return {
    result: false,
    errorMessage: `Déjà Vu: ${issueKey} is occurrence ${n} of the same failure. Link a follow-up before resolving it`
      + `${open.length ? ` (the open promises ${open.slice(0, 3).join(', ')} count)` : ' (an action item, a Problem, or a fix ticket)'}, so the cause gets fixed and not just this occurrence.`,
  };
}

// ---------- post function ----------

export async function noteOnResolve(issueKey: string): Promise<void> {
  const a = await readAnalysis(issueKey);
  if (!a || a.result.query.kind !== 'incident' || a.result.recurrence.count < 2) return;
  const memo = `resolve-note:${issueKey}`;
  const fresh = await mapIssue(issueKey);
  const stamp = fresh.doc.resolvedAt ?? fresh.doc.statusText ?? 'resolved';
  if ((await kvs.get<string>(memo)) === stamp) return; // already noted for this resolution
  const pack = buildEvidence(a.result);
  const draft = a.draft?.draft ?? { ...templateDraft(pack) };
  const sections = [
    { heading: `Resolved as occurrence ${pack.pattern?.occurrence ?? a.result.recurrence.count}`, lines: [`First seen ${pack.pattern?.firstSeen ?? '—'}; it came back after every earlier fix so far.`] },
    ...(pack.openPromises.length ? [{ heading: 'Promises still open for this problem', lines: pack.openPromises.map((p) => `${p.key} ${p.title}: ${p.owner}, open ${p.openDays} days`) }] : []),
    { heading: `Suggested follow-up (draft): ${draft.title}`, lines: [...draft.steps.slice(0, 5)] },
  ];
  await jira.comment(issueKey, sectionsToAdf(sections, await jira.baseUrl(), 'Déjà Vu, on resolve: this fixes the occurrence, not yet the cause.'), 'app');
  await kvs.set(memo, stamp);
  await audit('app', 'resolve-note', issueKey, { occurrence: pack.pattern?.occurrence });
}
