// Admin-editable settings (Forge KVS) and the MatchConfig derived from them.

import { kvs } from '@forge/kvs';
import type { MatchConfig } from '../core/doc';
import { jira } from '../ingest/clients';

export interface Settings {
  /** Jira project keys to index; empty = every project (last 2 years). */
  jiraProjects: string[];
  /** Confluence space keys to index; empty = none. */
  confluenceSpaces: string[];
  /** Name of the date-time custom field holding when an incident really happened (optional). */
  occurredFieldName?: string;
  resolvedFieldName?: string;
  /** Canonical service/resource names and their aliases. Unknown Jira components count as services anyway. */
  entities: MatchConfig['entities'];
  /** Show the issue badge (glance). It loads on every issue view, so it can be switched off on its own. Default on. */
  badgeEnabled?: boolean;
  /** Use Forge LLM for triage briefs and fix-ticket drafts (billed to the app developer). Default on; off = free templates. */
  llmEnabled?: boolean;
  /** Cap on LLM calls per calendar month; when reached, the free templates are used. Default 200. */
  llmMonthlyCalls?: number;
  /** SQL writes per UTC day after which background work pauses itself until midnight (cost guardrail). Default 50,000; 0 = no limit. */
  sqlDailyWriteBudget?: number;
  /** Assumed minutes of meeting time one triage case takes when done in a triage meeting (for the board's estimate). Default 30. */
  triageMinutesPerCase?: number;
  /** Occurrences after which Foretold proposes a Problem record (JSM problem management). Default 3. */
  problemThreshold?: number;
  /** Comment the history on every new post-incident review (item 12). Default on. */
  reviewPrefill?: boolean;
  /** People who handle incidents on every service (SRE, on-call), by display name or account id. The people graph never
   * treats a quiet spell on one service as "moved on" for them. Optional. */
  triageResponders?: string[];
  /** Expert pings: "suggest" (default: experts shown, nobody pinged) or "notify" (a comment mentions the top experts
   * on a new Highest/High incident that repeats a known problem; once per issue, at most 3 per person per day). */
  triageNotify?: 'suggest' | 'notify';
  /** Projects where "notify" applies; empty or missing = every project in scope. */
  triageNotifyProjects?: string[];
  /** Project where approved fix tickets are created (e.g. "FERN"); default: the project of the problem's open promises, else the incident's. */
  triageFixProject?: string;
  /** Who is pinged (in "notify" mode) when an expert takes a case: a display name or account id; default: the fix project's lead. */
  triageScrumMaster?: string;
  /** Promise ageing alerts (weekly): "suggest" (default: aged action items listed on the admin page), "notify" (also a
   * comment on each item mentioning its assignee, once per new repeat, at most 10 a week) or "off". */
  promiseAlerts?: 'off' | 'suggest' | 'notify';
  /** Days an action item must be open before it counts as aged. Default 90. */
  promiseAlertDays?: number;
}

export const DEFAULT_SETTINGS: Settings = { jiraProjects: [], confluenceSpaces: [], entities: {} };

const SETTINGS_KEY = 'settings';
const PEOPLE_KEY = 'people-names';
const SITE_KEY = 'site-url';
const STATUS_KEY = 'index-status';

/** Saved settings; if none were saved yet, the environment default (forge variables DEJA_VU_DEFAULT_SETTINGS), else empty. */
export async function getSettings(): Promise<Settings> {
  const saved = await kvs.get<Settings>(SETTINGS_KEY);
  if (saved) return { ...DEFAULT_SETTINGS, ...saved };
  const env = process.env.DEJA_VU_DEFAULT_SETTINGS;
  if (env) {
    try { const v = validateSettings(JSON.parse(env)); if (v.ok) return v.settings; } catch { /* ignore a malformed default */ }
  }
  return DEFAULT_SETTINGS;
}

export async function hasSavedSettings(): Promise<boolean> {
  return !!(await kvs.get<Settings>(SETTINGS_KEY));
}

export function validateSettings(input: any): { ok: true; settings: Settings } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'Settings must be a JSON object.' };
  const arr = (v: any) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (input.jiraProjects !== undefined && !arr(input.jiraProjects)) return { ok: false, error: 'jiraProjects must be a list of project keys.' };
  if (input.confluenceSpaces !== undefined && !arr(input.confluenceSpaces)) return { ok: false, error: 'confluenceSpaces must be a list of space keys.' };
  if (input.badgeEnabled !== undefined && typeof input.badgeEnabled !== 'boolean') return { ok: false, error: 'badgeEnabled must be true or false.' };
  if (input.llmEnabled !== undefined && typeof input.llmEnabled !== 'boolean') return { ok: false, error: 'llmEnabled must be true or false.' };
  if (input.triageMinutesPerCase !== undefined && !(Number.isInteger(input.triageMinutesPerCase) && input.triageMinutesPerCase >= 0 && input.triageMinutesPerCase <= 480)) return { ok: false, error: 'triageMinutesPerCase must be a whole number of minutes from 0 to 480.' };
  if (input.problemThreshold !== undefined && !(Number.isInteger(input.problemThreshold) && input.problemThreshold >= 2 && input.problemThreshold <= 50)) return { ok: false, error: 'problemThreshold must be a whole number from 2 to 50.' };
  if (input.reviewPrefill !== undefined && typeof input.reviewPrefill !== 'boolean') return { ok: false, error: 'reviewPrefill must be true or false.' };
  if (input.llmMonthlyCalls !== undefined && !(Number.isInteger(input.llmMonthlyCalls) && input.llmMonthlyCalls >= 0 && input.llmMonthlyCalls <= 100000)) return { ok: false, error: 'llmMonthlyCalls must be a whole number from 0 to 100000.' };
  if (input.sqlDailyWriteBudget !== undefined && !(Number.isInteger(input.sqlDailyWriteBudget) && input.sqlDailyWriteBudget >= 0 && input.sqlDailyWriteBudget <= 10_000_000)) return { ok: false, error: 'sqlDailyWriteBudget must be a whole number from 0 (no limit) to 10000000.' };
  if (input.triageNotify !== undefined && input.triageNotify !== 'suggest' && input.triageNotify !== 'notify') return { ok: false, error: 'triageNotify must be "suggest" or "notify".' };
  if (input.triageNotifyProjects !== undefined && !arr(input.triageNotifyProjects)) return { ok: false, error: 'triageNotifyProjects must be a list of project keys.' };
  if (input.triageFixProject !== undefined && typeof input.triageFixProject !== 'string') return { ok: false, error: 'triageFixProject must be a project key.' };
  if (input.triageScrumMaster !== undefined && typeof input.triageScrumMaster !== 'string') return { ok: false, error: 'triageScrumMaster must be a name or account id.' };
  if (input.promiseAlerts !== undefined && !['off', 'suggest', 'notify'].includes(input.promiseAlerts)) return { ok: false, error: 'promiseAlerts must be "off", "suggest" or "notify".' };
  if (input.promiseAlertDays !== undefined && !(Number.isInteger(input.promiseAlertDays) && input.promiseAlertDays >= 14 && input.promiseAlertDays <= 730)) return { ok: false, error: 'promiseAlertDays must be a whole number of days from 14 to 730.' };
  if (input.triageResponders !== undefined && !arr(input.triageResponders)) return { ok: false, error: 'triageResponders must be a list of names or account ids.' };
  const entities: Settings['entities'] = {};
  for (const [name, e] of Object.entries<any>(input.entities ?? {})) {
    if (!e || (e.kind !== 'service' && e.kind !== 'resource')) return { ok: false, error: `entities.${name}.kind must be "service" or "resource".` };
    if (e.aliases !== undefined && !arr(e.aliases)) return { ok: false, error: `entities.${name}.aliases must be a list of strings.` };
    entities[name.toLowerCase()] = { kind: e.kind, aliases: (e.aliases ?? []).map((a: string) => a.toLowerCase()), owner: typeof e.owner === 'string' ? e.owner : undefined };
  }
  return {
    ok: true,
    settings: {
      jiraProjects: (input.jiraProjects ?? []).map((k: string) => k.trim().toUpperCase()).filter(Boolean),
      confluenceSpaces: (input.confluenceSpaces ?? []).map((k: string) => k.trim()).filter(Boolean),
      occurredFieldName: typeof input.occurredFieldName === 'string' && input.occurredFieldName ? input.occurredFieldName : undefined,
      resolvedFieldName: typeof input.resolvedFieldName === 'string' && input.resolvedFieldName ? input.resolvedFieldName : undefined,
      entities,
      badgeEnabled: input.badgeEnabled === false ? false : undefined,
      llmEnabled: input.llmEnabled === false ? false : undefined,
      llmMonthlyCalls: input.llmMonthlyCalls,
      sqlDailyWriteBudget: input.sqlDailyWriteBudget,
      triageMinutesPerCase: input.triageMinutesPerCase,
      problemThreshold: input.problemThreshold,
      reviewPrefill: input.reviewPrefill === false ? false : undefined,
      triageNotify: input.triageNotify === 'notify' ? 'notify' : undefined,
      triageNotifyProjects: input.triageNotifyProjects?.length ? input.triageNotifyProjects.map((k: string) => k.trim().toUpperCase()).filter(Boolean) : undefined,
      triageFixProject: input.triageFixProject?.trim() ? input.triageFixProject.trim().toUpperCase() : undefined,
      triageScrumMaster: input.triageScrumMaster?.trim() || undefined,
      promiseAlerts: input.promiseAlerts === 'off' || input.promiseAlerts === 'notify' ? input.promiseAlerts : undefined,
      promiseAlertDays: input.promiseAlertDays,
      triageResponders: input.triageResponders?.length ? input.triageResponders.map((x: string) => x.trim()).filter(Boolean) : undefined,
    },
  };
}

export async function saveSettings(s: Settings): Promise<void> {
  await kvs.set(SETTINGS_KEY, s);
}

/** MatchConfig for this invocation: settings + resolved custom field ids + the site's people names. */
let cached: { at: number; cfg: MatchConfig; site: string } | undefined;
export async function matchConfig(): Promise<{ cfg: MatchConfig; site: string; settings: Settings }> {
  const settings = await getSettings();
  if (cached && Date.now() - cached.at < 60_000) return { cfg: cached.cfg, site: cached.site, settings };
  const [fields, people, site] = await Promise.all([jira.fields(), peopleNames(), siteUrl()]);
  const fid = (name?: string) => (name ? fields.find((f: any) => f.name === name)?.id : undefined);
  const cfg: MatchConfig = { entities: settings.entities, occurredField: fid(settings.occurredFieldName), resolvedField: fid(settings.resolvedFieldName), peopleNames: people };
  cached = { at: Date.now(), cfg, site };
  return { cfg, site, settings };
}

/** Display names of active users, refreshed daily: removed from text so authorship is not mistaken for topic. */
async function peopleNames(): Promise<string[]> {
  const c = await kvs.get<{ at: number; names: string[] }>(PEOPLE_KEY);
  if (c && Date.now() - c.at < 86_400_000) return c.names;
  const names = await jira.activeUserNames();
  await kvs.set(PEOPLE_KEY, { at: Date.now(), names });
  return names;
}

async function siteUrl(): Promise<string> {
  const c = await kvs.get<string>(SITE_KEY);
  if (c) return c;
  const url = await jira.baseUrl();
  await kvs.set(SITE_KEY, url);
  return url;
}

export interface IndexStatus {
  state: 'idle' | 'running' | 'failed';
  mode?: 'full' | 'recent';
  startedAt?: string;
  finishedAt?: string;
  issues: number;
  pages: number;
  errors: number;
  lastError?: string;
  /** Last time a crawl step saved progress. A "running" crawl with an old heartbeat has died. */
  heartbeatAt?: string;
}

/** A running crawl saves progress at least every 13 minutes; no progress for this long means it died. */
export const CRAWL_STALE_MS = 30 * 60_000;

/** Is a crawl really running now (and not a "running" status left behind by a crawl that died)? */
export function crawlIsLive(s: IndexStatus, now = Date.now()): boolean {
  const last = s.heartbeatAt ?? s.startedAt;
  return s.state === 'running' && !!last && now - new Date(last).getTime() < CRAWL_STALE_MS;
}

export async function getStatus(): Promise<IndexStatus> {
  return (await kvs.get<IndexStatus>(STATUS_KEY)) ?? { state: 'idle', issues: 0, pages: 0, errors: 0 };
}
export async function setStatus(s: IndexStatus): Promise<void> {
  await kvs.set(STATUS_KEY, { ...s, heartbeatAt: new Date().toISOString() });
}
