// Portal deflection (item 8): "known issues right now" on the JSM portal's request form, so customers who hit a
// problem the team already knows about see it (and its workaround) instead of raising another request.
//
// Privacy: customers see nothing unless an agent publishes it. An agent publishes an incident with one click in the
// issue panel (it adds the label `known-issue`); removing the label, or resolving the incident, unpublishes it.
// What is shown: the incident's title, its workaround section, and how many matching reports came in since.
// The record is kept in KVS by the issue trigger, so the portal only reads it.

import { kvs, WhereConditions } from '@forge/kvs';
import type { Doc } from '../core/doc';
import type { RelatedResult } from '../core/match';
import { jira } from '../ingest/clients';
import { audit } from '../store/sql';

export const KNOWN_LABEL = 'known-issue';
const PREFIX = 'known-issue:';
const KEY = (issueKey: string) => `${PREFIX}${issueKey}`;
const DAY = 86_400_000;

export interface KnownIssue {
  key: string;
  project: string;
  title: string;
  workaround?: string;
  services: string[];
  since: string; // when it was published
  reports: number; // this incident plus matching incidents/requests raised since it was published
  reportKeys: string[];
}

/** Called for every indexed incident: publish, refresh or unpublish its known-issue record. */
export async function syncKnownIssue(doc: Doc): Promise<void> {
  if (doc.source !== 'jira') return;
  const live = doc.kind === 'incident' && doc.labels.includes(KNOWN_LABEL) && doc.status !== 'done';
  const cur = await kvs.get<KnownIssue>(KEY(doc.key));
  if (!live) { if (cur) { await kvs.delete(KEY(doc.key)); console.info(`deja-vu: known issue ${doc.key} unpublished`); } return; }
  const next: KnownIssue = {
    key: doc.key, project: doc.container, title: doc.title, workaround: doc.resolution, services: doc.services,
    since: cur?.since ?? new Date().toISOString(), reports: cur?.reports ?? 1, reportKeys: cur?.reportKeys ?? [doc.key],
  };
  if (JSON.stringify(next) !== JSON.stringify(cur)) { await kvs.set(KEY(doc.key), next); console.info(`deja-vu: known issue ${doc.key} published`); }
}

/** A new incident or request that repeats a published known issue counts as another report of it. */
export async function countReport(res: RelatedResult): Promise<void> {
  for (const h of res.recurrence.items) {
    const k = await kvs.get<KnownIssue>(KEY(h.key));
    if (!k || k.reportKeys.includes(res.query.key) || Date.parse(res.query.occurredAt) < Date.parse(k.since) - DAY) continue;
    await kvs.set(KEY(h.key), { ...k, reports: k.reports + 1, reportKeys: [...k.reportKeys, res.query.key].slice(-50) });
    console.info(`deja-vu: ${res.query.key} counted as a report of known issue ${h.key}`);
  }
}

export async function listKnownIssues(project?: string): Promise<KnownIssue[]> {
  const out: KnownIssue[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(PREFIX)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany<KnownIssue>();
    out.push(...page.results.map((r) => r.value));
    cursor = page.nextCursor;
  } while (cursor && out.length < 200);
  return out.filter((k) => !project || k.project === project).sort((a, b) => b.reports - a.reports || b.since.localeCompare(a.since));
}

export async function isPublished(issueKey: string): Promise<boolean> {
  return !!(await kvs.get(KEY(issueKey)));
}

/** Panel button: publish or unpublish as the agent (adds or removes the label; the trigger does the rest). */
export async function setPublished(issueKey: string, on: boolean, accountId: string): Promise<void> {
  await jira.editLabels(issueKey, on ? [KNOWN_LABEL] : [], on ? [] : [KNOWN_LABEL], 'user');
  await audit(accountId, on ? 'publish-known-issue' : 'unpublish-known-issue', issueKey, {});
}

/** Public projection for the portal: only what an agent chose to publish. */
// The internal issue key is left out: customers cannot open it, and it says nothing to them.
export function forPortal(k: KnownIssue): { title: string; workaround?: string; reports: number; since: string } {
  return { title: k.title, workaround: k.workaround, reports: k.reports, since: k.since };
}
