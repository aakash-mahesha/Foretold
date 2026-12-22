// Duplicate warning on the create screen (item 3). While someone fills in the Create dialog, the Summary they typed
// is matched against the history (when they leave the field), and the Summary field's help text says what it looks like:
//
//   incident types   an earlier occurrence by the matcher's own repeat rules ("same failure"), with the open fix
//                    promised for it: "This may be a repeat of OPS-23 …". Summary plus description: from a title
//                    alone the repeat rules rarely fire (no error lines), so the check also runs when the
//                    description is filled in.
//   other types      an existing open or done ticket for the same work, by the meeting-notes rule (item 19, already
//                    scored): a clear top match well ahead of the next one: "Possibly already tracked: FERN-24 …".
//
// No AI, nothing written: a line of help text that the person can ignore. Pure: the eval scores it offline with the
// existing answer keys (incident clusters, meeting-notes tasks).

import type { Doc, MatchConfig } from './doc';
import { findEntities } from './doc';
import { emptyContent } from './content';
import { extractFeatures } from './features';
import type { RelatedResult } from './match';
import type { Stored } from './match';
import { shortlistFor, verdictFor } from './meetings';

export interface DuplicateHint {
  kind: 'repeat' | 'tracked';
  key: string;
  title: string;
  url: string;
  status?: string;
  /** For a repeat: which occurrence the new one would be (3 = "3rd time"). */
  occurrence?: number;
  /** For a repeat: an open fix promised for it. */
  promise?: { key: string; title: string };
  /** The help text shown under Summary. */
  text: string;
}

/** Incident-like issue types are matched as incidents (repeat rules); everything else as work. */
export const isIncidentType = (issueTypeName: string): boolean => /incident/i.test(issueTypeName);

const MIN_WORDS = 3; // "Checkout down" is too little to match on
const ordinal = (n: number) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 >= 11 && n % 100 <= 13) || n % 10 > 3 ? 0 : n % 10]}`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** The query for what the person typed (summary, plus the description when the form gives it as text). */
export function queryFor(summary: string, description: string | undefined, asIncident: boolean, cfg: MatchConfig, now: string): Stored | undefined {
  const text = [summary, description ?? ''].map((s) => s.trim()).filter(Boolean).join('\n');
  if (summary.trim().split(/\s+/).length < MIN_WORDS) return undefined;
  const content = emptyContent();
  content.text = text;
  // Pasted error lines count as an error signature (as in "Ask Foretold").
  content.codeBlocks = [text.split('\n').filter((l) => /error|exception|fail|timeout|refused|denied|expired|oom|killed|cannot|too many|\[firing\]/i.test(l)).join('\n')].filter(Boolean);
  const doc: Doc = {
    id: `text:create:${now}`, source: 'jira', key: 'new issue', title: clip(summary.trim(), 120), url: '', kind: asIncident ? 'incident' : 'work', status: 'open',
    container: '', labels: [], services: findEntities(text, cfg, 'service'), resources: findEntities(text, cfg, 'resource'), occurredAt: now, createdAt: now, links: [], mentions: [],
  };
  return { doc, f: extractFeatures(doc, content) };
}

/** What to say, from the match of the typed text (already filtered to what the person can open). */
export function hintFrom(res: RelatedResult, asIncident: boolean): DuplicateHint | undefined {
  if (asIncident) {
    const top = res.recurrence.items[0];
    if (!top) return undefined;
    const occurrence = res.recurrence.items.length + 1;
    const p = res.debt.find((d) => d.promised !== false);
    const promise = p ? { key: p.key, title: p.title } : undefined;
    return {
      kind: 'repeat', key: top.key, title: top.title, url: top.url, status: top.statusText, occurrence, promise,
      // "may be": on the demo history about 1 in 10 first occurrences still gets a look-alike (see the eval).
      text: `Foretold: this may be a repeat of ${top.key} "${clip(top.title, 70)}" (it would be the ${ordinal(occurrence)} time).${promise ? ` The fix promised for it, ${promise.key}, is still open.` : ''} Check ${top.key} before creating a new incident.`,
    };
  }
  const sl = shortlistFor([...res.debt, ...res.related, ...res.background, ...res.recurrence.items]);
  const v = verdictFor(sl, undefined, false);
  if (v.verdict !== 'possible') return undefined;
  const top = sl.find((h) => h.key === v.key)!;
  const state = top.status === 'done' ? `done${top.statusText ? ` (${top.statusText})` : ''}` : top.statusText ?? 'open';
  return {
    kind: 'tracked', key: top.key, title: top.title, url: top.url, status: top.statusText,
    text: `Foretold: possibly already tracked as ${top.key} "${clip(top.title, 70)}" (${state}). Check it before creating a new one.`,
  };
}
