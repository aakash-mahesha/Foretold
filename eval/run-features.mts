// Offline evaluation of the features built on top of matching (roadmap phases 3 and later), against
// seed/feature-labels.json. Reads the site snapshot that `npm run eval` cached in eval/.cache.json, maps it with
// the same src/core code the app uses, and writes eval/feature-results.json for eval/check-scores.mjs.
//
//   node --import ./eval/ts-resolve.mjs eval/run-features.mts [--verbose]

import fs from 'node:fs';
import path from 'node:path';
import { mapConfluencePage, mapJiraIssue } from '../src/core/doc';
import type { Mapped, MatchConfig } from '../src/core/doc';
import { extractFeatures } from '../src/core/features';
import { MemoryIndex } from '../src/core/index-mem';
import { buildDecisionHealth, citingIncidents, isDecision, matchRisk, riskIncidents } from '../src/core/revisit';
import type { IncidentText } from '../src/core/revisit';
import { findRelated } from '../src/core/match';
import { buildEvidence } from '../src/core/evidence';
import { detectFixDidNotStick } from '../src/core/stick';
import { DEFAULT_PROBLEM_THRESHOLD, proposeProblem } from '../src/core/problem';
import { planReport } from '../src/core/plan';
import type { DecisionVerdict } from '../src/core/plan';
import type { Hit } from '../src/core/match';
import { addedLines, checkChange, extractRules } from '../src/core/change';
import { emptyContent } from '../src/core/content';
import { aggregate, problemsOf, promiseFactsOf } from '../src/core/insights';
import { agedPromises, planAgeingAlerts } from '../src/core/ageing';
import { basisOf, decide, isProposal, parseJudgement, readRejection, shortlist } from '../src/core/reproposal';
import { isMeetingNotes, parseChoices, shortlistFor, tasksIn, verdictFor } from '../src/core/meetings';
import { findEntities } from '../src/core/doc';
import { assessChange, candidateIds, isChangeRequest } from '../src/core/changerisk';
import type { DecisionFacts } from '../src/core/changerisk';
import { hintFrom, queryFor } from '../src/core/duplicate';
import { queueClusters } from '../src/core/queue';
import { HISTORY_OUTPUT_NAMES, historyOutputs } from '../src/core/automation';
import { fragment, keyArg, openPromiseKeys, repeatsOfKeys } from '../src/core/jql';
import { handoffAdf, handoffSections, mergeDescription, HANDOFF_TITLE } from '../src/core/handoff';
import { withoutHandoff } from '../src/core/handoff-marker';
import { fixesOf, harmsFrom, headline as runbookHeadline, namesUsed, renamesIn, shownFixes, staleNames } from '../src/core/runbook';

const ROOT = path.resolve(import.meta.dirname, '..');
const VERBOSE = process.argv.includes('--verbose');
const CACHE = path.join(ROOT, 'eval', '.cache.json');
if (!fs.existsSync(CACHE)) { console.error('eval/.cache.json not found. Run `npm run eval` first.'); process.exit(1); }

const data = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'settings.json'), 'utf8'));
const truth = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'ground-truth.json'), 'utf8'));
const labels = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'feature-labels.json'), 'utf8'));
const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', '.state.json'), 'utf8'));
const SITE = (process.env.ATL_SITE ?? 'https://example.atlassian.net').replace(/\/$/, '');
// Fixed "now" so scores do not drift with the calendar (the corpus ends in December 2026).
const NOW = '2026-12-20T00:00:00.000Z';

const cfg: MatchConfig = { entities: settings.entities, occurredField: data.occurredField, resolvedField: data.resolvedField, peopleNames: data.peopleNames };
const index = new MemoryIndex();
const byId = new Map<string, Mapped>();
for (const i of data.issues) { const m = mapJiraIssue(i, SITE, cfg); index.upsert(m.doc, extractFeatures(m.doc, m.content)); byId.set(m.doc.id, m); }
for (const p of data.pages) { const m = mapConfluencePage(p, SITE, cfg); index.upsert(m.doc, extractFeatures(m.doc, m.content)); byId.set(m.doc.id, m); }

const keyOf = (seedId: string) => state.items[seedId]?.key as string | undefined;
const pageOf = (seedId: string) => state.items[seedId]?.pageId as string | undefined;
const clusterKeys = (c: string): Set<string> => new Set((truth.clusters[c] ?? []).map((x: any) => x.ref as string));
const textOf = (id: string): IncidentText | undefined => {
  const m = byId.get(id);
  return m ? { key: m.doc.key, url: m.doc.url, date: m.doc.occurredAt.slice(0, 10), services: m.doc.services, text: m.content.text } : undefined;
};

// ---------- item 15: decision revisit ----------

const dec = { verdictRight: 0, verdictTotal: 0, condRight: 0, condTotal: 0, tp: 0, fp: 0, fn: 0, forbidden: 0, revisitRight: 0, revisitTotal: 0 };
const decRows: string[] = [];
const verdicts = new Map<string, DecisionVerdict>(); // every decision page's verdict, for the planning check
for (const [seedId, want] of Object.entries<any>(labels.decisions)) {
  const pageId = pageOf(seedId);
  const m = pageId ? byId.get(`conf:${pageId}`) : undefined;
  if (!m || !isDecision(m.doc)) { decRows.push(`${seedId}: page not found or not a decision`); dec.verdictTotal++; continue; }
  const res = await matchRisk(m, index, NOW);
  const cited = await citingIncidents(m.doc.id, m.doc.occurredAt, index);
  const ids = [...(res ? riskIncidents(res, m.doc.occurredAt).map((h) => h.id) : []), ...cited.map((c) => c.s.doc.id)];
  const h = buildDecisionHealth(m, res, ids.map(textOf).filter((x): x is IncidentText => !!x), cfg, NOW, cited);

  verdicts.set(m.doc.key, { verdict: h.verdict, headline: h.headline });

  // "Revisited: <date>" on the page: written today, the banner clears (nothing counts); written the day before the
  // latest incident, only the incidents after that day count. The page text is the only thing changed.
  if (h.incidents.length) {
    const revisit = (d: string) => buildDecisionHealth({ ...m, content: { ...m.content, text: `${m.content.text}\nRevisited: ${d}` } }, res, ids.map(textOf).filter((x): x is IncidentText => !!x), cfg, NOW, cited);
    const today = revisit(NOW.slice(0, 10));
    const before = new Date(Date.parse(h.incidents[h.incidents.length - 1].date) - 86_400_000).toISOString().slice(0, 10);
    const mid = revisit(before);
    const wantMid = h.incidents.filter((i) => i.date > before).map((i) => i.key).join(',');
    const ok = today.verdict === 'quiet' && !today.incidents.length && mid.incidents.map((i) => i.key).join(',') === wantMid && mid.revisitedAt === before;
    dec.revisitTotal++; if (ok) dec.revisitRight++;
    if (!ok) decRows.push(`${seedId}: revisit check failed (today ${today.verdict}/${today.incidents.length}, after ${before}: ${mid.incidents.map((i) => i.key).join(',') || '-'} want ${wantMid || '-'})`);
  }
  const verdictOk = want.verdict === 'not-revisit' ? h.verdict !== 'revisit' : h.verdict === want.verdict;
  dec.verdictTotal++; if (verdictOk) dec.verdictRight++;
  if (typeof want.conditionMet === 'boolean') { dec.condTotal++; if (h.conditions.some((c) => c.met) === want.conditionMet) dec.condRight++; }

  // Incidents: those after the page in the labelled clusters are expected; incidents from other clusters count as
  // extras only when they are in a planted cluster (one-offs may legitimately cite a page). "never" clusters must not appear.
  const got = new Set(h.incidents.map((i) => i.key));
  const expected = new Set<string>();
  for (const c of want.clusters) for (const k of clusterKeys(c)) { const d = [...byId.values()].find((x) => x.doc.key === k); if (d && d.doc.occurredAt > m.doc.occurredAt) expected.add(k); }
  const planted = new Set(Object.keys(truth.clusters).flatMap((c) => [...clusterKeys(c)]));
  const extra = [...got].filter((k) => !expected.has(k) && planted.has(k));
  const missed = [...expected].filter((k) => !got.has(k));
  const forbidden = [...got].filter((k) => want.never.some((c: string) => clusterKeys(c).has(k)));
  dec.tp += [...expected].filter((k) => got.has(k)).length; dec.fp += extra.length; dec.fn += missed.length; dec.forbidden += forbidden.length;
  if (!verdictOk || missed.length || extra.length || forbidden.length || VERBOSE) {
    decRows.push(`${seedId.padEnd(22)} ${h.verdict.padEnd(8)} want ${want.verdict.padEnd(12)} got ${[...got].join(',') || '-'}${missed.length ? ` miss:${missed.join(',')}` : ''}${extra.length ? ` extra:${extra.join(',')}` : ''}${forbidden.length ? ` FORBIDDEN:${forbidden.join(',')}` : ''}`);
  }
  if (VERBOSE) console.log(`${seedId}: ${h.headline}\n  ${h.conditions.map((c) => `${c.met ? 'MET' : '-'} ${c.text}${c.evidence ? ` <- ${c.evidence.key}` : ''}`).join('\n  ')}`);
}

// ---------- item 9: problem proposals ----------
// Expected: "propose" exactly when an incident is at least the 3rd of its planted cluster (by date); one-offs never.
// Every incident a draft would link must belong to the same cluster.

const prob = { right: 0, total: 0, tp: 0, fp: 0, linkOk: 0, linkTotal: 0 };
const probRows: string[] = [];
const clusterOf = new Map<string, string>();
for (const [c, items] of Object.entries<any[]>(truth.clusters)) for (const x of items) clusterOf.set(x.ref, c);
for (const q of truth.queries.filter((x: any) => x.kind === 'incident')) if (q.cluster) clusterOf.set(q.ref, q.cluster);
const docOf = (key: string) => [...byId.values()].find((x) => x.doc.key === key);
// Item 22 (the Automation action) is scored in the same loop: its outputs come from the same match result.
const auto = { repeats: 0, found: 0, wrongLast: [] as string[], falseRepeat: [] as string[], promiseMismatch: 0 };
for (const q of truth.queries.filter((x: any) => x.kind === 'incident')) {
  const m = docOf(q.ref);
  if (!m) continue;
  const c = clusterOf.get(q.ref);
  const position = c ? [...clusterOf.entries()].filter(([, cc]) => cc === c).map(([k]) => docOf(k)).filter((d) => d && d.doc.occurredAt <= m.doc.occurredAt).length : 1;
  const want = position >= DEFAULT_PROBLEM_THRESHOLD ? 'propose' : 'below-threshold';
  const stored = { doc: m.doc, f: extractFeatures(m.doc, m.content) };
  const res = await findRelated(stored, index, { asOf: m.doc.occurredAt, now: NOW });
  const pack = buildEvidence(res);
  const out = historyOutputs(res);
  if (position > 1) { auto.repeats++; if (out.isRepeat) auto.found++; } else if (out.isRepeat) auto.falseRepeat.push(`${q.ref}->${out.lastKey}`);
  if (out.isRepeat && c && clusterOf.has(out.lastKey) && clusterOf.get(out.lastKey) !== c) auto.wrongLast.push(`${q.ref}->${out.lastKey}`);
  if (out.openPromises !== pack.openPromises.length) auto.promiseMismatch++;
  pack.fixDidNotStick = await detectFixDidNotStick(res, index);
  const cluster = (await index.load([m.doc.id, ...res.recurrence.items.map((h) => h.id)])).map((s) => s.doc);
  const p = proposeProblem(pack, cluster, []);
  prob.total++;
  if (p.state === want) prob.right++;
  if (p.state === 'propose' && want === 'propose') prob.tp++;
  if (p.state === 'propose' && want !== 'propose') prob.fp++;
  for (const k of p.draft?.incidents ?? []) { prob.linkTotal++; if (c && clusterOf.get(k) === c) prob.linkOk++; else probRows.push(`${q.ref}: draft would link ${k} (not in ${c ?? 'a cluster'})`); }
  if (p.state !== want) probRows.push(`${q.ref} (${c ?? 'one-off'} #${position}): ${p.state}, want ${want} (occurrence ${p.occurrence})`);
}

// The manifest must declare exactly the outputs the action returns (Automation drops undeclared ones).
const manifestText = fs.readFileSync(path.join(import.meta.dirname, '..', 'manifest.yml'), 'utf8');
const actionBlock = manifestText.slice(manifestText.indexOf('    - key: dv-find-history'), manifestText.indexOf('      outputContext:', manifestText.indexOf('    - key: dv-find-history')));
const declared = [...actionBlock.slice(actionBlock.indexOf('      outputs:')).matchAll(/^        (\w+):$/gm)].map((x) => x[1]);
const autoOutputsOk = declared.join(',') === HISTORY_OUTPUT_NAMES.join(',') && declared.length <= 10;
if (!autoOutputsOk || auto.wrongLast.length || auto.promiseMismatch || VERBOSE) console.log(`automation action: repeats named ${auto.found}/${auto.repeats}; wrong last ${auto.wrongLast.join(' ') || '-'}; false repeat on first ${auto.falseRepeat.join(' ') || '-'}; promise count mismatches ${auto.promiseMismatch}; outputs ${autoOutputsOk ? 'match manifest' : `MISMATCH manifest ${declared.join(',')}`}`);

// ---------- item 5: sprint / backlog memory ----------
// The planning items in the ground truth (epics, stories, tasks): incidents and decisions flagged on each must be
// among its labelled older items (precision), and the labelled ones should be flagged (recall).

for (const m of [...byId.values()].filter((x) => isDecision(x.doc) && !verdicts.has(x.doc.key))) {
  const res = await matchRisk(m, index, NOW);
  const h = buildDecisionHealth(m, res, [], cfg, NOW, await citingIncidents(m.doc.id, m.doc.occurredAt, index));
  verdicts.set(m.doc.key, { verdict: h.verdict, headline: h.headline });
}
function hitOfDoc(d: Mapped['doc']): Hit {
  return { id: d.id, key: d.key, title: d.title, url: d.url, kind: d.kind, status: d.status, occurredAt: d.occurredAt, score: 0, signals: { lex: 0, sig: 0, tech: 0, ent: 0, link: 0 }, reasons: [], services: d.services };
}
const plan = { tp: 0, fp: 0, fn: 0, flagged: 0, total: 0 };
// Later repeats per incident, as the badge table stores them in the app (each incident's earlier repeats, inverted).
const laterRepeats = new Map<string, Hit[]>();
for (const s of index.all().filter((x) => x.doc.kind === 'incident')) {
  const r = await findRelated(s, index, { asOf: s.doc.occurredAt, now: NOW });
  for (const h of r.recurrence.items) laterRepeats.set(h.key, [...(laterRepeats.get(h.key) ?? []), hitOfDoc(s.doc)]);
}
const planRows: string[] = [];
const hitOf = hitOfDoc;
for (const q of truth.queries.filter((x: any) => ['epic', 'story', 'task'].includes(x.kind))) {
  const m = docOf(q.ref);
  if (!m) continue;
  const res = await findRelated({ doc: m.doc, f: extractFeatures(m.doc, m.content) }, index, { asOf: NOW, now: NOW });
  const pmIncidents = new Map<string, Hit[]>();
  for (const pm of res.postmortems) {
    const [d] = await index.load([pm.id]);
    const ids = [...(d?.doc.links.map((l) => l.target) ?? []), ...(d?.doc.mentions ?? [])].filter((t) => t.startsWith('jira:'));
    pmIncidents.set(pm.id, (await index.load(ids)).filter((s) => s.doc.kind === 'incident').map((s) => hitOf(s.doc)));
  }
  const [item] = planReport([{ res, status: m.doc.statusText ?? m.doc.status, pmIncidents, laterRepeats }], verdicts, NOW).items;
  const got = new Set(item.flags.filter((f) => f.kind === 'incidents' || f.kind === 'decision').flatMap((f) => f.keys));
  const labelled = new Set<string>(q.recall.map((r: any) => r.ref));
  // An incident counts as labelled when its own postmortem is labelled, or when it is in the same planted cluster as a
  // labelled incident (another occurrence of the same problem).
  for (const r of [...labelled]) {
    const d = byId.get(`conf:${r}`)?.doc ?? docOf(r)?.doc;
    if (d?.kind === 'postmortem') for (const t of [...d.links.map((l) => l.target), ...d.mentions]) if (t.startsWith('jira:') && docOf(t.slice(5))?.doc.kind === 'incident') labelled.add(t.slice(5));
  }
  for (const r of [...labelled]) { const c = clusterOf.get(r); if (c) for (const [k, cc] of clusterOf) if (cc === c) labelled.add(k); }
  const expected = q.recall.map((r: any) => r.ref as string).filter((k) => { const d = docOf(k)?.doc ?? byId.get(`conf:${k}`)?.doc; return d && (d.kind === 'incident' || (isDecision(d) && verdicts.get(d.key)?.verdict !== 'quiet')); });
  plan.total++; if (item.risk !== 'none') plan.flagged++;
  const extra = [...got].filter((k) => !labelled.has(k));
  const missed = expected.filter((k) => !got.has(k));
  plan.tp += [...got].filter((k) => labelled.has(k)).length; plan.fp += extra.length; plan.fn += missed.length;
  if (extra.length || missed.length || VERBOSE) planRows.push(`${q.ref} [${item.risk}] got ${[...got].join(',') || '-'}${missed.length ? ` miss:${missed.join(',')}` : ''}${extra.length ? ` extra:${extra.join(',')}` : ''}`);
}

// ---------- item 29 / insights: recurring problems and the yearly pattern ----------
const edges: [string, string][] = [];
for (const [earlier, later] of laterRepeats) for (const h of later) edges.push([h.key, earlier]);
const incs = index.all().filter((x) => x.doc.kind === 'incident');
const groups = problemsOf(incs.map((x) => ({ key: x.doc.key, date: x.doc.occurredAt })), edges);
const facts = incs.map(({ doc }) => ({ key: doc.key, title: doc.title, url: doc.url, date: doc.occurredAt, resolvedAt: doc.resolvedAt, status: doc.status, services: doc.services, problem: groups.get(doc.key) ?? doc.key, repeat: false }));
for (const i of facts) i.repeat = facts.some((o) => o.problem === i.problem && o.date < i.date);
const ins = aggregate({ at: NOW, incidents: facts, promises: [], decisions: [] }, NOW);
const yearlyOk = ins.lastYear.yearly.some((y) => clusterOf.get(y.problem) === 'C9') && ins.lastYear.yearly.every((y) => clusterOf.get(y.problem) === 'C9');
const topOk = clusterOf.get(ins.problems[0]?.id ?? '') === 'C1';
// Recurring problems should not mix planted clusters.
// Only labelled incidents count (planted clusters and one-offs); items added on the live site later (tests) are unlabelled.
const oneOff = new Set<string>(truth.oneOffIncidents.map((x: any) => x.ref));
const mixed = ins.problems.filter((p) => new Set(p.keys.filter((k) => clusterOf.has(k) || oneOff.has(k)).map((k) => clusterOf.get(k) ?? `one-off:${k}`)).size > 1).map((p) => p.keys.join('+'));
if (!yearlyOk || !topOk || mixed.length || VERBOSE) console.log(`insights: yearly ${ins.lastYear.yearly.map((y) => y.problem).join(',') || '-'} top ${ins.problems[0]?.id} mixed ${mixed.join(' ') || '-'}`);

// ---------- item 30: promise ageing ----------
// Expected from the answer key: a labelled promise, open in the snapshot, open 90+ days, whose planted cluster has an
// incident after the promise was opened. Unlabelled action items (added on the site later) are reported, not scored.
const linkedDocs = new Map([...byId.values()].map((m) => [m.doc.id, m.doc]));
const promiseFacts = promiseFactsOf(index.all().filter((x) => x.doc.kind === 'action').map((x) => x.doc), linkedDocs, facts);

// ---------- Phase 7: the dashboard gadget's trend (repeat rate and promise debt by month) ----------
// Self-consistency: the current month's point must equal the headline numbers, overdue never exceeds open, and every
// done promise must carry its resolution date (without it the past months would undercount the debt).
const trendIns = aggregate({ at: NOW, incidents: facts, promises: promiseFacts, decisions: [] }, NOW);
const tLast = trendIns.trend[trendIns.trend.length - 1];
const doneNoDate = promiseFacts.filter((p) => p.status === 'done' && !p.doneAt).map((p) => p.key);
const recent = facts.filter((i) => i.date >= new Date(Date.parse(NOW) - 91 * 86_400_000).toISOString() && i.date < NOW);
const trendOk = trendIns.trend.length >= 12 && !!tLast
  && tLast.openPromises === trendIns.kpi.openPromises && tLast.overduePromises === trendIns.kpi.overduePromises
  && tLast.incidents3m === recent.length && trendIns.trend.every((r) => r.overduePromises <= r.openPromises && r.repeatRate3m >= 0 && r.repeatRate3m <= 100);
if (!trendOk || doneNoDate.length || VERBOSE) console.log(`gadget trend: ${trendOk ? 'ok' : 'BROKEN'}; done without date ${doneNoDate.join(',') || '-'}\n  ${trendIns.trend.map((r) => `${r.month} rep ${r.repeatRate3m}% of ${r.incidents3m} open ${r.openPromises} overdue ${r.overduePromises}`).join('\n  ')}`);
const aged = agedPromises(promiseFacts, NOW);
const agedKeys = new Set(aged.map((p) => p.key));
const expectAged = new Set<string>();
const labelledPromises = new Set<string>();
for (const t of truth.promises) {
  const key = keyOf(t.id); const d = key ? byId.get(`jira:${key}`)?.doc : undefined;
  if (!d) continue;
  labelledPromises.add(d.key);
  const cluster = clusterOf.get(keyOf(t.incident) ?? '');
  const cameBack = !!cluster && [...clusterKeys(cluster)].some((k) => { const inc = byId.get(`jira:${k}`)?.doc; return !!inc && inc.occurredAt > d.occurredAt; });
  if (d.status !== 'done' && (Date.parse(NOW) - Date.parse(d.occurredAt)) / 86_400_000 >= 90 && cameBack) expectAged.add(d.key);
}
const ageTp = [...agedKeys].filter((k) => expectAged.has(k)).length;
const ageFp = [...agedKeys].filter((k) => labelledPromises.has(k) && !expectAged.has(k));
const ageFn = [...expectAged].filter((k) => !agedKeys.has(k));
const ageUnlabelled = [...agedKeys].filter((k) => !labelledPromises.has(k));
// The alert rules: nothing posted unless "notify"; no repeat alert without a new repeat; never unassigned.
const once = Object.fromEntries(aged.map((p) => [p.key, p.repeats.length]));
const ageingRulesOk = planAgeingAlerts(aged, 'suggest', {}).alert.length === 0 && planAgeingAlerts(aged, 'off', {}).alert.length === 0
  && planAgeingAlerts(aged, 'notify', once).alert.length === 0 && planAgeingAlerts(aged, 'notify', {}).alert.every((p) => !!p.ownerId)
  && planAgeingAlerts(aged, 'notify', {}).alert.length <= 10;
if (ageFp.length || ageFn.length || !ageingRulesOk || VERBOSE) console.log(`promise ageing: ${aged.length} aged (want ${expectAged.size}) extra:${ageFp.join(',') || '-'} miss:${ageFn.join(',') || '-'} unlabelled:${ageUnlabelled.join(',') || '-'} rules ${ageingRulesOk ? 'ok' : 'BROKEN'}`);

// ---------- item 16: re-proposal flag ----------
// The answer key: the S5 query page re-proposes the rejected RFC in its recall list. The judge (Forge LLM) is not
// run offline; this scores everything around it. Negative test: every other design page, treated as if it were a
// new proposal, must not get even a soft "possible" banner from the no-AI fallback.
const s5 = truth.queries.find((q: any) => q.kind === 'page' && q.recall.some((r: any) => byId.get(`conf:${r.ref}`)?.doc.subkind === 'rfc' && /reject/i.test(byId.get(`conf:${r.ref}`)?.doc.statusText ?? '')));
const rejectedWant = s5 ? s5.recall.map((r: any) => `conf:${r.ref}`).filter((id: string) => /reject/i.test(byId.get(id)?.doc.statusText ?? '')) : [];
const allDocs = [...byId.values()].map((m) => m.doc);
const citingOf = (id: string) => allDocs.filter((d) => d.mentions.includes(id) || d.links.some((l) => l.target === id));
const rep = { proposals: 0, found: 0, want: rejectedWant.length, softFalse: [] as string[], basisOk: 0, rejectionOk: 0 };
for (const m of [...byId.values()].filter((x) => x.doc.source === 'confluence' && x.doc.kind === 'design')) {
  const res = await findRelated({ doc: m.doc, f: extractFeatures(m.doc, m.content) }, index, { asOf: NOW, now: NOW, limit: 30 });
  const sl = shortlist(m.doc, [...res.background, ...res.related, ...res.postmortems]);
  if (s5 && m.doc.key === String(s5.ref)) {
    if (isProposal(m.doc)) rep.proposals++;
    rep.found = sl.filter((h) => rejectedWant.includes(h.id)).length;
    for (const h of sl.filter((x) => rejectedWant.includes(x.id))) {
      const older = byId.get(h.id)!;
      const rj = readRejection(older.content);
      if (rj.date && rj.revisitWhen && rj.objections.length) rep.rejectionOk++;
      // The basis should name the postmortem and the open action item the answer key lists for this page.
      const basis = new Set(basisOf(older.doc, (id) => byId.get(id)?.doc, citingOf).map((b) => b.key));
      // Expected, worked out directly: answer-key items that are postmortems the rejected page cites, or open action
      // items pointing at those postmortems.
      const citedPms = new Set(older.doc.mentions.filter((id) => byId.get(id)?.doc.kind === 'postmortem'));
      const wantBasis = s5.recall.map((r: any) => String(r.ref)).filter((k: string) => {
        const d = byId.get(`jira:${k}`)?.doc ?? byId.get(`conf:${k}`)?.doc;
        if (!d) return false;
        if (d.kind === 'postmortem') return citedPms.has(d.id);
        return d.kind === 'action' && d.status !== 'done' && [...d.mentions, ...d.links.map((l) => l.target)].some((t) => citedPms.has(t));
      });
      if (wantBasis.length && wantBasis.every((k: string) => basis.has(k))) rep.basisOk++;
      if (VERBOSE) console.log(`re-proposal basis ${[...basis].join(',')} want ${wantBasis.join(',')}`);
    }
  } else if (isProposal(m.doc)) rep.proposals += 100; // an unlabelled page counted as a proposal: shows as a failure
  else if (decide(sl.map((hit) => ({ hit })), false).length) rep.softFalse.push(m.doc.title);
}
const judgeParseOk = parseJudgement('Sure: {"same": true, "confidence": "high", "idea": "x", "differs": "nothing"}')?.same === true
  && parseJudgement('{"same": "yes"}') === undefined && parseJudgement('no json') === undefined
  && decide([], true).length === 0;
if (rep.found < rep.want || rep.softFalse.length || !rep.rejectionOk || !rep.basisOk || rep.proposals !== 1 || !judgeParseOk || VERBOSE) console.log(`re-proposal: proposals ${rep.proposals} found ${rep.found}/${rep.want} rejection ${rep.rejectionOk} basis ${rep.basisOk} soft false: ${rep.softFalse.join(' | ') || '-'} parse ${judgeParseOk ? 'ok' : 'BROKEN'}`);

// ---------- item 17: runbook health ----------
// Expected, from the seed plan (S6 stale runbook, S10 renamed service): the Redis memory runbook's FLUSHDB step went
// wrong in the August cache-flush postmortem and is still there, with its open fix; the Kafka lag runbook still says
// order-worker, renamed to order-pipeline; the checkout 5xx runbook has an open fix and no harm; the certificate
// runbook has nothing. Items are named by seed id, resolved through seed/.state.json.
const RB_WANT: Record<string, { harmFrom?: string; stillThere?: boolean; fix?: string; renamed?: string }> = {
  'rb-redis-memory': { harmFrom: 'c2-pm-flush', stillThere: true, fix: 'c2-ai-runbook' }, // its fix FERN-36 is Done, the step is not
  'rb-kafka-lag': { renamed: 'order-worker' },
  'rb-checkout-5xx': { fix: 'c1-ai-runbook' },
  'rb-cert-renewal': {},
};
const renames = [...byId.values()].filter((m) => m.doc.source === 'confluence').flatMap((m) => renamesIn(m, cfg));
const rb = { right: 0, total: 0, rows: [] as string[] };
for (const [seedId, want] of Object.entries(RB_WANT)) {
  const id = pageOf(seedId); const m = id ? byId.get(`conf:${id}`) : undefined;
  if (!m) { rb.total++; rb.rows.push(`${seedId}: page missing`); continue; }
  const citing = [...byId.values()].filter((x) => x.doc.id !== m.doc.id && (x.doc.mentions.includes(m.doc.id) || x.doc.links.some((l) => l.target === m.doc.id)));
  const harms = harmsFrom(m, citing, cfg);
  const allFixes = fixesOf(citing.map((x) => x.doc), NOW);
  const fixes = shownFixes({ harms, fixes: allFixes });
  const stale = staleNames({ names: namesUsed(m.content.text, cfg) }, renames);
  const wantHarm = want.harmFrom ? (pageOf(want.harmFrom) ?? keyOf(want.harmFrom)) : undefined;
  const wantFix = want.fix ? keyOf(want.fix) : undefined;
  const ok = (wantHarm ? harms.some((h) => h.source.key === wantHarm && h.stillThere === !!want.stillThere) : harms.length === 0)
    && (wantFix ? fixes.some((f) => f.key === wantFix) : fixes.length === 0)
    && (want.renamed ? stale.some((x) => x.from === want.renamed) : stale.length === 0);
  rb.total++; if (ok) rb.right++;
  const hl = runbookHeadline({ harms, fixes: allFixes }, stale);
  if (!ok || VERBOSE) rb.rows.push(`${seedId}: ${ok ? 'ok' : 'WRONG'} | ${hl?.text ?? '(no banner)'} | harms ${harms.map((h) => `${h.source.key} step ${h.step ?? '-'} still ${h.stillThere}${h.token ? ` (${h.token})` : ''}`).join('; ') || '-'} | fixes ${fixes.map((f) => `${f.key}${f.done ? ' (done)' : ''}`).join(',') || '-'} | stale ${stale.map((x) => `${x.from}->${x.to} x${x.count}`).join(',') || '-'}`);
}
// Pages that are not runbooks never get a runbook banner; and no rename fact that is not the configured service rename.
const renameFacts = [...new Set(renames.map((r) => `${r.from}->${r.to}`))];
if (rb.rows.length || VERBOSE) console.log(`runbook health: ${rb.right}/${rb.total}; renames ${renameFacts.join(', ') || '-'}\n  ${rb.rows.join('\n  ')}`);

// ---------- item 19: meeting notes to existing work ----------
// Answer key: seed/feature-labels.json "meetings" (frozen before the matcher was written). The judge (Forge LLM) is
// not run offline. Scored here: tasks read from the pages, the shortlist (is the right ticket among those the judge
// is shown), and the no-AI fallback ("possibly", which must be right when shown and silent on new work).
const pagesById = new Map<string, any>(data.pages.map((p: any) => [String(p.id), p]));
const mt = { tasks: 0, tasksWant: 0, tracked: 0, inShortlist: 0, top1: 0, softShown: 0, softRight: 0, softOnNew: [] as string[], otherPages: [] as string[], rows: [] as string[] };
const meetingPageIds = new Set(Object.keys(labels.meetings.pages).map((sid) => pageOf(sid)));
for (const [sid, want] of Object.entries<any[]>(labels.meetings.pages)) {
  const pid = pageOf(sid); const raw = pid ? pagesById.get(pid) : undefined; const m = pid ? byId.get(`conf:${pid}`) : undefined;
  if (!raw || !m || !isMeetingNotes(m.doc)) { mt.rows.push(`${sid}: page missing or not detected`); mt.tasksWant += want.length; continue; }
  const tasks = tasksIn(raw.body.storage.value);
  mt.tasks += tasks.length; mt.tasksWant += want.length;
  for (const w of want) {
    const t = tasks.find((x) => `${x.owner}: ${x.text}`.startsWith(w.task));
    if (!t) { mt.rows.push(`${sid}: task not read: ${w.task}`); continue; }
    const c = emptyContent(); c.text = t.text;
    const doc: Mapped['doc'] = { id: `text:task:${t.id}`, source: 'jira', key: 'task', title: t.text, url: '', kind: 'work', status: 'open', container: '', labels: [], services: findEntities(t.text, cfg, 'service'), resources: findEntities(t.text, cfg, 'resource'), occurredAt: NOW, createdAt: NOW, links: [], mentions: [] };
    const res = await findRelated({ doc, f: extractFeatures(doc, c) }, index, { asOf: NOW, now: NOW, limit: 40 });
    const sl = shortlistFor([...res.debt, ...res.related, ...res.background, ...res.recurrence.items]);
    const wantKey = w.want ? keyOf(w.want) : null;
    const soft = verdictFor(sl, undefined, false);
    if (wantKey) { mt.tracked++; if (sl.some((h) => h.key === wantKey)) mt.inShortlist++; if (sl[0]?.key === wantKey) mt.top1++; }
    if (soft.verdict === 'possible') { mt.softShown++; if (soft.key === wantKey) mt.softRight++; else if (!wantKey) mt.softOnNew.push(`${t.text.slice(0, 40)} -> ${soft.key}`); }
    if (VERBOSE || (wantKey && !sl.some((h) => h.key === wantKey))) mt.rows.push(`${wantKey ?? 'NEW'} | shortlist ${sl.map((h) => `${h.key}:${h.score.toFixed(2)}`).join(' ') || '-'} | soft ${soft.verdict}${soft.key ? ` ${soft.key}` : ''} | ${t.text.slice(0, 50)}`);
  }
}
// No other page is read as meeting notes with open tasks (the space home page has Confluence's placeholder tasks).
for (const p of data.pages) { const m = byId.get(`conf:${p.id}`); if (m && !meetingPageIds.has(String(p.id)) && isMeetingNotes(m.doc) && tasksIn(p.body.storage.value).length) mt.otherPages.push(m.doc.title); }
const choicesOk = JSON.stringify(parseChoices('{"matches":[{"task":1,"key":"FERN-1","confidence":"high"},{"task":2,"key":"FERN-9","confidence":"high"},{"task":7,"key":null}]}', [['FERN-1'], ['FERN-2']])) === JSON.stringify([{ task: 0, key: 'FERN-1', confidence: 'high' }, { task: 1, key: null, confidence: 'high' }])
  && parseChoices('nope', [[]]) === undefined && verdictFor([], { task: 0, key: 'X', confidence: 'low' }, true).verdict === 'new';
if (mt.rows.length || mt.softOnNew.length || mt.otherPages.length || !choicesOk || VERBOSE) console.log(`meeting notes: tasks ${mt.tasks}/${mt.tasksWant}, right ticket in shortlist ${mt.inShortlist}/${mt.tracked} (first ${mt.top1}), soft fallback shown ${mt.softShown} right ${mt.softRight}, soft on new work: ${mt.softOnNew.join('; ') || '-'}, other pages: ${mt.otherPages.join(', ') || '-'}, parse ${choicesOk ? 'ok' : 'BROKEN'}\n  ${mt.rows.join('\n  ')}`);

// ---------- items 25/26: change checks ----------
const rules = [...byId.values()].filter((m) => m.doc.source === 'confluence').flatMap((m) => extractRules(m));
const incidentTexts = [...byId.values()].filter((m) => m.doc.kind === 'incident').map((m) => ({ key: m.doc.key, title: m.doc.title, url: m.doc.url, date: m.doc.occurredAt.slice(0, 10), text: m.content.text }));
const chg = { right: 0, total: 0, provenRight: 0, provenTotal: 0 };
const chgRows: string[] = [];
for (const c of labels.changes) {
  const lines = addedLines(c.diff);
  const content = emptyContent(); content.text = lines.join('\n'); content.codeBlocks = [lines.join('\n')];
  const doc: Mapped['doc'] = { id: 'text:change', source: 'jira', key: 'change', title: 'change', url: '', kind: 'incident', status: 'open', container: '', labels: [], services: [], resources: [], occurredAt: NOW, createdAt: NOW, links: [], mentions: [] };
  const res = await findRelated({ doc, f: extractFeatures(doc, content) }, index, { asOf: NOW, now: NOW, treatAsIncident: true });
  const r = checkChange(c.diff, rules, res, incidentTexts);
  chg.total++; if (r.verdict === c.verdict) chg.right++;
  const want = (c.brokenBefore as string[]).map(keyOf).filter(Boolean) as string[];
  const got = new Set(r.violations.flatMap((v) => v.incidents.map((i) => i.key)));
  for (const k of want) { chg.provenTotal++; if (got.has(k)) chg.provenRight++; }
  if (r.verdict !== c.verdict || want.some((k) => !got.has(k)) || VERBOSE) chgRows.push(`${c.name}: ${r.verdict} (want ${c.verdict}); proven by ${[...got].join(',') || '-'} (want ${want.join(',') || '-'})`);
}

// ---------- item 10: change-risk memory ----------
// Answer key: seed/feature-labels.json "changeRisk" (frozen 2026-12-21, before this code). Each change request gets
// what the app gives it: its own match, the incidents and postmortems that match names (candidateIds), the rules
// from every page, and the stored health of every decision page.
const allDecisions: DecisionFacts[] = [];
for (const m of [...byId.values()].filter((x) => isDecision(x.doc))) {
  const res = await matchRisk(m, index, NOW);
  const cited = await citingIncidents(m.doc.id, m.doc.occurredAt, index);
  const ids = [...(res ? riskIncidents(res, m.doc.occurredAt).map((h) => h.id) : []), ...cited.map((c) => c.s.doc.id)];
  allDecisions.push(buildDecisionHealth(m, res, ids.map(textOf).filter((x): x is IncidentText => !!x), cfg, NOW, cited));
}
const refOfSeed = (sid: string) => String(state.items[sid]?.key ?? state.items[sid]?.pageId ?? `missing:${sid}`);
const cr = { right: 0, total: 0, groups: 0, groupsMet: 0, forbidden: 0, notChange: 0, rows: [] as string[] };
for (const c of labels.changeRisk.cases) {
  const m = byId.get(`jira:${keyOf(c.id)}`);
  cr.total++; cr.groups += c.mustCite.length;
  if (!m) { cr.rows.push(`${c.id}: not in the snapshot (run npm run eval -- --refresh)`); continue; }
  if (!isChangeRequest(m.doc)) cr.notChange++;
  const res = await findRelated({ doc: m.doc, f: extractFeatures(m.doc, m.content) }, index, { asOf: m.doc.occurredAt, now: NOW });
  const texts = candidateIds(res).map((id) => byId.get(id)).filter((x): x is Mapped => !!x);
  const r = assessChange({ change: m, related: res, rules, texts, decisions: allDecisions, cfg, now: NOW });
  const got = new Set(r.reasons.flatMap((x) => x.refs.map((ref) => ref.key)));
  const met = (c.mustCite as string[][]).filter((g) => g.some((sid) => got.has(refOfSeed(sid))));
  const bad = (c.mustNotCite as string[]).filter((sid) => got.has(refOfSeed(sid)));
  if (r.level === c.want) cr.right++;
  cr.groupsMet += met.length; cr.forbidden += bad.length;
  if (r.level !== c.want || met.length < c.mustCite.length || bad.length || VERBOSE) {
    cr.rows.push(`${c.id} (${m.doc.key}): ${r.level} (want ${c.want}); cite groups ${met.length}/${c.mustCite.length}${bad.length ? ` FORBIDDEN ${bad.join(',')}` : ''}\n    ${r.headline}\n    ${r.reasons.map((x) => `[${x.level} ${x.kind}] ${x.refs.map((ref) => ref.key).join(',')}${x.quote ? ` | ${x.quote.slice(0, 120)}` : ''}`).join('\n    ') || '(no reasons)'}${r.follows.length ? `\n    follows ${r.follows.map((f) => f.title).join(', ')}` : ''}`);
  }
}
// Other issues are not change requests (the card shows on Change issues only).
const otherChanges = [...byId.values()].filter((x) => isChangeRequest(x.doc) && !(labels.changeRisk.cases as any[]).some((c) => keyOf(c.id) === x.doc.key)).map((x) => x.doc.key);
if (cr.rows.length || cr.notChange || otherChanges.length || VERBOSE) console.log(`change risk: level ${cr.right}/${cr.total}, cite groups ${cr.groupsMet}/${cr.groups}, forbidden ${cr.forbidden}, not read as change requests ${cr.notChange}, unlabelled change requests ${otherChanges.join(',') || '-'}\n  ${cr.rows.join('\n  ')}`);

// ---------- item 3: duplicate warning on the create screen ----------
// No new answer key. (a) Every labelled incident, typed as its title only, at the moment it happened: it should warn
// exactly when an earlier incident of its planted cluster exists, and name one of them. (b) The meeting-notes tasks
// (seed/feature-labels.json "meetings"), typed as a task summary: a warning must name the ticket it already is, and
// there must be none for new work.
// Incidents are typed as title + the start of the description (what a reporter pastes: impact, alert, first errors);
// the title alone is scored too (the dialog checks again when the description is filled in).
const dup = { titleOnlyRight: 0, shouldWarn: 0, warnedRight: 0, warnedWrong: 0, quietRight: 0, falseOnFirst: 0, tasksTracked: 0, tasksRight: 0, tasksWrong: 0, tasksOnNew: 0, rows: [] as string[] };
const before = (iso: string) => new Date(Date.parse(iso) - 1).toISOString();
for (const m of [...byId.values()].filter((x) => x.doc.kind === 'incident' && (clusterOf.has(x.doc.key) || oneOff.has(x.doc.key)))) {
  const asOf = before(m.doc.occurredAt);
  const q = queryFor(m.doc.title, m.content.text.slice(0, 600), true, cfg, asOf);
  const qTitle = queryFor(m.doc.title, undefined, true, cfg, asOf);
  const c = clusterOf.get(m.doc.key);
  const earlier = c ? [...clusterOf.entries()].filter(([k, cc]) => cc === c && k !== m.doc.key && docOf(k)?.doc.kind === 'incident' && docOf(k)!.doc.occurredAt < m.doc.occurredAt).map(([k]) => k) : [];
  const h = q ? hintFrom(await findRelated(q, index, { asOf, now: asOf, treatAsIncident: true }), true) : undefined;
  if (earlier.length) {
    const ht = qTitle ? hintFrom(await findRelated(qTitle, index, { asOf, now: asOf, treatAsIncident: true }), true) : undefined;
    if (ht && earlier.includes(ht.key)) dup.titleOnlyRight++;
    dup.shouldWarn++;
    if (h && earlier.includes(h.key)) dup.warnedRight++; else if (h) dup.warnedWrong++;
  } else if (h) dup.falseOnFirst++; else dup.quietRight++;
  if ((h && !earlier.includes(h.key)) || VERBOSE) dup.rows.push(`${m.doc.key} (${c ?? 'one-off'}, ${earlier.length} earlier): ${h ? `${h.key}${earlier.includes(h.key) ? '' : ' WRONG'}` : 'quiet'} | ${m.doc.title.slice(0, 60)}`);
}
for (const [sid, want] of Object.entries<any[]>(labels.meetings.pages)) {
  const raw = pagesById.get(pageOf(sid) ?? '');
  if (!raw) continue;
  const tasks = tasksIn(raw.body.storage.value);
  for (const w of want) {
    const t = tasks.find((x) => `${x.owner}: ${x.text}`.startsWith(w.task));
    if (!t) continue;
    const q = queryFor(t.text, undefined, false, cfg, NOW);
    const h = q ? hintFrom(await findRelated(q, index, { asOf: NOW, now: NOW, limit: 40 }), false) : undefined;
    const wantKey = w.want ? keyOf(w.want) : null;
    if (wantKey) { dup.tasksTracked++; if (h?.key === wantKey) dup.tasksRight++; else if (h) dup.tasksWrong++; }
    else if (h) dup.tasksOnNew++;
    if ((h && h.key !== wantKey) || VERBOSE) dup.rows.push(`task ${wantKey ?? 'NEW'}: ${h ? h.key : 'quiet'} | ${t.text.slice(0, 60)}`);
  }
}
if (dup.rows.length || VERBOSE) console.log(`duplicate warning: incidents warned right ${dup.warnedRight}/${dup.shouldWarn} (title only ${dup.titleOnlyRight}), wrong ${dup.warnedWrong}, false on first occurrence ${dup.falseOnFirst} (quiet right ${dup.quietRight}); tasks right ${dup.tasksRight}/${dup.tasksTracked}, wrong ${dup.tasksWrong}, on new work ${dup.tasksOnNew}\n  ${dup.rows.join('\n  ')}`);

// ---------- item 11: queue clustering by known cause ----------
// No new answer key: the planted clusters. Stress test: every labelled incident as if it were open in the OPS queue.
// No group may mix two planted causes; each planted cause with 2+ incidents should be one group (not split).
// The real snapshot's queue (its actually open incidents) is printed for reference.
const labelledInc = facts.filter((i) => clusterOf.has(i.key) || oneOff.has(i.key));
const causeLinks = new Map<string, string[]>();
const stress = queueClusters('OPS', labelledInc.map((i) => ({ ...i, status: 'open' as const })), promiseFacts, causeLinks, new Map(), NOW);
const causeOf = (k: string) => clusterOf.get(k) ?? `one-off:${k}`;
const qMixed = stress.clusters.filter((c) => new Set([...c.open, ...c.past].map((x) => causeOf(x.key))).size > 1).map((c) => c.open.map((x) => x.key).join('+'));
const planted = new Map<string, number>();
for (const i of labelledInc) if (clusterOf.has(i.key)) planted.set(clusterOf.get(i.key)!, (planted.get(clusterOf.get(i.key)!) ?? 0) + 1);
const multi = [...planted].filter(([, n]) => n >= 2).map(([c]) => c);
const groupsPer = (c: string) => stress.clusters.filter((g) => g.open.some((x) => clusterOf.get(x.key) === c)).length + stress.alone.filter((x) => clusterOf.get(x.key) === c).length;
const qSplit = multi.filter((c) => groupsPer(c) !== 1);
const qWhole = multi.length - qSplit.length;
const real = queueClusters('OPS', facts, promiseFacts, causeLinks, new Map(), NOW);
if (qMixed.length || qSplit.length || VERBOSE) console.log(`queue clusters: stress ${stress.clusters.length} groups, ${stress.alone.length} alone; mixed ${qMixed.join(' ') || '-'}; split causes ${qSplit.map((c) => `${c} (${groupsPer(c)} groups)`).join(', ') || '-'}`);
console.log(`queue (snapshot, OPS): ${real.openTotal} open; ${real.clusters.map((c) => `[${c.open.map((x) => x.key).join(',')} + ${c.past.length} earlier, promises ${c.promises.map((p) => p.key).join(',') || '-'}]`).join(' ') || 'no groups'}; alone ${real.alone.map((x) => x.key).join(',') || '-'}`);

// ---------- item 4: JQL functions ----------
// repeatsOf(key) against the planted clusters; openPromises(key) against the ground truth's promises (each promise's
// incident -> its cluster); the fragment rules as unit checks.
const jq = { rTp: 0, rFp: 0, rFn: 0, pTp: 0, pFp: 0, pFn: 0, rows: [] as string[] };
const promiseCluster = new Map<string, string>();
for (const t of truth.promises) { const k = keyOf(t.id); const c = clusterOf.get(keyOf(t.incident) ?? ''); if (k && c) promiseCluster.set(k, c); }
for (const i of labelledInc.filter((x) => clusterOf.has(x.key))) {
  const c = clusterOf.get(i.key)!;
  const got = repeatsOfKeys(facts, i.key).filter((k) => clusterOf.has(k) || oneOff.has(k));
  const want = [...clusterOf.entries()].filter(([k, cc]) => cc === c && facts.some((f) => f.key === k)).map(([k]) => k);
  jq.rTp += got.filter((k) => want.includes(k)).length; jq.rFp += got.filter((k) => !want.includes(k)).length; jq.rFn += want.filter((k) => !got.includes(k)).length;
  const gotP = openPromiseKeys(promiseFacts, facts, i.key).filter((k) => promiseCluster.has(k));
  const wantP = promiseFacts.filter((p) => p.status !== 'done' && promiseCluster.get(p.key) === c).map((p) => p.key);
  jq.pTp += gotP.filter((k) => wantP.includes(k)).length; jq.pFp += gotP.filter((k) => !wantP.includes(k)).length; jq.pFn += wantP.filter((k) => !gotP.includes(k)).length;
  if (VERBOSE || gotP.some((k) => !wantP.includes(k))) jq.rows.push(`${i.key} (${c}): repeatsOf ${got.length}/${want.length}, openPromises ${gotP.join(',') || '-'} want ${wantP.join(',') || '-'}`);
}
const fr = (k: string[], op?: string) => JSON.stringify(fragment(k, op));
const jqlRulesOk = fr(['OPS-2', 'OPS-1', 'OPS-1']) === '{"jql":"issuekey in (OPS-1, OPS-2)"}' && fr(['OPS-1'], 'not in') === '{"jql":"issuekey not in (OPS-1)"}'
  && fr([]) === '{"jql":"issuekey IS EMPTY"}' && fr([], 'NOT IN') === '{"jql":"issuekey IS NOT EMPTY"}' && 'error' in fragment(['OPS-1'], '=')
  && fr(['x); delete', 'OPS-3']) === '{"jql":"issuekey in (OPS-3)"}' && (fragment(Array.from({ length: 1500 }, (_, n) => `OPS-${n + 1}`)) as any).jql.split(',').length === 1000
  && 'error' in keyArg({ arguments: [] }, 'repeatsOf', true) && 'error' in keyArg({ arguments: ['OPS 1'] }, 'repeatsOf', true) && (keyArg({ arguments: [' ops-23 '] }, 'foretold', true) as any).key === 'OPS-23';
if (jq.rows.length || !jqlRulesOk || VERBOSE) console.log(`JQL functions: repeatsOf tp ${jq.rTp} fp ${jq.rFp} fn ${jq.rFn}; openPromises tp ${jq.pTp} fp ${jq.pFp} fn ${jq.pFn}; rules ${jqlRulesOk ? 'ok' : 'BROKEN'}\n  ${jq.rows.join('\n  ')}`);

// ---------- item 7: hand-off to the Jira Coding Agent (the history block in a fix ticket's description) ----------
// Pure checks: the block's sections, replacing (never duplicating) an earlier block, keeping the team's own text, and the
// indexer leaving the block out (else FERN-24 would match every incident it summarises).
const hoInput = {
  ticket: { key: 'FERN-24', title: 'Introduce PgBouncer in transaction mode in front of pg-main' },
  incidents: [
    { key: 'OPS-14', title: 'Checkout API returning 503', date: '2026-03-06', howFixed: 'Restarted checkout-api pods as a stop-gap; real fix is still open', cameBackAfterDays: 63 },
    { key: 'OPS-23', title: 'Orders failing at payment step', date: '2026-05-08', howFixed: 'Scaled checkout-api back from 12 to 8 pods', cameBackAfterDays: 74 },
    { key: 'OPS-51', title: 'Checkout stuck on Placing your order', date: '2026-12-01' },
  ],
  rules: [{ text: 'Never raise checkout-api above 8 pods without PgBouncer', page: 'ADR-003' }],
  limits: [{ decision: 'ADR-003 Application-level Postgres connection pooling', condition: 'Revisit when checkout-api needs more than 8 pods', met: true, evidence: 'OPS-23 (2026-05-08): "Scaled checkout-api back from 12 to 8 pods"', nextStep: 'introduce PgBouncer (option 2) before raising pod counts' }],
  commonError: 'FATAL: sorry, too many clients already',
  today: '2026-12-22',
};
const ho = { ok: 0, total: 0, fails: [] as string[] };
const hoCheck = (name: string, cond: boolean) => { ho.total++; if (cond) ho.ok++; else ho.fails.push(name); };
const hoSecs = handoffSections(hoInput);
const hoHeads = hoSecs.map((x) => x.heading);
hoCheck('history section counts all incidents', hoHeads[0] === 'What failed before (3 times)' && hoSecs[0].lines.filter((l) => /^OPS-/.test(l)).length === 3);
hoCheck('stop-gap named, not repeated as a fix', hoHeads.includes('Do not repeat these: they only relieved the symptom') && /stop-gap: /.test(hoSecs[0].lines.join('\n')));
hoCheck('decision limit and its next step', hoSecs.some((x) => x.lines.some((l) => /more than 8 pods \(already reached: OPS-23/.test(l))) && hoSecs.some((x) => x.lines.some((l) => /says to do then: introduce PgBouncer/.test(l))));
hoCheck('rule kept', hoSecs.some((x) => x.heading === 'Rules the fix must keep' && x.lines[0].includes('PgBouncer')));
hoCheck('no history -> no sections', handoffSections({ ...hoInput, incidents: [], rules: [], limits: [], commonError: undefined }).length === 0);
const hoTeam = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Team notes: use transaction pooling.' }] }] };
const hoOnce = mergeDescription(hoTeam, handoffAdf(hoInput, 'https://example.atlassian.net'));
const hoTwice = mergeDescription(hoOnce, handoffAdf({ ...hoInput, today: '2026-12-23' }, 'https://example.atlassian.net'));
const hoTitles = (d: any) => d.content.filter((n: any) => n.type === 'heading' && n.content?.[0]?.text === HANDOFF_TITLE).length;
const hoText = (n: any): string => (n?.text ?? '') + (n?.content ?? []).map(hoText).join(' ');
hoCheck('first write appends after the team text', hoOnce.content[0].content[0].text.startsWith('Team notes') && hoTitles(hoOnce) === 1);
hoCheck('second write replaces, never duplicates', hoTitles(hoTwice) === 1 && hoText(hoTwice).includes('2026-12-23') && !hoText(hoTwice).includes('written 2026-12-22') && hoTwice.content.length === hoOnce.content.length);
hoCheck('empty description gets the block', hoTitles(mergeDescription(null, handoffAdf(hoInput, 'https://x'))) === 1);
hoCheck('issue keys become links', JSON.stringify(hoOnce).includes('"href":"https://example.atlassian.net/browse/OPS-23"'));
const hoStripped = withoutHandoff(hoTwice);
hoCheck('indexer drops the block, keeps the hoTeam text', hoText(hoStripped).includes('Team notes') && !hoText(hoStripped).includes('OPS-14') && !hoText(hoStripped).includes(HANDOFF_TITLE));
const hoMapped = mapJiraIssue({ key: 'FERN-24', fields: { summary: hoInput.ticket.title, description: hoTwice, issuetype: { name: 'Task' }, status: { statusCategory: { key: 'new' } }, created: '2026-03-10T00:00:00.000Z' } }, 'https://x', cfg);
hoCheck('indexed text of the ticket has no incident hoTitles', !JSON.stringify(hoMapped.content).includes('Placing your order'));
if (ho.fails.length) console.log(`hand-off checks failing: ${ho.fails.join('; ')}`);

const summary: Record<string, number> = {
  insightsYearlyPattern: yearlyOk ? 1 : 0,
  insightsTopProblem: topOk ? 1 : 0,
  insightsMixedProblems: mixed.length,
  ageingPrecision: +(ageTp / Math.max(ageTp + ageFp.length, 1)).toFixed(3),
  ageingRecall: +(ageTp / Math.max(ageTp + ageFn.length, 1)).toFixed(3),
  ageingFlagged: aged.length,
  ageingExpected: expectAged.size,
  ageingRulesOk: ageingRulesOk ? 1 : 0,
  reproposalShortlistRecall: +(rep.found / Math.max(rep.want, 1)).toFixed(3),
  reproposalSoftFalseFlags: rep.softFalse.length,
  reproposalProposalPages: rep.proposals,
  reproposalRejectionRead: rep.rejectionOk,
  reproposalBasisOk: rep.basisOk,
  reproposalJudgeParseOk: judgeParseOk ? 1 : 0,
  runbookHealthAccuracy: +(rb.right / Math.max(rb.total, 1)).toFixed(3),
  runbookRenameFacts: renameFacts.length,
  meetingTasksRead: +(mt.tasks / Math.max(mt.tasksWant, 1)).toFixed(3),
  meetingShortlistRecall: +(mt.inShortlist / Math.max(mt.tracked, 1)).toFixed(3),
  meetingTop1: +(mt.top1 / Math.max(mt.tracked, 1)).toFixed(3),
  meetingSoftPrecision: +(mt.softRight / Math.max(mt.softShown, 1)).toFixed(3),
  meetingSoftShown: mt.softShown,
  meetingSoftOnNewWork: mt.softOnNew.length,
  meetingOtherPages: mt.otherPages.length,
  meetingJudgeParseOk: choicesOk ? 1 : 0,
  duplicateRepeatRecall: +(dup.warnedRight / Math.max(dup.shouldWarn, 1)).toFixed(3),
  duplicateRepeatRecallTitleOnly: +(dup.titleOnlyRight / Math.max(dup.shouldWarn, 1)).toFixed(3),
  duplicateRepeatPrecision: +(dup.warnedRight / Math.max(dup.warnedRight + dup.warnedWrong + dup.falseOnFirst, 1)).toFixed(3),
  duplicateFalseOnFirst: dup.falseOnFirst,
  duplicateWrongTicket: dup.warnedWrong + dup.tasksWrong,
  duplicateTaskRight: dup.tasksRight,
  duplicateTaskOnNewWork: dup.tasksOnNew,
  jqlRepeatsPrecision: +(jq.rTp / Math.max(jq.rTp + jq.rFp, 1)).toFixed(3),
  jqlRepeatsRecall: +(jq.rTp / Math.max(jq.rTp + jq.rFn, 1)).toFixed(3),
  jqlPromisesPrecision: +(jq.pTp / Math.max(jq.pTp + jq.pFp, 1)).toFixed(3),
  jqlPromisesRecall: +(jq.pTp / Math.max(jq.pTp + jq.pFn, 1)).toFixed(3),
  jqlRulesOk: jqlRulesOk ? 1 : 0,
  queueMixedGroups: qMixed.length,
  gadgetTrendOk: trendOk ? 1 : 0,
  automationRepeatRecall: auto.repeats ? +(auto.found / auto.repeats).toFixed(3) : 0,
  automationWrongLast: auto.wrongLast.length,
  automationFalseRepeatOnFirst: auto.falseRepeat.length,
  automationPromiseMismatch: auto.promiseMismatch,
  automationOutputsOk: autoOutputsOk ? 1 : 0,
  gadgetDoneWithoutDate: doneNoDate.length,
  queueWholeCauses: +(qWhole / Math.max(multi.length, 1)).toFixed(3),
  changeRiskLevelAccuracy: +(cr.right / Math.max(cr.total, 1)).toFixed(3),
  changeRiskCiteRecall: +(cr.groupsMet / Math.max(cr.groups, 1)).toFixed(3),
  changeRiskForbiddenCites: cr.forbidden,
  changeRiskNotDetected: cr.notChange,
  changeVerdictAccuracy: +(chg.right / Math.max(chg.total, 1)).toFixed(3),
  changeProofRecall: +(chg.provenRight / Math.max(chg.provenTotal, 1)).toFixed(3),
  changeRules: rules.length,
  planFlagPrecision: +(plan.tp / Math.max(plan.tp + plan.fp, 1)).toFixed(3),
  planFlagRecall: +(plan.tp / Math.max(plan.tp + plan.fn, 1)).toFixed(3),
  planItemsFlagged: +(plan.flagged / Math.max(plan.total, 1)).toFixed(3),
  problemStateAccuracy: +(prob.right / Math.max(prob.total, 1)).toFixed(3),
  problemFalseProposals: prob.fp,
  problemLinkPrecision: +(prob.linkOk / Math.max(prob.linkTotal, 1)).toFixed(3),
  decisionVerdictAccuracy: +(dec.verdictRight / Math.max(dec.verdictTotal, 1)).toFixed(3),
  decisionConditionAccuracy: +(dec.condRight / Math.max(dec.condTotal, 1)).toFixed(3),
  decisionIncidentPrecision: +(dec.tp / Math.max(dec.tp + dec.fp, 1)).toFixed(3),
  decisionIncidentRecall: +(dec.tp / Math.max(dec.tp + dec.fn, 1)).toFixed(3),
  decisionForbiddenIncidents: dec.forbidden,
  decisionRevisitedOk: +(dec.revisitRight / Math.max(dec.revisitTotal, 1)).toFixed(3), // a "Revisited: <date>" line clears / narrows the banner
  decisionRevisitedCases: dec.revisitTotal,
  handoffChecksOk: +(ho.ok / Math.max(ho.total, 1)).toFixed(3), // item 7: hand-off block built, replaced not duplicated, left out of the index
};

if (chgRows.length) { console.log('change checks'); for (const r of chgRows) console.log(`  ${r}`); }
if (planRows.length) { console.log('planning items: flags vs labels'); for (const r of planRows) console.log(`  ${r}`); }
if (probRows.length) { console.log('problems: misses and extras'); for (const r of probRows) console.log(`  ${r}`); }
if (decRows.length) { console.log('decisions: problems'); for (const r of decRows) console.log(`  ${r}`); }
console.log(JSON.stringify(summary, null, 2));
fs.writeFileSync(path.join(ROOT, 'eval', 'feature-results.json'), JSON.stringify({ ranAt: new Date().toISOString(), summary }, null, 2) + '\n');
