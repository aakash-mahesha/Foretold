// Scrum master approval of a triage case: the rules, pure (the eval tests them). The service
// (src/services/approval.ts) reads the facts, creates or moves the ticket as the approving person, and records it.
//
//   - Only a case waiting for approval can be approved or dismissed, so two clicks never make two tickets.
//   - Target project: the setting triageFixProject, else the project of this problem's open promises, else the
//     incident's own project.
//   - Assignee: the expert who took it ("Same problem, I'll take it"), changeable on the card.
//   - Reuse: when the draft found an open promise that already covers the fix, the card offers to move that promise
//     into the sprint instead of creating a duplicate.
//   - Permission (checked as the person clicking, by Jira): a sprint needs Manage sprints, the backlog needs Create issues.

import type { FixDraft, TriageCase } from './triage';

export interface ApprovalDefaults {
  project: string;
  assigneeId?: string;
  assigneeName?: string;
  reuseKey?: string;
  title: string;
}

const projectOf = (key: string) => key.split('-')[0];

export function approvalDefaults(c: TriageCase, draft: FixDraft | undefined, opts: { fixProject?: string; promiseKeys: string[] }): ApprovalDefaults {
  const fromPromises = opts.promiseKeys.map(projectOf).find((p) => p !== projectOf(c.issueKey)) ?? opts.promiseKeys.map(projectOf)[0];
  return {
    project: (opts.fixProject || fromPromises || projectOf(c.issueKey)).toUpperCase(),
    assigneeId: c.owner?.accountId,
    assigneeName: c.owner?.name,
    reuseKey: draft?.reuseKey,
    title: draft?.title ?? `Fix the root cause of ${c.issueKey}`,
  };
}

/** Why this case cannot be approved now, or undefined when it can. */
export function notApprovable(c: TriageCase | undefined, issueKey: string): string | undefined {
  if (!c) return `${issueKey} has no triage case.`;
  if (c.state === 'done') return `${issueKey} was already approved${c.approval?.createdKey ? ` (${c.approval.createdKey})` : ''}.`;
  if (c.state === 'dismissed') return `The triage of ${issueKey} was dismissed.`;
  if (c.state !== 'awaiting-approval') return `Nobody has taken ${issueKey} yet: an expert answers "Same problem, I'll take it" first.`;
  return undefined;
}

export interface ApproverPermissions { createIssues: boolean; manageSprints: boolean }

/** Whether this person may approve into the chosen place (a sprint, or the backlog when sprintId is undefined). */
export function mayApprove(p: ApproverPermissions, sprintId: number | undefined, reuse: boolean): { ok: true } | { ok: false; why: string } {
  if (sprintId !== undefined && !p.manageSprints) return { ok: false, why: 'Adding to a sprint needs the Manage sprints permission in the target project.' };
  if (!reuse && !p.createIssues) return { ok: false, why: 'Creating the ticket needs the Create issues permission in the target project.' };
  return { ok: true };
}

/** Earlier occurrences and the incident itself, linked to the new ticket (a few, Jira keys only). */
export function linkTargets(issueKey: string, repeatKeys: string[], max = 5): string[] {
  return [...new Set([issueKey, ...repeatKeys.filter((k) => /^[A-Z][A-Z0-9]+-\d+$/.test(k))])].slice(0, max);
}
