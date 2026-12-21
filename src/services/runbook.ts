// Runbook health (item 17), server side. The rules are in src/core/runbook.ts.
//
// When it is computed (never on a plain view, except once for a runbook nobody analysed yet):
//   - a runbook is created or edited (page trigger, through analyseDecision);
//   - a postmortem page, incident or action item that cites a runbook is created or changed (it may add a harm
//     story or close a fix), so the runbook learns about it without anyone opening it;
//   - the admin-started decision pass after "Index everything" (it covers runbooks).
// Rename facts ("X renamed to Y") are collected from every page as it is indexed and joined at view time, so the
// order pages are indexed in does not matter. Viewing filters everything to what the viewer can open.

import { kvs } from '@forge/kvs';
import { mapConfluencePage, mapJiraIssue } from '../core/doc';
import type { Doc, Mapped } from '../core/doc';
import { fixesOf, harmsFrom, headline, namesUsed, renamesIn, shownFixes, staleNames } from '../core/runbook';
import type { Rename, RunbookHealth, RunbookView } from '../core/runbook';
import { confluence, jira } from '../ingest/clients';
import { SqlIndex } from '../store/sql';
import { matchConfig } from '../store/settings';
import { onceAtATime } from '../store/lock';

const KEY = (pageId: string) => `runbook:${pageId}`;
const RENAMES = 'runbook-renames'; // { [sourcePageId]: Rename[] }
const MAX_TEXTS = 8; // incidents and postmortems read for harm stories
const index = new SqlIndex();

/** Remember the "X renamed to Y" facts a page states (or forget them when it no longer does). */
export async function storeRenames(m: Mapped): Promise<void> {
  if (m.doc.source !== 'confluence') return;
  const { cfg } = await matchConfig();
  const found = renamesIn(m, cfg);
  const all = (await kvs.get<Record<string, Rename[]>>(RENAMES)) ?? {};
  if (!found.length && !all[m.doc.key]) return;
  if (found.length) all[m.doc.key] = found; else delete all[m.doc.key];
  await kvs.set(RENAMES, all);
}

/** Recompute and store one runbook's health. Pages that are not runbooks get nothing stored. */
export async function analyseRunbook(m: Mapped): Promise<RunbookHealth | undefined> {
  if (m.doc.kind !== 'runbook') { await kvs.delete(KEY(m.doc.key)).catch(() => undefined); return undefined; }
  const { cfg, site } = await matchConfig();
  const now = new Date().toISOString();
  const citing = (await index.load(await index.candidates([`m:${m.doc.id}`], 40))).map((s) => s.doc).filter((d) => d.id !== m.doc.id);
  const stories = citing.filter((d) => d.kind === 'incident' || d.kind === 'postmortem').sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, MAX_TEXTS);
  const fields = [cfg.occurredField, cfg.resolvedField].filter((x): x is string => !!x);
  const texts = (await Promise.all(stories.map(async (d): Promise<Mapped | undefined> => {
    try {
      return d.source === 'confluence' ? mapConfluencePage(await confluence.page(d.key), site, cfg) : mapJiraIssue(await jira.issue(d.key, fields, 'app'), site, cfg);
    } catch { return undefined; }
  }))).filter((x): x is Mapped => !!x);
  const h: RunbookHealth = {
    pageId: m.doc.key, title: m.doc.title, at: now,
    harms: harmsFrom(m, texts, cfg), fixes: fixesOf(citing, now), names: namesUsed(m.content.text, cfg),
  };
  await kvs.set(KEY(m.doc.key), h);
  console.info(`deja-vu: runbook ${m.doc.title}: ${h.harms.length} harm stories (${h.harms.filter((x) => x.stillThere).length} still on the page), ${h.fixes.length} fixes, ${h.names.length} alias names`);
  return h;
}

/** Re-check the runbooks a changed document cites (a postmortem, incident or action item). */
export async function refreshRunbooksCitedBy(doc: Doc): Promise<void> {
  const ids = doc.mentions.filter((m) => m.startsWith('conf:'));
  if (!ids.length) return;
  const runbooks = (await index.load(ids)).filter((s) => s.doc.kind === 'runbook').slice(0, 3);
  if (!runbooks.length) return;
  const { cfg, site } = await matchConfig();
  for (const r of runbooks) {
    await analyseRunbook(mapConfluencePage(await confluence.page(r.doc.key), site, cfg)).catch((e) => console.warn(`deja-vu: runbook ${r.doc.key} refresh failed`, e));
  }
}

/** For the banner: the stored health, analysed once if missing, with only what this viewer can open. */
export async function runbookForViewer(pageId: string): Promise<RunbookView | undefined> {
  let h = await kvs.get<RunbookHealth>(KEY(pageId));
  if (!h) {
    const [indexed] = await index.load([`conf:${pageId}`]);
    if (indexed?.doc.kind !== 'runbook') return undefined;
    h = await onceAtATime(`runbook:${pageId}`, async () => {
      const { cfg, site } = await matchConfig();
      return analyseRunbook(mapConfluencePage(await confluence.page(pageId), site, cfg));
    });
    if (!h) return undefined;
  }
  const renames = Object.values((await kvs.get<Record<string, Rename[]>>(RENAMES)) ?? {}).flat();
  const issueKeys = [...h.harms.map((x) => x.source.key), ...h.fixes.map((f) => f.key)].filter((k) => /^[A-Z][A-Z0-9]+-\d+$/.test(k));
  const visibleIssues = await jira.visibleKeys(issueKeys).catch(() => new Set<string>());
  const pageIds = [...new Set([...h.harms.map((x) => x.source.key), ...renames.map((r) => r.source.key)].filter((k) => /^\d+$/.test(k)))];
  const visiblePages = new Set<string>();
  for (const id of pageIds) if (await confluence.canView(id).catch(() => false)) visiblePages.add(id);
  const canSee = (k: string) => visibleIssues.has(k) || visiblePages.has(k);
  const seen: RunbookHealth = { ...h, harms: h.harms.filter((x) => canSee(x.source.key)), fixes: h.fixes.filter((f) => canSee(f.key)) };
  const stale = staleNames(seen, renames.filter((r) => canSee(r.source.key)));
  const hl = headline(seen, stale);
  if (!hl) return undefined;
  return { headline: hl.text, level: hl.level, harms: seen.harms, fixes: shownFixes(seen), stale, at: h.at };
}
