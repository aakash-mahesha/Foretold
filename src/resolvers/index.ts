// Resolvers for the issue panel and the admin page (UI Kit -> backend).

import Resolver from '@forge/resolver';
import { escalate, linkAsRelated, onlyVisible } from '../services/related';
import { badgeDetail, queueBadges } from '../services/badge';
import { analyse, analysisForViewer, briefForViewer, caseForViewer, draftForViewer, readAnalysis, triageBoard } from '../services/triage';
import { respond } from '../services/cases';
import { DEFAULT_MONTHLY_CALLS, getUsage } from '../services/llm';
import { getSettings, getStatus, saveSettings, validateSettings } from '../store/settings';
import type { Settings } from '../store/settings';
import { PAUSED_MESSAGE, adminPaused, pauseState, setPaused } from '../store/pause';
import { currentCloudId, productOfContext } from '../store/product';
import { usageInMonth, usageOn } from '../store/usage';
import { SqlIndex, audit, recentAudit } from '../store/sql';
import { ensureIndexed, startCrawl } from '../ingest/indexer';
import { jira } from '../ingest/clients';
import demoSettings from '../../seed/settings.json';
import { decisionForViewer } from '../services/decisions';
import { reproposalForViewer } from '../services/reproposal';
import { runbookForViewer } from '../services/runbook';
import { meetingForViewer } from '../services/meetings';
import { problemHistory } from '../services/history';
import { createProblem, linkToProblem, proposalForViewer } from '../services/problems';
import { forPortal, isPublished, listKnownIssues, setPublished } from '../services/known';
import { planForViewer } from '../services/plan';
import { buildFacts, insightsForViewer, trendForViewer } from '../services/insights';
import { checkPromiseAgeing, lastAgeingRun } from '../services/ageing';
import { rulesForViewer } from '../services/change';
import { analyseChangeRisk, changeRiskForViewer } from '../services/changerisk';
import { duplicateHint, duplicateWarningState, setDuplicateWarning } from '../services/duplicate';
import { createGroupProblem, linkGroupToProblem, queueViewForViewer } from '../services/queue';
import { approvalForViewer, approve, dismiss } from '../services/approval';
import { notifyScrumMaster } from '../services/notify';
import { fixTrails } from '../services/graph';
import { applyHandoff, prepareHandoff } from '../services/handoff';

const resolver = new Resolver();
const index = new SqlIndex();

const issueKeyOf = (context: any): string | undefined => context?.extension?.issue?.key;
const accountOf = (context: any): string => context?.accountId ?? '';

/**
 * Issue panel: the stored analysis of this issue, filtered to what the viewer can open.
 * A view never re-runs the match: the analysis is made when the issue is created or changed (trigger),
 * once on the first view of an issue the trigger never saw, or when someone clicks "Re-check".
 */
resolver.define('getRelated', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try {
    if (!(await readAnalysis(key))) {
      if (await adminPaused()) return { error: PAUSED_MESSAGE };
      const state = await ensureIndexed();
      if (state === 'started' || state === 'running') return { indexing: true };
      if (state === 'unconfigured') return { unconfigured: true };
    }
    const { analysis, visible } = await analysisForViewer(key);
    return { result: visible, analysedAt: analysis.at, paused: await adminPaused().catch(() => false) };
  } catch (e: any) {
    console.error('getRelated failed', e);
    return { error: String(e?.message ?? e) };
  }
});

/** Panel: what Teamwork Graph shows for the open promises (linked pull requests, owner's team), as the viewer. */
resolver.define('getFixTrails', async ({ payload, context }) => {
  try {
    const keys = Array.isArray(payload?.keys) ? payload.keys.map(String) : [];
    return { trails: await fixTrails(keys, String((context as any)?.cloudId ?? currentCloudId() ?? '')) };
  } catch (e: any) { console.warn('getFixTrails failed', e); return { trails: [] }; }
});

/** Panel button "Re-check": analyse this issue again now (match and, if the evidence changed, the brief). */
resolver.define('recheck', async ({ context }) => {
  if (await adminPaused()) return { error: PAUSED_MESSAGE };
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try {
    const analysis = await analyse(key, { brief: true });
    return { result: await onlyVisible(analysis.result), analysedAt: analysis.at };
  } catch (e: any) {
    console.error('recheck failed', e);
    return { error: String(e?.message ?? e) };
  }
});

/** Triage brief: stored with the analysis (written when the issue was analysed); written now only if missing. */
resolver.define('getTriageBrief', async ({ payload, context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try {
    const b = await briefForViewer(key, payload?.create === true);
    return b === null ? { notApplicable: true } : b ?? { missing: true };
  }
  catch (e: any) { console.error('getTriageBrief failed', e); return { error: String(e?.message ?? e) }; }
});

/** Panel button: draft of the ticket that fixes the root cause. Only a draft: nothing is created here. */
resolver.define('getFixDraft', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return await draftForViewer(key); }
  catch (e: any) { console.error('getFixDraft failed', e); return { error: String(e?.message ?? e) }; }
});

/** Triage card: the case for this issue (state, suggested experts, answers so far). */
resolver.define('getCase', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return { case: (await caseForViewer(key)) ?? null, me: accountOf(context) }; }
  catch (e: any) { console.error('getCase failed', e); return { error: String(e?.message ?? e) }; }
});

/** Triage card buttons: the viewer's own answer. The click is the confirmation; it is recorded as the viewer. */
resolver.define('respondToTriage', async ({ payload, context }) => {
  const key = issueKeyOf(context);
  const answer = payload?.answer;
  if (!key || !['same', 'related', 'not-mine'].includes(answer)) return { error: 'Choose same, related or not mine.' };
  try {
    const c = await respond(key, accountOf(context), { answer, suggest: typeof payload?.suggest === 'string' ? payload.suggest : undefined });
    // "Same problem": the fix-ticket draft is attached right away, ready for the scrum master.
    const draft = answer === 'same' ? await draftForViewer(key).catch(() => undefined) : undefined;
    if (answer === 'same') await notifyScrumMaster(key, c).catch((e) => console.warn(`deja-vu: scrum master ping on ${key} failed`, e));
    return { case: c, draft };
  } catch (e: any) { return { error: String(e?.message ?? e) }; }
});

// ---------- queue page (item 11) ----------

const projectOf = (context: any, payload: any): string => String(context?.extension?.project?.key ?? payload?.project ?? '').toUpperCase();

/** Queue page: open incidents grouped by known cause, as the viewer may see them. Read only. */
resolver.define('getQueueGroups', async ({ payload, context }) => {
  try { return { view: await queueViewForViewer(projectOf(context, payload)) }; }
  catch (e: any) { console.error('getQueueGroups failed', e); return { error: String(e?.message ?? e) }; }
});

/** Queue page: link a group's open tickets to its Problem (the click is the confirmation; done as the viewer). */
resolver.define('linkQueueGroup', async ({ payload, context }) => {
  if (await adminPaused()) return { error: PAUSED_MESSAGE };
  try { return { result: await linkGroupToProblem(projectOf(context, payload), String(payload?.problem ?? ''), accountOf(context)) }; }
  catch (e: any) { console.error('linkQueueGroup failed', e); return { error: String(e?.message ?? e) }; }
});

/** Queue page: create the group's Problem and link its incidents (the Problem card's rules; done as the viewer). */
resolver.define('createQueueProblem', async ({ payload, context }) => {
  if (await adminPaused()) return { error: PAUSED_MESSAGE };
  try { return { result: await createGroupProblem(projectOf(context, payload), String(payload?.problem ?? ''), accountOf(context)) }; }
  catch (e: any) { console.error('createQueueProblem failed', e); return { error: String(e?.message ?? e) }; }
});

/** Create screen (item 3): the duplicate hint for what the person typed. Runs as them; nothing is stored. */
resolver.define('getDuplicateHint', async ({ payload }) => {
  try {
    const hint = (await duplicateHint(payload ?? {})) ?? null;
    // Diagnostics without the person's text: only sizes, the issue type and whether a hint was found.
    console.info(`deja-vu: duplicate check (${String(payload?.summary ?? '').length}-char summary, ${payload?.issueTypeName || 'no type'}): ${hint ? 'hint shown' : 'no hint'}`);
    return { hint };
  }
  catch (e: any) { console.warn('getDuplicateHint failed', e); return { hint: null }; }
});

/** Admin page: turn the create-screen duplicate warning on (for the indexed projects) or off. Jira admins only. */
resolver.define('setDuplicateWarning', async ({ payload, context }) => {
  if (!(await isJiraAdminHere(context))) return { error: JIRA_ADMIN_ONLY };
  try {
    const state = await setDuplicateWarning(payload?.enabled === true);
    await audit(accountOf(context), state ? 'duplicate-warning-on' : 'duplicate-warning-off', state ? state.projects.join(',') : '-', state ?? {}).catch(() => undefined);
    return { state: state ?? null };
  }
  catch (e: any) { console.error('setDuplicateWarning failed', e); return { error: String(e?.message ?? e) }; }
});

/** Change-risk card (item 10): what history says about this change request, as the viewer may see it. Read only. */
resolver.define('getChangeRisk', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return { risk: (await changeRiskForViewer(key)) ?? null }; }
  catch (e: any) { console.warn('getChangeRisk failed', e); return { risk: null }; }
});

/** Change-risk card "Re-check": assess again now (the issue's match is reused). */
resolver.define('recheckChangeRisk', async ({ context }) => {
  if (await adminPaused()) return { error: PAUSED_MESSAGE };
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { await analyseChangeRisk(key); return { risk: (await changeRiskForViewer(key)) ?? null }; }
  catch (e: any) { console.error('recheckChangeRisk failed', e); return { error: String(e?.message ?? e) }; }
});

/** Approval card: defaults, the draft, the target project's sprints and what the viewer may do. Read only. */
resolver.define('getApproval', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return { approval: await approvalForViewer(key) }; }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
});

/** Approval card: the scrum master's click creates (or reuses) the fix ticket as them. The click is the confirmation. */
resolver.define('approveFix', async ({ payload, context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  const sprintId = Number.isInteger(payload?.sprintId) ? payload.sprintId : undefined;
  try {
    return { result: await approve(key, accountOf(context), { title: typeof payload?.title === 'string' ? payload.title : undefined, assigneeId: typeof payload?.assigneeId === 'string' ? payload.assigneeId : undefined, sprintId, reuse: payload?.reuse === true }) };
  } catch (e: any) { console.error('approveFix failed', e); return { error: String(e?.message ?? e) }; }
});

/** Approval card: close the case without a ticket. */
resolver.define('dismissCase', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return { case: await dismiss(key, accountOf(context)) }; }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
});

/** Problem card: propose a Problem record (or show the one that covers this problem). Read only. */
resolver.define('getProblem', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return {};
  try { return { proposal: await proposalForViewer(key) }; }
  catch (e: any) { console.warn('getProblem failed', e); return {}; }
});

/** Problem card button (after the confirm dialog): create the Problem as the viewer and link the incidents. */
resolver.define('createProblem', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return await createProblem(key, accountOf(context)); }
  catch (e: any) { console.error('createProblem failed', e); return { error: String(e?.message ?? e) }; }
});

resolver.define('linkToProblem', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return await linkToProblem(key, accountOf(context)); }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
});

// ---------- insights page ----------

resolver.define('getInsights', async ({ payload }) => {
  try {
    const [insights, rules] = await Promise.all([insightsForViewer(payload?.refresh === true && !(await adminPaused())), rulesForViewer().catch(() => [])]);
    return { insights: { ...insights, rules } };
  } catch (e: any) { console.error('getInsights failed', e); return { error: String(e?.message ?? e) }; }
});

// ---------- dashboard gadget ----------

resolver.define('getGadgetTrend', async () => {
  try { return { data: await trendForViewer() }; }
  catch (e: any) { console.error('getGadgetTrend failed', e); return { error: String(e?.message ?? e) }; }
});

// ---------- sprint / backlog memory ----------

/** "Before you start": the sprint in context (sprint action), else the open backlog of the board's project. */
resolver.define('getPlan', async ({ payload, context }) => {
  const ext: any = (context as any)?.extension ?? {};
  const sprintId = payload?.sprintId ?? ext.sprint?.id ?? ext.sprintId;
  const project = payload?.project ?? ext.project?.key;
  try { return { report: await planForViewer({ sprintId, project }) }; }
  catch (e: any) { console.error('getPlan failed', e); return { error: String(e?.message ?? e) }; }
});

// ---------- portal deflection ----------

/** Portal request form: published known issues only (an agent chose to show each one), no internal keys. */
resolver.define('getKnownIssues', async ({ context }) => {
  try {
    const ext: any = (context as any)?.extension ?? {};
    const project = (ext.project?.key ?? ext.portal?.projectKey ?? ext.serviceDesk?.projectKey) as string | undefined;
    const all = await listKnownIssues(project);
    // Without the portal's project, show known issues only when they all belong to one project: never another desk's.
    if (!project && new Set(all.map((k) => k.project)).size > 1) {
      console.warn('deja-vu: portal context has no project and known issues span several projects; showing none');
      return { items: [] };
    }
    return { items: all.map(forPortal) };
  } catch (e: any) { console.warn('getKnownIssues failed', e); return { items: [] }; }
});

resolver.define('getPublished', async ({ context }) => {
  const key = issueKeyOf(context);
  return key ? { published: await isPublished(key) } : {};
});

/** Panel button: show (or stop showing) this incident on the customer portal as a known issue. */
resolver.define('setPublished', async ({ payload, context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { await setPublished(key, payload?.on === true, accountOf(context)); return { ok: true }; }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
});

/** Panel button: link the selected past occurrences to this issue. The click is the confirmation. */
resolver.define('linkRepeats', async ({ payload, context }) => {
  const key = issueKeyOf(context);
  const targets: string[] = Array.isArray(payload?.keys) ? payload.keys : [];
  if (!key || !targets.length) return { error: 'Nothing to link.' };
  try { return { ok: true, ...(await linkAsRelated(key, targets, accountOf(context))) }; }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
});

/** Panel button: escalate one stale action item to its owner. The click (and the confirm dialog) is the confirmation. */
resolver.define('escalate', async ({ payload, context }) => {
  const actionKey = typeof payload?.actionKey === 'string' ? payload.actionKey : '';
  if (!actionKey) return { error: 'No action item given.' };
  try { return { ok: true, ...(await escalate(actionKey, issueKeyOf(context), undefined, accountOf(context))) }; }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
});

/** Panel on a fix ticket: the history block Foretold would write, and whether the viewer may write it / hand it off. */
resolver.define('getHandoff', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { const v = await prepareHandoff(key); delete v.input; return { view: v }; }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
});

/** Panel button (after the preview and a confirm dialog): write the history, and assign to the Jira Coding Agent if asked. */
resolver.define('applyHandoff', async ({ payload, context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return { ok: true, ...(await applyHandoff(key, payload?.assign === true, accountOf(context))) }; }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
});

/** Glance flyout: exactly what the badge counted for this viewer (same stored row, same permission filter). */
resolver.define('getBadgeDetail', async ({ context }) => {
  const key = issueKeyOf(context);
  if (!key) return { error: 'No issue in context.' };
  try { return { detail: await badgeDetail(key) }; }
  catch (e: any) { console.error('getBadgeDetail failed', e); return { error: String(e?.message ?? e) }; }
});

// ---------- Confluence: decision banner and the history macro ----------

const pageIdOf = (context: any): string | undefined => context?.extension?.content?.id ? String(context.extension.content.id) : undefined;

/** Page banner: the stored decision health of this page for the viewer (nothing for pages that are not decisions),
 * whether it re-proposes a rejected idea (item 16; proposals only), runbook health (item 17; runbooks only), and
 * meeting action items that already have tickets (item 19; meeting notes only). */
resolver.define('getDecision', async ({ context }) => {
  const id = pageIdOf(context);
  if (!id) return {};
  const [health, reproposal, runbook, meeting, paused] = await Promise.all([
    decisionForViewer(id).catch((e) => { console.warn(`getDecision ${id} failed`, e); return undefined; }),
    reproposalForViewer(id).catch((e) => { console.warn(`re-proposal ${id} failed`, e); return undefined; }),
    runbookForViewer(id).catch((e) => { console.warn(`runbook ${id} failed`, e); return undefined; }),
    meetingForViewer(id).catch((e) => { console.warn(`meeting ${id} failed`, e); return undefined; }),
    adminPaused().catch(() => false),
  ]);
  return { health, reproposal, runbook, meeting, paused };
});

/** Macro "history of this problem": the configured incident, else the incident the page is about. */
resolver.define('getProblemHistory', async ({ payload, context }) => {
  try {
    const r = await problemHistory({ issueKey: typeof payload?.issueKey === 'string' ? payload.issueKey : undefined, pageId: pageIdOf(context) });
    return 'none' in r ? { none: r.none } : { history: r };
  } catch (e: any) { console.error('getProblemHistory failed', e); return { error: String(e?.message ?? e) }; }
});

// ---------- triage board (global page) ----------

/** Every triage case the viewer can open, with counts and the time-saved estimate. */
resolver.define('getBoard', async () => {
  try { return { board: await triageBoard() }; }
  catch (e: any) { console.error('getBoard failed', e); return { error: String(e?.message ?? e) }; }
});

// ---------- admin page ----------

resolver.define('adminStatus', async ({ context }) => {
  if (!(await isAdminHere(context))) return { error: ADMIN_ONLY };
  const [settings, status, kinds, auditRows, llmUsage, ageing, duplicateWarning] = await Promise.all([getSettings(), getStatus(), index.countsByKind().catch(() => ({})), recentAudit(10).catch(() => []), getUsage().catch(() => undefined), lastAgeingRun().catch(() => undefined), duplicateWarningState().catch(() => undefined)]);
  const [pause, usageToday, usageMonth] = await Promise.all([pauseState(true), usageOn(), usageInMonth().catch(() => undefined)]);
  return {
    product: productOfContext(context),
    settings, status, kinds, audit: auditRows, badgeEnabled: settings.badgeEnabled !== false, ageing, duplicateWarning: duplicateWarning ?? null,
    cost: { pause, today: usageToday, month: usageMonth?.total, days: usageMonth?.days.slice(0, 7) ?? [] },
    llm: { enabled: settings.llmEnabled !== false, cap: settings.llmMonthlyCalls ?? DEFAULT_MONTHLY_CALLS, usage: llmUsage },
  };
});

/** Saves settings; when the badge switch or the indexed projects change, shown glances are brought in line. */
async function applySettings(next: Settings): Promise<void> {
  const prev = await getSettings();
  await saveSettings(next);
  const wasOn = prev.badgeEnabled !== false, isOn = next.badgeEnabled !== false;
  if (wasOn && !isOn) await queueBadges({ op: 'clear' });
  else if ((!wasOn && isOn) || (isOn && prev.jiraProjects.join() !== next.jiraProjects.join())) await queueBadges({});
}

resolver.define('saveSettings', async ({ payload, context }) => {
  if (!(await isAdminHere(context))) return { error: ADMIN_ONLY };
  let parsed: unknown;
  try { parsed = typeof payload?.json === 'string' ? JSON.parse(payload.json) : payload?.settings; }
  catch (e: any) { return { error: `Not valid JSON: ${e.message}` }; }
  const v = validateSettings(parsed);
  if (!v.ok) return { error: v.error };
  await applySettings(v.settings);
  return { ok: true, settings: v.settings };
});

/** Admin switch for the issue badge alone; the rest of the app stays on. */
resolver.define('setBadgeEnabled', async ({ payload, context }) => {
  if (!(await isJiraAdminHere(context))) return { error: JIRA_ADMIN_ONLY };
  const current = await getSettings();
  const next: Settings = { ...current, badgeEnabled: payload?.enabled === false ? false : undefined };
  await applySettings(next);
  return { ok: true, badgeEnabled: next.badgeEnabled !== false, settings: next };
});

/** One click for a fresh demo site: the Fernway projects, space, date field and service aliases. */
// Promise ageing (item 30) now instead of at the weekly run. In "notify" mode this posts comments, so only a Jira
// administrator may run it.
resolver.define('checkPromiseAgeingNow', async ({ context }) => {
  if (await adminPaused()) return { error: PAUSED_MESSAGE };
  if (!(await isJiraAdminHere(context))) return { error: JIRA_ADMIN_ONLY };
  await checkPromiseAgeing(await buildFacts());
  return { ok: true, ageing: await lastAgeingRun() };
});

/**
 * Who may use the admin page's switches. In Jira: a Jira administrator (checked). In Confluence: the call must come
 * from the Confluence admin page (confluence:globalSettings), which Confluence shows only to its administrators; the
 * module type is set by Forge, not by the browser. Any other module is refused.
 */
async function isAdminHere(context: any): Promise<boolean> {
  const type = String(context?.extension?.type ?? '');
  if (type === 'confluence:globalSettings') return true;
  if (type !== 'jira:adminPage') { console.warn(`deja-vu: admin action refused from module type "${type || 'unknown'}"`); return false; } // panels, banners, Rovo, gadgets
  return jira.isJiraAdmin().catch(() => false);
}

/** Jira-only switches (badge, create-screen warning, promise check): from the Jira admin page, by a Jira admin. */
async function isJiraAdminHere(context: any): Promise<boolean> {
  return String(context?.extension?.type ?? '') === 'jira:adminPage' && isAdminHere(context);
}

const ADMIN_ONLY = 'Only an administrator can do this, from the Foretold admin page.';
const JIRA_ADMIN_ONLY = 'Only a Jira administrator can do this, from the Foretold admin page in Jira settings.';

/** Cost guardrails: pause or resume Foretold in this install (Jira and Confluence each have their own). Admins only; audited. */
resolver.define('setPaused', async ({ payload, context }) => {
  if (!(await isAdminHere(context))) return { error: ADMIN_ONLY };
  const paused = payload?.paused === true;
  const state = await setPaused(paused, accountOf(context));
  await audit(accountOf(context), paused ? 'pause' : 'resume', 'deja-vu', {}).catch(() => undefined);
  console.info(`deja-vu: ${paused ? 'paused' : 'resumed'} by an admin`);
  return { pause: state };
});

resolver.define('useDemoSettings', async ({ context }) => {
  if (!(await isAdminHere(context))) return { error: ADMIN_ONLY };
  const v = validateSettings(demoSettings);
  if (!v.ok) return { error: v.error };
  await applySettings({ ...v.settings, badgeEnabled: (await getSettings()).badgeEnabled });
  return { ok: true, settings: v.settings };
});

resolver.define('indexNow', async ({ payload, context }) => {
  if (!(await isAdminHere(context))) return { error: ADMIN_ONLY };
  const pause = await pauseState(true);
  if (pause.paused && pause.reason === 'admin') return { error: PAUSED_MESSAGE };
  // The queue worker would skip the job and leave "running" behind, blocking new runs: refuse up front instead.
  if (pause.paused) return { error: `Background work is paused until ${(pause.until ?? '').slice(0, 16).replace('T', ' ')} UTC: today's SQL write budget (${pause.budget}) is used up. Raise "sqlDailyWriteBudget" in the settings first.` };
  const started = await startCrawl(payload?.mode === 'recent' ? 'recent' : 'full');
  return started ? { ok: true } : { error: 'Indexing is already running.' };
});

export const handler = resolver.getDefinitions();
