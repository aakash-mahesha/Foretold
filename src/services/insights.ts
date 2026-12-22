// Insights page and the weekly "this time last year" digest (item 29), server side.
// Facts are rebuilt weekly (scheduled trigger) or on request, stored in KVS, and aggregated per viewer from only
// the items that viewer can open. Building them reads the index and the badge table; no match runs.

import { kvs } from '@forge/kvs';
import type { Doc } from '../core/doc';
import { aggregate, problemsOf, promiseFactsOf, visibleFacts } from '../core/insights';
import type { DecisionFact, IncidentFact, InsightFacts, Insights, PromiseFact } from '../core/insights';
import { confluence, jira } from '../ingest/clients';
import { SqlIndex, badgeStore } from '../store/sql';
import { listDecisions } from './decisions';
import { boardFor } from './cases';
import { listKnownIssues } from './known';
import { checkPromiseAgeing } from './ageing';
import { currentProduct } from '../store/product';

const KEY = 'insights:facts';
// Bumped when the stored facts gain a field the views need (2: promises carry doneAt), so older facts are rebuilt.
const FACTS_VERSION = 2;
const WEEK = 7 * 86_400_000;
const index = new SqlIndex();

/** Compute the facts (incidents with their problem, promises, decisions) without storing them (the queue page uses this). */
export async function computeFacts(opts: { decisions?: boolean } = {}): Promise<InsightFacts & { docs: Doc[] }> {
  const [incDocs, actDocs, edges, decisions] = await Promise.all([
    index.idsOfKind('incident').then((ids) => index.load(ids)),
    index.idsOfKind('action').then((ids) => index.load(ids)),
    badgeStore.repeatEdges().catch(() => [] as [string, string][]),
    opts.decisions === false ? Promise.resolve([]) : listDecisions().catch(() => []),
  ]);
  const problem = problemsOf(incDocs.map((s) => ({ key: s.doc.key, date: s.doc.occurredAt })), edges);
  const incidents: IncidentFact[] = incDocs.map(({ doc, f }) => ({
    key: doc.key, title: doc.title, url: doc.url, date: doc.occurredAt, resolvedAt: doc.resolvedAt, status: doc.status, services: doc.services,
    problem: problem.get(doc.key) ?? doc.key, repeat: false, errorLine: f.l?.[0],
  }));
  for (const i of incidents) i.repeat = incidents.some((o) => o.problem === i.problem && o.date < i.date);
  // A promise belongs to the problem of the incident it was made for (linked directly or through its review).
  const linked = new Map((await index.load([...new Set(actDocs.flatMap((s) => s.doc.links.map((l) => l.target)))])).map((s) => [s.doc.id, s.doc]));
  const promises: PromiseFact[] = promiseFactsOf(actDocs.map((s) => s.doc), linked, incidents);
  const decisionFacts: DecisionFact[] = decisions.map((d) => ({ pageId: d.page.id, title: d.page.title, url: d.page.url, verdict: d.verdict, headline: d.headline, incidents: d.incidents.map((i) => i.key), kind: d.page.kind }));
  return { at: new Date().toISOString(), incidents, promises, decisions: decisionFacts, docs: incDocs.map((s) => s.doc) };
}

export async function buildFacts(): Promise<InsightFacts> {
  const { docs: _docs, ...facts } = await computeFacts();
  await kvs.set(KEY, { ...facts, v: FACTS_VERSION });
  const { incidents, promises, decisions: decisionFacts } = facts;
  console.info(`deja-vu: insights rebuilt: ${incidents.length} incidents, ${promises.length} promises, ${decisionFacts.length} decisions`);
  return facts;
}

/** Weekly scheduled trigger: rebuild the facts (the digest is the "this time last year" part of them), then check
 * promise ageing (item 30) on the fresh facts. */
export async function weeklyDigest(): Promise<void> {
  const facts = await buildFacts().catch((e) => { console.error('deja-vu: weekly insights failed', e); return undefined; });
  // Promise ageing can comment on Jira items: only the Jira install runs it, so nobody is mentioned twice.
  if (facts && currentProduct() !== 'confluence') await checkPromiseAgeing(facts).catch((e) => console.error('deja-vu: promise ageing failed', e));
}

/** The facts aggregated over only what the viewer can open. */
async function visibleInsights(refresh: boolean): Promise<{ insights: Insights; visible: Set<string> }> {
  let facts = refresh ? undefined : await kvs.get<InsightFacts & { v?: number }>(KEY);
  if (!facts || facts.v !== FACTS_VERSION || Date.now() - Date.parse(facts.at) > WEEK) facts = await buildFacts();
  const keys = [...facts.incidents.map((i) => i.key), ...facts.promises.map((p) => p.key)];
  const [visible, pages] = await Promise.all([jira.visibleKeysAll(keys), confluence.visiblePages(facts.decisions.filter((d) => d.verdict !== 'quiet').map((d) => d.pageId))]);
  return { insights: aggregate(visibleFacts(facts, visible, pages)), visible };
}

export async function insightsForViewer(refresh = false): Promise<Insights & { triage?: { settled: number; hoursSaved: number; waiting: number }; known: number }> {
  const [{ insights, visible }, board, known] = await Promise.all([visibleInsights(refresh), boardFor().catch(() => undefined), listKnownIssues().catch(() => [])]);
  return {
    ...insights,
    triage: board ? { settled: board.settled, hoursSaved: board.hoursSaved, waiting: board.counts['awaiting-expert'] + board.counts.new } : undefined,
    known: known.filter((k) => visible.has(k.key)).length,
  };
}

/** The dashboard gadget: the trend lines and the headline numbers, for the viewer. */
export async function trendForViewer(): Promise<Pick<Insights, 'at' | 'kpi' | 'trend'>> {
  const { insights } = await visibleInsights(false);
  return { at: insights.at, kpi: insights.kpi, trend: insights.trend };
}
