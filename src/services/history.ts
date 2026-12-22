// "History of this problem" (item 18): the live section a postmortem template inserts with the Foretold macro.
//
// Which problem: the issue key set in the macro, else the incident the page is about (the newest incident the
// page links to or names). The history itself is that incident's stored analysis (made when the incident was
// created or changed), filtered to the viewer, plus the stored health of the decisions it involves.
// Nothing is matched on a view.

import { buildEvidence } from '../core/evidence';
import type { EvidencePack } from '../core/evidence';
import type { DecisionHealth } from '../core/revisit';
import { SqlIndex } from '../store/sql';
import { jira } from '../ingest/clients';
import { mapPage } from '../ingest/indexer';
import { analysisForViewer } from './triage';
import { decisionForViewer } from './decisions';
import { fixDidNotStick } from './related';

const index = new SqlIndex();
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

export interface ProblemHistory {
  issueKey: string;
  pack: EvidencePack;
  decisions: Pick<DecisionHealth, 'page' | 'verdict' | 'headline'>[];
  hidden: number;
}

/** The incident a page is about: the newest incident it links to or names. */
export async function incidentOfPage(pageId: string): Promise<string | undefined> {
  const page = await mapPage(pageId);
  const ids = [...new Set([...page.doc.links.map((l) => l.target), ...page.doc.mentions])].filter((id) => id.startsWith('jira:'));
  const docs = (await index.load(ids)).filter((s) => s.doc.kind === 'incident').sort((a, b) => b.doc.occurredAt.localeCompare(a.doc.occurredAt));
  return docs[0]?.doc.key;
}

export async function problemHistory(opts: { issueKey?: string; pageId?: string }): Promise<ProblemHistory | { none: string }> {
  const given = opts.issueKey?.trim().toUpperCase();
  const key = given && ISSUE_KEY.test(given) ? given : opts.pageId ? await incidentOfPage(opts.pageId) : undefined;
  if (!key) return { none: 'This page does not name an incident yet. Link the incident in the page, or set its key in the macro settings.' };
  if (!(await jira.visibleKeys([key])).has(key)) return { none: `You cannot open ${key}, so Foretold shows nothing about it.` };
  const { visible, hidden } = await analysisForViewer(key);
  const pack = buildEvidence(visible);
  pack.fixDidNotStick = await fixDidNotStick(visible).catch(() => []);
  const decisions = (await Promise.all(pack.decisions.filter((d) => /^\d+$/.test(d.key)).slice(0, 4).map((d) => decisionForViewer(d.key).catch(() => undefined))))
    .filter((d): d is NonNullable<typeof d> => !!d)
    .map((d) => ({ page: d.page, verdict: d.verdict, headline: d.headline }));
  return { issueKey: key, pack, decisions, hidden };
}
