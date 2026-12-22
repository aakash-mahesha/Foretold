// Rovo agent actions (also exposed as MCP tools). Inputs are extracted by the LLM, so:
//   - the context (issue/page being viewed) wins over guessed inputs,
//   - write actions are two-step: without confirmed=true they only return a preview and change nothing,
//   - the acting user comes from the invocation context, never from inputs.

import type { DebtItem, Hit, RelatedResult } from '../core/match';
import { buildEvidence } from '../core/evidence';
import { historyOutputs } from '../core/automation';
import { respond } from '../services/cases';
import { caseForViewer, triageBoard } from '../services/triage';
import { escalate, fixDidNotStick, followupDebt, linkAsRelated, related } from '../services/related';
import { decisionForViewer, listDecisions } from '../services/decisions';
import { createProblem, proposalForViewer } from '../services/problems';
import { planForViewer } from '../services/plan';
import { checkChangeForUser, deployWindowForUser } from '../services/change';
import { forViewer } from '../core/revisit';
import { confluence, jira } from '../ingest/clients';
import { fixTrails } from '../services/graph';

/** Bitbucket links carry {uuid} parts that break a markdown link; encode the braces so Rovo renders a short link. */
const safeUrl = (u?: string) => (u ? u.replace(/\{/g, '%7B').replace(/\}/g, '%7D') : undefined);
import { currentCloudId } from '../store/product';
import { notifyScrumMaster } from '../services/notify';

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

/**
 * Jira Automation action (item 22). Automation runs it as the rule's connection user, so only what that user can open
 * is counted. Returns the outputs declared in the manifest; a bad or missing key stops the rule with a message
 * (Automation emails it to the rule owner).
 */
export async function automationHistoryAction(payload: ActionPayload) {
  const issueKey = str(payload.issueKey)?.toUpperCase();
  if (!issueKey || !/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey)) return { errors: [{ message: `Foretold needs a work item key such as OPS-51 (got "${str(payload.issueKey) ?? ''}"). Use {{issue.key}}.` }] };
  try {
    const out = historyOutputs(await related({ issueKey }, 'user'));
    console.info(`deja-vu: automation history ${issueKey}: ${out.isRepeat ? `occurrence ${out.occurrence}` : 'no repeat'}, ${out.openPromises} open promises`);
    return out;
  } catch (e: any) {
    console.warn(`deja-vu: automation history failed for ${issueKey}`, e);
    return { errors: [{ message: `Foretold could not read the history of ${issueKey}: ${String(e?.message ?? e)}` }] };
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
    // Teamwork Graph: where each open promise's fix really stands (stalled / dropped / shipped) and its owner's team.
    const trails = await fixTrails(pack.openPromises.map((p) => p.key), currentCloudId() ?? '').catch(() => []);
    if (trails.length) (pack as any).fixStatus = trails.map((t) => ({ key: t.key, state: t.state, says: t.line, pullRequests: t.prs.map((p) => ({ title: p.title, status: p.status, url: safeUrl(p.url), prLink: p.url ? `[PR ${p.id ? `#${String(p.id).replace(/^#/, '')}` : ''}](${safeUrl(p.url)})`.replace('[PR ](', '[pull request](') : undefined })), ownerTeam: t.team ? { name: t.team.name, members: t.team.members } : undefined }));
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
  if (!c) return { error: `${issueKey} has no triage case: Foretold found no earlier history for it.` };
  const words = { same: `"Same problem, I'll take it" (you become the owner of the fix ticket; the scrum master approves it next)`, related: '"Related, different cause"', 'not-mine': '"Not mine"' }[answer];
  if (!yes(payload.confirmed)) {
    return { preview: true, wouldRecord: `On ${issueKey} (now: ${c.state}), record your answer ${words}.`, instruction: 'Nothing has been changed. Show this to the user and call again with confirmed=true only after they explicitly agree.' };
  }
  try {
    const next = await respond(issueKey, who(context), { answer });
    if (answer === 'same') await notifyScrumMaster(issueKey, next).catch((e) => console.warn(`deja-vu: scrum master ping on ${issueKey} failed`, e));
    return { done: true, issueKey, state: next.state, owner: next.owner?.name, answers: next.responses.map((r) => `${r.name ?? 'someone'}: ${r.answer}`) };
  } catch (e: any) { return { error: String(e?.message ?? e) }; }
}

/** "What's in triage today?" (no issue) or "Who should take OPS-53?" (one issue). Read-only. */
export async function getTriageAction(payload: ActionPayload) {
  const issueKey = str(payload.issueKey) ?? payload.context?.jira?.issueKey;
  try {
    if (issueKey) {
      const c = await caseForViewer(issueKey);
      if (!c) return { issueKey, triage: 'No triage case: Foretold found no earlier history for this issue.' };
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

/**
 * Living decisions. With a page (or the page being viewed): that decision's health - incidents since it was written
 * that match its stated risk, revisit conditions met (with the incident's own words), open promises.
 * Without one: every decision that needs revisiting or watching, most incidents first.
 */
export async function getDecisionsAction(payload: ActionPayload) {
  const pageId = str(payload.pageId) ?? payload.context?.confluence?.contentId;
  try {
    if (pageId) {
      const h = await decisionForViewer(String(pageId));
      return h ?? { note: 'This page is not a decision page (ADR, RFC, design or guide), so Foretold does not track it as a decision.' };
    }
    const stored = await listDecisions();
    const readable = await confluence.visiblePages(stored.map((d) => d.page.id));
    const all = stored.filter((d) => readable.has(d.page.id));
    const visible = await jira.visibleKeys([...new Set(all.flatMap((d) => [...d.incidents.map((i) => i.key), ...d.openPromises.map((p) => p.key)]))]);
    const list = all.map((d) => forViewer(d, visible)).filter((d) => d.verdict !== 'quiet')
      .sort((a, b) => (a.verdict === b.verdict ? b.incidents.length - a.incidents.length : a.verdict === 'revisit' ? -1 : 1))
      .map((d) => ({ page: d.page, verdict: d.verdict, headline: d.headline, conditionsMet: d.conditions.filter((c) => c.met), incidents: d.incidents.map((i) => i.key), openPromises: d.openPromises }));
    return { decisions: list, quiet: all.length - list.length, note: 'Decisions are checked when the page or a matching incident changes.' };
  } catch (e: any) {
    return { error: String(e?.message ?? e) };
  }
}

/**
 * JSM problem management. Two-step: without confirmed=true it returns the proposal (or the existing Problem) and
 * changes nothing; with confirmed=true it creates the Problem as the user and links the incidents.
 */
export async function proposeProblemAction(payload: ActionPayload, context?: ActionContext) {
  const issueKey = (str(payload.issueKey) ?? payload.context?.jira?.issueKey)?.toUpperCase();
  if (!issueKey) return { error: 'Which incident? Give its key, such as OPS-53.' };
  try {
    if (!yes(payload.confirmed)) {
      const p = await proposalForViewer(issueKey);
      return {
        preview: true, ...p,
        next: p.state === 'propose' ? 'Show the draft and ask the user to confirm. Call again with confirmed=true only after they agree.'
          : p.state === 'linked' ? `A Problem already exists (${p.existing?.key}). Offer to link ${p.unlinked.join(', ') || 'nothing (all linked)'} instead; do not create a duplicate.`
          : `Below the threshold (${p.occurrence} of ${p.threshold} occurrences): no Problem is proposed.`,
      };
    }
    const r = await createProblem(issueKey, who(context));
    return { created: true, ...r };
  } catch (e: any) {
    return { error: String(e?.message ?? e) };
  }
}

/** Sprint / backlog memory: risks in the planned work (a sprint, given items, or the open backlog). */
export async function checkPlanAction(payload: ActionPayload) {
  const keys = str(payload.issueKeys)?.split(/[\s,]+/).map((k) => k.trim().toUpperCase()).filter((k) => /^[A-Z][A-Z0-9]+-\d+$/.test(k));
  const sprintId = str(payload.sprintId);
  try {
    const r = await planForViewer({ issueKeys: keys?.length ? keys : undefined, sprintId: sprintId && /^\d+$/.test(sprintId) ? sprintId : undefined });
    return { scope: r.scope, risky: r.risky, total: r.items.length, items: r.items.filter((i) => i.risk !== 'none').map((i) => ({ key: i.key, title: i.title, url: i.url, risk: i.risk, flags: i.flags.map((f) => ({ kind: f.kind, headline: f.headline, refs: f.refs })) })), clear: r.items.filter((i) => i.risk === 'none').map((i) => i.key) };
  } catch (e: any) { return { error: String(e?.message ?? e) }; }
}

/** Before a merge: does this diff break a rule the team wrote after an outage, or resemble an incident? */
export async function checkChangeAction(payload: ActionPayload) {
  const diff = str(payload.diff);
  if (!diff) return { error: 'Paste the diff or the code to check.' };
  try { return await checkChangeForUser(diff.slice(0, 20000)); }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
}

/** Before a deploy: is now a risky time for this service (open incident, recent failures, sale work in progress)? */
export async function checkDeployAction(payload: ActionPayload) {
  const service = str(payload.service);
  if (!service) return { error: 'Which service? For example checkout-api.' };
  try { return await deployWindowForUser(service); }
  catch (e: any) { return { error: String(e?.message ?? e) }; }
}
