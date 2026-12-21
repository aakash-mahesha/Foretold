// Sprint and backlog memory (item 5), server side. Opened from a sprint's or the backlog's "..." menu, or asked in
// Rovo ("what is risky in the next sprint?"). Reads each item's stored analysis (made when the item was created or
// changed; analysed once now if it never was), filtered to the viewer.

import type { Hit } from '../core/match';
import { mapJiraIssue } from '../core/doc';
import { planReport } from '../core/plan';
import type { DecisionVerdict, PlanInput, PlanReport } from '../core/plan';
import { jira } from '../ingest/clients';
import { SqlIndex, badgeStore } from '../store/sql';
import { matchConfig } from '../store/settings';
import { analyse, readAnalysis } from './triage';
import { onlyVisible } from './related';
import { readDecision } from './decisions';

const index = new SqlIndex();
const MAX_ITEMS = 30;

const hitOf = (d: { id: string; key: string; title: string; url: string; kind: any; status: any; occurredAt: string; services: string[] }): Hit => ({
  id: d.id, key: d.key, title: d.title, url: d.url, kind: d.kind, status: d.status, occurredAt: d.occurredAt, score: 0,
  signals: { lex: 0, sig: 0, tech: 0, ent: 0, link: 0 }, reasons: [], services: d.services,
});

export interface PlanScope { sprintId?: string | number; issueKeys?: string[]; project?: string }

/** The planned items: a sprint's issues, given keys, or the open backlog of the indexed projects (work items only). */
async function plannedKeys(scope: PlanScope): Promise<{ keys: string[]; label: string; skipped: number }> {
  if (scope.issueKeys?.length) return { keys: scope.issueKeys.slice(0, MAX_ITEMS), label: `${scope.issueKeys.length} items`, skipped: 0 };
  const { cfg, site, settings } = await matchConfig();
  const projects = scope.project ? [scope.project] : settings.jiraProjects;
  const jql = scope.sprintId
    ? `sprint = ${Number(scope.sprintId) | 0} ORDER BY Rank ASC`
    : `${projects.length ? `project in (${projects.map((p) => `"${p.replace(/"/g, '')}"`).join(',')}) AND ` : ''}statusCategory != Done ORDER BY Rank ASC`;
  const page = await jira.search(jql, [cfg.occurredField, cfg.resolvedField].filter((x): x is string => !!x));
  // Planned work only: incidents, postmortems and action items are not "what we are about to build".
  const docs = page.issues.map((i) => mapJiraIssue(i, site, cfg).doc);
  const keys = docs.filter((d) => d.kind === 'work').map((d) => d.key).slice(0, MAX_ITEMS);
  return { keys, label: scope.sprintId ? 'this sprint' : 'the backlog', skipped: docs.length - docs.filter((d) => d.kind === 'work').length };
}

export async function planForViewer(scope: PlanScope): Promise<PlanReport & { scope: string; skipped: number }> {
  const { keys, label, skipped } = await plannedKeys(scope);
  const visibleItems = await jira.visibleKeys(keys);
  const inputs: PlanInput[] = [];
  const decisionKeys = new Set<string>();
  const statusOf = new Map((await index.load(keys.map((k) => `jira:${k}`))).map((s) => [s.doc.key, s.doc.statusText ?? s.doc.status]));
  for (const key of keys.filter((k) => visibleItems.has(k))) {
    const analysis = (await readAnalysis(key)) ?? (await analyse(key, { brief: false }));
    const res = await onlyVisible(analysis.result);
    res.background.forEach((h) => decisionKeys.add(h.key));
    // Incidents each postmortem is about, and the later repeats of every incident in reach.
    const pms = await index.load(res.postmortems.map((p) => p.id));
    const pmTargets = new Map(pms.map((p) => [p.doc.id, [...p.doc.links.map((l) => l.target), ...p.doc.mentions].filter((t) => t.startsWith('jira:'))]));
    const incidents = new Map((await index.load([...new Set([...pmTargets.values()].flat())])).filter((s) => s.doc.kind === 'incident').map((s) => [s.doc.id, s.doc]));
    const reach = [...incidents.keys(), ...[...res.recurrence.items, ...res.related].filter((h) => h.kind === 'incident').map((h) => h.id)];
    const repeatIds = await badgeStore.repeatsOf(reach).catch(() => new Map<string, string[]>());
    const repeatDocs = new Map((await index.load([...new Set([...repeatIds.values()].flat())])).map((s) => [s.doc.id, s.doc]));
    const visible = await jira.visibleKeys([...incidents.values(), ...repeatDocs.values()].map((d) => d.key));
    const pmIncidents = new Map([...pmTargets.entries()].map(([id, ts]) => [id, ts.map((t) => incidents.get(t)).filter((d) => d && visible.has(d.key)).map((d) => hitOf(d!))]));
    const laterRepeats = new Map([...repeatIds.entries()].map(([id, ids]) => [id.replace(/^jira:/, ''), ids.map((x) => repeatDocs.get(x)).filter((d) => d && visible.has(d.key)).map((d) => hitOf(d!))]));
    inputs.push({ res, status: statusOf.get(key) ?? '', pmIncidents, laterRepeats });
  }
  const verdicts = new Map<string, DecisionVerdict>();
  for (const k of [...decisionKeys].filter((x) => /^\d+$/.test(x))) {
    const h = await readDecision(k).catch(() => undefined);
    if (h) verdicts.set(k, { verdict: h.verdict, headline: h.headline });
  }
  return { ...planReport(inputs, verdicts), scope: label, skipped };
}
