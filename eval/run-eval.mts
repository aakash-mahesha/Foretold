// Offline evaluation of the Foretold matcher against the seeded site and seed/ground-truth.json.
//
//   node --import ./eval/ts-resolve.mjs eval/run-eval.mts [--refresh] [--verbose] [--only c1-inc-5]
//
// It fetches the site's issues and pages over REST (cached in eval/.cache.json; --refresh refetches),
// maps them with the SAME src/core code the Forge app uses, indexes them in memory, and replays every
// ground-truth query "as of" the query item's own date. Env: ATL_SITE, ATL_EMAIL, ATL_TOKEN.

import fs from 'node:fs';
import path from 'node:path';
import { mapConfluencePage, mapJiraIssue, JIRA_FIELDS } from '../src/core/doc';
import type { MatchConfig } from '../src/core/doc';
import { extractFeatures } from '../src/core/features';
import { MemoryIndex } from '../src/core/index-mem';
import { findRelated } from '../src/core/match';
import type { RelatedResult } from '../src/core/match';
import { badgeFacts, badgeText, computeBadgeData } from '../src/core/badge';
import { detectFixDidNotStick } from '../src/core/stick';
import { buildEvidence } from '../src/core/evidence';
import type { EvidencePack } from '../src/core/evidence';
import { areaActivity, rankExperts } from '../src/core/people';
import { interimExperts } from '../src/core/triage';
import { planNotification } from '../src/core/notify';
import { approvalDefaults, linkTargets, mayApprove } from '../src/core/approval';
import { templateDraft } from '../src/core/triage';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const VERBOSE = args.includes('--verbose');
const ONLY = args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined;
// --responders "Name A,Name B": try the people graph with responders that are not (yet) in seed/settings.json.
const RESPONDERS = args.includes('--responders') ? args[args.indexOf('--responders') + 1].split(',').map((x) => x.trim()) : undefined;
const CACHE = path.join(ROOT, 'eval', '.cache.json');

const SITE = (process.env.ATL_SITE ?? '').replace(/\/$/, '');
const AUTH = 'Basic ' + Buffer.from(`${process.env.ATL_EMAIL}:${process.env.ATL_TOKEN}`).toString('base64');
async function get(p: string, body?: unknown): Promise<any> {
  const res = await fetch(SITE + p, { method: body ? 'POST' : 'GET', headers: { Authorization: AUTH, Accept: 'application/json', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(`${p} -> ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'settings.json'), 'utf8'));
const truth = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'ground-truth.json'), 'utf8'));
const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', '.state.json'), 'utf8'));
// Answer key for the "fix didn't stick" detector, kept apart from the corpus (see the note in the file).
const stickLabels = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed', 'stick-labels.json'), 'utf8'));

async function fetchSite() {
  if (fs.existsSync(CACHE) && !args.includes('--refresh')) return JSON.parse(fs.readFileSync(CACHE, 'utf8'));
  const fields = await get('/rest/api/3/field');
  const fid = (name: string) => fields.find((f: any) => f.name === name)?.id;
  const occurredField = fid(settings.occurredFieldName); const resolvedField = fid(settings.resolvedFieldName);
  const issues: any[] = []; let token: string | undefined;
  do {
    const r = await get('/rest/api/3/search/jql', { jql: `project in (${settings.jiraProjects.join(',')}) ORDER BY created ASC`, fields: [...JIRA_FIELDS, occurredField, resolvedField].filter(Boolean), maxResults: 100, nextPageToken: token });
    issues.push(...r.issues); token = r.nextPageToken;
  } while (token);
  const pages: any[] = [];
  for (const space of settings.confluenceSpaces) {
    // Confluence removed the v1 content listing (410), so pages come from the v2 API and are adapted to the
    // v1-like shape mapConfluencePage reads, the same way src/ingest/clients.ts does it for the app.
    const sp = (await get(`/wiki/api/v2/spaces?keys=${space}`)).results?.[0];
    if (!sp) throw new Error(`Confluence space ${space} not found`);
    for (let next: string | undefined = `/wiki/api/v2/spaces/${sp.id}/pages?body-format=storage&limit=50&status=current`; next;) {
      const r = await get(next);
      for (const p of r.results ?? []) {
        const labels = await get(`/wiki/api/v2/pages/${p.id}/labels?limit=100`).catch(() => ({ results: [] }));
        pages.push({
          id: p.id, title: p.title,
          body: { storage: { value: p.body?.storage?.value ?? '' } },
          metadata: { labels: { results: (labels.results ?? []).map((l: any) => ({ name: l.name })) } },
          history: { createdDate: p.createdAt },
          version: { when: p.version?.createdAt },
          space: { key: space },
          _links: { webui: p._links?.webui },
        });
      }
      next = r._links?.next; // already starts with /wiki/api/v2/...
    }
  }
  const users: any[] = [];
  for (let start = 0; ; start += 100) { const r = await get(`/rest/api/3/users/search?maxResults=100&startAt=${start}`); users.push(...r); if (r.length < 100) break; }
  const peopleNames = users.filter((u) => u.accountType === 'atlassian' && u.active).map((u) => u.displayName);
  const data = { occurredField, resolvedField, issues, pages, peopleNames };
  fs.writeFileSync(CACHE, JSON.stringify(data));
  return data;
}

// seed id -> site doc ids (a postmortem counts as found if either its page or its review issue is returned)
function siteIds(seedId: string): string[] {
  const out: string[] = [];
  const s = state.items[seedId];
  if (s?.key) out.push(`jira:${s.key}`);
  if (s?.pageId) out.push(`conf:${s.pageId}`);
  const pir = state.items[`${seedId}#pir`];
  if (pir?.key) out.push(`jira:${pir.key}`);
  return out;
}

async function main() {
  const data = await fetchSite();
  const cfg: MatchConfig = { entities: settings.entities, occurredField: data.occurredField, resolvedField: data.resolvedField, peopleNames: data.peopleNames };
  const index = new MemoryIndex();
  for (const i of data.issues) { const m = mapJiraIssue(i, SITE, cfg); index.upsert(m.doc, extractFeatures(m.doc, m.content)); }
  for (const p of data.pages) { const m = mapConfluencePage(p, SITE, cfg); index.upsert(m.doc, extractFeatures(m.doc, m.content)); }
  const all = index.all();
  console.log(`indexed ${all.length} docs (${data.issues.length} issues, ${data.pages.length} pages)`);

  const seedOf = new Map<string, string>();
  for (const k of Object.keys(state.items)) for (const id of siteIds(k.replace('#pir', ''))) if (!k.includes('#') || !seedOf.has(id)) seedOf.set(id, k.replace('#pir', '') + (k.includes('#pir') ? '#pir' : ''));
  const label = (id: string) => seedOf.get(id) ?? id;

  // Planted clusters: incident seed id -> cluster
  const clusterOf = new Map<string, string>();
  for (const [c, items] of Object.entries<any[]>(truth.clusters)) for (const it of items) clusterOf.set(it.id, c);
  const dateOf = (seedId: string) => all.find((s) => siteIds(seedId).includes(s.doc.id))?.doc.occurredAt ?? '';

  // Queries: every incident (for repeat detection) plus every item with labelled recall/decoys.
  const queryIds = new Set<string>([...truth.queries.map((q: any) => q.id), ...[...clusterOf.keys()], ...truth.oneOffIncidents.map((o: any) => o.id)]);
  const qMeta = new Map(truth.queries.map((q: any) => [q.id, q]));

  let tp = 0, fp = 0, fn = 0, recallHit = 0, recallTotal = 0, decoyRec = 0, decoyTop = 0, decoyTotal = 0;
  const rows: any[] = [];

  // Badge: scored on exactly what it would store and show (same computeBadgeData as the app).
  const statusById = new Map(all.map((s) => [s.doc.id, s.doc.status]));
  const statusOf = (id: string) => statusById.get(id);
  const promiseIncident = new Map<string, string>((truth.promises ?? []).map((p: any) => [p.id, p.incident]));
  let bTp = 0, bFp = 0, pTp = 0, pFp = 0, pFn = 0;
  const badgeRows: { qid: string; key: string; label: string; tone: string }[] = [];
  const noteBadge = (qid: string, key: string, t?: { label: string; tone: string }) => { if (t) badgeRows.push({ qid, key, label: t.label, tone: t.tone }); };

  // "Fix didn't stick": per signal family, the expected older items (from the corpus labels) vs. the items the signals cite.
  //   fix       earlier occurrences with a written resolution: each was followed by another occurrence
  //   promise   prevention promises closed before a later occurrence (as of the query)
  //   decision  decisions labelled as having warned about this cluster, written before the query
  const stick = { fix: { tp: 0, fp: 0, fn: 0 }, promise: { tp: 0, fp: 0, fn: 0 }, decision: { tp: 0, fp: 0, fn: 0 } };
  const stickRows: { qid: string; family: string; missed: string[]; extra: string[] }[] = [];
  const idOfKey = (k: string) => (/^\d+$/.test(k) ? `conf:${k}` : `jira:${k}`);
  let kindRight = 0, kindTotal = 0; const kindWrong: string[] = [];

  // Evidence pack (what Rovo reads), scored against the golden labels in ground-truth.json:
  //   occurrence  "this is the Nth time" with the right N (cluster incidents only)
  //   promises    open promises in the pack vs. open promises made for this problem's occurrences
  //   decisions   design documents the golden recall labels expect, found in the pack's decisions
  //   citations   every key the pack cites exists and is not newer than the item asked about
  const ev = { occRight: 0, occTotal: 0, pTp: 0, pFp: 0, pFn: 0, nearby: 0, nearbyRescued: 0, dHit: 0, dTotal: 0, cited: 0, citedBad: 0 };
  const evRows: { qid: string; problems: string[] }[] = [];
  const docByKey = new Map(all.map((s) => [s.doc.key, s.doc]));
  const kindOf = new Map(all.map((s) => [s.doc.id, s.doc.kind]));
  const packKeys = (p: EvidencePack) => [
    ...p.occurrences.flatMap((o) => [o.key, ...o.openFollowUps]), ...p.openPromises.flatMap((x) => [x.key, ...(x.fromKey ? [x.fromKey] : [])]), ...p.nearbyPromises.map((x) => x.key),
    ...[...p.decisions, ...p.runbooks, ...p.postmortems, ...p.lookalikes, ...p.alsoRelated].map((x) => x.key),
    ...p.fixDidNotStick.flatMap((x) => x.keys),
    ...p.suggestedActions.filter((a) => a.action !== 'read').flatMap((a) => a.target.split(/,\s*/)),
  ];
  // Experts (people graph): for each repeat incident, is the person who really handled it ranked 1st / in the top 2?
  // The ranking only sees older items, so it is predicting that person. interimExperts is scored the same way as a baseline.
  const ex = { total: 0, top1: 0, top2: 0, baseTop1: 0, baseTop2: 0 };
  const exRows: { qid: string; truth: string; graph: string[]; baseline: string[] }[] = [];
  // Expert pings: every incident replayed as just created (no assignee yet), with triageNotify = "notify".
  //   falseAlarms  pings on incidents that are not a repeat of a planted cluster (decoys, one-offs, first occurrences)
  //   rightPerson  pings whose pinged experts include the person who really handled the incident
  const pings = { incidents: 0, pinged: 0, quietPriority: 0, quietNoRepeat: 0, falseAlarms: 0, rightPerson: 0, people: 0 };
  const pingRows: string[] = [];
  // Approval card defaults on every repeat incident (case taken by the top expert, template draft, FERN as fix project):
  //   reuseValid   the offered reuse is an open promise of this problem   linksValid  link targets exist and are not newer
  const appr = { cases: 0, reuseOffered: 0, reuseValid: 0, links: 0, linksValid: 0, project: {} as Record<string, number> };
  const scoreStick = (qid: string, family: keyof typeof stick, expected: Set<string>, got: Set<string>) => {
    const t = stick[family];
    const missed = [...expected].filter((x) => !got.has(x)), extra = [...got].filter((x) => !expected.has(x));
    t.tp += got.size - extra.length; t.fp += extra.length; t.fn += missed.length;
    if (missed.length || extra.length) stickRows.push({ qid, family, missed: missed.map(label), extra: extra.map(label) });
  };
  for (const qid of queryIds) {
    if (ONLY && qid !== ONLY) continue;
    const qdocId = siteIds(qid)[0];
    const q = all.find((s) => s.doc.id === qdocId);
    if (!q) { console.warn(`missing ${qid}`); continue; }
    const res: RelatedResult = await findRelated(q, index, { asOf: q.doc.occurredAt, now: q.doc.occurredAt });

    // Repeats vs. planted clusters
    const cluster = clusterOf.get(qid);
    const expectedRec = new Set(cluster && q.doc.kind === 'incident'
      ? truth.clusters[cluster].map((x: any) => x.id).filter((x: string) => x !== qid && dateOf(x) && dateOf(x) < q.doc.occurredAt).flatMap(siteIds) : []);
    const gotRec = new Set(res.recurrence.items.map((h) => h.id));
    const qtp = [...gotRec].filter((x) => expectedRec.has(x)).length;
    tp += qtp; fp += gotRec.size - qtp; fn += [...expectedRec].filter((x) => !gotRec.has(x)).length;

    // Badge counts: its repeats (must be the same set as above) and its open promises vs. the seeded promise labels.
    const badge = await computeBadgeData(q, res, index);
    if (badge?.mode === 'incident') {
      const bRep = badge.refs.filter((r) => r.role === 'repeat').map((r) => r.id);
      bTp += bRep.filter((x) => expectedRec.has(x)).length; bFp += bRep.filter((x) => !expectedRec.has(x)).length;
      const rounds = new Set([qid, ...(cluster ? truth.clusters[cluster].map((x: any) => x.id).filter((x: string) => x !== qid && dateOf(x) && dateOf(x) < q.doc.occurredAt) : [])]);
      const expectedP = new Set([...promiseIncident].filter(([, inc]) => rounds.has(inc)).flatMap(([p]) => siteIds(p)).filter((x) => statusOf(x) && statusOf(x) !== 'done'));
      const gotP = badge.refs.filter((r) => r.role === 'promise' && statusOf(r.id) && statusOf(r.id) !== 'done').map((r) => r.id);
      pTp += gotP.filter((x) => expectedP.has(x)).length; pFp += gotP.filter((x) => !expectedP.has(x)).length; pFn += [...expectedP].filter((x) => !gotP.includes(x)).length;
      const facts = badgeFacts(badge, statusOf, () => true);
      noteBadge(qid, q.doc.key, facts ? badgeText(facts) : undefined);
    }

    // "Fix didn't stick" signals, scored against the corpus labels.
    const signals = await detectFixDidNotStick(res, index, { asOf: q.doc.occurredAt });
    const cited = (kinds: string[]) => new Set(signals.filter((x) => kinds.includes(x.kind)).flatMap((x) => x.keys.map(idOfKey)).filter((x) => x !== q.doc.id));
    const earlier = cluster && q.doc.kind === 'incident'
      ? truth.clusters[cluster].map((x: any) => x.id).filter((x: string) => x !== qid && dateOf(x) && dateOf(x) < q.doc.occurredAt) : [];
    // stopgap-fixes cites the stopgaps (and the query); recurred-after-fix cites the fixed occurrence, then the next one.
    const fixCalls = new Map<string, string>();
    for (const x of signals) {
      if (x.kind === 'stopgap-fixes') for (const k of x.keys) if (idOfKey(k) !== q.doc.id) fixCalls.set(idOfKey(k), 'stopgap');
      if (x.kind === 'recurred-after-fix') fixCalls.set(idOfKey(x.keys[0]), 'fix');
    }
    const fixLabel = new Map<string, string>(earlier.flatMap((x: string) => siteIds(x).filter((i) => i.startsWith('jira:')).map((i) => [i, stickLabels.fixes[x]] as [string, string])));
    scoreStick(qid, 'fix', new Set([...fixLabel].filter(([, k]) => k === 'stopgap' || k === 'fix').map(([i]) => i)), new Set(fixCalls.keys()));
    for (const [i, call] of fixCalls) if (fixLabel.has(i)) { kindTotal++; if (fixLabel.get(i) === call) kindRight++; else kindWrong.push(`${label(i)}:${call}≠${fixLabel.get(i)}`); }
    const occDates = cluster ? truth.clusters[cluster].map((x: any) => dateOf(x.id)).filter((d: string) => d && d <= q.doc.occurredAt) : [];
    const utc = (local: string) => new Date(local + 'Z').toISOString(); // corpus times are UTC
    const expectedPromises = (truth.promises ?? []).filter((p: any) => {
      const l = stickLabels.promises[p.id];
      return l?.aim === 'prevent' && l.closed && earlier.includes(p.incident) && occDates.some((d: string) => d > utc(l.closed));
    });
    const gotPromises = new Set(signals.filter((x) => x.kind === 'promise-closed-then-recurred').map((x) => idOfKey(x.keys[0])));
    scoreStick(qid, 'promise', new Set(expectedPromises.flatMap((p: any) => siteIds(p.id))), gotPromises);
    const expectedDecisions = Object.entries<string[]>(stickLabels.decisions)
      .filter(([id, clusters]) => cluster && q.doc.kind === 'incident' && clusters.includes(cluster) && dateOf(id) && dateOf(id) < q.doc.occurredAt).map(([id]) => ({ id }));
    const gotDecisions = new Set(signals.filter((x) => x.kind === 'decision-predicted-it').map((x) => idOfKey(x.keys[0])));
    scoreStick(qid, 'decision', new Set(expectedDecisions.flatMap((d: any) => siteIds(d.id))), gotDecisions);

    // Evidence pack, built exactly as get-evidence builds it (without the per-user permission filter).
    const pack = buildEvidence(res);
    pack.fixDidNotStick = signals;
    const problems: string[] = [];
    if (cluster && q.doc.kind === 'incident') {
      const want = earlier.length ? earlier.length + 1 : 0;
      const got = pack.pattern?.occurrence ?? 0;
      ev.occTotal++; if (got === want) ev.occRight++; else problems.push(`occurrence ${got}≠${want}`);
    }
    if (q.doc.kind === 'incident') {
      const rounds = new Set([qid, ...earlier]);
      const wantP = new Set([...promiseIncident].filter(([, inc]) => rounds.has(inc)).flatMap(([p]) => siteIds(p))
        .filter((x) => statusOf(x) && statusOf(x) !== 'done' && (all.find((s) => s.doc.id === x)?.doc.occurredAt ?? '') <= q.doc.occurredAt));
      const gotP = new Set(pack.openPromises.map((x) => `jira:${x.key}`));
      const tpP = [...gotP].filter((x) => wantP.has(x)).length;
      ev.pTp += tpP; ev.pFp += gotP.size - tpP; ev.pFn += wantP.size - tpP;
      // Expected promises that only made it into nearbyPromises (the safety net when a repeat is missed).
      const nearbyIds = new Set(pack.nearbyPromises.map((x) => `jira:${x.key}`));
      ev.nearby += nearbyIds.size; ev.nearbyRescued += [...wantP].filter((x) => !gotP.has(x) && nearbyIds.has(x)).length;
      for (const x of wantP) if (!gotP.has(x)) problems.push(`promise missing ${label(x)}${nearbyIds.has(x) ? ' (in nearby)' : ''}`);
      for (const x of gotP) if (!wantP.has(x)) problems.push(`promise extra ${label(x)}`);
    }
    const wantD = ((qMeta.get(qid) as any)?.recall ?? []).flatMap((r: any) => siteIds(r.id)).filter((x: string) => kindOf.get(x) === 'design');
    const gotD = new Set(pack.decisions.map((x) => idOfKey(x.key)));
    for (const x of wantD) { ev.dTotal++; if (gotD.has(x)) ev.dHit++; else problems.push(`decision missing ${label(x)}`); }
    for (const k of packKeys(pack)) {
      ev.cited++;
      const d = docByKey.get(k);
      if (!d || d.occurredAt > q.doc.occurredAt) { ev.citedBad++; problems.push(`bad citation ${k}${d ? ' (newer)' : ' (unknown)'}`); }
    }
    if (problems.length) evRows.push({ qid, problems });

    const handler = q.doc.assignee?.name;
    if (q.doc.kind === 'incident') {
      pings.incidents++;
      const area = await areaActivity(res, index, { asOf: q.doc.occurredAt });
      const experts = rankExperts(res, { area, asOf: q.doc.occurredAt, responders: RESPONDERS ?? settings.triageResponders })
        .map((e) => ({ ...e, accountId: e.accountId ?? `name:${e.name}` }));
      const plan = planNotification({ mode: 'notify', projects: [], created: true, project: q.doc.container, kind: q.doc.kind, priority: q.doc.priority,
        repeats: res.recurrence.count, experts, alreadyNotified: false, sentToday: {} });
      if (plan.skipped?.startsWith('priority')) pings.quietPriority++;
      else if (plan.skipped === 'no same-cause repeat') pings.quietNoRepeat++;
      if (plan.ping.length) {
        pings.pinged++; pings.people += plan.ping.length;
        const real = !!cluster && earlier.length > 0;
        if (!real) pings.falseAlarms++;
        const hit = !!handler && plan.ping.some((e) => e.name === handler);
        if (real && hit) pings.rightPerson++;
        pingRows.push(`${qid.padEnd(24)} ${String(q.doc.priority).padEnd(8)} ${real ? 'repeat' : 'FALSE ALARM'} ping ${plan.ping.map((e) => e.name).join(', ')} | handled by ${handler ?? '?'}${real && !hit ? ' (miss)' : ''}`);
      }
    }
    if (cluster && q.doc.kind === 'incident' && earlier.length) {
      const owner = rankExperts(res, { asOf: q.doc.occurredAt })[0];
      const fakeCase = { issueKey: q.doc.key, state: 'awaiting-approval' as const, experts: [], responses: [], owner: owner ? { accountId: owner.accountId ?? owner.name, name: owner.name } : undefined, createdAt: '', updatedAt: '' };
      const promiseKeys = pack.openPromises.map((x) => x.key);
      const d = approvalDefaults(fakeCase, { ...templateDraft(pack), source: 'template', at: '' }, { fixProject: settings.triageFixProject, promiseKeys });
      appr.cases++; appr.project[d.project] = (appr.project[d.project] ?? 0) + 1;
      if (d.reuseKey) { appr.reuseOffered++; if (promiseKeys.includes(d.reuseKey)) appr.reuseValid++; }
      for (const k of linkTargets(q.doc.key, res.recurrence.items.map((h) => h.key))) { appr.links++; const dd = docByKey.get(k); if (dd && dd.occurredAt <= q.doc.occurredAt) appr.linksValid++; }
    }
    if (cluster && q.doc.kind === 'incident' && earlier.length && handler) {
      const area = await areaActivity(res, index, { asOf: q.doc.occurredAt });
      const graph = rankExperts(res, { area, asOf: q.doc.occurredAt, responders: RESPONDERS ?? settings.triageResponders }).map((e) => e.name);
      const baseline = interimExperts(pack, Date.parse(q.doc.occurredAt)).map((e) => e.name);
      ex.total++;
      if (graph[0] === handler) ex.top1++;
      if (graph.slice(0, 2).includes(handler)) ex.top2++;
      if (baseline[0] === handler) ex.baseTop1++;
      if (baseline.slice(0, 2).includes(handler)) ex.baseTop2++;
      if (graph[0] !== handler || VERBOSE) exRows.push({ qid, truth: handler, graph, baseline });
      if (VERBOSE || ONLY) {
        const full = rankExperts(res, { area, asOf: q.doc.occurredAt, responders: RESPONDERS ?? settings.triageResponders });
        for (const e of full) console.log(`  EXPERT     ${e.score.toFixed(2)} ${e.name.padEnd(16)} | ${e.reasons.join(' · ')}`);
      }
    }

    // Recall of labelled older items anywhere in the answer; decoys must not be repeats or near the top.
    const shownIds = [...res.recurrence.items, ...res.debt, ...res.postmortems, ...res.background, ...res.related].map((h) => h.id);
    const meta: any = qMeta.get(qid);
    const missed: string[] = []; const decoysShown: string[] = [];
    for (const r of meta?.recall ?? []) { recallTotal++; if (siteIds(r.id).some((x) => shownIds.includes(x))) recallHit++; else missed.push(r.id); }
    const top5 = res.related.slice(0, 5).map((h) => h.id);
    for (const d of meta?.decoys ?? []) {
      decoyTotal++;
      const ids = siteIds(d.id);
      if (ids.some((x) => gotRec.has(x))) { decoyRec++; decoysShown.push(`${d.id}(REPEAT)`); }
      else if (ids.some((x) => top5.includes(x))) { decoyTop++; decoysShown.push(`${d.id}(top5)`); }
    }
    rows.push({ qid, rec: `${qtp}/${expectedRec.size}${gotRec.size - qtp ? ` +${gotRec.size - qtp}fp` : ''}`, recall: meta?.recall ? `${(meta.recall.length - missed.length)}/${meta.recall.length}` : '-', missed, decoysShown,
      fps: [...gotRec].filter((x) => !expectedRec.has(x)).map(label) });
    if (VERBOSE || ONLY) {
      console.log(`\n=== ${qid} ${q.doc.key} "${q.doc.title}" (${q.doc.occurredAt.slice(0, 10)}) candidates=${res.stats.candidates}`);
      console.log(`  repeats: count=${res.recurrence.count} last90=${res.recurrence.last90Days}`);
      for (const [name, list] of [['REPEAT', res.recurrence.items], ['DEBT', res.debt], ['POSTMORTEM', res.postmortems], ['BACKGROUND', res.background], ['RELATED', res.related]] as const) {
        for (const h of list) console.log(`  ${name.padEnd(10)} ${h.score.toFixed(2)} ${label(h.id).padEnd(22)} ${h.key.padEnd(9)} ${JSON.stringify(h.signals)} | ${h.reasons.map((r) => r.text).join(' · ')}`);
      }
      for (const x of signals) console.log(`  STICK      ${x.kind.padEnd(28)} ${x.keys.join(', ')} | ${x.text}`);
      if (missed.length) console.log(`  MISSED: ${missed.join(', ')}`);
    }
  }

  // Promise tickets: the badge depends only on the ticket itself (status, due date), so just render it.
  if (!ONLY) for (const p of truth.promises ?? []) {
    const id = siteIds(p.id)[0];
    const s = all.find((x) => x.doc.id === id);
    if (!s) continue;
    const badge = await computeBadgeData(s, undefined, index);
    const facts = badge ? badgeFacts(badge, statusOf, () => true) : undefined;
    noteBadge(p.id, s.doc.key, facts ? badgeText(facts) : undefined);
  }

  const P = tp / Math.max(tp + fp, 1), Rr = tp / Math.max(tp + fn, 1);
  console.log('\nquery                    repeats      recall   decoys / false repeats / missed');
  for (const r of rows) if (r.missed.length || r.decoysShown.length || r.fps.length || VERBOSE) console.log(`${r.qid.padEnd(24)} ${r.rec.padEnd(12)} ${r.recall.padEnd(8)} ${[...r.decoysShown, ...r.fps.map((x: string) => `fp:${x}`), ...r.missed.map((x: string) => `miss:${x}`)].join(' ')}`);
  const summary = {
    queries: rows.length,
    repeatPrecision: +P.toFixed(3), repeatRecall: +Rr.toFixed(3), repeatTP: tp, repeatFP: fp, repeatFN: fn,
    labelledRecall: +(recallHit / Math.max(recallTotal, 1)).toFixed(3), labelledFound: recallHit, labelledTotal: recallTotal,
    decoysAsRepeats: decoyRec, decoysInTop5Related: decoyTop, decoysTotal: decoyTotal,
    badgeRepeatPrecision: +(bTp / Math.max(bTp + bFp, 1)).toFixed(3), badgeRepeatTP: bTp, badgeRepeatFP: bFp,
    badgePromisePrecision: +(pTp / Math.max(pTp + pFp, 1)).toFixed(3), badgePromiseRecall: +(pTp / Math.max(pTp + pFn, 1)).toFixed(3),
    badgePromiseTP: pTp, badgePromiseFP: pFp, badgePromiseFN: pFn,
    badgesShown: badgeRows.length, longestBadgeLabel: Math.max(0, ...badgeRows.map((b) => b.label.length)),
    ...Object.fromEntries(Object.entries(stick).flatMap(([k, t]) => {
      const name = k[0].toUpperCase() + k.slice(1);
      return [[`stick${name}Precision`, +(t.tp / Math.max(t.tp + t.fp, 1)).toFixed(3)], [`stick${name}Recall`, +(t.tp / Math.max(t.tp + t.fn, 1)).toFixed(3)], [`stick${name}TP`, t.tp], [`stick${name}FP`, t.fp], [`stick${name}FN`, t.fn]];
    })),
  };
  Object.assign(summary, {
    stickFixKindAccuracy: +(kindRight / Math.max(kindTotal, 1)).toFixed(3),
    evidenceOccurrenceExact: +(ev.occRight / Math.max(ev.occTotal, 1)).toFixed(3), evidenceOccurrenceRight: ev.occRight, evidenceOccurrenceTotal: ev.occTotal,
    evidencePromisePrecision: +(ev.pTp / Math.max(ev.pTp + ev.pFp, 1)).toFixed(3), evidencePromiseRecall: +(ev.pTp / Math.max(ev.pTp + ev.pFn, 1)).toFixed(3),
    evidencePromiseTP: ev.pTp, evidencePromiseFP: ev.pFp, evidencePromiseFN: ev.pFn, evidenceNearbyPromises: ev.nearby, evidenceNearbyRescued: ev.nearbyRescued,
    evidenceDecisionRecall: +(ev.dHit / Math.max(ev.dTotal, 1)).toFixed(3), evidenceDecisionFound: ev.dHit, evidenceDecisionTotal: ev.dTotal,
    pingIncidents: pings.incidents, pingWouldPing: pings.pinged, pingPeople: pings.people, pingQuietByPriority: pings.quietPriority, pingQuietNoRepeat: pings.quietNoRepeat,
    pingFalseAlarms: pings.falseAlarms, pingRightPerson: +(pings.rightPerson / Math.max(pings.pinged - pings.falseAlarms, 1)).toFixed(3),
    approvalCases: appr.cases, approvalProjects: appr.project, approvalReuseOffered: appr.reuseOffered, approvalReuseValid: appr.reuseValid,
    approvalLinksValid: +(appr.linksValid / Math.max(appr.links, 1)).toFixed(3),
    approvalPermissionRules: [
      mayApprove({ createIssues: true, manageSprints: true }, 7, false).ok, !mayApprove({ createIssues: true, manageSprints: false }, 7, false).ok,
      mayApprove({ createIssues: true, manageSprints: false }, undefined, false).ok, !mayApprove({ createIssues: false, manageSprints: false }, undefined, false).ok,
      mayApprove({ createIssues: false, manageSprints: true }, 7, true).ok,
    ].every(Boolean),
    expertsTotal: ex.total, expertsTop1: +(ex.top1 / Math.max(ex.total, 1)).toFixed(3), expertsTop2: +(ex.top2 / Math.max(ex.total, 1)).toFixed(3),
    expertsBaselineTop1: +(ex.baseTop1 / Math.max(ex.total, 1)).toFixed(3), expertsBaselineTop2: +(ex.baseTop2 / Math.max(ex.total, 1)).toFixed(3),
    evidenceCitationsValid: +(1 - ev.citedBad / Math.max(ev.cited, 1)).toFixed(3), evidenceCitations: ev.cited, evidenceCitationsBad: ev.citedBad,
  });
  if (evRows.length) {
    console.log('\nevidence pack: problems');
    for (const r of evRows) console.log(`${r.qid.padEnd(24)} ${r.problems.join(' · ')}`);
  }
  if (pingRows.length && (VERBOSE || !ONLY)) {
    console.log('\nexpert pings (as if each incident were just created, triageNotify = "notify"):');
    for (const r of pingRows) console.log(`  ${r}`);
  }
  if (exRows.length) {
    console.log('\nexperts: who handled it vs. ranked (people graph | interim baseline)');
    for (const r of exRows) console.log(`${r.qid.padEnd(24)} ${r.truth.padEnd(16)} ${r.graph.join(', ').padEnd(48)} | ${r.baseline.join(', ')}`);
  }
  if (kindWrong.length) console.log(`\nfix kind called wrong (call≠label): ${[...new Set(kindWrong)].join(', ')}`);
  if (stickRows.length) {
    console.log("\nfix didn't stick: misses and extras");
    for (const r of stickRows) console.log(`${r.qid.padEnd(24)} ${r.family.padEnd(9)} ${[...r.missed.map((x) => `miss:${x}`), ...r.extra.map((x) => `extra:${x}`)].join(' ')}`);
  }
  console.log('\nbadges (label as shown, then cut at 25 characters):');
  for (const b of badgeRows) console.log(`  ${b.key.padEnd(9)} ${b.tone.padEnd(8)} ${b.label.padEnd(30)} | ${b.label.length > 25 ? b.label.slice(0, 24) + '…' : b.label}`);
  console.log('\n' + JSON.stringify(summary, null, 2));
  if (!ONLY) fs.writeFileSync(path.join(ROOT, 'eval', 'results.json'), JSON.stringify({ ranAt: new Date().toISOString(), summary, rows, stickRows, evRows }, null, 2) + '\n');
}

main().catch((e) => { console.error(e); process.exit(1); });
