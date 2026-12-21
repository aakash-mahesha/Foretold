// Change-risk memory (item 10), server side. The rules are in src/core/changerisk.ts.
//
// When it is computed (never on a plain view, except once for a change request nobody analysed yet):
//   - a Change request is created or edited (issue trigger, right after its panel analysis);
//   - "Re-check" on the card.
// Stored as the app; each viewer sees only the items they can open (a reason that would name a hidden item is dropped,
// and the level is worked out again from what is left). It never writes to the change request.

import { kvs } from '@forge/kvs';
import { mapConfluencePage, mapJiraIssue } from '../core/doc';
import type { Mapped } from '../core/doc';
import type { RelatedResult } from '../core/match';
import { CHANGE_RISK_VERSION, assessChange, candidateIds, forViewer, isChangeRequest } from '../core/changerisk';
import type { ChangeRisk } from '../core/changerisk';
import { deployWindow } from '../core/change';
import { confluence, jira } from '../ingest/clients';
import { SqlIndex } from '../store/sql';
import { matchConfig } from '../store/settings';
import { onceAtATime } from '../store/lock';
import { allRules } from './change';
import { listDecisions } from './decisions';
import { analyse, readAnalysis } from './triage';

const KEY = (issueKey: string) => `change-risk:${issueKey}`;
const index = new SqlIndex();

async function mapped(id: string, site: string, cfg: Awaited<ReturnType<typeof matchConfig>>['cfg']): Promise<Mapped | undefined> {
  const fields = [cfg.occurredField, cfg.resolvedField].filter((x): x is string => !!x);
  try {
    return id.startsWith('conf:') ? mapConfluencePage(await confluence.page(id.slice(5)), site, cfg) : mapJiraIssue(await jira.issue(id.slice(5), fields, 'app'), site, cfg);
  } catch { return undefined; }
}

/** Assess one issue and store it. Issues that are not change requests get nothing stored. */
export async function analyseChangeRisk(issueKey: string, match?: RelatedResult): Promise<ChangeRisk | undefined> {
  const { cfg, site } = await matchConfig();
  const change = await mapped(`jira:${issueKey}`, site, cfg);
  if (!change || !isChangeRequest(change.doc)) { await kvs.delete(KEY(issueKey)).catch(() => undefined); return undefined; }
  const related = match ?? (await readAnalysis(issueKey))?.result ?? (await analyse(issueKey, { brief: false })).result;
  const [rules, decisions, texts] = await Promise.all([
    allRules(),
    listDecisions(),
    Promise.all(candidateIds(related).map((id) => mapped(id, site, cfg))).then((xs) => xs.filter((x): x is Mapped => !!x)),
  ]);
  const risk = assessChange({ change, related, rules, texts, decisions, cfg });
  // Timing (item 26): context for the approver, from the indexed incidents and work on the change's service.
  const service = change.doc.services[0];
  if (service) {
    const docs = (await index.load([...await index.idsOfKind('incident'), ...await index.idsOfKind('work')])).map((s) => s.doc);
    const w = deployWindow(service, docs);
    if (w.verdict !== 'clear') risk.timing = { verdict: w.verdict, text: w.summary, keys: [...new Set(w.reasons.flatMap((r) => r.keys))] };
  }
  await kvs.set(KEY(issueKey), risk);
  console.info(`deja-vu: change risk ${issueKey}: ${risk.level} (${risk.reasons.map((r) => `${r.level} ${r.kind}`).join(', ') || 'no reasons'})${risk.follows.length ? `, follows ${risk.follows.length} page(s)` : ''}`);
  return risk;
}

/** For the panel card: the stored assessment (made once if missing or older than this code), as this viewer may see it. */
export async function changeRiskForViewer(issueKey: string): Promise<(ChangeRisk & { hidden: number }) | undefined> {
  let r = await kvs.get<ChangeRisk>(KEY(issueKey));
  if (!r || r.version !== CHANGE_RISK_VERSION) {
    // Only change requests are assessed: the index says what the issue is, so other issues cost one read.
    const [indexed] = await index.load([`jira:${issueKey}`]);
    if (indexed && !isChangeRequest(indexed.doc)) return undefined;
    r = (await onceAtATime(`change-risk:${issueKey}`, () => analyseChangeRisk(issueKey))) ?? r;
    if (!r) return undefined;
  }
  const keys = [...new Set([...r.reasons.flatMap((x) => x.refs.map((ref) => ref.key)), ...r.follows.map((f) => f.key), ...(r.timing?.keys ?? [])])];
  const visibleIssues = await jira.visibleKeys(keys.filter((k) => /^[A-Z][A-Z0-9]+-\d+$/.test(k))).catch(() => new Set<string>());
  const visiblePages = new Set<string>();
  for (const id of keys.filter((k) => /^\d+$/.test(k))) if (await confluence.canView(id).catch(() => false)) visiblePages.add(id);
  return forViewer(r, (k) => visibleIssues.has(k) || visiblePages.has(k));
}
