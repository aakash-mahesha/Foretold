// Insights page and the weekly "this time last year" digest (item 29), server side.
// Facts are rebuilt weekly (scheduled trigger) or on request, stored in KVS, and aggregated per viewer from only
// the items that viewer can open. Building them reads the index and the badge table; no match runs.

import { kvs } from '@forge/kvs';
import { aggregate, problemsOf, visibleFacts } from '../core/insights';
import type { DecisionFact, IncidentFact, InsightFacts, Insights, PromiseFact } from '../core/insights';
import { jira } from '../ingest/clients';
import { SqlIndex, badgeStore } from '../store/sql';
import { listDecisions } from './decisions';
import { boardFor } from './cases';
import { listKnownIssues } from './known';

const KEY = 'insights:facts';
const WEEK = 7 * 86_400_000;
const index = new SqlIndex();

export async function buildFacts(): Promise<InsightFacts> {
  const [incDocs, actDocs, edges, decisions] = await Promise.all([
    index.idsOfKind('incident').then((ids) => index.load(ids)),
    index.idsOfKind('action').then((ids) => index.load(ids)),
    badgeStore.repeatEdges().catch(() => [] as [string, string][]),
    listDecisions().catch(() => []),
  ]);
  const problem = problemsOf(incDocs.map((s) => ({ key: s.doc.key, date: s.doc.occurredAt })), edges);
  const incidents: IncidentFact[] = incDocs.map(({ doc, f }) => ({
    key: doc.key, title: doc.title, url: doc.url, date: doc.occurredAt, resolvedAt: doc.resolvedAt, status: doc.status, services: doc.services,
    problem: problem.get(doc.key) ?? doc.key, repeat: false, errorLine: f.l?.[0],
  }));
  for (const i of incidents) i.repeat = incidents.some((o) => o.problem === i.problem && o.date < i.date);
  const byKey = new Map(incidents.map((i) => [i.key, i]));
  // A promise belongs to the problem of the incident it was made for (linked directly or through its review).
  const reviews = new Map((await index.load([...new Set(actDocs.flatMap((s) => s.doc.links.map((l) => l.target)))])).map((s) => [s.doc.id, s.doc]));
  const promises: PromiseFact[] = actDocs.map(({ doc }) => {
    const direct = doc.links.map((l) => l.target.replace(/^jira:/, '')).find((k) => byKey.has(k));
    const viaReview = doc.links.map((l) => reviews.get(l.target)).flatMap((r) => r?.links.filter((l) => l.rel === 'review').map((l) => l.target.replace(/^jira:/, '')) ?? []).find((k) => byKey.has(k));
    const p = (direct ?? viaReview) ? byKey.get((direct ?? viaReview)!)!.problem : undefined;
    const repeatedWhileOpen = !!p && doc.status !== 'done' && incidents.some((i) => i.problem === p && i.date > doc.occurredAt);
    return { key: doc.key, title: doc.title, url: doc.url, owner: doc.assignee?.name ?? 'Unassigned', createdAt: doc.occurredAt, dueDate: doc.dueDate, status: doc.status, problem: p, repeatedWhileOpen };
  });
  const decisionFacts: DecisionFact[] = decisions.map((d) => ({ pageId: d.page.id, title: d.page.title, url: d.page.url, verdict: d.verdict, headline: d.headline, incidents: d.incidents.map((i) => i.key), kind: d.page.kind }));
  const facts = { at: new Date().toISOString(), incidents, promises, decisions: decisionFacts };
  await kvs.set(KEY, facts);
  console.info(`deja-vu: insights rebuilt: ${incidents.length} incidents, ${promises.length} promises, ${decisionFacts.length} decisions`);
  return facts;
}

/** Weekly scheduled trigger: rebuild the facts (the digest is the "this time last year" part of them). */
export async function weeklyDigest(): Promise<void> {
  await buildFacts().catch((e) => console.error('deja-vu: weekly insights failed', e));
}

export async function insightsForViewer(refresh = false): Promise<Insights & { triage?: { settled: number; hoursSaved: number; waiting: number }; known: number }> {
  let facts = refresh ? undefined : await kvs.get<InsightFacts>(KEY);
  if (!facts || Date.now() - Date.parse(facts.at) > WEEK) facts = await buildFacts();
  const keys = [...facts.incidents.map((i) => i.key), ...facts.promises.map((p) => p.key)];
  const visible = new Set<string>();
  for (let i = 0; i < keys.length; i += 100) for (const k of await jira.visibleKeys(keys.slice(i, i + 100))) visible.add(k);
  const [board, known] = await Promise.all([boardFor().catch(() => undefined), listKnownIssues().catch(() => [])]);
  return {
    ...aggregate(visibleFacts(facts, visible)),
    triage: board ? { settled: board.settled, hoursSaved: board.hoursSaved, waiting: board.counts['awaiting-expert'] + board.counts.new } : undefined,
    known: known.filter((k) => visible.has(k.key)).length,
  };
}
