// Triage cases: one per issue with history, moving new → awaiting-expert → awaiting-approval → done.
//
// Storage: one KVS record per issue ("triage-case:<KEY>"), in the agreed TriageCase shape. The case table
// (SQL) can replace this later behind the same functions (getCase, saveCase, listCases) without touching
// the panel, the Rovo action or the board.
//
// Cases are opened by the analysis (when an issue is created or changed and has history), or on the first
// view of an older issue. Expert answers come from the panel card or the Rovo action `respond-to-triage`,
// always recorded as the person answering (the acting account), and written to the audit log.

import { kvs, WhereConditions } from '@forge/kvs';
import type { Expert, ExpertResponse, TriageCase } from '../core/triage';
import { jira } from '../ingest/clients';
import { audit } from '../store/sql';
import { getSettings } from '../store/settings';

const PREFIX = 'triage-case:';
const KEY = (issueKey: string) => `${PREFIX}${issueKey}`;

export async function getCase(issueKey: string): Promise<TriageCase | undefined> {
  return kvs.get<TriageCase>(KEY(issueKey));
}

async function saveCase(c: TriageCase): Promise<void> {
  await kvs.set(KEY(c.issueKey), { ...c, updatedAt: new Date().toISOString() });
}

/** Every case, newest activity first (the triage board). Pages through KVS 100 at a time. */
export async function listCases(max = 500): Promise<TriageCase[]> {
  const out: TriageCase[] = [];
  let cursor: string | undefined;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(PREFIX)).limit(100);
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany<TriageCase>();
    out.push(...page.results.map((r) => r.value));
    cursor = page.nextCursor;
  } while (cursor && out.length < max);
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Open the case for an issue with history, or refresh its suggested experts while nobody has answered yet.
 * A case that is done or dismissed is left alone.
 */
export async function openCase(issueKey: string, experts: Expert[], summary: TriageCase['summary']): Promise<TriageCase> {
  const now = new Date().toISOString();
  const c = await getCase(issueKey);
  if (!c) {
    const fresh: TriageCase = { issueKey, summary, state: 'awaiting-expert', experts, responses: [], createdAt: now, updatedAt: now };
    await saveCase(fresh);
    return fresh;
  }
  const next = { ...c, summary, experts: c.state === 'awaiting-expert' && !c.responses.length ? experts : c.experts };
  if (JSON.stringify(next) === JSON.stringify(c)) return c; // nothing changed: no write
  await saveCase(next);
  return next;
}

export interface RespondInput {
  answer: ExpertResponse['answer'];
  /** For "not-mine": the account id of the person to ask instead. */
  suggest?: string;
}

/**
 * Record one answer from the acting account. One answer per person (a new answer replaces their earlier one).
 *   same      → awaiting-approval: they own the fix ticket; the scrum master approves it into a sprint next
 *   related   → recorded; the case keeps waiting for someone who has seen the same problem
 *   not-mine  → recorded; the suggested person is added to the experts
 */
export async function respond(issueKey: string, accountId: string, input: RespondInput): Promise<TriageCase> {
  if (!accountId) throw new Error('Could not tell who is answering.');
  const c = await getCase(issueKey);
  if (!c) throw new Error(`${issueKey} has no triage case.`);
  if (c.state === 'done' || c.state === 'dismissed') throw new Error(`The triage of ${issueKey} is already ${c.state}.`);
  if (c.state === 'awaiting-approval' && input.answer === 'same' && c.owner && c.owner.accountId !== accountId) {
    throw new Error(`${c.owner.name ?? 'Someone'} already took ${issueKey}; it is waiting for the scrum master.`);
  }

  const name = await jira.userName(accountId).catch(() => undefined);
  const now = new Date().toISOString();
  const response: ExpertResponse = { accountId, name, answer: input.answer, at: now, suggest: input.answer === 'not-mine' ? input.suggest : undefined };
  const next: TriageCase = { ...c, responses: [...c.responses.filter((r) => r.accountId !== accountId), response] };

  if (input.answer === 'same') {
    next.state = 'awaiting-approval';
    next.owner = { accountId, name };
  } else if (c.owner?.accountId === accountId) {
    // The owner changed their mind: back to waiting for an expert.
    next.state = 'awaiting-expert';
    next.owner = undefined;
  }
  if (input.answer === 'not-mine' && input.suggest && !next.experts.some((e) => e.accountId === input.suggest)) {
    const suggestedName = await jira.userName(input.suggest).catch(() => undefined);
    next.experts = [...next.experts, { accountId: input.suggest, name: suggestedName ?? 'Suggested person', score: 0, reasons: [`suggested by ${name ?? 'a teammate'}`] }];
  }

  await saveCase(next);
  await audit(accountId, 'triage-response', issueKey, { answer: input.answer, suggest: response.suggest, state: next.state }).catch((e) => console.warn('deja-vu: audit failed', e));
  console.info(`deja-vu: triage ${issueKey}: ${name ?? accountId} answered ${input.answer} -> ${next.state}`);
  return next;
}

/**
 * Close a case: approved by the scrum master (done, with the approval) or dismissed. Re-reads the case and only
 * moves it from awaiting-approval (approve) or any open state (dismiss), so a second click changes nothing.
 */
export async function closeCase(issueKey: string, next: { state: 'done'; approval: NonNullable<TriageCase['approval']> } | { state: 'dismissed'; by: string }): Promise<TriageCase> {
  const c = await getCase(issueKey);
  if (!c) throw new Error(`${issueKey} has no triage case.`);
  if (next.state === 'done' && c.state !== 'awaiting-approval') throw new Error(`${issueKey} is ${c.state}, not waiting for approval.`);
  if (next.state === 'dismissed' && (c.state === 'done' || c.state === 'dismissed')) throw new Error(`${issueKey} is already ${c.state}.`);
  const closed: TriageCase = next.state === 'done' ? { ...c, state: 'done', approval: next.approval } : { ...c, state: 'dismissed' };
  await saveCase(closed);
  return closed;
}

export const DEFAULT_MINUTES_PER_CASE = 30;

export interface Board {
  cases: TriageCase[];
  counts: Record<TriageCase['state'], number>;
  /** Cases an expert took without a meeting (awaiting approval or done). */
  settled: number;
  minutesPerCase: number;
  hoursSaved: number; // settled × minutesPerCase, an estimate from that stated assumption
  hidden: number; // cases on issues this viewer cannot open (left out)
  site: string; // for links when a case has no summary yet
}

/** The triage board for one viewer: only cases on issues they can open. */
export async function boardFor(fill?: (c: TriageCase) => Promise<TriageCase>): Promise<Board> {
  const [listed, settings, site] = await Promise.all([listCases(), getSettings(), jira.baseUrl()]);
  // Cases opened before summaries existed get one now, once (it is then stored with the case).
  const all = fill ? await Promise.all(listed.map((c) => (c.summary ? c : fill(c).catch(() => c)))) : listed;
  const ok = all.length ? await jira.visibleKeys(all.map((c) => c.issueKey)) : new Set<string>();
  const cases = all.filter((c) => ok.has(c.issueKey));
  const counts = { new: 0, 'awaiting-expert': 0, 'awaiting-approval': 0, done: 0, dismissed: 0 } as Board['counts'];
  for (const c of cases) counts[c.state]++;
  const settled = counts['awaiting-approval'] + counts.done;
  const minutesPerCase = settings.triageMinutesPerCase ?? DEFAULT_MINUTES_PER_CASE;
  return { cases, counts, settled, minutesPerCase, hoursSaved: Math.round((settled * minutesPerCase) / 6) / 10, hidden: all.length - cases.length, site };
}
