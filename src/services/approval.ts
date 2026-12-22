// Scrum master approval card: what the card shows, and the approve / dismiss clicks.
//
// Every write runs as the person clicking (asUser), so Jira's own permissions decide and Jira's history shows a
// person, not the app. Rules are in src/core/approval.ts. Sprints come from the target project's own scrum boards;
// with none (kanban teams, or no Jira Software), the ticket goes to the backlog.

import { kvs } from '@forge/kvs';
import { approvalDefaults, linkTargets, mayApprove, notApprovable } from '../core/approval';
import type { ApprovalDefaults, ApproverPermissions } from '../core/approval';
import type { FixDraft, TriageCase } from '../core/triage';
import { jira } from '../ingest/clients';
import { audit } from '../store/sql';
import { getSettings } from '../store/settings';
import { closeCase, getCase } from './cases';
import { analysisForViewer, draftForViewer } from './triage';

export interface ApprovalView {
  defaults: ApprovalDefaults;
  draft?: FixDraft;
  boards: { boardId: number; board: string; sprints: { id: number; name: string; state: string }[] }[];
  permissions: ApproverPermissions;
}

export interface ApproveInput {
  title?: string;
  assigneeId?: string;
  sprintId?: number;
  reuse?: boolean; // move the open promise (defaults.reuseKey) instead of creating a ticket
}

const LOCK = (issueKey: string) => `triage-approving:${issueKey}`;

async function prepare(issueKey: string): Promise<{ c: TriageCase; defaults: ApprovalDefaults; draft?: FixDraft; repeats: string[] }> {
  const c = await getCase(issueKey);
  const why = notApprovable(c, issueKey);
  if (why) throw new Error(why);
  const [{ visible }, settings, d] = await Promise.all([analysisForViewer(issueKey), getSettings(), draftForViewer(issueKey).catch(() => undefined)]);
  const promiseKeys = visible.debt.filter((x) => x.promised !== false && x.status !== 'done').map((x) => x.key);
  const defaults = approvalDefaults(c!, d?.draft, { fixProject: settings.triageFixProject, promiseKeys });
  return { c: c!, defaults, draft: d?.draft, repeats: visible.recurrence.items.map((h) => h.key) };
}

/** What the card shows for this viewer: defaults, the draft, the target project's sprints, and what they may do. */
export async function approvalForViewer(issueKey: string): Promise<ApprovalView> {
  const { defaults, draft } = await prepare(issueKey);
  const [boards, perms] = await Promise.all([
    jira.scrumSprints(defaults.project, 'user').catch(() => []),
    jira.myPermissions(defaults.project, ['CREATE_ISSUES', 'MANAGE_SPRINTS_PERMISSION']).catch(() => ({} as Record<string, boolean>)),
  ]);
  return { defaults, draft, boards, permissions: { createIssues: !!perms.CREATE_ISSUES, manageSprints: !!perms.MANAGE_SPRINTS_PERMISSION } };
}

const text = (t: string) => ({ type: 'text', text: t });
const para = (...content: any[]) => ({ type: 'paragraph', content });

function description(draft: FixDraft | undefined, issueKey: string, site: string): unknown {
  const content: any[] = [];
  for (const line of (draft?.description ?? '').split('\n').filter(Boolean)) content.push(para(text(line)));
  if (draft?.steps.length) content.push({ type: 'orderedList', content: draft.steps.map((s) => ({ type: 'listItem', content: [para(text(s))] })) });
  content.push(para({ type: 'text', text: `From the triage of ${issueKey}, approved with Foretold.`, marks: [{ type: 'link', attrs: { href: `${site}/browse/${issueKey}` } }] }));
  return { type: 'doc', version: 1, content };
}

/** Approve: create the fix ticket (or reuse the open promise), assign it, put it in the sprint, link it, close the case. */
export async function approve(issueKey: string, accountId: string, input: ApproveInput): Promise<{ key: string; url: string; created: boolean; sprint?: string; linked: string[]; case: TriageCase }> {
  if (!accountId) throw new Error('Could not tell who is approving.');
  const { c, defaults, draft, repeats } = await prepare(issueKey);
  const reuse = !!input.reuse && !!defaults.reuseKey;
  const project = reuse ? defaults.reuseKey!.split('-')[0] : defaults.project;
  const perms = await jira.myPermissions(project, ['CREATE_ISSUES', 'MANAGE_SPRINTS_PERMISSION']);
  const ok = mayApprove({ createIssues: !!perms.CREATE_ISSUES, manageSprints: !!perms.MANAGE_SPRINTS_PERMISSION }, input.sprintId, reuse);
  if (!ok.ok) throw new Error(ok.why);

  // One approval at a time per case: a second click while the first runs is refused.
  const token = `${accountId}:${Date.now()}`;
  const held = await kvs.get<{ token: string; at: number }>(LOCK(issueKey));
  if (held && Date.now() - held.at < 60_000) throw new Error('This case is being approved right now. Refresh in a moment.');
  await kvs.set(LOCK(issueKey), { token, at: Date.now() });
  if ((await kvs.get<{ token: string }>(LOCK(issueKey)))?.token !== token) throw new Error('This case is being approved right now. Refresh in a moment.');

  try {
    const site = await jira.baseUrl();
    const assignee = input.assigneeId ?? defaults.assigneeId;
    let key: string;
    if (reuse) {
      key = defaults.reuseKey!;
      if (assignee) await jira.assign(key, assignee, 'user');
    } else {
      const typeId = (await jira.issueTypeId(project, /^task$/i)) ?? (await jira.issueTypeId(project, /^bug$/i));
      if (!typeId) throw new Error(`Project ${project} has no Task or Bug issue type.`);
      const title = (input.title ?? defaults.title).trim().slice(0, 250) || defaults.title;
      const fields: Record<string, unknown> = { project: { key: project }, issuetype: { id: typeId }, summary: title, description: description(draft, issueKey, site), labels: ['deja-vu-fix'] };
      if (assignee) fields.assignee = { id: assignee };
      key = (await jira.createIssue(fields, 'user')).key;
    }

    let sprint: string | undefined;
    if (input.sprintId !== undefined) {
      await jira.moveToSprint(input.sprintId, [key], 'user');
      const boards = await jira.scrumSprints(project, 'user').catch(() => []);
      sprint = boards.flatMap((b) => b.sprints).find((s) => s.id === input.sprintId)?.name ?? String(input.sprintId);
    }

    const linked: string[] = [];
    for (const k of linkTargets(issueKey, repeats)) {
      if (k === key) continue;
      try { await jira.link(key, k, 'user'); linked.push(k); } catch (e) { console.warn(`deja-vu: could not link ${key} to ${k}`, e); }
    }

    const closed = await closeCase(issueKey, { state: 'done', approval: { by: accountId, sprintId: input.sprintId, assignee, createdKey: key, at: new Date().toISOString() } });
    await audit(accountId, reuse ? 'triage-approve-reuse' : 'triage-approve', issueKey, { key, sprintId: input.sprintId, sprint, assignee, linked, owner: c.owner?.accountId }).catch((e) => console.warn('deja-vu: audit failed', e));
    console.info(`deja-vu: triage ${issueKey} approved by ${accountId}: ${reuse ? 'reused' : 'created'} ${key}${sprint ? ` in ${sprint}` : ' (backlog)'}`);
    return { key, url: `${site}/browse/${key}`, created: !reuse, sprint, linked, case: closed };
  } finally {
    await kvs.delete(LOCK(issueKey)).catch(() => undefined);
  }
}

/** Dismiss: close the case without a ticket (recorded as the person clicking). */
export async function dismiss(issueKey: string, accountId: string): Promise<TriageCase> {
  if (!accountId) throw new Error('Could not tell who is dismissing.');
  const c = await closeCase(issueKey, { state: 'dismissed', by: accountId });
  await audit(accountId, 'triage-dismiss', issueKey, { from: 'panel' }).catch((e) => console.warn('deja-vu: audit failed', e));
  return c;
}
