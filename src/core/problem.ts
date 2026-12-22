// JSM problem management (item 9): when the same incident has happened N times, Foretold proposes a Problem record
// with the incidents linked, the earlier fixes and workarounds, what the postmortems found, the promises still open
// and the decisions involved. A person approves it (one click in the panel, or a confirmed Rovo action).
// If a Problem already covers the cluster, Foretold offers to link the new incident to it instead.
//
// Also the post-incident review pre-fill (item 12): the same evidence written as a comment on a new review.
//
// Pure: built from the evidence pack and the stored documents, so the eval can score it.

import type { Doc } from './doc';
import type { EvidencePack } from './evidence';
import { fixKind } from './stick';

export const DEFAULT_PROBLEM_THRESHOLD = 3;

export interface ExistingProblem {
  key: string;
  title: string;
  url: string;
  status: string;
  done: boolean;
}

export interface ProblemDraft {
  summary: string;
  /** Sections of the description, in order; rendered as ADF when created. */
  sections: { heading: string; lines: string[] }[];
  incidents: string[]; // every occurrence to link, oldest first, including the current one
  services: string[];
}

export interface ProblemProposal {
  version: 1;
  issueKey: string;
  occurrence: number;
  threshold: number;
  /** propose: no Problem yet and the threshold is reached. linked: a Problem covers it (maybe not this incident yet). */
  state: 'propose' | 'linked' | 'below-threshold' | 'not-an-incident';
  existing?: ExistingProblem;
  /** Incidents of the cluster not yet linked to the existing Problem. */
  unlinked: string[];
  draft?: ProblemDraft;
}

const isProblem = (d: Doc) => d.source === 'jira' && /problem/i.test(d.subkind ?? '');

/**
 * The Problem record already linked (Problem/Incident link) to this incident or any earlier occurrence.
 * An open Problem wins over a done one; the most linked wins among equals.
 */
export function existingProblem(cluster: Doc[], problems: Doc[]): ExistingProblem | undefined {
  const byId = new Map(problems.filter(isProblem).map((p) => [p.id, p]));
  const counts = new Map<string, number>();
  for (const d of cluster) for (const l of d.links) if (l.rel === 'cause' && byId.has(l.target)) counts.set(l.target, (counts.get(l.target) ?? 0) + 1);
  for (const p of byId.values()) for (const l of p.links) if (l.rel === 'cause' && cluster.some((d) => d.id === l.target)) counts.set(p.id, (counts.get(p.id) ?? 0) + 1);
  const best = [...counts.entries()].map(([id, n]) => ({ p: byId.get(id)!, n }))
    .sort((a, b) => Number(a.p.status === 'done') - Number(b.p.status === 'done') || b.n - a.n)[0]?.p;
  return best ? { key: best.key, title: best.title, url: best.url, status: best.statusText ?? best.status, done: best.status === 'done' } : undefined;
}

/** Incidents of the cluster that have no link to the Problem yet (either side of the link counts). */
export function unlinkedTo(problem: Doc | undefined, cluster: Doc[]): string[] {
  if (!problem) return [];
  const linked = new Set([...problem.links.filter((l) => l.rel === 'cause').map((l) => l.target)]);
  return cluster.filter((d) => !linked.has(d.id) && !d.links.some((l) => l.rel === 'cause' && l.target === problem.id)).map((d) => d.key);
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A short name for the problem: the services and the shared error, else the incident's own title. */
export function problemSummary(pack: EvidencePack): string {
  const p = pack.pattern;
  const svc = (p?.services.length ? p.services : pack.subject.services).slice(0, 2).join(', ');
  const what = p?.commonError ? `"${clip(p.commonError.replace(/^\[FIRING\]\s*/i, ''), 70)}"` : pack.subject.title;
  return clip(`Recurring${svc ? ` ${svc}` : ''} failure: ${what} (${p?.occurrence ?? 1} incidents since ${p?.firstSeen ?? pack.subject.date})`, 250);
}

/** The draft Problem: everything an agent needs to approve it, every line citing an issue or page. */
export function problemDraft(pack: EvidencePack): ProblemDraft {
  const p = pack.pattern;
  const occ = pack.occurrences;
  const sections: ProblemDraft['sections'] = [];
  sections.push({
    heading: 'Why this is a problem',
    lines: [
      `${pack.subject.key} is occurrence ${p?.occurrence ?? 1} of the same failure, first seen ${p?.firstSeen ?? '—'}, ${p?.inLast90Days ?? 0} in the last 90 days.`,
      p?.intervalsDays.length ? `Days between occurrences: ${p.intervalsDays.join(', ')} (${p.trend}).` : '',
      p?.commonError ? `Shared error: ${p.commonError}` : '',
    ].filter(Boolean),
  });
  sections.push({
    heading: 'Incidents',
    lines: [...occ.map((o) => `${o.key} (${o.date}) ${o.title}${o.cameBackAfterDays !== undefined ? `: came back after ${o.cameBackAfterDays} days` : ''}`), `${pack.subject.key} (${pack.subject.date}) ${pack.subject.title}: current`],
  });
  const fixes = occ.filter((o) => o.howFixed).map((o) => `${o.key}: ${clip(o.howFixed!, 220).replace(/[.;\s]+$/, '')}${fixKind(o.howFixed) === 'stopgap' ? ' (stop-gap)' : ''}`);
  if (fixes.length) sections.push({ heading: 'How each occurrence was fixed (workarounds so far)', lines: fixes });
  if (pack.fixDidNotStick.length) sections.push({ heading: 'Why the fixes did not stick', lines: pack.fixDidNotStick.map((s) => s.text) });
  if (pack.postmortems.length) sections.push({ heading: 'Postmortems', lines: pack.postmortems.slice(0, 3).map((x) => x.title) });
  if (pack.openPromises.length) {
    sections.push({ heading: 'Promises still open', lines: pack.openPromises.map((x) => `${x.key} ${x.title}: ${x.owner}, open ${x.openDays} days${x.overdueDays ? `, ${x.overdueDays} overdue` : ''}${x.openDuringRepeat ? '; the problem came back while it was open' : ''}`) });
  }
  if (pack.decisions.length) sections.push({ heading: 'Decisions involved', lines: pack.decisions.slice(0, 3).map((d) => d.title) });
  sections.push({ heading: 'Proposed by Foretold', lines: ['Built from the linked incidents and their postmortems. An agent reviewed and approved it.'] });
  return {
    summary: problemSummary(pack),
    sections,
    incidents: [...occ.map((o) => o.key), pack.subject.key],
    services: p?.services.length ? p.services : pack.subject.services,
  };
}

export function proposeProblem(pack: EvidencePack, cluster: Doc[], problems: Doc[], threshold = DEFAULT_PROBLEM_THRESHOLD): ProblemProposal {
  const occurrence = pack.pattern?.occurrence ?? 1;
  const base = { version: 1 as const, issueKey: pack.subject.key, occurrence, threshold, unlinked: [] as string[] };
  if (pack.subject.kind !== 'incident') return { ...base, state: 'not-an-incident' };
  const existing = existingProblem(cluster, problems);
  if (existing) {
    const doc = problems.find((p) => p.key === existing.key);
    return { ...base, state: 'linked', existing, unlinked: unlinkedTo(doc, cluster) };
  }
  if (occurrence < threshold) return { ...base, state: 'below-threshold' };
  return { ...base, state: 'propose', draft: problemDraft(pack) };
}

// ---------- ADF ----------

const text = (t: string, marks?: any[]) => ({ type: 'text', text: t, ...(marks ? { marks } : {}) });
const ISSUE_KEY = /\b([A-Z][A-Z0-9]+-\d+)\b/g;

/** A line of text where issue keys become links to the issue. */
function linked(line: string, site: string): any[] {
  const out: any[] = [];
  let last = 0;
  for (const m of line.matchAll(ISSUE_KEY)) {
    if (m.index! > last) out.push(text(line.slice(last, m.index)));
    out.push(text(m[1], [{ type: 'link', attrs: { href: `${site}/browse/${m[1]}` } }]));
    last = m.index! + m[1].length;
  }
  if (last < line.length) out.push(text(line.slice(last)));
  return out.length ? out : [text(' ')];
}

/** Sections as an ADF document (headings + bullet lists), for a Problem description or a comment. */
export function sectionsToAdf(sections: { heading: string; lines: string[] }[], site: string, intro?: string): any {
  const content: any[] = [];
  if (intro) content.push({ type: 'paragraph', content: [text(intro, [{ type: 'em' }])] });
  for (const s of sections) {
    content.push({ type: 'heading', attrs: { level: 3 }, content: [text(s.heading)] });
    content.push({ type: 'bulletList', content: s.lines.map((l) => ({ type: 'listItem', content: [{ type: 'paragraph', content: linked(l, site) }] })) });
  }
  return { type: 'doc', version: 1, content };
}

// ---------- post-incident review pre-fill (item 12) ----------

/** What the review should start from: the history, the state of earlier promises, and the questions to ask. */
export function reviewSections(pack: EvidencePack, closedPromises: { key: string; title: string }[] = []): { heading: string; lines: string[] }[] {
  const p = pack.pattern;
  const out: { heading: string; lines: string[] }[] = [];
  if (!p || !pack.occurrences.length) {
    out.push({ heading: 'History', lines: [`No earlier occurrence of ${pack.subject.key} was found.`] });
  } else {
    out.push({ heading: 'This has happened before', lines: [
      `${pack.subject.key} is occurrence ${p.occurrence}, first seen ${p.firstSeen ?? '—'} (${p.trend}).`,
      ...pack.occurrences.map((o) => `${o.key} (${o.date}): ${o.howFixed ? clip(o.howFixed, 200).replace(/[.;\s]+$/, '') : 'no fix recorded'}${o.cameBackAfterDays !== undefined ? `; came back after ${o.cameBackAfterDays} days` : ''}`),
    ] });
  }
  if (pack.openPromises.length || closedPromises.length) {
    out.push({ heading: 'Earlier action items', lines: [
      ...pack.openPromises.map((x) => `${x.key} ${x.title}: still open (${x.owner}, ${x.openDays} days)${x.openDuringRepeat ? ', open while this happened again' : ''}`),
      ...closedPromises.map((x) => `${x.key} ${x.title}: done`),
    ] });
  }
  if (pack.fixDidNotStick.length) out.push({ heading: 'Why earlier fixes did not stick', lines: pack.fixDidNotStick.map((s) => s.text) });
  if (pack.decisions.length) out.push({ heading: 'Decisions involved', lines: pack.decisions.slice(0, 3).map((d) => d.title) });
  const questions: string[] = [];
  for (const x of pack.openPromises.filter((y) => y.openDuringRepeat)) questions.push(`Why is ${x.key} still open after ${x.openDays} days, and what would it take to finish it now?`);
  if (pack.occurrences.some((o) => o.howFixed && fixKind(o.howFixed) === 'stopgap')) questions.push('Earlier fixes were stop-gaps. What is the permanent fix, and who owns it?');
  if (pack.decisions.length) questions.push(`Does ${pack.decisions[0].title} still hold, or should it be revisited?`);
  if (questions.length) out.push({ heading: 'Questions for this review', lines: questions });
  return out;
}
