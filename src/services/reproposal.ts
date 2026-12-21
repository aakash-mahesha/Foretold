// Re-proposal flag (item 16), server side. The rules are in src/core/reproposal.ts.
//
// When it is computed (never on a plain view, except once for a proposal nobody analysed yet):
//   - a proposal page is created or edited (page trigger, through analyseDecision);
//   - the admin-started decision pass after "Index everything".
// The judge (Forge LLM, under the monthly cap) runs only for shortlisted pairs whose texts changed since the last
// judgement. Viewing reads the stored result and keeps only pages and issues the viewer can open.

import { kvs } from '@forge/kvs';
import { mapConfluencePage } from '../core/doc';
import type { Doc, Mapped } from '../core/doc';
import { extractFeatures } from '../core/features';
import { findRelated } from '../core/match';
import { basisOf, decide, fingerprint, isProposal, judgePrompt, parseJudgement, proposalText, readRejection, shortlist } from '../core/reproposal';
import type { Judgement, Reproposal, ReproposalMatch } from '../core/reproposal';
import { confluence, jira } from '../ingest/clients';
import { SqlIndex } from '../store/sql';
import { matchConfig } from '../store/settings';
import { onceAtATime } from '../store/lock';
import { ask } from './llm';

const KEY = (pageId: string) => `reproposal:${pageId}`;
const index = new SqlIndex();

/** Recompute and store one page's re-proposal check. Pages that are not proposals get nothing stored. */
export async function analyseReproposal(m: Mapped): Promise<Reproposal | undefined> {
  if (!isProposal(m.doc)) { await kvs.delete(KEY(m.doc.key)).catch(() => undefined); return undefined; }
  const { cfg, site } = await matchConfig();
  const now = new Date().toISOString();
  const res = await findRelated({ doc: m.doc, f: extractFeatures(m.doc, m.content) }, index, { asOf: now, now, limit: 30 });
  const hits = shortlist(m.doc, [...res.background, ...res.related, ...res.postmortems]);
  const prev = await kvs.get<Reproposal>(KEY(m.doc.key));
  const newText = proposalText(m.content);

  const judgements: NonNullable<Reproposal['judgements']> = {};
  const candidates: { hit: (typeof hits)[number]; older: Mapped; judgement?: Judgement; fp: string }[] = [];
  let note: string | undefined;
  for (const hit of hits) {
    let older: Mapped;
    try { older = mapConfluencePage(await confluence.page(hit.key), site, cfg); } catch { continue; }
    const rejection = readRejection(older.content);
    const olderText = proposalText(older.content);
    const fp = fingerprint(newText, olderText, rejection.decision, ...rejection.objections);
    let judgement = prev?.judgements?.[hit.key]?.fp === fp ? prev.judgements[hit.key].judgement : undefined;
    if (!judgement && !note) {
      const p = judgePrompt({ title: m.doc.title, text: newText }, { title: older.doc.title, text: olderText, rejection });
      const r = await ask(p.system, p.user, 2000).catch((e) => ({ refused: `the LLM call failed (${String(e?.message ?? e).slice(0, 80)})` }));
      if ('refused' in r) note = r.refused;
      else judgement = parseJudgement(r.text) ?? undefined;
      if (!('refused' in r) && !judgement) console.warn(`deja-vu: re-proposal judgement for ${m.doc.key} vs ${hit.key} was not usable`);
    }
    if (judgement) judgements[hit.key] = { fp, judgement };
    candidates.push({ hit, older, judgement, fp });
  }

  // Judged when every candidate has a judgement; otherwise the soft rule (never a claim of a re-proposal).
  const judged = candidates.every((c) => !!c.judgement);
  const flagged = decide(candidates.map((c) => ({ hit: c.hit, judgement: c.judgement })), judged);
  const matches: ReproposalMatch[] = [];
  for (const f of flagged) {
    const c = candidates.find((x) => x.hit.key === f.hit.key)!;
    matches.push({
      page: { id: c.older.doc.key, title: c.older.doc.title, url: c.older.doc.url },
      rejection: readRejection(c.older.content), verdict: f.verdict, idea: f.judgement?.idea, differs: f.judgement?.differs,
      score: c.hit.score, basis: await basisFor(c.older.doc), fp: c.fp,
    });
  }
  const out: Reproposal = { pageId: m.doc.key, at: now, matches, judged: judged ? 'llm' : 'rules', note: judged ? undefined : note, judgements };
  await kvs.set(KEY(m.doc.key), out);
  console.info(`deja-vu: re-proposal check ${m.doc.title}: ${hits.length} shortlisted, ${matches.map((x) => `${x.verdict} ${x.page.title}`).join('; ') || 'nothing flagged'}${note ? ` (${note})` : ''}`);
  return out;
}

/** The basis of a rejection, resolved from the index (the docs it cites, their action items, and who cites them). */
async function basisFor(rejected: Doc): Promise<ReproposalMatch['basis']> {
  const docs = new Map<string, Doc>();
  const load = async (ids: string[]) => { for (const s of await index.load(ids.filter((id) => !docs.has(id)))) docs.set(s.doc.id, s.doc); };
  await load([...rejected.mentions, ...rejected.links.map((l) => l.target)]);
  const pms = [...docs.values()].filter((d) => d.kind === 'postmortem');
  await load(pms.flatMap((pm) => [...pm.mentions, ...pm.links.map((l) => l.target)]));
  const citing = new Map<string, Doc[]>();
  for (const pm of pms) {
    const ids = await index.candidates([`m:${pm.id}`], 30);
    await load(ids);
    citing.set(pm.id, ids.map((id) => docs.get(id)).filter((d): d is Doc => !!d));
  }
  return basisOf(rejected, (id) => docs.get(id), (id) => citing.get(id) ?? []);
}

/** For the banner: the stored check, analysed once if missing, with only what this viewer can open. */
export async function reproposalForViewer(pageId: string): Promise<Reproposal | undefined> {
  let r = await kvs.get<Reproposal>(KEY(pageId));
  if (!r) {
    // Never checked (for example written before this feature): only a page the index knows as a proposal is fetched.
    const [indexed] = await index.load([`conf:${pageId}`]);
    if (!indexed || !isProposal(indexed.doc)) return undefined;
    // Once, even when the page loads the banner twice at the same moment (no duplicate AI calls).
    r = await onceAtATime(`reproposal:${pageId}`, async () => {
      const { cfg, site } = await matchConfig();
      return analyseReproposal(mapConfluencePage(await confluence.page(pageId), site, cfg));
    });
  }
  if (!r?.matches.length) return undefined;
  const issueKeys = r.matches.flatMap((m) => m.basis.filter((b) => b.kind === 'issue').map((b) => b.key));
  const visibleIssues = await jira.visibleKeys(issueKeys).catch(() => new Set<string>());
  const pageIds = [...new Set(r.matches.flatMap((m) => [m.page.id, ...m.basis.filter((b) => b.kind === 'page').map((b) => b.key)]))];
  const visiblePages = new Set<string>();
  for (const id of pageIds) if (await confluence.canView(id).catch(() => false)) visiblePages.add(id);
  const matches = r.matches.filter((m) => visiblePages.has(m.page.id)).map((m) => ({
    ...m, basis: m.basis.filter((b) => (b.kind === 'page' ? visiblePages.has(b.key) : visibleIssues.has(b.key))),
  }));
  // Judgements are internal (they name pages the viewer may not open).
  return matches.length ? { ...r, matches, judgements: undefined } : undefined;
}
