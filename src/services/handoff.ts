// Hand-off to the Jira Coding Agent (item 7): gather the history behind a fix ticket as the viewer, show it, and on a
// click write it into the ticket's description and (optionally) assign the ticket to the agent.
//
// Permission-safe: the ticket is read as the user; incidents, decisions and rules come from the viewer-filtered
// analysis, so the block never names anything the person clicking cannot open. Both writes run as the user, so Jira
// itself refuses them when the user may not edit or assign the ticket; we check first to give a clear message.

import { buildEvidence } from '../core/evidence';
import { handoffAdf, handoffSections, mergeDescription } from '../core/handoff';
import type { HandoffInput, HandoffLimit, HandoffRule, HandoffSection } from '../core/handoff';
import { sourceIncidents } from '../core/badge';
import { confluence, jira } from '../ingest/clients';
import { SqlIndex, audit } from '../store/sql';
import { analysisForViewer } from './triage';
import { listDecisions } from './decisions';
import { rulesForViewer } from './change';

export const AGENT_NAME = 'Jira Coding Agent';
const index = new SqlIndex();
const pageIdOf = (url: string) => url.match(/\/pages\/(\d+)/)?.[1];

export interface HandoffView {
  key: string;
  title: string;
  /** False when the ticket is not an open promise (an action item); the panel then shows nothing. */
  applies: boolean;
  sections: HandoffSection[];
  canEdit: boolean;
  canAssign: boolean;
  agent?: { accountId: string; name: string };
  assignee?: string;
  /** Why something cannot be done, in words for the panel. */
  notes: string[];
  input?: HandoffInput;
}

/** The history block for a fix ticket, as the viewer can see it, plus what the viewer may do with it. */
export async function prepareHandoff(key: string): Promise<HandoffView> {
  const issue = await jira.issue(key, [], 'user'); // fails if the viewer cannot open the ticket
  const f = issue.fields ?? {};
  const title = String(f.summary ?? key);
  const [stored] = await index.load([`jira:${key}`]);
  const promise = stored?.doc;
  if (!promise || promise.kind !== 'action' || promise.status === 'done') {
    return { key, title, applies: false, sections: [], canEdit: false, canAssign: false, notes: [] };
  }

  const notes: string[] = [];
  const project = String(f.project?.key ?? key.split('-')[0]);
  const [perms, agent] = await Promise.all([
    jira.myPermissions(project, ['EDIT_ISSUES', 'ASSIGN_ISSUES']).catch(() => ({} as Record<string, boolean>)),
    jira.assignableApp(key, AGENT_NAME).catch(() => undefined),
  ]);
  const canEdit = !!perms.EDIT_ISSUES;
  const canAssign = !!perms.ASSIGN_ISSUES;
  if (!canEdit) notes.push(`You cannot edit ${key}, so Foretold will not change it. Someone with "Edit issues" in ${project} can.`);
  if (!agent) notes.push(`${AGENT_NAME} is not set up for ${project} (it needs Jira Standard or Premium with Rovo), so only the history can be written.`);
  else if (!canAssign) notes.push(`You cannot assign issues in ${project}, so ${key} cannot be handed to ${AGENT_NAME} by you.`);

  // The incidents this ticket was promised for; the newest one's analysis holds the whole history.
  const sources = (await sourceIncidents(promise, index)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  const visibleSources = await jira.visibleKeys(sources.map((s) => s.key));
  const latest = [...sources].reverse().find((s) => visibleSources.has(s.key));
  const incidents: HandoffInput['incidents'] = [];
  let commonError: string | undefined;
  const pageIds = new Set<string>();
  const incidentKeys = new Set<string>();
  if (latest) {
    const { visible } = await analysisForViewer(latest.key);
    const pack = buildEvidence(visible, { limit: 8 });
    commonError = pack.pattern?.commonError;
    for (const o of pack.occurrences) incidents.push({ key: o.key, title: o.title, date: o.date, howFixed: o.howFixed, cameBackAfterDays: o.cameBackAfterDays });
    incidents.push({ key: latest.key, title: latest.title, date: latest.occurredAt.slice(0, 10), howFixed: latest.resolution });
    for (const x of [...pack.decisions, ...pack.runbooks, ...pack.postmortems, ...pack.alsoRelated]) { const id = pageIdOf(x.url); if (id) pageIds.add(id); }
    for (const x of incidents) incidentKeys.add(x.key);
  } else {
    notes.push(`No incident behind ${key} is visible to you, so the history is empty.`);
  }

  // Decisions whose stated risk these incidents meet (ADR-003's 8-pod cap), only pages the viewer can open.
  const decisions = (await listDecisions().catch(() => [])).filter((h) => h.incidents.some((i) => incidentKeys.has(i.key)) || pageIds.has(h.page.id));
  const visiblePages = await confluence.visiblePages(decisions.map((d) => d.page.id)).catch(() => new Set<string>());
  const limits: HandoffLimit[] = decisions.filter((d) => visiblePages.has(d.page.id)).slice(0, 3).flatMap((d) => {
    const conds = d.conditions.length ? d.conditions : [];
    const rows: HandoffLimit[] = conds.map((c, n) => ({
      decision: d.page.title, condition: c.text, met: c.met,
      evidence: c.evidence ? `${c.evidence.key} (${c.evidence.date}): "${c.evidence.quote}"` : undefined,
      nextStep: n === 0 ? d.nextStep : undefined,
    }));
    if (!rows.length && d.risk) rows.push({ decision: d.page.title, condition: `Risk named: ${d.risk}`, met: d.verdict === 'revisit', nextStep: d.nextStep });
    for (const p of [d.page.id]) pageIds.add(p);
    return rows;
  });

  // Rules from the team's guides and ADRs that belong to this problem: on a page in its history, or naming one of its services.
  const services = new Set((latest?.services ?? []).map((s) => s.toLowerCase()));
  const rules: HandoffRule[] = (await rulesForViewer().catch(() => []))
    .filter((r) => pageIds.has(r.page.id) || [...services].some((s) => s && (r.text.toLowerCase().includes(s) || r.code.toLowerCase().includes(s))))
    .slice(0, 5).map((r) => ({ text: r.text, page: r.page.title }));

  const input: HandoffInput = { ticket: { key, title }, incidents, rules, limits, commonError, today: new Date().toISOString().slice(0, 10) };
  return {
    key, title, applies: true, sections: handoffSections(input), canEdit, canAssign, agent,
    assignee: f.assignee?.displayName, notes, input,
  };
}

/** Write the block into the description (replacing an earlier one) and, if asked, assign the ticket to the agent. */
export async function applyHandoff(key: string, assign: boolean, accountId: string): Promise<{ written: boolean; assigned: boolean; agent?: string }> {
  const v = await prepareHandoff(key);
  if (!v.applies || !v.input) throw new Error(`${key} is not an open fix ticket, so there is no history to hand off.`);
  if (!v.canEdit) throw new Error(`You cannot edit ${key}, so Foretold did not change it. Ask someone with "Edit issues" permission.`);
  if (assign && !v.agent) throw new Error(`${AGENT_NAME} is not available for ${key}. Write the history only, or ask an admin to set the agent up.`);
  if (assign && !v.canAssign) throw new Error(`You cannot assign ${key}, so it was not handed to ${AGENT_NAME}. Nothing was changed.`);

  const current = await jira.issue(key, [], 'user');
  const site = await jira.baseUrl();
  await jira.setDescription(key, mergeDescription(current.fields?.description, handoffAdf(v.input, site)), 'user');
  let assigned = false;
  if (assign && v.agent) {
    await jira.assign(key, v.agent.accountId, 'user');
    assigned = true;
  }
  await audit(accountId, assigned ? 'handoff-to-agent' : 'handoff-history', key, {
    sections: v.sections.map((s) => s.heading), incidents: v.input.incidents.map((i) => i.key), agent: assigned ? v.agent?.name : undefined,
  });
  console.info(`deja-vu: handoff ${key}: history written${assigned ? `, assigned to ${v.agent?.name}` : ''}`);
  return { written: true, assigned, agent: assigned ? v.agent?.name : undefined };
}
