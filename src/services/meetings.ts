// Meeting notes to existing work (item 19), server side. The rules are in src/core/meetings.ts.
//
// When it is computed (never on a plain view, except once for a meeting page nobody analysed yet):
//   - a meeting-notes page is created or edited (page trigger, through analyseDecision).
// One Forge LLM call per page change (all its tasks at once, under the monthly cap), reused while the tasks and their
// shortlists stay the same. Viewing reads the stored result and keeps only tickets the viewer can open.

import { kvs } from '@forge/kvs';
import { findEntities, mapConfluencePage } from '../core/doc';
import type { Mapped } from '../core/doc';
import { emptyContent } from '../core/content';
import { extractFeatures } from '../core/features';
import { findRelated } from '../core/match';
import type { Hit } from '../core/match';
import { JUDGE_VERSION, headline, isMeetingNotes, judgePrompt, parseChoices, shortlistFor, tasksIn, verdictFor } from '../core/meetings';
import type { Choice, MeetingCheck, TaskMatch } from '../core/meetings';
import { fingerprint } from '../core/reproposal';
import { confluence, jira } from '../ingest/clients';
import { SqlIndex } from '../store/sql';
import { matchConfig } from '../store/settings';
import { onceAtATime } from '../store/lock';
import { ask } from './llm';

const KEY = (pageId: string) => `meeting:${pageId}`;
const MAX_TASKS = 15;
const index = new SqlIndex();

/** Recompute and store one page's check. `storage` is the page body (storage format), where the tasks are. */
export async function analyseMeeting(m: Mapped, storage: string): Promise<MeetingCheck | undefined> {
  const tasks = isMeetingNotes(m.doc) ? tasksIn(storage).slice(0, MAX_TASKS) : [];
  if (!tasks.length) { await kvs.delete(KEY(m.doc.key)).catch(() => undefined); return undefined; }
  const { cfg } = await matchConfig();
  const now = new Date().toISOString();

  const lists: Hit[][] = [];
  for (const t of tasks) {
    const c = emptyContent(); c.text = t.text;
    const doc = { id: `text:task:${m.doc.key}:${t.id}`, source: 'jira' as const, key: 'task', title: t.text, url: '', kind: 'work' as const, status: 'open' as const,
      container: '', labels: [], services: findEntities(t.text, cfg, 'service'), resources: findEntities(t.text, cfg, 'resource'), occurredAt: now, createdAt: now, links: [], mentions: [] };
    const res = await findRelated({ doc, f: extractFeatures(doc, c) }, index, { asOf: now, now, limit: 40 });
    lists.push(shortlistFor([...res.debt, ...res.related, ...res.background, ...res.recurrence.items]));
  }

  const fp = fingerprint(`v${JUDGE_VERSION}`, JSON.stringify(tasks.map((t, i) => [t.text, lists[i].map((h) => `${h.key}:${h.statusText ?? h.status}`)])));
  const prev = await kvs.get<MeetingCheck>(KEY(m.doc.key));
  let choices: Choice[] | undefined = prev?.fp === fp && prev.judged === 'llm' ? prev.choices : undefined;
  let note: string | undefined;
  if (!choices && lists.some((l) => l.length)) {
    const p = judgePrompt(m.doc.title, tasks.map((task, i) => ({ task, candidates: lists[i].map((h) => ({ key: h.key, title: h.title, status: h.statusText ?? h.status })) })));
    const r = await ask(p.system, p.user, 2500).catch((e) => ({ refused: `the LLM call failed (${String(e?.message ?? e).slice(0, 80)})` }));
    if ('refused' in r) note = r.refused;
    else { choices = parseChoices(r.text, lists.map((l) => l.map((h) => h.key))); if (!choices) note = 'the AI answer could not be read'; }
  }
  const judged = !!choices || lists.every((l) => !l.length);

  const out: TaskMatch[] = tasks.map((task, i) => {
    const v = verdictFor(lists[i], choices?.find((c) => c.task === i), judged);
    const h = v.key ? lists[i].find((x) => x.key === v.key) : undefined;
    return { task, verdict: h ? v.verdict : 'new', ticket: h ? { key: h.key, title: h.title, url: h.url, status: h.statusText ?? h.status, done: h.status === 'done', assignee: h.assignee?.name } : undefined };
  });
  // Diagnostics: per task, the tickets shown to the judge and its choice (keys and confidence only, no page text).
  console.info(`deja-vu: meeting ${m.doc.key} choices: ${tasks.map((_, i) => { const c = choices?.find((x) => x.task === i); return `task ${i + 1}: [${lists[i].map((h) => h.key).join(',') || '-'}] -> ${c ? `${c.key ?? 'none'} (${c.confidence})` : judged ? 'none (no answer)' : 'not judged'}`; }).join('; ')}`);
  const check: MeetingCheck = { pageId: m.doc.key, at: now, judged: judged ? 'llm' : 'rules', note: judged ? undefined : note, tasks: out, fp, choices, version: JUDGE_VERSION };
  await kvs.set(KEY(m.doc.key), check);
  console.info(`deja-vu: meeting ${m.doc.title}: ${tasks.length} open tasks, ${out.filter((t) => t.verdict !== 'new').length} with tickets (${check.judged})${note ? ` (${note})` : ''}`);
  return check;
}

/** For the banner: the stored check, analysed once if missing, with only tickets this viewer can open. */
export async function meetingForViewer(pageId: string): Promise<(MeetingCheck & { headline: string }) | undefined> {
  let c = await kvs.get<MeetingCheck>(KEY(pageId));
  if (!c || (c.version ?? 1) < JUDGE_VERSION) {
    const stored = c;
    const [indexed] = await index.load([`conf:${pageId}`]);
    if (!indexed || !isMeetingNotes(indexed.doc)) return undefined;
    // Once, even when the page loads the banner twice at the same moment (one AI call, not two).
    c = await onceAtATime(`meeting:${pageId}`, async () => {
      const { cfg, site } = await matchConfig();
      const raw = await confluence.page(pageId);
      return analyseMeeting(mapConfluencePage(raw, site, cfg), raw.body?.storage?.value ?? '');
    }) ?? stored; // busy (another view is checking): show the older result meanwhile
    if (!c) return undefined;
  }
  const keys = c.tasks.flatMap((t) => (t.ticket ? [t.ticket.key] : []));
  const visible = await jira.visibleKeys(keys).catch(() => new Set<string>());
  const tasks = c.tasks.map((t) => (t.ticket && !visible.has(t.ticket.key) ? { task: t.task, verdict: 'new' as const } : t));
  const hl = headline({ tasks, judged: c.judged });
  // Choices are internal (they name tickets the viewer may not open).
  return hl ? { ...c, tasks, choices: undefined, fp: undefined, headline: hl } : undefined;
}
