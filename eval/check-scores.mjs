// Fail CI when the eval scores get worse.
//
// `npm run eval` writes eval/results.json but never fails on bad scores.
// This script reads that file and exits 1 if any score is past its limit.
//
// Usage: node eval/check-scores.mjs   (run after `npm run eval`)

import fs from 'node:fs';
import path from 'node:path';

// Limits: today's scores on main (2026-12-16: precision 1.00, recall 0.813, labelled recall 0.835) minus a
// small margin, so CI fails only when a change makes matching worse. Raise them when the scores improve.
const MIN = {
  repeatPrecision: 0.95, // when it says "seen before", how often it is right
  repeatRecall: 0.8, // how many of the real repeats it finds
  labelledRecall: 0.82, // how many of the labelled older items (repeats, decisions, postmortems) it finds
};
const MAX = {
  decoysAsRepeats: 0, // look-alike incidents wrongly called repeats
};

// Features built on matching (eval/run-features.mts -> feature-results.json). Limits: scores on 2026-12-20.
const FEATURE_MIN = {
  decisionVerdictAccuracy: 1, // revisit / watch / quiet as labelled, per decision page
  decisionConditionAccuracy: 1, // "revisit when" conditions called met only when an incident proves it
  decisionIncidentPrecision: 0.9, // incidents on a decision banner that really belong to its risk
  decisionIncidentRecall: 0.85,
  decisionRevisitedOk: 1, // "Revisited: <date>" on a decision page: banner clears, then counts only later incidents
  decisionRevisitedCases: 3, // decision pages the revisit check ran on (so it cannot pass by testing nothing)
  problemStateAccuracy: 0.9, // Problem proposed exactly from the 3rd occurrence of a planted cluster
  problemLinkPrecision: 0.95, // incidents a proposed Problem would link that really belong to the cluster
  planFlagPrecision: 0.65, // incidents/decisions flagged on planned items that are among their labelled history
  planFlagRecall: 0.7,
  changeVerdictAccuracy: 1, // seeded diffs: warn on the two that broke migration rules before, ok on safe/unrelated ones
  changeProofRecall: 1, // the incident where the broken rule caused an outage is cited
  insightsYearlyPattern: 1, // "comes back yearly" finds exactly the certificate expiry
  insightsTopProblem: 1, // the biggest repeat is the checkout pool exhaustion
  ageingPrecision: 1, // promises flagged as aged (open 90+ days, problem came back) that the answer key agrees with
  ageingRecall: 0.85, // 10 of 11 on 2026-12-21; the one miss is inherited from the detector (c6-inc-2 not linked as a repeat)
  ageingRulesOk: 1, // nothing posted unless "notify", no second alert without a new repeat, never unassigned, at most 10
  reproposalShortlistRecall: 1, // the new RFC's shortlist holds the rejected RFC it re-proposes (the AI judge is not run offline)
  reproposalRejectionRead: 1, // rejection date, "revisit only when" and the objections are read from the rejected page
  reproposalBasisOk: 1, // the postmortem and the still-open action item the rejection relied on are named
  reproposalJudgeParseOk: 1, // the judge's JSON answer is read, and an unusable answer is refused
  runbookRenameFacts: 1, // the service catalog's rename (order-worker -> order-pipeline) is found
  meetingTasksRead: 1, // every open action item on the 3 seeded meeting pages is read (completed ones skipped)
  meetingShortlistRecall: 1, // the ticket each tracked action item already is, is among those the AI judge is shown
  meetingSoftPrecision: 1, // without AI, a "possibly" ticket shown is the right one
  meetingJudgeParseOk: 1, // the judge's answer is read, and keys it was not offered are refused
  runbookHealthAccuracy: 1, // the 4 seeded runbooks: harmful step still there (+ its closed fix), renamed service, open fix, nothing
  changeRiskLevelAccuracy: 1, // the 6 seeded change requests get the level in the frozen answer key (3 high, 1 medium, 2 low incl. a safe look-alike)
  duplicateRepeatRecall: 0.72, // create screen, incident typed as title + start of description: an earlier occurrence of its cluster is named (13/18 when built; title alone: 1/18)
  queueWholeCauses: 0.77, // queue page stress test (every labelled incident open): a recurring cause lands in one group (7/9 when built; C3 and C6 split, inherited from the repeat links)
  jqlRepeatsPrecision: 1, // repeatsOf("KEY") returns only incidents of the same planted cause
  jqlPromisesPrecision: 1, // openPromises("KEY") returns only open promises made for that cause
  jqlRepeatsRecall: 0.9, // 0.912 when built (C3/C6 split, inherited from the repeat links)
  jqlPromisesRecall: 0.9, // 0.917 when built
  jqlRulesOk: 1, // the JQL fragment: in / not in, empty sets, the 1,000-key limit, bad keys and operators refused
  automationRepeatRecall: 0.85, // Automation action: a repeat incident comes back with isRepeat and an earlier key (16/18 when built)
  automationOutputsOk: 1, // the manifest declares exactly the outputs the action returns (max 10)
  gadgetTrendOk: 1, // dashboard gadget: the current month equals the headline numbers, overdue <= open, rates in 0..100
  handoffChecksOk: 1, // item 7: the hand-off block's sections, replace-not-duplicate, team text kept, left out of the index
  changeRiskCiteRecall: 1, // each must-cite group (rule + incident, decision + open promise + incident, harm story, …) is cited
};
const FEATURE_MAX = {
  decisionForbiddenIncidents: 0, // look-alike incidents (e.g. the PayRail outage) on a decision banner
  problemFalseProposals: 0, // Problems proposed for one-offs or before the 3rd occurrence
  insightsMixedProblems: 0, // recurring problems that merge two different planted causes
  reproposalSoftFalseFlags: 0, // other design pages, treated as new proposals, that the no-AI fallback would flag
  meetingSoftOnNewWork: 0, // without AI, new action items (with look-alike tickets nearby) get no "possibly" ticket
  meetingOtherPages: 0, // pages read as meeting notes with open tasks besides the 3 seeded ones
  runbookRenameFacts: 1, // "X renamed to Y" facts accepted from pages: only the real service rename (order-worker -> order-pipeline)
  duplicateWrongTicket: 0, // create screen: a warning that names the wrong earlier incident or the wrong ticket
  duplicateTaskOnNewWork: 0, // create screen: a "possibly already tracked" hint on new work (the meeting-notes look-alikes)
  duplicateFalseOnFirst: 3, // create screen: first occurrences warned with a look-alike (3/28 when built; the text says "may be")
  queueMixedGroups: 0, // queue page groups that mix two planted causes
  changeRiskForbiddenCites: 0, // incidents a change must not be blamed for (the safe index: the lock incidents; scaling: the PayRail outages)
  automationWrongLast: 0, // lastKey from a different planted cause
  automationFalseRepeatOnFirst: 0, // a first occurrence reported as a repeat
  automationPromiseMismatch: 0, // openPromises differs from the evidence pack the panel shows
  gadgetDoneWithoutDate: 0, // done promises with no resolution date (the debt line would undercount past months)
  changeRiskNotDetected: 0, // seeded change requests not recognised as change requests
};

const file = path.join(import.meta.dirname, 'results.json');
if (!fs.existsSync(file)) {
  console.error('eval/results.json not found. Run `npm run eval` first.');
  process.exit(1);
}
const { summary } = JSON.parse(fs.readFileSync(file, 'utf8'));

const lines = [];
let failed = false;
const check = (name, ok, value, limit, sign) => {
  if (typeof value !== 'number') { failed = true; lines.push(`| ${name} | missing | ${sign} ${limit} | ❌ |`); return; }
  if (!ok) failed = true;
  lines.push(`| ${name} | ${value} | ${sign} ${limit} | ${ok ? '✅' : '❌'} |`);
};
for (const [k, min] of Object.entries(MIN)) check(k, summary[k] >= min, summary[k], min, '≥');
for (const [k, max] of Object.entries(MAX)) check(k, summary[k] <= max, summary[k], max, '≤');
const featureFile = path.join(import.meta.dirname, 'feature-results.json');
if (fs.existsSync(featureFile)) {
  const fs2 = JSON.parse(fs.readFileSync(featureFile, 'utf8')).summary;
  for (const [k, min] of Object.entries(FEATURE_MIN)) check(k, fs2[k] >= min, fs2[k], min, '≥');
  for (const [k, max] of Object.entries(FEATURE_MAX)) check(k, fs2[k] <= max, fs2[k], max, '≤');
} else { failed = true; lines.push('| feature scores | missing (run `npm run eval:features`) | | ❌ |'); }

const report = [
  '### Foretold eval scores',
  '',
  '| Score | Value | Limit | |',
  '|---|---|---|---|',
  ...lines,
  '',
  `Other: labelledRecall ${summary.labelledRecall} (${summary.labelledFound}/${summary.labelledTotal}), decoysInTop5Related ${summary.decoysInTop5Related}/${summary.decoysTotal}, queries ${summary.queries}`,
].join('\n');

console.log(report);
// On GitHub Actions, also show the table on the run's summary page.
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + '\n');

if (failed) {
  console.error('\nEval scores are past their limits (see the table above).');
  process.exit(1);
}
