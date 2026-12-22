// Expert pings on new issues (setting triageNotify = "notify"). Called by the issue trigger after the analysis.
//
// The rules are in src/core/notify.ts. Here: read the facts, keep only experts who can open the issue, post one
// short comment as the app, and record it (once per issue, a per-person daily count, the audit log).
// The comment never includes the brief or the evidence: the history stays in the panel, filtered for each viewer.

import { kvs } from '@forge/kvs';
import { planNotification, notifyReason } from '../core/notify';
import type { Expert, TriageCase } from '../core/triage';
import { jira } from '../ingest/clients';
import { audit } from '../store/sql';
import { getSettings } from '../store/settings';
import type { Analysis } from './triage';

const NOTIFIED = (issueKey: string) => `triage-notified:${issueKey}`;
const SENT = (accountId: string) => `triage-pings:${accountId}`; // { day, count }: one record per person

export interface NotifyOutcome { pinged: string[]; skipped?: string }

export async function notifyExperts(issueKey: string, analysis: Analysis, created: boolean): Promise<NotifyOutcome> {
  const settings = await getSettings();
  const experts = analysis.experts ?? [];
  const day = new Date().toISOString().slice(0, 10);
  const q = analysis.result.query;

  // Cheap checks first: in "suggest" mode (the default), on an edit, or without a repeat, nothing else is read.
  if ((settings.triageNotify ?? 'suggest') !== 'notify') return { pinged: [], skipped: 'mode is suggest' };
  if (!created || q.kind !== 'incident' || analysis.result.recurrence.count < 1 || !experts.length) return { pinged: [], skipped: 'not a new repeat incident' };

  const issue = await jira.issue(issueKey, ['reporter'], 'app');
  const f = issue.fields ?? {};
  // Only experts who can open the issue (a mention of someone who cannot see it still shows their name).
  const viewable: Expert[] = [];
  for (const e of experts) if (e.accountId && (await jira.userCanView(e.accountId, issueKey).catch(() => false))) viewable.push(e);
  const countToday = async (id: string) => { const r = await kvs.get<{ day: string; count: number }>(SENT(id)); return r?.day === day ? r.count : 0; };
  const sentToday = Object.fromEntries(await Promise.all(viewable.map(async (e) => [e.accountId!, await countToday(e.accountId!)] as const)));

  const plan = planNotification({
    mode: settings.triageNotify ?? 'suggest', projects: settings.triageNotifyProjects ?? [], created,
    project: f.project?.key ?? issueKey.split('-')[0], kind: q.kind, priority: f.priority?.name,
    repeats: analysis.result.recurrence.count, experts: viewable,
    reporterId: f.reporter?.accountId, assigneeId: f.assignee?.accountId,
    alreadyNotified: !!(await kvs.get(NOTIFIED(issueKey))), sentToday,
  });
  if (plan.skipped) {
    console.info(`deja-vu: no expert ping on ${issueKey}: ${plan.skipped}`);
    return { pinged: [], skipped: plan.skipped };
  }

  // Mark first, so a retried or duplicate event can never ping twice.
  await kvs.set(NOTIFIED(issueKey), { at: new Date().toISOString(), to: plan.ping.map((e) => e.accountId) });

  const paragraphs: any[] = [];
  for (const e of plan.ping) {
    const keys = e.reasons[0]?.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? [];
    const visible = new Set<string>();
    for (const k of keys) if (await jira.userCanView(e.accountId!, k).catch(() => false)) visible.add(k);
    paragraphs.push({ type: 'paragraph', content: [
      { type: 'mention', attrs: { id: e.accountId, text: `@${e.name}` } },
      { type: 'text', text: ` Foretold thinks you have seen this before: ${notifyReason(e, (k) => visible.has(k))}.` },
    ] });
  }
  paragraphs.push({ type: 'paragraph', content: [{ type: 'text', text: 'Open the Foretold panel on this issue to answer: same problem, related, or not yours. Posted automatically (admin setting triageNotify).', marks: [{ type: 'em' }] }] });
  await jira.comment(issueKey, { type: 'doc', version: 1, content: paragraphs }, 'app');

  for (const e of plan.ping) await kvs.set(SENT(e.accountId!), { day, count: (sentToday[e.accountId!] ?? 0) + 1 });
  await audit('app', 'triage-notify', issueKey, { to: plan.ping.map((e) => ({ accountId: e.accountId, name: e.name, reason: e.reasons[0] })) }).catch((e) => console.warn('deja-vu: audit failed', e));
  console.info(`deja-vu: pinged ${plan.ping.map((e) => e.name).join(', ')} on ${issueKey}`);
  return { pinged: plan.ping.map((e) => e.name) };
}

const SM_NOTIFIED = (issueKey: string) => `triage-sm-notified:${issueKey}`;

/**
 * When an expert takes a case (awaiting approval), ping the scrum master once: the setting triageScrumMaster (a name
 * or account id), else the lead of the project the fix goes to. Only in "notify" mode; never the person who took it
 * (they know), and only someone who can open the issue. The comment names no evidence.
 */
export async function notifyScrumMaster(issueKey: string, c: TriageCase): Promise<string | undefined> {
  const settings = await getSettings();
  if ((settings.triageNotify ?? 'suggest') !== 'notify' || c.state !== 'awaiting-approval') return undefined;
  if (settings.triageNotifyProjects?.length && !settings.triageNotifyProjects.includes(issueKey.split('-')[0])) return undefined;
  if (await kvs.get(SM_NOTIFIED(issueKey))) return undefined;
  const fixProject = settings.triageFixProject ?? issueKey.split('-')[0];
  const sm = settings.triageScrumMaster ? await jira.findUser(settings.triageScrumMaster) : await jira.projectLead(fixProject);
  if (!sm || sm.accountId === c.owner?.accountId) return undefined;
  if (!(await jira.userCanView(sm.accountId, issueKey).catch(() => false))) return undefined;
  await kvs.set(SM_NOTIFIED(issueKey), { at: new Date().toISOString(), to: sm.accountId });
  await jira.comment(issueKey, { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [
      { type: 'mention', attrs: { id: sm.accountId, text: `@${sm.name}` } },
      { type: 'text', text: ` ${c.owner?.name ?? 'An expert'} took this (same problem as before). The fix ticket is drafted and waits for your approval in the Foretold panel.` },
    ] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Posted automatically (admin setting triageNotify).', marks: [{ type: 'em' }] }] },
  ] }, 'app');
  await audit('app', 'triage-notify-scrum-master', issueKey, { to: sm.accountId, owner: c.owner?.accountId }).catch(() => undefined);
  return sm.name;
}
