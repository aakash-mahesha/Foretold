// Queue clustering by known cause (item 11), server side. The grouping rules are in src/core/queue.ts.
//
// Computed when the queue page loads, from the index and the stored repeat links (no match, no AI, nothing stored);
// only items the viewer can open are shown. The two buttons are a person's decision, done as that person and audited:
// link the open tickets of a group to its existing Problem, or create the Problem (the Problem card's rules: from the
// configured number of occurrences).

import { queueClusters, queueForViewer } from '../core/queue';
import type { QueueCluster, QueueRef, QueueView } from '../core/queue';
import { jira } from '../ingest/clients';
import { SqlIndex, audit } from '../store/sql';
import { computeFacts } from './insights';
import { createProblem } from './problems';

const index = new SqlIndex();
const PROJECT = /^[A-Z][A-Z0-9_]+$/;

async function viewOf(project: string): Promise<QueueView> {
  if (!PROJECT.test(project)) throw new Error('No project in context.');
  const facts = await computeFacts({ decisions: false });
  const causeLinks = new Map<string, string[]>();
  for (const d of facts.docs) {
    const keys = d.links.filter((l) => l.rel === 'cause' && l.target.startsWith('jira:')).map((l) => l.target.slice(5));
    if (keys.length) causeLinks.set(d.key, keys);
  }
  const targets = [...new Set([...causeLinks.values()].flat())].map((k) => `jira:${k}`);
  const records = new Map<string, QueueRef & { done: boolean }>();
  for (const s of await index.load(targets)) {
    if (s.doc.subkind === 'problem') records.set(s.doc.key, { key: s.doc.key, title: s.doc.title, url: s.doc.url, status: s.doc.statusText, done: s.doc.status === 'done' });
  }
  return queueClusters(project, facts.incidents, facts.promises, causeLinks, records);
}

/** The queue page for one viewer. */
export async function queueViewForViewer(project: string): Promise<QueueView & { hidden: number }> {
  const v = await viewOf(project);
  const keys = [...new Set([...v.clusters.flatMap((c) => [c.problem, ...c.open.map((x) => x.key), ...c.past.map((x) => x.key), ...c.promises.map((x) => x.key), ...(c.problemRecord ? [c.problemRecord.key] : [])]), ...v.alone.map((x) => x.key)])];
  const visible = await jira.visibleKeys(keys);
  return queueForViewer(v, (k) => visible.has(k));
}

async function clusterFor(project: string, problem: string): Promise<QueueCluster> {
  const c = (await queueViewForViewer(project)).clusters.find((x) => x.problem === problem);
  if (!c) throw new Error('That group is no longer in the queue (its tickets may have been closed). Reload the page.');
  return c;
}

/** Link the group's open tickets that are not linked yet to its Problem, as the person who clicked. */
export async function linkGroupToProblem(project: string, problem: string, accountId: string): Promise<{ key: string; linked: string[] }> {
  const c = await clusterFor(project, problem);
  if (!c.problemRecord) throw new Error('This group has no Problem yet: create one first.');
  const linkType = (await jira.linkTypeName(/problem/i)) ?? 'Relates';
  const linked: string[] = [];
  for (const k of c.unlinked) {
    try { await jira.linkTyped(linkType, c.problemRecord.key, k, 'user'); linked.push(k); }
    catch (e) { console.warn(`deja-vu: could not link ${k} to ${c.problemRecord.key}`, e); }
  }
  await audit(accountId, 'queue-link-problem', c.problemRecord.key, { project, problem, linked });
  return { key: c.problemRecord.key, linked };
}

/** Create the group's Problem (from its newest open ticket, by the Problem card's rules), as the person who clicked. */
export async function createGroupProblem(project: string, problem: string, accountId: string): Promise<{ key: string; url: string; linked: string[] }> {
  const c = await clusterFor(project, problem);
  if (c.problemRecord) throw new Error(`${c.problemRecord.key} already covers this group.`);
  return createProblem(c.open[0].key, accountId);
}
