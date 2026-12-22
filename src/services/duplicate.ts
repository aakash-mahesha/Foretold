// Duplicate warning on the create screen (item 3), server side. The rules are in src/core/duplicate.ts.
//
// The create-screen code (src/frontend/duplicate.ts, a Jira UI modification) calls getDuplicateHint when the person
// leaves the Summary or Description field. The match runs over the index, and only items the person can open are
// considered, so the hint never names an issue they could not see. Nothing is stored or written.
//
// An admin turns it on from the admin page: the app registers one UI modification for the indexed projects
// (every non-subtask issue type; the agent view in service projects). Turning it off deletes it.

import { kvs } from '@forge/kvs';
import { fromAdf } from '../core/content';
import { findRelated } from '../core/match';
import { hintFrom, isIncidentType, queryFor } from '../core/duplicate';
import type { DuplicateHint } from '../core/duplicate';
import { jira } from '../ingest/clients';
import { SqlIndex } from '../store/sql';
import { getSettings, matchConfig } from '../store/settings';
import { onlyVisible } from './related';
import { adminPaused } from '../store/pause';

const index = new SqlIndex();
const STATE = 'uim:duplicate-warning';

export interface DuplicateWarningState { id: string; projects: string[]; contexts: number; at: string }

/** The hint for what the person typed, or undefined (nothing to say). Runs as the person (visibility). */
export async function duplicateHint(input: { summary?: unknown; description?: unknown; issueTypeName?: unknown }): Promise<DuplicateHint | undefined> {
  if (await adminPaused().catch(() => false)) return undefined;
  const summary = typeof input.summary === 'string' ? input.summary.slice(0, 300) : '';
  if (!summary.trim()) return undefined;
  const raw = input.description;
  const description = (typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? fromAdf(raw).text : '').slice(0, 4000);
  const asIncident = isIncidentType(typeof input.issueTypeName === 'string' ? input.issueTypeName : '');
  const { cfg } = await matchConfig();
  const now = new Date().toISOString();
  const q = queryFor(summary, description, asIncident, cfg, now);
  if (!q) return undefined;
  const res = await findRelated(q, index, { asOf: now, now, treatAsIncident: asIncident, limit: asIncident ? 8 : 40 });
  return hintFrom(await onlyVisible(res), asIncident);
}

export async function duplicateWarningState(): Promise<DuplicateWarningState | undefined> {
  return kvs.get<DuplicateWarningState>(STATE);
}

/** Turn the create-screen warning on (or refresh its projects) or off. Admin only; the caller checks. */
export async function setDuplicateWarning(enabled: boolean): Promise<DuplicateWarningState | undefined> {
  const prev = await duplicateWarningState();
  if (!enabled) {
    if (prev) await jira.deleteUiModification(prev.id);
    await kvs.delete(STATE).catch(() => undefined);
    return undefined;
  }
  const projects = (await getSettings()).jiraProjects;
  if (!projects.length) throw new Error('List the projects in "jiraProjects" in the settings first: the warning is turned on for those projects only.');
  const contexts: { projectId: string; issueTypeId: string; viewType: string }[] = [];
  for (const key of projects) {
    const p = await jira.projectTypes(key);
    const viewType = p.type === 'service_desk' ? 'GICAgentView' : 'GIC';
    for (const t of p.issueTypes) contexts.push({ projectId: p.id, issueTypeId: t.id, viewType });
  }
  const body = { name: 'Foretold duplicate warning', description: 'Says under Summary when a new issue looks like an earlier one (Foretold app).', data: '{"v":1}', contexts };
  let id = prev?.id;
  if (!id || !(await jira.updateUiModification(id, body))) id = await jira.createUiModification(body);
  const state: DuplicateWarningState = { id, projects, contexts: contexts.length, at: new Date().toISOString() };
  await kvs.set(STATE, state);
  console.info(`deja-vu: duplicate warning on for ${projects.join(', ')} (${contexts.length} contexts)`);
  return state;
}
