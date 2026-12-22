// JSM problem management (item 9) and the post-incident review pre-fill (item 12), server side.
//
// Problem proposal: read from the incident's stored analysis (no match on a view). Creating the Problem is a
// person's decision: the panel button or a confirmed Rovo action, done as that person, and audited.
// Review pre-fill: when a post-incident review is created, Foretold comments the history of the incident it reviews,
// once (as the app, so the comment is clearly Foretold's), if the admin has not turned it off.

import { kvs } from '@forge/kvs';
import { buildEvidence } from '../core/evidence';
import type { EvidencePack } from '../core/evidence';
import type { Doc } from '../core/doc';
import { DEFAULT_PROBLEM_THRESHOLD, proposeProblem, reviewSections, sectionsToAdf } from '../core/problem';
import type { ProblemProposal } from '../core/problem';
import type { RelatedResult } from '../core/match';
import { jira } from '../ingest/clients';
import { SqlIndex, audit } from '../store/sql';
import { getSettings } from '../store/settings';
import { analyse, analysisForViewer, readAnalysis } from './triage';
import { fixDidNotStick } from './related';

const index = new SqlIndex();

/** The incident, its earlier occurrences, and any Problem linked to them (Jira shows links on both issues). */
async function clusterOf(res: RelatedResult): Promise<{ cluster: Doc[]; problems: Doc[] }> {
  const cluster = (await index.load([res.query.id, ...res.recurrence.items.map((h) => h.id)])).map((s) => s.doc);
  const targets = [...new Set(cluster.flatMap((d) => d.links.filter((l) => l.rel === 'cause').map((l) => l.target)))];
  const problems = (await index.load(targets)).map((s) => s.doc);
  return { cluster, problems };
}

async function packOf(res: RelatedResult): Promise<EvidencePack> {
  const pack = buildEvidence(res);
  pack.fixDidNotStick = await fixDidNotStick(res).catch(() => []);
  return pack;
}

/** The proposal as this viewer may see it (only issues they can open). */
export async function proposalForViewer(issueKey: string): Promise<ProblemProposal> {
  const [{ visible }, settings] = await Promise.all([analysisForViewer(issueKey), getSettings()]);
  const { cluster, problems } = await clusterOf(visible);
  const visibleProblems = problems.length ? await jira.visibleKeys(problems.map((p) => p.key)) : new Set<string>();
  return proposeProblem(await packOf(visible), cluster, problems.filter((p) => visibleProblems.has(p.key)), settings.problemThreshold ?? DEFAULT_PROBLEM_THRESHOLD);
}

/** Create the proposed Problem as the person who approved it, and link every incident of the cluster to it. */
export async function createProblem(issueKey: string, accountId: string): Promise<{ key: string; url: string; linked: string[] }> {
  // Fresh links first: someone may have created a Problem since the incident was analysed.
  await analyse(issueKey, { brief: false });
  const p = await proposalForViewer(issueKey);
  if (p.state === 'linked') throw new Error(`${p.existing!.key} already covers this problem. Link ${issueKey} to it instead.`);
  if (p.state !== 'propose' || !p.draft) throw new Error(`${issueKey} has ${p.occurrence} occurrence(s); a Problem is proposed from ${p.threshold}.`);
  const project = issueKey.split('-')[0];
  const [typeId, linkType, site] = await Promise.all([jira.issueTypeId(project, /^problem$/i), jira.linkTypeName(/problem/i), jira.baseUrl()]);
  if (!typeId) throw new Error(`Project ${project} has no Problem issue type.`);
  const created = await jira.createIssue({
    project: { key: project }, issuetype: { id: typeId }, summary: p.draft.summary,
    description: sectionsToAdf(p.draft.sections, site), labels: ['deja-vu-problem'],
  }, 'user');
  const linked: string[] = [];
  for (const k of p.draft.incidents) {
    try { await jira.linkTyped(linkType ?? 'Relates', created.key, k, 'user'); linked.push(k); }
    catch (e) { console.warn(`deja-vu: could not link ${k} to ${created.key}`, e); }
  }
  await audit(accountId, 'create-problem', created.key, { from: issueKey, linked, occurrence: p.occurrence });
  console.info(`deja-vu: problem ${created.key} created from ${issueKey} by ${accountId}, linked ${linked.join(', ')}`);
  await analyse(issueKey, { brief: false }).catch(() => undefined); // the panel now shows it as linked
  return { key: created.key, url: `${site}/browse/${created.key}`, linked };
}

/** Link the incidents of the cluster that are not yet linked to the existing Problem. */
export async function linkToProblem(issueKey: string, accountId: string): Promise<{ key: string; linked: string[] }> {
  const p = await proposalForViewer(issueKey);
  if (p.state !== 'linked' || !p.existing) throw new Error(`No Problem covers ${issueKey} yet.`);
  const linkType = (await jira.linkTypeName(/problem/i)) ?? 'Relates';
  const linked: string[] = [];
  for (const k of p.unlinked) { await jira.linkTyped(linkType, p.existing.key, k, 'user'); linked.push(k); }
  await audit(accountId, 'link-problem', p.existing.key, { from: issueKey, linked });
  await analyse(issueKey, { brief: false }).catch(() => undefined);
  return { key: p.existing.key, linked };
}

// ---------- post-incident review pre-fill ----------

const PREFILLED = (key: string) => `review-prefilled:${key}`;

/**
 * A post-incident review was created or changed: comment the history of the incident it reviews, once.
 * Only reviews created in the last day (so the first crawl never comments on old reviews).
 */
export async function prefillReview(review: Doc): Promise<'done' | 'skipped'> {
  if (review.kind !== 'postmortem' || review.source !== 'jira') return 'skipped';
  if (Date.now() - Date.parse(review.createdAt) > 86_400_000) return 'skipped';
  const settings = await getSettings();
  if (settings.reviewPrefill === false) return 'skipped';
  if (await kvs.get(PREFILLED(review.key))) return 'skipped';
  const target = review.links.find((l) => l.rel === 'review')?.target ?? review.mentions.find((m) => m.startsWith('jira:'));
  if (!target) return 'skipped';
  const incidentKey = target.replace(/^jira:/, '');
  const analysis = (await readAnalysis(incidentKey)) ?? (await analyse(incidentKey, { brief: false }));
  const pack = await packOf(analysis.result);
  // Promises of earlier occurrences that are done: shown too, so the review sees what was already delivered.
  // Promises hang off each occurrence or off its review: look at both.
  const earlier = (await index.load(analysis.result.recurrence.items.map((h) => h.id))).map((s) => s.doc);
  const reviews = (await index.load([...new Set(earlier.flatMap((d) => d.links.filter((l) => l.rel === 'review').map((l) => l.target)))])).map((s) => s.doc);
  const promiseIds = [...new Set([...earlier, ...reviews].flatMap((d) => d.links.filter((l) => l.rel === 'action').map((l) => l.target)))];
  const closed = (await index.load(promiseIds)).filter((s) => s.doc.status === 'done').map((s) => ({ key: s.doc.key, title: s.doc.title }));
  const site = await jira.baseUrl();
  const body = sectionsToAdf(reviewSections(pack, closed), site, `Foretold: the history of ${incidentKey} for this review. Every line links its source.`);
  await kvs.set(PREFILLED(review.key), { at: new Date().toISOString(), incident: incidentKey });
  await jira.comment(review.key, body, 'app');
  await audit('app', 'review-prefill', review.key, { incident: incidentKey, occurrence: pack.pattern?.occurrence ?? 1 });
  console.info(`deja-vu: review ${review.key} pre-filled with the history of ${incidentKey}`);
  return 'done';
}
