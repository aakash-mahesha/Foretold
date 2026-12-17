// Rovo agent actions (also exposed as MCP tools). Inputs are extracted by the LLM, so:
//   - the context (issue/page being viewed) wins over guessed inputs,
//   - write actions are two-step: without confirmed=true they only return a preview and change nothing,
//   - the acting user comes from the invocation context, never from inputs.

import type { DebtItem, Hit, RelatedResult } from '../core/match';
import { buildEvidence } from '../core/evidence';
import { respond } from '../services/cases';
import { caseForViewer, triageBoard } from '../services/triage';
import { escalate, fixDidNotStick, followupDebt, linkAsRelated, related } from '../services/related';

interface ActionPayload {
  context?: { jira?: { issueKey?: string }; confluence?: { contentId?: string } };
  [input: string]: unknown;
}
interface ActionContext { principal?: { accountId?: string }; accountId?: string }

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const yes = (v: unknown) => v === true || v === 'true';
const day = (iso: string) => iso.slice(0, 10);
const who = (c?: ActionContext) => c?.principal?.accountId ?? c?.accountId ?? '';

function brief(h: Hit) {
  return { key: h.key, title: h.title, url: h.url, kind: h.subkind ?? h.kind, status: h.statusText ?? h.status, date: day(h.occurredAt), score: h.score, why: h.reasons.map((r) => r.text) };
}
function debtBrief(d: DebtItem) {
  return { key: d.key, title: d.title, url: d.url, owner: d.assignee?.name ?? 'unassigned', ageDays: d.ageDays, overdueDays: d.overdueDays ?? 0, from: d.via, status: d.statusText ?? d.status };
}

export function summarize(r: RelatedResult) {
  return {
    about: { key: r.query.key, title: r.query.title, kind: r.query.kind, date: day(r.query.occurredAt), services: r.query.services },
    repeat: r.recurrence.count
      ? { occurrence: r.recurrence.count, inLast90Days: r.recurrence.last90Days, firstSeen: r.recurrence.firstSeen ? day(r.recurrence.firstSeen) : undefined,
          past: r.recurrence.items.map((h) => ({ ...brief(h), howItWasFixed: h.resolution })) }
      : 'No earlier occurrence of the same cause was found.',
    openFollowUps: r.debt.filter((d) => d.promised !== false).map(debtBrief),
    // Open work from other problems, reached only through a shared document: not this problem's promises.
    nearbyOpenWork: r.debt.filter((d) => d.promised === false).map(debtBrief),
    postmortems: r.postmortems.map(brief),
    readFirst: r.background.map(brief),
    alsoRelated: r.related.map(brief),
    note: `Deterministic match over ${r.stats.indexed} indexed items (${r.stats.candidates} compared). Every item lists why it matched.`,
  };
}

export async function findRelatedAction(payload: ActionPayload, context?: ActionContext) {
  const issueKey = str(payload.issueKey) ?? payload.context?.jira?.issueKey;
  const pageId = str(payload.pageId) ?? payload.context?.confluence?.contentId;
  const text = str(payload.description);
  try {
    const res = await related(issueKey ? { issueKey } : pageId ? { pageId } : { text }, 'user');
    return summarize(res);
  } catch (e: any) {
    return { error: String(e?.message ?? e), hint: 'Ask for an issue key (like OPS-51), a Confluence page, or a short description of the problem.', user: who(context) ? 'known' : 'unknown' };
  }
}

/** Evidence pack: the facts Rovo needs to explain the pattern, why fixes did not stick, and what to do now. */
export async function getEvidenceAction(payload: ActionPayload, context?: ActionContext) {
  const issueKey = str(payload.issueKey) ?? payload.context?.jira?.issueKey;
  const pageId = str(payload.pageId) ?? payload.context?.confluence?.contentId;
  const text = str(payload.description);
  const started = Date.now();
  try {
    const res = await related(issueKey ? { issueKey } : pageId ? { pageId } : { text }, 'user');
    const pack = buildEvidence(res);
    pack.fixDidNotStick = await fixDidNotStick(res);
    console.info(`deja-vu: get-evidence ${pack.subject.key}: ${pack.pattern ? `occurrence #${pack.pattern.occurrence}` : 'no repeat'}, ${pack.openPromises.length} open promises, ${pack.decisions.length} decisions, ${pack.fixDidNotStick.length} didn't-stick signals, ${pack.suggestedActions.length} suggested actions (${Date.now() - started} ms)`);
    return pack;
  } catch (e: any) {
    console.warn(`deja-vu: get-evidence failed for ${issueKey ?? pageId ?? 'description'}`, e);
    return { error: String(e?.message ?? e), hint: 'Ask for an issue key (like OPS-51), a Confluence page, or a short description of the problem.', user: who(context) ? 'known' : 'unknown' };
  }
}

export async function followupDebtAction(payload: ActionPayload) {
  const res = await followupDebt(str(payload.service));
  const byService: Record<string, number> = {};
  for (const i of res.items) for (const s of i.services.length ? i.services : ['(no service)']) byService[s] = (byService[s] ?? 0) + 1;
  return {
    service: res.service ?? 'all services', openActionItems: res.total,
    oldestFirst: res.items.slice(0, 15).map(debtBrief),
    perService: byService,
  };
}

export async function linkRelatedAction(payload: ActionPayload, context?: ActionContext) {
  const issueKey = str(payload.issueKey) ?? payload.context?.jira?.issueKey;
  const targets = (str(payload.relatedKeys) ?? '').split(/[\s,;]+/).filter(Boolean);
  if (!issueKey || !targets.length) return { error: 'Need the issue to link from (issueKey) and the issues to link (relatedKeys).' };
  if (!yes(payload.confirmed)) {
    return { preview: true, wouldLink: targets.map((t) => `${issueKey} relates to ${t}`), instruction: 'Nothing has been changed. Show this to the user and call again with confirmed=true only after they explicitly agree.' };
  }
  return { done: true, ...(await linkAsRelated(issueKey, targets, who(context))) };
}

export async function escalateAction(payload: ActionPayload, context?: ActionContext) {
  const actionKey = str(payload.actionItemKey);
  if (!actionKey) return { error: 'Need the action item key (actionItemKey).' };
  const contextKey = str(payload.incidentKey) ?? payload.context?.jira?.issueKey;
  if (!yes(payload.confirmed)) {
    return { preview: true, wouldComment: `On ${actionKey}: mention the assignee, say how long it has been open${contextKey ? ` and that ${contextKey} looks like a repeat` : ''}.`, instruction: 'Nothing has been changed. Show this to the user and call again with confirmed=true only after they explicitly agree.' };
  }
  return { done: true, ...(await escalate(actionKey, contextKey, str(payload.note), who(context))) };
}

const ANSWERS: Record<string, 'same' | 'related' | 'not-mine'> = {
  same: 'same', 'same problem': 'same', mine: 'same', take: 'same',
  related: 'related', different: 'related', 'not-mine': 'not-mine', 'not mine': 'not-mine', no: 'not-mine',
};

/** An expert's answer to a triage case, recorded as the acting user. Two-step like the other writes. */
export async function respondToTriageAction(payload: ActionPayload, context?: ActionContext) {
  const issueKey = str(payload.issueKey) ?? payload.context?.jira?.issueKey;
  const answer = ANSWERS[(str(payload.answer) ?? '').toLowerCase()];
  if (!issueKey || !answer) return { error: 'Need the issue (issueKey) and an answer: same, related or not-mine.' };
  const c = await caseForViewer(issueKey).catch(() => undefined);
  if (!c) return { error: `${issueKey} has no triage case: Déjà Vu found no earlier history for it.` };
  const words = { same: `"Same problem, I'll take it" (you become the owner of the fix ticket; the scrum master approves it next)`, related: '"Related, different cause"', 'not-mine': '"Not mine"' }[answer];
  if (!yes(payload.confirmed)) {
    return { preview: true, wouldRecord: `On ${issueKey} (now: ${c.state}), record your answer ${words}.`, instruction: 'Nothing has been changed. Show this to the user and call again with confirmed=true only after they explicitly agree.' };
  }
  try {
    const next = await respond(issueKey, who(context), { answer });
    return { done: true, issueKey, state: next.state, owner: next.owner?.name, answers: next.responses.map((r) => `${r.name ?? 'someone'}: ${r.answer}`) };
  } catch (e: any) { return { error: String(e?.message ?? e) }; }
}

/** "What's in triage today?" (no issue) or "Who should take OPS-53?" (one issue). Read-only. */
export async function getTriageAction(payload: ActionPayload) {
  const issueKey = str(payload.issueKey) ?? payload.context?.jira?.issueKey;
  try {
    if (issueKey) {
      const c = await caseForViewer(issueKey);
      if (!c) return { issueKey, triage: 'No triage case: Déjà Vu found no earlier history for this issue.' };
      return {
        issueKey, title: c.summary?.title, state: c.state, occurrence: c.summary?.occurrence, openPromises: c.summary?.openPromises,
        whoToAsk: c.experts.map((e) => ({ name: e.name, why: e.reasons })), owner: c.owner?.name,
        answers: c.responses.map((r) => ({ name: r.name, answer: r.answer, at: r.at.slice(0, 16) })),
      };
    }
    const b = await triageBoard();
    const open = b.cases.filter((c) => c.state === 'awaiting-expert' || c.state === 'awaiting-approval' || c.state === 'new');
    return {
      waitingForExpert: b.counts['awaiting-expert'] + b.counts.new, waitingForScrumMaster: b.counts['awaiting-approval'], done: b.counts.done,
      openCases: open.slice(0, 15).map((c) => ({ key: c.issueKey, title: c.summary?.title, occurrence: c.summary?.occurrence, state: c.state, asked: c.experts.map((e) => e.name), owner: c.owner?.name, lastActivity: c.updatedAt.slice(0, 16) })),
      estimate: `${b.hoursSaved} meeting hours saved (${b.settled} cases settled without a meeting x ${b.minutesPerCase} minutes, an assumption)`,
    };
  } catch (e: any) { return { error: String(e?.message ?? e) }; }
}
