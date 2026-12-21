// Runbook health (item 17): what history says about a runbook, shown as a banner on it. Three checks, all rules:
//
//   harm      an incident or postmortem cites the runbook and says, in the same or the next sentence, that following
//             it went wrong ("deleted", "lost", "made it worse", "did not work" …). The sentence is quoted; a "step N"
//             in it is looked up on the runbook; "still on this page" only when a distinctive command or name from
//             the quote (FLUSHDB, a flag, a path) still appears in that step.
//   renames   the runbook uses an old service name: a page says "X renamed to Y" (with a date), and X and Y are the
//             same configured service (so an unrelated "renamed" sentence never counts).
//   fixes     action items that cite the runbook and are about changing it ("fix the … runbook"): open ones, and
//             done ones while a harmful step is still on the page (the ticket was closed, the page never changed).
//
// Edit dates are not used: on many sites (and on the seeded demo) a page's last-edit date says nothing about whether
// the content was fixed, so every claim is about content. Pure: the eval scores it offline.

import { canonicalEntity } from './doc';
import type { Doc, Mapped, MatchConfig } from './doc';
import type { Content } from './content';

export interface Ref { key: string; title: string; url: string; date?: string }

export interface RunbookHarm {
  source: Ref; // the incident or postmortem that says it
  quote: string; // its own words
  step?: number;
  stepText?: string; // that step as the runbook says it now
  stillThere: boolean; // a distinctive token from the quote is still in the step (or the page)
  token?: string; // which one
}

export interface RunbookFix extends Ref { openDays: number; done: boolean }

export interface Rename { from: string; to: string; on?: string; source: Ref }

export interface StaleName extends Rename { count: number }

/** What the banner gets: filtered to the viewer, with the headline worked out. */
export interface RunbookView {
  headline: string;
  level: 'warning' | 'information';
  harms: RunbookHarm[];
  fixes: RunbookFix[];
  stale: StaleName[];
  at: string;
}

export interface RunbookHealth {
  pageId: string;
  title: string;
  at: string;
  harms: RunbookHarm[];
  fixes: RunbookFix[];
  /** Configured alias names the page uses, with counts (renames are joined at view time, see staleNames). */
  names: { name: string; count: number }[];
}

export const HARM = /\b(deleted|deleting|lost|losing|data loss|wiped|corrupted|made (?:it|things) worse|worse|broke|did not work|didn't work|does not work|no longer (?:works?|exists?|valid)|out of date|outdated|wrong (?:command|step|host|cluster|database)|caused (?:the|an?|more|data)\b)/i;
const FIX_TITLE = /\b(runbook|playbook|procedure|steps?)\b/i;
const STEPS_HEADING = /\b(steps?|procedure|triage|what to do|actions?|how to|renewal)\b/;
const DAY = 86_400_000;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** The runbook's steps, in order: the lines of its steps sections (else every non-empty line after the first section). */
export function stepsOf(c: Content): string[] {
  const secs = c.sections.filter((s) => STEPS_HEADING.test(s.heading));
  const lines = (secs.length ? secs : c.sections.filter((s) => s.heading !== '')).flatMap((s) => s.text.split('\n'));
  return lines.map((l) => l.trim()).filter((l) => l.length > 3);
}

export function sentences(text: string): string[] {
  return text.split(/\n+|(?<=[.!?])\s+(?=[A-Z(])/).map((s) => s.trim()).filter(Boolean);
}

/** Tokens that identify a command or thing: CAPS words (FLUSHDB), flags, paths, a.b or a_b names. Not entity names. */
export function distinctive(text: string, cfg: MatchConfig, title: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s(`'"])((?:--?[a-z][\w-]+)|(?:\/[\w./-]+)|(?:[A-Z]{4,}\b)|(?:[a-z][\w]*[._][\w.]+))/g)) {
    const t = m[1].replace(/[.,;:)]+$/, '');
    if (t.length < 4 || canonicalEntity(t, cfg) || title.toLowerCase().includes(t.toLowerCase())) continue;
    out.add(t);
  }
  return [...out];
}

/**
 * Harm stories about this runbook, from the incidents and postmortems that cite it (`citing`, mapped with text).
 * A sentence counts when it names the runbook (its title, or "runbook" when the doc cites only this one) and it or
 * the next sentence says something went wrong.
 */
export function harmsFrom(runbook: Mapped, citing: Mapped[], cfg: MatchConfig, max = 3): RunbookHarm[] {
  const title = runbook.doc.title;
  const bare = title.replace(/^runbook\s*:?\s*/i, '');
  const named = new RegExp(`${esc(bare.slice(0, 40))}`, 'i');
  const steps = stepsOf(runbook.content);
  const pageText = runbook.content.text;
  const out: RunbookHarm[] = [];
  for (const c of citing) {
    if (c.doc.kind !== 'incident' && c.doc.kind !== 'postmortem') continue;
    const onlyThis = c.doc.mentions.filter((m) => m.startsWith('conf:')).length <= 1;
    const ss = sentences(c.content.text);
    for (let i = 0; i < ss.length; i++) {
      const s = ss[i];
      if (!(named.test(s) || (onlyThis && /\brunbook\b/i.test(s)))) continue;
      const window = [s, ss[i + 1] ?? ''].join(' ').trim();
      if (!HARM.test(window)) continue;
      const step = Number(/\bstep\s+(\d{1,2})\b/i.exec(s)?.[1]) || undefined;
      const stepText = step && steps[step - 1] ? clip(steps[step - 1], 240) : undefined;
      const where = stepText ?? pageText;
      const token = distinctive(window, cfg, title).find((t) => new RegExp(`(^|[^\\w-])${esc(t)}($|[^\\w-])`).test(where));
      out.push({
        source: { key: c.doc.key, title: c.doc.title, url: c.doc.url, date: c.doc.occurredAt.slice(0, 10) },
        quote: clip(window, 320), step, stepText, stillThere: !!token, token,
      });
      break; // one story per source
    }
    if (out.length >= max) break;
  }
  return out.sort((a, b) => Number(b.stillThere) - Number(a.stillThere) || (b.source.date ?? '').localeCompare(a.source.date ?? ''));
}

/** Action items that cite the runbook and are about changing it: open ones first (oldest first), then done ones. */
export function fixesOf(citing: Doc[], now: string, max = 3): RunbookFix[] {
  return citing
    .filter((d) => d.kind === 'action' && FIX_TITLE.test(d.title))
    .map((d) => ({ key: d.key, title: d.title, url: d.url, date: d.createdAt.slice(0, 10), done: d.status === 'done', openDays: Math.floor((Date.parse(d.resolvedAt ?? now) - Date.parse(d.createdAt)) / DAY) }))
    .sort((a, b) => Number(a.done) - Number(b.done) || b.openDays - a.openDays)
    .slice(0, max);
}

/** What the banner shows of the fixes: open ones always; done ones only when a harmful step is still on the page. */
export function shownFixes(h: Pick<RunbookHealth, 'harms' | 'fixes'>): RunbookFix[] {
  const still = h.harms.some((x) => x.stillThere);
  return h.fixes.filter((f) => !f.done || still);
}

/** Configured alias names (not canonical names) the text uses, with counts. */
export function namesUsed(text: string, cfg: MatchConfig): RunbookHealth['names'] {
  const out: RunbookHealth['names'] = [];
  for (const [canon, e] of Object.entries(cfg.entities)) {
    for (const a of e.aliases) {
      if (a === canon || a.length < 3) continue;
      const n = text.match(new RegExp(`(^|[^\\w-])${esc(a)}($|[^\\w-])`, 'gi'))?.length ?? 0;
      if (n) out.push({ name: a, count: n });
    }
  }
  return out;
}

/** "X renamed to Y" facts on a page, kept only when X and Y are the same configured service or resource. */
export function renamesIn(m: Mapped, cfg: MatchConfig): Rename[] {
  const out: Rename[] = [];
  for (const line of m.content.text.split(/\n+|(?<=\.)\s+/)) {
    const r = /\b(?:renamed\s+(?:from\s+)?`?([a-z0-9][\w-]*[a-z0-9])`?\s+(?:to|as)\s+`?([a-z0-9][\w-]*[a-z0-9])`?|`?([a-z0-9][\w-]*[a-z0-9])`?\s+(?:was\s+|has been\s+|is\s+)?renamed\s+(?:to|as)\s+`?([a-z0-9][\w-]*[a-z0-9])`?)/i.exec(line);
    if (!r) continue;
    const from = (r[1] ?? r[3]).toLowerCase(), to = (r[2] ?? r[4]).toLowerCase();
    const cf = canonicalEntity(from, cfg), ct = canonicalEntity(to, cfg);
    if (from === to || !cf || cf !== ct) continue;
    out.push({ from, to, on: /\b(\d{4}-\d{2}-\d{2})\b/.exec(line)?.[1], source: { key: m.doc.key, title: m.doc.title, url: m.doc.url } });
  }
  return out;
}

/** Old names the runbook still uses, given the known renames. */
export function staleNames(h: Pick<RunbookHealth, 'names'>, renames: Rename[]): StaleName[] {
  const by = new Map(renames.map((r) => [r.from, r]));
  return h.names.filter((n) => by.has(n.name)).map((n) => ({ ...by.get(n.name)!, count: n.count }));
}

/** The banner's title, or undefined when there is nothing to say. */
export function headline(h: Pick<RunbookHealth, 'harms' | 'fixes'>, stale: StaleName[]): { text: string; level: 'warning' | 'information' } | undefined {
  const still = h.harms.find((x) => x.stillThere);
  const what = still?.step ? `Step ${still.step} of this runbook` : 'This runbook';
  const closed = h.fixes.find((f) => f.done);
  if (still && closed) return { level: 'warning', text: `${what} went wrong before. Its fix ${closed.key} was closed as done, but the step is still on this page` };
  if (still) return { level: 'warning', text: `${what} went wrong before, and ${still.step ? 'that step' : 'the command'} is still on this page` };
  if (h.harms.length) return { level: 'warning', text: 'Following this runbook went wrong before; check that it was fixed' };
  if (stale.length) return { level: 'warning', text: `This runbook uses an old name: ${stale[0].from} was renamed to ${stale[0].to}${stale[0].on ? ` on ${stale[0].on}` : ''}` };
  const open = h.fixes.filter((f) => !f.done);
  if (open.length) return { level: 'information', text: `${open.length === 1 ? 'A fix to this runbook is' : `${open.length} fixes to this runbook are`} still open (${open.map((f) => f.key).join(', ')})` };
  return undefined;
}
