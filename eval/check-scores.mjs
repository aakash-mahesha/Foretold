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

const report = [
  '### Déjà Vu eval scores',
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
