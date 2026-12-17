// "Fix didn't stick" detector: why a problem keeps coming back, as signals for the evidence pack's `fixDidNotStick`.
// Pure rules over one match result plus index reads, shared by the Forge app and the offline eval.
//
// Signals (each one claim, with the issue keys and pages that prove it):
//   stopgap-fixes                 earlier fixes that only relieved the symptom (paused a job, raised a limit, "for now")
//   recurred-after-fix            a real fix was made, and the problem came back anyway
//   promise-closed-then-recurred  a postmortem promise meant to prevent it was closed, then the problem came back
//   decision-predicted-it         a decision written before the first occurrence warned about this failure
//
// Only facts the team wrote are used: resolution text, statuses, dates, links and error lines. No guessing of causes.

import type { Doc } from './doc';
import type { StickSignal } from './evidence';
import type { Hit, IndexReader, RelatedResult, Stored } from './match';
import { linkedPromises } from './badge';
import { shingles } from './features';

export type FixKind = 'stopgap' | 'fix';
export type PromiseAim = 'prevent' | 'detect' | 'document';

const DAY = 86_400_000;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const day = (iso: string) => iso.slice(0, 10);
const quote = (s: string, n = 110) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return `“${t.length > n ? t.slice(0, n - 1) + '…' : t}”`;
};

// The team says the fix is temporary.
const TEMPORARY = /\b(for now|for the day|stop-?gap|temporar(y|ily)|workaround|until\b.*\b(is|are) (live|done|ready)|real fix is still|proper fix is still)/i;
// A change that removes this instance's cause.
const CHANGE = /\b(hot-?fix(ed)?|fixed|patched|deployed|moved|added|switched|bounded|keyed by|normali[sz]ed|stripped|redid|re-?ran|rewrote|replaced)\b/i;
// Relief only: the symptom goes away, the cause stays.
const RELIEF = /\b(paused|resumed|stopped|restarted|re-?applied|raised|bumped|lowered|increased|scaled|rolled back|refunded|restored|apolog\w*|ran (it|the job) (manually|by hand)|manually|by hand|flushed|killed|deleted)\b/i;

/** What kind of fix a resolution describes, or undefined when the text does not say. */
export function fixKind(resolution: string | undefined): FixKind | undefined {
  if (!resolution?.trim()) return undefined;
  if (TEMPORARY.test(resolution)) return 'stopgap';
  if (CHANGE.test(resolution)) return 'fix';
  if (RELIEF.test(resolution)) return 'stopgap';
  return undefined;
}

/** What a postmortem promise was for: preventing the failure, noticing it sooner, or writing things down. */
export function promiseAim(doc: Pick<Doc, 'title' | 'labels'>): PromiseAim {
  const t = doc.title.toLowerCase();
  const labels = doc.labels.map((l) => l.toLowerCase());
  if (/\b(alert|alerting|monitor\w*|dashboard|page on|reconcil\w*)\b/.test(t) || labels.includes('monitoring')) return 'detect';
  if (/\b(runbook|checklist|playbook|document\w*|wiki|write[- ]?up)\b/.test(t) || labels.includes('runbook') || labels.includes('process')) return 'document';
  return 'prevent';
}

/** The sentence of a resolution that shows what kind of fix it was: the admitted stopgap, or the change made. */
export function fixSentence(resolution: string, kind: FixKind): string {
  const sentences = resolution.split(/(?<=[.!?])\s+(?=[A-Z`])/).map((x) => x.trim()).filter(Boolean);
  const order = kind === 'fix' ? [CHANGE] : [TEMPORARY, RELIEF];
  for (const re of order) { const hit = sentences.find((x) => re.test(x)); if (hit) return hit; }
  return resolution;
}

// A quoted line that reads as a failure (not a config snippet or a command).
const ERRORISH = /error|exception|timeout|timed out|refused|denied|fail|cannot|too many|\boom\b|not allowed|reserved|canceling|out of memory/i;

/** An error line the decision quotes that also appears in one of the occurrences, if any. */
export function predictedError(decision: Stored, occurrences: Stored[]): string | undefined {
  const seen = new Set(occurrences.flatMap((o) => o.f.s));
  let best: { line: string; hit: number } | undefined;
  for (const line of decision.f.l) {
    if (!ERRORISH.test(line)) continue;
    const own = shingles([line]);
    const hit = own.filter((x) => seen.has(x)).length;
    // Most of the line, and more than a couple of words, must appear in an occurrence's error lines.
    if (hit >= 4 && hit >= own.length * 0.6 && (!best || hit > best.hit)) best = { line, hit };
  }
  return best?.line;
}

export interface DetectOptions {
  /** Look at the world as it was at this time (defaults to when the item asked about happened). */
  asOf?: string;
  /** Most recent real fixes to report as recurred-after-fix. */
  maxFixes?: number;
}

/** The "fix didn't stick" signals for one match result. Empty when the item has no history to judge. */
export async function detectFixDidNotStick(res: RelatedResult, index: IndexReader, opts: DetectOptions = {}): Promise<StickSignal[]> {
  const q = res.query;
  const asOf = opts.asOf ?? q.occurredAt;
  const repeats = [...res.recurrence.items].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  // Every time the problem happened, oldest first, ending with the item asked about.
  const timeline: { key: string; at: string }[] = [...repeats.map((h) => ({ key: h.key, at: h.occurredAt })), { key: q.key, at: q.occurredAt }];
  const out: StickSignal[] = [];

  // 1. Fixes: each earlier occurrence was followed by the next one, so its fix did not stop the problem.
  const fixes = repeats.map((h, i) => ({ h, kind: fixKind(h.resolution), next: timeline[i + 1] })).filter((x) => x.kind);
  const stopgaps = fixes.filter((x) => x.kind === 'stopgap');
  if (stopgaps.length) {
    const of = fixes.length > stopgaps.length ? ` of ${fixes.length}` : '';
    out.push({
      kind: 'stopgap-fixes',
      text: `${stopgaps.length}${of} earlier fix${stopgaps.length === 1 ? ' was a stopgap that' : 'es were stopgaps that'} relieved the symptom and left the cause: `
        + stopgaps.map((x) => `${x.h.key} ${quote(fixSentence(x.h.resolution!, 'stopgap'), 90)} (back after ${daysBetween(x.h.occurredAt, x.next.at)} days)`).join('; ') + '.',
      keys: [...stopgaps.map((x) => x.h.key), q.key],
    });
  }
  for (const x of fixes.filter((f) => f.kind === 'fix').slice(-(opts.maxFixes ?? 3))) {
    out.push({
      kind: 'recurred-after-fix',
      text: `${x.h.key} was fixed (${quote(fixSentence(x.h.resolution!, 'fix'))}) and the problem came back ${daysBetween(x.h.occurredAt, x.next.at)} days later in ${x.next.key}.`,
      keys: [x.h.key, x.next.key],
    });
  }

  // The pattern's own documents: the occurrences, the promises made for them (as of then) and their postmortems.
  const occStored = await index.load([q.id, ...repeats.map((h) => h.id)]);
  const occurrences = occStored.map((s) => s.doc);
  const occIds = new Set(occurrences.map((d) => d.id));
  const promises = (await index.load(await linkedPromises(occurrences, index))).map((s) => s.doc).filter((p) => p.occurredAt <= asOf);
  const touches = (d: Doc) => d.mentions.some((m) => occIds.has(m)) || d.links.some((l) => occIds.has(l.target));
  const postmortems = (await index.load(res.postmortems.map((h) => h.id))).map((s) => s.doc).filter(touches);

  // 2. Promises: a prevention promise from an earlier occurrence was closed, then the problem happened again.
  if (repeats.length) {
    for (const p of promises) {
      if (p.status !== 'done' || !p.resolvedAt || p.resolvedAt > asOf) continue; // not closed yet, as of then
      if (promiseAim(p) !== 'prevent') continue; // an alert or a runbook is not meant to stop the failure
      const back = timeline.find((t) => t.at > p.resolvedAt!);
      if (!back) continue;
      out.push({
        kind: 'promise-closed-then-recurred',
        text: `${p.key} ${quote(p.title, 80)} was promised to prevent this and closed on ${day(p.resolvedAt)}, but the problem came back ${daysBetween(p.resolvedAt, back.at)} days later in ${back.key}.`,
        keys: [p.key, back.key],
      });
    }
  }

  // 3. Decisions: written before the first occurrence, and either naming the same error or cited by the team in this
  //    pattern's own incidents, postmortems or promises (another incident's postmortem says nothing about this one).
  if (q.kind === 'incident') {
    const firstSeen = timeline[0].at;
    const citers = [...occurrences, ...postmortems, ...promises];
    const citedBy = (d: Hit) => citers.filter((c) => c.mentions.includes(d.id) || c.links.some((l) => l.target === d.id)).map((c) => (c.source === 'confluence' ? `“${c.title}”` : c.key));
    const designs = res.background.filter((d) => d.kind === 'design' && d.occurredAt < firstSeen);
    const designStored = new Map((await index.load(designs.map((d) => d.id))).map((s) => [s.doc.id, s]));
    for (const d of designs) {
      const stored = designStored.get(d.id);
      // The same error as the item asked about, else as any earlier occurrence.
      const error = d.reasons.map((r) => (r.kind === 'signature' ? r.text.match(/^same error: `(.+)`$/)?.[1] : undefined)).find(Boolean)
        ?? (stored ? predictedError(stored, occStored) : undefined);
      const cited = /^(adr|rfc)$/.test(d.subkind ?? '') ? [...new Set(citedBy(d))] : [];
      if (!error && !cited.length) continue;
      const parts = [
        error ? `it named this exact error: \`${error}\`` : '',
        cited.length ? `the team cited it in ${cited.slice(0, 3).join(', ')}` : '',
      ].filter(Boolean);
      out.push({
        kind: 'decision-predicted-it',
        text: `“${d.title}” (${day(d.occurredAt)}) warned about this before it first happened on ${day(firstSeen)}: ${parts.join('; ')}.`,
        keys: [d.key, ...citers.filter((c) => c.source === 'jira' && cited.includes(c.key)).map((c) => c.key)],
      });
    }
  }

  return out;
}
