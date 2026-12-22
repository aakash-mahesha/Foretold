// Change checks (items 25 and 26) for Rovo and MCP clients (an IDE before a merge or a deploy). The Bitbucket merge
// check and deployment check would call the same two functions; this site has no Bitbucket workspace yet.
//
// Rules come from the team's pages (stored when a page is indexed; see analyseDecision), incidents from the index.

import { kvs, WhereConditions } from '@forge/kvs';
import type { Mapped } from '../core/doc';
import { findEntities, mapJiraIssue } from '../core/doc';
import { emptyContent } from '../core/content';
import { extractFeatures } from '../core/features';
import { findRelated } from '../core/match';
import { addedLines, checkChange, deployWindow, extractRules } from '../core/change';
import type { ChangeCheck, Rule, WindowCheck } from '../core/change';
import { citingIncidents } from '../core/revisit';
import { confluence, jira } from '../ingest/clients';
import { SqlIndex } from '../store/sql';
import { matchConfig } from '../store/settings';

const PREFIX = 'rules:';
const index = new SqlIndex();

/** Keep the rules a page states (or remove them when it states none). Called when a page is analysed. */
export async function storeRules(m: Mapped): Promise<void> {
  const rules = extractRules(m);
  if (rules.length) await kvs.set(`${PREFIX}${m.doc.key}`, rules);
  else await kvs.delete(`${PREFIX}${m.doc.key}`).catch(() => undefined);
}

export async function allRules(): Promise<Rule[]> {
  const out: Rule[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(PREFIX)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany<Rule[]>();
    for (const r of page.results) out.push(...r.value);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

/** The rules whose page the current user can read (rule text and page titles never show from a page they cannot open). */
export async function rulesForViewer(): Promise<Rule[]> {
  const rules = await allRules();
  const visible = await confluence.visiblePages(rules.map((r) => r.page.id));
  return rules.filter((r) => visible.has(r.page.id));
}

/** Check a diff (or pasted code) against the team's written rules and its incidents, as the user (visible items only). */
export async function checkChangeForUser(diff: string): Promise<ChangeCheck> {
  const { cfg, site } = await matchConfig();
  const rules = await rulesForViewer();
  const lines = addedLines(diff);
  const content = emptyContent();
  content.text = lines.join('\n');
  content.codeBlocks = [lines.join('\n')];
  const now = new Date().toISOString();
  const doc = { id: `text:change:${now}`, source: 'jira' as const, key: 'this change', title: 'change', url: '', kind: 'incident' as const, status: 'open' as const,
    container: '', labels: [], services: findEntities(content.text, cfg, 'service'), resources: findEntities(content.text, cfg, 'resource'), occurredAt: now, createdAt: now, links: [], mentions: [] };
  const res = await findRelated({ doc, f: extractFeatures(doc, content) }, index, { asOf: now, now, treatAsIncident: true });
  // Incidents that could prove a broken rule: those citing the rule's page, and those the change resembles.
  const pages = [...new Set(rules.map((r) => r.page.id))];
  const cited = (await Promise.all(pages.map((p) => citingIncidents(`conf:${p}`, '0000', index)))).flat().map((c) => c.s.doc.key);
  const keys = [...new Set([...cited, ...res.recurrence.items.map((h) => h.key), ...res.related.filter((h) => h.kind === 'incident').map((h) => h.key)])].slice(0, 12);
  const visible = await jira.visibleKeys(keys);
  const fields = [cfg.occurredField, cfg.resolvedField].filter((x): x is string => !!x);
  const texts = (await Promise.all(keys.filter((k) => visible.has(k)).map(async (k) => {
    try { const m = mapJiraIssue(await jira.issue(k, fields, 'app'), site, cfg); return { key: k, title: m.doc.title, url: m.doc.url, date: m.doc.occurredAt.slice(0, 10), text: m.content.text }; }
    catch { return undefined; }
  }))).filter((x): x is NonNullable<typeof x> => !!x);
  const vis = (xs: typeof res.recurrence.items) => xs.filter((h) => visible.has(h.key));
  return checkChange(diff, rules, { ...res, recurrence: { ...res.recurrence, items: vis(res.recurrence.items) }, related: vis(res.related) }, texts);
}

/** Deployment window for one service (aliases understood), from the indexed incidents and work, visible ones only. */
export async function deployWindowForUser(service: string): Promise<WindowCheck> {
  const { cfg } = await matchConfig();
  const canonical = findEntities(service, cfg)[0] ?? service.toLowerCase().trim();
  const ids = [...await index.idsOfKind('incident'), ...await index.idsOfKind('work')];
  const docs = (await index.load(ids)).map((s) => s.doc);
  const visible = await jira.visibleKeys(docs.map((d) => d.key));
  return deployWindow(canonical, docs.filter((d) => visible.has(d.key)));
}
