// Living decisions (item 15), server side: the stored "decision health" of each decision page.
//
// When it is computed (never on a plain view):
//   - a decision page is created or edited (page trigger);
//   - a new or changed incident is analysed and cites or matches a decision (issue trigger), so the banner learns
//     about the new incident without anyone opening the page;
//   - after an admin-started "Index everything" (one pass over every decision page, in the queue);
//   - once, on the first view of a decision page nobody analysed yet.
// Viewing reads the stored record and filters it to what the viewer can open.

import { Queue } from '@forge/events';
import { kvs, WhereConditions } from '@forge/kvs';
import { mapConfluencePage, mapJiraIssue } from '../core/doc';
import { buildDecisionHealth, citingIncidents, forViewer, isDecision, matchRisk, riskIncidents } from '../core/revisit';
import type { DecisionHealth, IncidentText } from '../core/revisit';
import { confluence, jira } from '../ingest/clients';
import { SqlIndex } from '../store/sql';
import { matchConfig } from '../store/settings';
import { storeRules } from './change';
import { analyseReproposal } from './reproposal';
import { onceAtATime } from '../store/lock';
import { analyseMeeting } from './meetings';
import { isMeetingNotes } from '../core/meetings';
import { analyseRunbook, refreshRunbooksCitedBy, storeRenames } from './runbook';

const PREFIX = 'decision:';
const KEY = (pageId: string) => `${PREFIX}${pageId}`;
const QUEUE_KEY = 'deja-vu-index';
const MAX_TEXTS = 12; // incident texts read to check revisit conditions
const index = new SqlIndex();

/** Recompute and store one page's decision health. Pages that are not decisions get nothing stored. */
export async function analyseDecision(pageId: string): Promise<DecisionHealth | undefined> {
  const { cfg, site } = await matchConfig();
  const raw = await confluence.page(pageId);
  const m = mapConfluencePage(raw, site, cfg);
  await analyseMeeting(m, raw.body?.storage?.value ?? '').catch((e) => console.warn(`deja-vu: meeting check of ${pageId} failed`, e)); // meeting notes only (item 19)
  await storeRules(m).catch((e) => console.warn(`deja-vu: rules of ${pageId} failed`, e)); // guides, ADRs, runbooks: rules for change checks
  await analyseReproposal(m).catch((e) => console.warn(`deja-vu: re-proposal check of ${pageId} failed`, e)); // proposals only (item 16)
  // Runbook health (item 17): rename facts from any page, the runbook itself, and runbooks a postmortem page cites.
  await storeRenames(m).catch((e) => console.warn(`deja-vu: renames of ${pageId} failed`, e));
  if (m.doc.kind === 'runbook') await analyseRunbook(m).catch((e) => console.warn(`deja-vu: runbook ${pageId} failed`, e));
  else if (m.doc.kind === 'postmortem') await refreshRunbooksCitedBy(m.doc).catch((e) => console.warn(`deja-vu: runbooks cited by ${pageId} failed`, e));
  if (!isDecision(m.doc)) { await kvs.delete(KEY(pageId)).catch(() => undefined); return undefined; }
  const res = await matchRisk(m, index);
  const cited = await citingIncidents(m.doc.id, m.doc.occurredAt, index);
  const keys = [...new Set([...(res ? riskIncidents(res, m.doc.occurredAt).map((h) => h.key) : []), ...cited.map((c) => c.s.doc.key)])].slice(-MAX_TEXTS);
  const fields = [cfg.occurredField, cfg.resolvedField].filter((x): x is string => !!x);
  // Revisit conditions are checked against what the incidents themselves say (read as the app, filtered per viewer later).
  const texts = (await Promise.all(keys.map(async (k): Promise<IncidentText | undefined> => {
    try {
      const x = mapJiraIssue(await jira.issue(k, fields, 'app'), site, cfg);
      return { key: x.doc.key, url: x.doc.url, date: x.doc.occurredAt.slice(0, 10), services: x.doc.services, text: x.content.text };
    } catch { return undefined; }
  }))).filter((x): x is IncidentText => !!x);
  const h = buildDecisionHealth(m, res, texts, cfg, new Date().toISOString(), cited);
  await kvs.set(KEY(pageId), h);
  console.info(`deja-vu: decision ${m.doc.title}: ${h.verdict}, ${h.incidents.length} incidents, ${h.conditions.filter((c) => c.met).length} conditions met`);
  return h;
}

export async function readDecision(pageId: string): Promise<DecisionHealth | undefined> {
  return kvs.get<DecisionHealth>(KEY(pageId));
}

/** Decision health for one viewer (banner, macro). Computed once if the page was never analysed. */
export async function decisionForViewer(pageId: string): Promise<(DecisionHealth & { hidden: number }) | undefined> {
  if (!(await confluence.canView(pageId).catch(() => false))) return undefined; // never describe a page the viewer cannot open
  let h = await readDecision(pageId);
  if (!h) {
    // Nothing is stored for pages that are not decisions, so without this check every view of every page would
    // re-run the whole page analysis (and with it the re-proposal, meeting and runbook checks). Only a page the index
    // knows as a decision, or one it does not know at all, is analysed on a view, and only once at a time.
    const [indexed] = await index.load([`conf:${pageId}`]);
    if (indexed && !isDecision(indexed.doc)) return undefined;
    h = await onceAtATime(`decision:${pageId}`, () => analyseDecision(pageId));
  }
  if (!h) return undefined;
  const keys = [...h.incidents.map((i) => i.key), ...h.openPromises.map((p) => p.key)];
  return forViewer(h, await jira.visibleKeys(keys));
}

/** Every stored decision health (insights page). */
export async function listDecisions(max = 300): Promise<DecisionHealth[]> {
  const out: DecisionHealth[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(PREFIX)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany<DecisionHealth>();
    out.push(...page.results.map((r) => r.value));
    cursor = page.nextCursor;
  } while (cursor && out.length < max);
  return out;
}

/** Re-check the decisions an analysed incident touches (the ones it matched or cites), so banners stay current. */
export async function refreshDecisionsFor(pageIds: string[]): Promise<void> {
  for (const id of [...new Set(pageIds)].slice(0, 3)) {
    await analyseDecision(id).catch((e) => console.warn(`deja-vu: decision ${id} refresh failed`, e));
  }
}

// ---------- one pass over every decision page (queue; after "Index everything") ----------

export interface DecisionJob { type: 'decisions'; ids?: string[] }
export const isDecisionJob = (j: any): j is DecisionJob => j?.type === 'decisions';

export async function queueDecisions(): Promise<void> {
  await new Queue({ key: QUEUE_KEY }).push({ body: { type: 'decisions' } as any });
}

/** Meeting-notes pages (plain pages by kind, recognised by label or title): their task check reads the tickets. */
async function meetingNoteIds(): Promise<string[]> {
  const ids = await index.idsOfKind('page', 'conf:');
  return ids.length ? (await index.load(ids)).filter((s) => isMeetingNotes(s.doc)).map((s) => s.doc.id) : [];
}

export async function runDecisionJob(job: DecisionJob): Promise<void> {
  const started = Date.now();
  const ids = job.ids ?? [...await index.idsOfKind('design', 'conf:'), ...await index.idsOfKind('runbook', 'conf:'), ...await meetingNoteIds()].map((id) => id.replace(/^conf:/, ''));
  for (let i = 0; i < ids.length; i++) {
    if (Date.now() - started > 600_000) { await new Queue({ key: QUEUE_KEY }).push({ body: { type: 'decisions', ids: ids.slice(i) } as any }); return; }
    await analyseDecision(ids[i]).catch((e) => console.warn(`deja-vu: decision ${ids[i]} failed`, e));
  }
  console.info(`deja-vu: decision pass done, ${ids.length} pages`);
}
