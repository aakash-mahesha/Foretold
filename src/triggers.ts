// Event handlers.
//   onIssueEvent / onPageEvent  lean freshness (wired with ignoreSelf): re-index one item; stop after one small
//                               read when nothing changed; badge work only when something was written.
//   indexWorker                 queue consumer for crawls and badge passes an admin starts.
//   hourlyRefresh               hourly, in BOTH installs: re-index what changed in the last two days. Jira and
//                               Confluence installs have separate storage and each gets only its own product's events,
//                               so this is how Jira changes reach the Confluence banners (and page edits the Jira side).
//                               Unchanged items cost one small read each; the follow-up passes run only on a change.
//   onLifecycle                 kept but NOT wired: install crawls caused costly background SQL writes.

import { kvs } from '@forge/kvs';
import { SqlIndex, badgeStore, ensureSchema } from './store/sql';
import { affectedBadges, clearBadge, computeBadge, isBadgeJob, queueBadges, runBadgeJob } from './services/badge';
import { analyse } from './services/triage';
import { analyseDecision, isDecisionJob, refreshDecisionsFor, runDecisionJob } from './services/decisions';
import { refreshRunbooksCitedBy } from './services/runbook';
import { analyseChangeRisk } from './services/changerisk';
import { refreshJqlFunctions } from './services/jql';
import { isChangeRequest } from './core/changerisk';
import { prefillReview } from './services/problems';
import { countReport, syncKnownIssue } from './services/known';
import { syncGuard } from './services/guard';
import { notifyExperts } from './services/notify';
import { indexIssue, indexPage, runCrawl, startCrawl } from './ingest/indexer';
import type { CrawlJob } from './ingest/indexer';
import { crawlIsLive, getSettings, getStatus } from './store/settings';

/**
 * avi:jira:created:issue / updated / deleted. The issue is re-read over REST (the payload shape is not relied on).
 * The ticket's own badge is recomputed right away (a new occurrence shows its count at once); badges it can affect
 * (its incidents, and badges that count it) are recomputed in the queue. Closed promises need no recompute:
 * the badge reads their current status from the index on every view.
 * When an incident is created, its match is also kept, so repeat rates can be tracked over time.
 */
export async function onIssueEvent(event: any): Promise<void> {
  const key: string | undefined = event?.issue?.key;
  if (!key) return;
  const id = `jira:${key}`;
  try {
    if (String(event?.eventType ?? '').includes('deleted')) {
      const index = new SqlIndex();
      const [stored] = await index.load([id]);
      const affected = stored ? (await affectedBadges(stored)).filter((x) => x !== id) : [];
      await badgeStore.remove(id);
      await index.remove(id);
      await kvs.delete(`analysis:${key}`).catch(() => undefined);
      await queueBadges({ ids: affected });
      console.info(`deja-vu: removed ${key}`);
      return;
    }
    // No crawl is ever started from an event (that was a cost source); an empty index just gets this one item.
    const outcome = await indexIssue(String(key));
    if (outcome === 'out-of-scope') { await clearBadge(id).catch(() => undefined); return; } // no badge outside scope
    if (outcome === 'unchanged') { console.info(`deja-vu: ${key} unchanged, skipped`); return; } // one small read, done
    console.info(`deja-vu: ${key} re-indexed`);
    await computeBadge(id).catch((e) => console.error(`deja-vu: badge ${key} failed`, e));
    const [stored] = await new SqlIndex().load([id]);
    if (stored) await queueBadges({ ids: (await affectedBadges(stored)).filter((x) => x !== id) });
    // Runbook health (item 17): an incident or action item that cites a runbook can add a harm story or close a fix.
    if (stored) await refreshRunbooksCitedBy(stored.doc).catch((e) => console.warn(`deja-vu: runbooks cited by ${key} failed`, e));
    // A new post-incident review starts from the history of the incident it reviews (once; admin can turn it off).
    if (stored?.doc.kind === 'postmortem') { await prefillReview(stored.doc).catch((e) => console.error(`deja-vu: review pre-fill ${key} failed`, e)); return; }
    // The stored analysis the panel shows (match + triage brief). Made here, on create or change, never on a view.
    const analysis = await analyse(String(key), { brief: true }).catch((e) => { console.error(`deja-vu: analysis of ${key} failed`, e); return undefined; });
    // Portal deflection: keep the published known issue current, and count a new incident that repeats one.
    if (stored) await syncKnownIssue(stored.doc).catch((e) => console.warn(`deja-vu: known issue ${key} sync failed`, e));
    if (analysis && String(event?.eventType ?? '').includes('created')) await countReport(analysis.result).catch(() => undefined);
    // JQL functions (item 4): the history changed, so the results Jira cached for repeatsOf / openPromises / foretold may be stale.
    if (stored && ['incident', 'action', 'postmortem'].includes(stored.doc.kind)) await refreshJqlFunctions();
    // Change-risk memory (item 10): a change request's approvers see what history says about it.
    if (stored && isChangeRequest(stored.doc)) await analyseChangeRisk(String(key), analysis?.result).catch((e) => console.warn(`deja-vu: change risk ${key} failed`, e));
    // Expert pings (only when an admin set triageNotify to "notify"; the default only suggests experts in the panel).
    if (analysis) await notifyExperts(String(key), analysis, String(event?.eventType ?? '').includes('created')).catch((e) => console.warn(`deja-vu: expert ping on ${key} failed`, e));
    // Workflow condition data: promises of this problem, and this item itself if it is a promise.
    const promises = [...(stored?.doc.kind === 'action' ? [key] : []), ...(analysis?.result.debt.filter((d) => d.promised !== false).map((d) => d.key) ?? [])];
    for (const p of [...new Set(promises)].slice(0, 5)) await syncGuard(p).catch((e) => console.warn(`deja-vu: guard ${p} failed`, e));
    // A new or changed incident can change what a decision page's banner says: re-check the decisions it matched.
    if (analysis?.result.query.kind === 'incident') {
      await refreshDecisionsFor(analysis.result.background.filter((h) => h.kind === 'design' && h.id.startsWith('conf:')).map((h) => h.key));
    }
  } catch (e) { console.error(`deja-vu: issue ${key} event failed`, e); }
}

/** avi:confluence:created:page / avi:confluence:updated:page */
export async function onPageEvent(event: any): Promise<void> {
  const id: string | undefined = event?.content?.id;
  if (!id) return;
  try {
    const outcome = await indexPage(String(id), event?.content?.space?.key);
    if (outcome !== 'written') return;
    console.info(`deja-vu: indexed page ${id}`);
    await analyseDecision(String(id)); // stores the banner's decision health when the page is a decision
  } catch (e) { console.error(`index page ${id} failed`, e); }
}

/** Queue consumer: one crawl step or one badge pass (both resume themselves when they run out of time). */
export async function indexWorker(event: any): Promise<void> {
  const job = event?.body ?? event;
  if (isBadgeJob(job)) return runBadgeJob(job);
  if (isDecisionJob(job)) return runDecisionJob(job);
  await runCrawl(job as CrawlJob);
}

/** Hourly: re-index what changed in the last two days, in this install's own copy. Nothing before the first index. */
export async function hourlyRefresh(): Promise<void> {
  const st = await getStatus();
  if (crawlIsLive(st)) return; // one already running (a stale "running" counts as stalled after 30 minutes)
  if (!st.finishedAt) return; // never indexed here: an admin starts the first "Index everything"
  await startCrawl('recent', 'scheduled');
}

/** Install / major upgrade: create tables; start a first crawl if the admin already chose what to index. */
export async function onLifecycle(): Promise<void> {
  await ensureSchema();
  const s = await getSettings();
  if (s.jiraProjects.length || s.confluenceSpaces.length) await startCrawl('full');
}
