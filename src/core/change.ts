// Memory-backed change checks (items 25 and 26; the Bitbucket merge check and deployment check call the same code).
//
// 1. Rules the team already wrote down. Guides, ADRs and runbooks state rules with code in them:
//      "always `CREATE INDEX CONCURRENTLY`"        -> a diff with a plain CREATE INDEX breaks it
//      "never `ALTER COLUMN ... TYPE` on a large table" -> a diff with ALTER COLUMN x TYPE breaks it
//      "every migration sets `SET lock_timeout = '5s'`" -> a migration without it breaks it
//    Each broken rule is backed by the incidents where breaking it caused an outage (matched on the same code).
// 2. The diff itself as a query: incidents with the same error lines or technical terms.
//
// Pure and deterministic; the eval checks it on the seeded migration incidents.

import type { Mapped } from './doc';
import type { Hit, RelatedResult } from './match';

export interface Rule {
  kind: 'always' | 'never' | 'every';
  code: string; // the code span the rule is about
  text: string; // the rule as written
  page: { id: string; title: string; url: string };
}

export interface Violation {
  rule: Rule;
  /** The diff line that breaks it. */
  line: string;
  /** Incidents where this rule was broken before (they contain the same code). */
  incidents: { key: string; title: string; url: string; date: string }[];
}

export interface ChangeCheck {
  verdict: 'warn' | 'caution' | 'ok';
  violations: Violation[];
  /** Incidents the change resembles (same error lines or technical terms), strongest first. */
  similar: { key: string; title: string; url: string; date: string; why: string[] }[];
  summary: string;
}

const RULE_WORD = /\b(always|never|every|must not|must|do not|don't)\b/i;
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const tokens = (s: string) => norm(s).split(/[^a-z0-9_]+/).filter(Boolean);

/** Rules on a page: sentences with always / never / every and a code span of at least two words. */
export function extractRules(m: Mapped): Rule[] {
  const out: Rule[] = [];
  const page = { id: m.doc.key, title: m.doc.title, url: m.doc.url };
  const spans = m.content.codeSpans.filter((s) => s.trim().split(/\s+/).length >= 2);
  // Sentences end at . ! ? but not inside "..." (as in `ALTER COLUMN ... TYPE`).
  for (const sentence of m.content.text.split(/(?<=[^.][.!?])\s+(?=[A-Z0-9*])|\n+/)) {
    const w = RULE_WORD.exec(sentence);
    if (!w) continue;
    const word = w[1].toLowerCase();
    // "every" states a rule only as "every <thing> sets/uses/has/includes/runs <code>", not "for every image".
    if (word === 'every' && !/\bevery \w+ (sets|uses|has|includes|runs|must)\b/i.test(sentence)) continue;
    // Code in the same clause as the rule word (not "…; it rewrites the table under an `ACCESS EXCLUSIVE` lock").
    const here = spans.filter((s) => sentence.indexOf(s) > w.index && !/[;:]/.test(sentence.slice(w.index, sentence.indexOf(s))));
    // Keep the most specific code: `CREATE INDEX` inside a sentence that requires `CREATE INDEX CONCURRENTLY` is not a rule.
    for (const code of here.filter((c) => !here.some((o) => o !== c && o.includes(c)))) {
      const kind: Rule['kind'] = word === 'always' || word === 'must' ? 'always' : word === 'every' ? 'every' : 'never';
      out.push({ kind, code: code.trim(), text: sentence.trim().replace(/\*\*/g, ''), page });
    }
  }
  return out;
}

/** "ALTER COLUMN ... TYPE" -> a regex where "..." stands for any one token or more. */
function codePattern(code: string): RegExp {
  const parts = code.split(/\s*(?:\.\.\.|…)\s*/).map((p) => p.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'));
  return new RegExp(parts.join('\\s+\\S+(?:\\s+\\S+)*?\\s+'), 'i');
}

/**
 * Lines of a unified diff that the change adds (or every line when it is not a diff, e.g. a pasted migration).
 */
export function addedLines(diff: string): string[] {
  const lines = diff.split('\n');
  const content = lines.filter((l) => l.trim());
  const isDiff = lines.some((l) => /^(\+\+\+|---|@@)/.test(l)) || (content.length > 0 && content.every((l) => l.startsWith('+')));
  return (isDiff ? lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)) : lines).map((l) => l.trim()).filter(Boolean);
}

/** Which rules the added lines break. An "always X" rule is broken by a line with the start of X but not all of it. */
export function breaks(rule: Rule, lines: string[], anyRuleOfPageApplies: boolean): string | undefined {
  const code = norm(rule.code);
  if (rule.kind === 'never') return lines.find((l) => codePattern(rule.code).test(l));
  if (rule.kind === 'always') {
    const t = tokens(rule.code);
    if (t.length < 2) return undefined;
    // The shortest start of the required code that names the operation (two words: "create index").
    const start = t.slice(0, 2).join(' ');
    return lines.find((l) => tokens(l).join(' ').includes(start) && !norm(l).includes(code));
  }
  // every: a change the page's rules are about (another rule of the page applies) must include it somewhere.
  if (!anyRuleOfPageApplies) return undefined;
  const key = tokens(rule.code).slice(0, 2).join(' ');
  return lines.some((l) => tokens(l).join(' ').includes(key)) ? undefined : lines.find((l) => /\b(create|alter|drop|update|insert|delete)\b/i.test(l)) ?? lines[0];
}

/** Incidents that contain the code a broken rule is about (their own error lines or text, from `texts`). */
function incidentsFor(v: { rule: Rule; line: string }, texts: { key: string; title: string; url: string; date: string; text: string }[]): Violation['incidents'] {
  const t = tokens(v.rule.code).slice(0, 2).join(' ');
  return texts.filter((x) => tokens(x.text).join(' ').includes(t)).map(({ key, title, url, date }) => ({ key, title, url, date }));
}

export function checkChange(diff: string, rules: Rule[], res: RelatedResult | undefined, incidentTexts: { key: string; title: string; url: string; date: string; text: string }[]): ChangeCheck {
  const lines = addedLines(diff);
  const violations: Violation[] = [];
  const pagesHit = new Set<string>();
  for (const r of rules.filter((x) => x.kind !== 'every')) {
    const line = breaks(r, lines, false);
    if (line) { violations.push({ rule: r, line, incidents: [] }); pagesHit.add(r.page.id); }
  }
  // "every" rules apply when the change is the kind of change their page is about: it touched another of its rules,
  // or it uses the page's code at all.
  for (const r of rules.filter((x) => x.kind === 'every')) {
    const pageCode = rules.filter((x) => x.page.id === r.page.id && x !== r).map((x) => tokens(x.code).slice(0, 2).join(' '));
    const applies = pagesHit.has(r.page.id) || lines.some((l) => pageCode.some((c) => tokens(l).join(' ').includes(c)));
    const line = breaks(r, lines, applies);
    if (line) violations.push({ rule: r, line, incidents: [] });
  }
  for (const v of violations) v.incidents = incidentsFor(v, incidentTexts);

  // Resemblance: only what the matcher itself calls the same failure (its repeat rules, with their evidence checks),
  // never loose wording; a small diff shares a word with many incidents.
  // The incident's own error line must share three words in a row with a line the change adds.
  const grams = new Set(lines.flatMap((l) => { const t = tokens(l); return t.slice(2).map((_, i) => t.slice(i, i + 3).join(' ')); }));
  const strong = (h: Hit) => h.reasons.some((r) => {
    const line = r.kind === 'signature' ? r.text.match(/`(.+)`/)?.[1] : undefined;
    if (!line) return false;
    const t = tokens(line);
    return t.slice(2).some((_, i) => grams.has(t.slice(i, i + 3).join(' ')));
  });
  const similar = res ? [...res.recurrence.items, ...res.related].filter((h) => h.kind === 'incident' && strong(h)).sort((a, b) => b.score - a.score).slice(0, 5)
    .map((h) => ({ key: h.key, title: h.title, url: h.url, date: h.occurredAt.slice(0, 10), why: h.reasons.map((r) => r.text) })) : [];

  const backed = violations.filter((v) => v.incidents.length);
  const verdict: ChangeCheck['verdict'] = backed.length ? 'warn' : violations.length || similar.length ? 'caution' : 'ok';
  const summary = verdict === 'warn'
    ? `This change breaks ${backed.length === 1 ? 'a rule' : `${backed.length} rules`} your team wrote after an outage: ${backed.map((v) => `"${v.rule.code}" (${v.rule.page.title}; broken before in ${v.incidents.map((i) => i.key).join(', ')})`).join('; ')}.`
    : verdict === 'caution'
      ? violations.length ? `This change breaks ${violations.length === 1 ? 'a written rule' : `${violations.length} written rules`}: ${violations.map((v) => `"${v.rule.code}" (${v.rule.page.title})`).join('; ')}.` : `This change resembles ${similar.map((s) => s.key).join(', ')}.`
      : 'No known failure pattern found in this change.';
  return { verdict, violations, similar, summary };
}

// ---------- deployment window (item 26) ----------

export interface WindowCheck {
  service: string;
  verdict: 'hold' | 'caution' | 'clear';
  reasons: { text: string; keys: string[] }[];
  summary: string;
}

const DAYS = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;

/**
 * Is now a risky time to deploy this service? Hold while it has an open incident; caution after a recent incident,
 * when it keeps failing (3+ incidents in 90 days), or while sale/freeze work is in progress.
 */
export function deployWindow(service: string, docs: Mapped['doc'][], now = new Date().toISOString()): WindowCheck {
  const on = (d: Mapped['doc']) => d.services.includes(service) || d.resources.includes(service);
  const incidents = docs.filter((d) => d.kind === 'incident' && on(d));
  const reasons: WindowCheck['reasons'] = [];
  const open = incidents.filter((d) => d.status !== 'done' && DAYS(d.occurredAt, now) <= 14);
  if (open.length) reasons.push({ text: `Open incident on ${service}: ${open.map((d) => `${d.key} ${d.title}`).join('; ')}.`, keys: open.map((d) => d.key) });
  const recent = incidents.filter((d) => d.status === 'done' && DAYS(d.resolvedAt ?? d.occurredAt, now) <= 7);
  if (recent.length) reasons.push({ text: `Resolved in the last 7 days: ${recent.map((d) => d.key).join(', ')}.`, keys: recent.map((d) => d.key) });
  const q = incidents.filter((d) => DAYS(d.occurredAt, now) <= 90);
  if (q.length >= 3) reasons.push({ text: `${q.length} incidents on ${service} in the last 90 days.`, keys: q.map((d) => d.key) });
  const sale = docs.filter((d) => d.kind === 'work' && d.status === 'inprogress' && /\b(sale|black friday|cyber monday|freeze|peak|launch)\b/i.test(d.title));
  if (sale.length) reasons.push({ text: `Sale or freeze work in progress: ${sale.map((d) => `${d.key} ${d.title}`).join('; ')}.`, keys: sale.map((d) => d.key) });
  const verdict: WindowCheck['verdict'] = open.length ? 'hold' : reasons.length ? 'caution' : 'clear';
  const summary = verdict === 'hold' ? `Hold: ${service} has an open incident.` : verdict === 'caution' ? `Deploy ${service} with care: ${reasons.map((r) => r.text).join(' ')}` : `No open or recent incident on ${service}, and no sale or freeze work in progress.`;
  return { service, verdict, reasons, summary };
}
