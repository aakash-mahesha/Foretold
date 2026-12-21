// Plain-language reading of a match result for the issue panel: one takeaway per section, one short label per item,
// and the raw match evidence kept for a "why these match" view. Pure, so the wording can be tested.

import type { DebtItem, Hit } from './match';
import { fixKind } from './stick';

export type Look = 'default' | 'success' | 'removed' | 'inprogress' | 'moved' | 'new';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The single strongest reason an item matched, as a short label. */
export function matchLabel(h: Hit): { text: string; look: Look } {
  const kinds = new Set(h.reasons.map((r) => r.kind));
  if (h.reasons.some((r) => /different (error|cause)/i.test(r.text))) return { text: 'Probably a different cause', look: 'removed' };
  if (kinds.has('link')) return { text: 'Linked by the team', look: 'success' };
  if (kinds.has('signature')) return { text: 'Same error', look: 'success' };
  if (kinds.has('followup')) return { text: 'Promised after an earlier occurrence', look: 'moved' };
  if (kinds.has('tech')) return { text: 'Same technical area', look: 'inprogress' };
  if (kinds.has('entity') || kinds.has('alias')) return { text: 'Same service', look: 'default' };
  return { text: 'Similar description', look: 'default' };
}

/** Match evidence a person can read: stemmed words ("plac, spinn") become "similar description". */
export function readableReasons(h: Hit): string[] {
  const out = h.reasons.map((r) => (r.kind === 'text' || /^similar wording/i.test(r.text) ? 'similar description' : r.text.replace(/^via /, 'reached through ')));
  return [...new Set(out)];
}

/** "via OPS-23 (relates to)" -> "OPS-23". */
export function promisedAfter(via?: string): string | undefined {
  return via?.match(/\b[A-Z][A-Z0-9]+-\d+\b/)?.[0];
}

export interface OccurrenceRow { hit: Hit; date: string; fix?: string; fixKind?: 'stopgap' | 'fix'; cameBackAfterDays?: number }

/** Earlier occurrences, oldest first, with how soon the problem came back after each fix. */
export function occurrenceRows(items: Hit[], current: { occurredAt: string }): OccurrenceRow[] {
  const s = [...items].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  return s.map((h, i) => {
    const next = s[i + 1]?.occurredAt ?? current.occurredAt;
    return {
      hit: h, date: h.occurredAt.slice(0, 10), fix: h.resolution, fixKind: fixKind(h.resolution),
      cameBackAfterDays: Math.max(0, Math.round((Date.parse(next) - Date.parse(h.occurredAt)) / 86_400_000)),
    };
  });
}

/** One sentence about how it was handled before. */
export function occurrencesSummary(rows: OccurrenceRow[]): string {
  if (!rows.length) return '';
  const fixed = rows.filter((r) => r.fix);
  const stop = fixed.filter((r) => r.fixKind === 'stopgap').length;
  const gaps = rows.map((r) => r.cameBackAfterDays ?? 0);
  const last = gaps[gaps.length - 1];
  const trend = rows.length >= 3 && last < Math.min(...gaps.slice(0, -1)) ? '; the latest gap was the shortest' : '';
  const how = !fixed.length ? 'No fix was written down.' : stop
    ? `${stop} of the ${plural(fixed.length, 'recorded fix', 'recorded fixes')} only relieved the symptom${stop < fixed.length ? `; ${fixed.length - stop === 1 ? 'the other' : 'the others'} changed something, yet it still returned` : ''}.`
    : 'Each fix changed something, yet it still returned.';
  return `It happened ${plural(rows.length, 'time')} before and came back after every fix (after ${gaps.join(', ')} days${trend}). ${how}`;
}

/** One sentence about the promised fixes that are not done. */
export function debtSummary(promised: DebtItem[]): string {
  if (!promised.length) return '';
  const worst = [...promised].sort((a, b) => (b.overdueDays ?? 0) - (a.overdueDays ?? 0) || b.ageDays - a.ageDays)[0];
  const overdue = promised.filter((d) => d.overdueDays).length;
  return `${plural(promised.length, 'lasting fix was', 'lasting fixes were')} promised after earlier occurrences and ${promised.length === 1 ? 'is' : 'are'} not done${overdue ? ` (${overdue} overdue)` : ''}. `
    + `Most behind: ${worst.key}, ${worst.assignee?.name ?? 'unassigned'}${worst.overdueDays ? `, ${worst.overdueDays} days overdue` : `, open ${worst.ageDays} days`}.`;
}

const PURPOSE: Record<string, string> = {
  postmortem: 'What the team found last time',
  runbook: 'Steps to follow for this kind of failure',
  adr: 'The decision behind how this is set up',
  rfc: 'A proposal about this area',
  guide: 'Rules the team wrote for this',
  'capacity-plan': 'The capacity planned for it',
  design: 'How this part of the system works',
};

/** Why a document is worth reading, in a few words, and who pointed to it. */
export function docPurpose(h: Hit): { kind: string; purpose: string; source?: string } {
  const sub = h.subkind ?? (h.kind === 'design' ? 'design' : h.kind);
  const kind = ({ adr: 'Decision', rfc: 'RFC', runbook: 'Runbook', postmortem: 'Postmortem', 'capacity-plan': 'Plan', guide: 'Guide', design: 'Design' } as Record<string, string>)[sub] ?? 'Page';
  const mention = h.reasons.find((r) => /^mentioned in /i.test(r.text))?.text.replace(/^mentioned in /i, '');
  return { kind, purpose: PURPOSE[sub] ?? 'Background on this area', source: mention ? `referenced by ${mention.replace(/^"(.*)"$/, '$1')}` : undefined };
}

/** One sentence about look-alikes. */
export function relatedSummary(items: Hit[]): string {
  const diff = items.filter((h) => matchLabel(h).look === 'removed').length;
  return diff
    ? `${plural(items.length, 'item looks', 'items look')} similar; ${diff === items.length ? 'none has' : `${diff} ${diff === 1 ? 'does not have' : 'do not have'}`} the same error, so do not copy ${diff === 1 ? 'its fix' : 'their fixes'}.`
    : `${plural(items.length, 'item is', 'items are')} related but not the same problem.`;
}
