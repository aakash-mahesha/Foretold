// Indexing: one item at a time (events), a full crawl (queue consumer, resumable), and a recent sweep (hourly, and
// on the admin page's "Index recent changes").

import { Queue } from '@forge/events';
import { mapConfluencePage, mapJiraIssue } from '../core/doc';
import type { Mapped } from '../core/doc';
import { extractFeatures } from '../core/features';
import type { Stored } from '../core/match';
import { SqlIndex } from '../store/sql';
import { crawlIsLive, getStatus, matchConfig, setStatus } from '../store/settings';
import type { Settings } from '../store/settings';
import { confluence, jira } from './clients';
import { queueBadges } from '../services/badge';
import { queueDecisions } from '../services/decisions';
import { currentProduct } from '../store/product';

export const INDEX_QUEUE = 'deja-vu-index';
const index = new SqlIndex();

export function toStored(m: Mapped): Stored {
  return { doc: m.doc, f: extractFeatures(m.doc, m.content) };
}

function extraFields(cfg: { occurredField?: string; resolvedField?: string }): string[] {
  return [cfg.occurredField, cfg.resolvedField].filter((x): x is string => !!x);
}

/** Map a Jira issue (fetched fresh) into a stored document, without writing it. */
export async function mapIssue(key: string, who: 'app' | 'user' = 'app'): Promise<Stored> {
  const { cfg, site } = await matchConfig();
  return toStored(mapJiraIssue(await jira.issue(key, extraFields(cfg), who), site, cfg));
}

export async function mapPage(id: string): Promise<Stored> {
  const { cfg, site } = await matchConfig();
  return toStored(mapConfluencePage(await confluence.page(id), site, cfg));
}

function inScope(settings: Settings, projectKey: string): boolean {
  return !settings.jiraProjects.length || settings.jiraProjects.includes(projectKey);
}

/** Result of indexing one item: not in the configured scope, identical to what is stored, or written. */
export type IndexOutcome = 'out-of-scope' | 'unchanged' | 'written';

/** Scope is checked from settings (KVS) before any REST call or SQL, so out-of-scope events cost no SQL. */
export async function indexIssue(key: string): Promise<IndexOutcome> {
  const { settings } = await matchConfig();
  if (!inScope(settings, key.split('-')[0])) return 'out-of-scope';
  const s = await mapIssue(key);
  return (await index.upsert(s.doc, s.f)) ? 'written' : 'unchanged';
}

export async function indexPage(id: string, spaceKey?: string): Promise<IndexOutcome> {
  const { settings } = await matchConfig();
  if (spaceKey && !settings.confluenceSpaces.includes(spaceKey)) return 'out-of-scope';
  const s = await mapPage(id);
  if (!settings.confluenceSpaces.includes(s.doc.container)) return 'out-of-scope';
  return (await index.upsert(s.doc, s.f)) ? 'written' : 'unchanged';
}

// ---------- crawls (run in the queue consumer, up to 900 s, resumable) ----------

export interface CrawlJob {
  mode: 'full' | 'recent';
  phase: 'jira' | 'confluence';
  nextPageToken?: string;
  spaceIdx?: number;
  start?: number; // no longer used (offset paging); kept so jobs queued by older versions still parse
  cursor?: string;
  /** recent mode: page ids already read in this crawl, so a repeating API can never loop. */
  seen?: string[];
  /** Started by the hourly refresh, not by an admin: the follow-up passes run only if something changed. */
  scheduled?: boolean;
  counts?: { issues: number; pages: number; errors: number; written?: number };
}

/** If nothing is indexed yet (fresh install) and something is configured, start the first full crawl. */
export async function ensureIndexed(): Promise<'ready' | 'started' | 'running' | 'unconfigured'> {
  const [stats, status, { settings }] = await Promise.all([index.stats(), getStatus(), matchConfig()]);
  if (stats.n > 0) return 'ready';
  if (crawlIsLive(status)) return 'running';
  if (!settings.jiraProjects.length && !settings.confluenceSpaces.length) return 'unconfigured';
  await startCrawl('full');
  return 'started';
}

/** Starts a crawl unless one is already running (two crawls at once fight over the same rows). */
export async function startCrawl(mode: 'full' | 'recent', source: 'admin' | 'scheduled' = 'admin'): Promise<boolean> {
  const st = await getStatus();
  if (crawlIsLive(st)) {
    console.info(`deja-vu: ${mode} crawl not started, one is already running`);
    return false;
  }
  console.info(`deja-vu: starting ${mode} crawl in the ${currentProduct()} install${source === 'scheduled' ? ' (hourly refresh)' : ''}`);
  await setStatus({ state: 'running', mode, startedAt: new Date().toISOString(), issues: 0, pages: 0, errors: 0 });
  await new Queue({ key: INDEX_QUEUE }).push({ body: { mode, phase: 'jira', scheduled: source === 'scheduled' || undefined } as any });
  return true;
}

const BUDGET_MS = 780_000; // leave head room under the 900 s consumer limit

/**
 * One crawl step from the queue. Any error ends the crawl as "failed" with the error shown on the admin page,
 * instead of leaving a "running" status behind. Not rethrown: a retried step would only repeat the failure.
 */
export async function runCrawl(job: CrawlJob): Promise<void> {
  try { await crawlStep(job); }
  catch (e: any) {
    const lastError = String(e?.message ?? e).slice(0, 300);
    console.error(`deja-vu: ${job.mode} crawl failed in the ${job.phase} phase`, e);
    const st = await getStatus();
    await setStatus({ ...st, state: 'failed', finishedAt: new Date().toISOString(), errors: (job.counts?.errors ?? st.errors) + 1, lastError });
  }
}

async function crawlStep(job: CrawlJob): Promise<void> {
  const started = Date.now();
  const { cfg, site, settings } = await matchConfig();
  const counts = { written: 0, ...(job.counts ?? { issues: 0, pages: 0, errors: 0 }) };
  let lastError: string | undefined;
  const fields = extraFields(cfg);

  const save = async (m: Mapped) => {
    try { const s = toStored(m); if (await index.upsert(s.doc, s.f)) counts.written++; }
    catch (e: any) { counts.errors++; lastError = String(e?.message ?? e).slice(0, 300); }
  };
  const resume = async (next: CrawlJob) => {
    await new Queue({ key: INDEX_QUEUE }).push({ body: { ...next, counts } as any });
    const st = await getStatus();
    await setStatus({ ...st, state: 'running', issues: counts.issues, pages: counts.pages, errors: counts.errors, lastError: lastError ?? st.lastError });
  };

  if (job.phase === 'jira') {
    const scope = settings.jiraProjects.length ? `project in (${settings.jiraProjects.map((k) => `"${k}"`).join(',')})` : 'created >= -730d';
    const jql = `${scope}${job.mode === 'recent' ? ' AND updated >= -2d' : ''} ORDER BY created ASC`;
    let token = job.nextPageToken;
    do {
      if (Date.now() - started > BUDGET_MS) return resume({ ...job, nextPageToken: token });
      const page = await jira.search(jql, fields, token);
      for (const issue of page.issues) { await save(mapJiraIssue(issue, site, cfg)); counts.issues++; }
      token = page.nextPageToken;
    } while (token);
    job = { mode: job.mode, phase: 'confluence', spaceIdx: 0, scheduled: job.scheduled };
    await setStatus({ ...(await getStatus()), issues: counts.issues, errors: counts.errors });
  }

  if (job.phase === 'confluence' && settings.confluenceSpaces.length) {
    if (job.mode === 'recent') {
      const seen = new Set(job.seen ?? []);
      let cursor = job.cursor;
      for (;;) {
        if (Date.now() - started > BUDGET_MS) return resume({ ...job, cursor, seen: [...seen] });
        const page = await confluence.recentlyModifiedIds(settings.confluenceSpaces, 2, cursor);
        const fresh = page.ids.filter((id) => !seen.has(id));
        for (const id of fresh) {
          seen.add(id);
          try { await save(mapConfluencePage(await confluence.page(id), site, cfg)); counts.pages++; }
          catch (e: any) { counts.errors++; lastError = String(e?.message ?? e).slice(0, 300); }
        }
        // Stop at the last page, when a page brings nothing new (the API repeating itself), or once all are read.
        if (!page.next || !fresh.length || seen.size >= page.total) break;
        cursor = page.next;
      }
    } else {
      for (let i = job.spaceIdx ?? 0; i < settings.confluenceSpaces.length; i++) {
        let cursor: string | undefined = i === job.spaceIdx ? job.cursor : undefined;
        do {
          if (Date.now() - started > BUDGET_MS) return resume({ ...job, spaceIdx: i, cursor });
          let page;
          try { page = await confluence.pages(settings.confluenceSpaces[i], cursor); }
          catch (e: any) { counts.errors++; lastError = String(e?.message ?? e).slice(0, 300); break; }
          for (const p of page.results) { await save(mapConfluencePage(p, site, cfg)); counts.pages++; }
          // Same guard as above: an empty page or a cursor that does not move would page forever.
          if (!page.results.length || page.next === cursor) break;
          cursor = page.next;
        } while (cursor);
      }
    }
  }

  console.info(`deja-vu: ${job.mode} crawl finished: ${counts.issues} issues, ${counts.pages} pages, ${counts.written} changed, ${counts.errors} errors${lastError ? ` (last: ${lastError})` : ''}`);
  // The hourly refresh usually finds nothing new: then the follow-up passes are skipped (nothing they use changed).
  if (!job.scheduled || counts.written > 0) {
    // Badges are precomputed from the finished index, once per crawl (Jira install only, see queueBadges).
    // Runs as its own resumable queue job; badges that did not change are not rewritten.
    await queueBadges({}).catch((e) => console.warn('deja-vu: could not queue the badge pass', e));
    // Decision, runbook and meeting-notes banners, once per crawl, in the same queue.
    await queueDecisions().catch((e) => console.warn('deja-vu: could not queue the decision pass', e));
  }
  const st = await getStatus();
  await setStatus({ ...st, state: counts.errors && !counts.issues && !counts.pages ? 'failed' : 'idle', finishedAt: new Date().toISOString(), issues: counts.issues, pages: counts.pages, errors: counts.errors, lastError: lastError ?? st.lastError });
}
