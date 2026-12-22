// Push the Fernway code history (seed/bitbucket.json) to the Bitbucket repo: one base commit on main, then one pull
// request per open or done promise, each ending merged, declined, open or draft. Jira links each PR to its work item
// through the key in the branch name and title (the workspace must be connected to the Jira site).
//
// Usage:
//   node scripts/seed-bitbucket.mts              dry run: print the plan, write nothing (the default)
//   node scripts/seed-bitbucket.mts --write      create the commits and pull requests (re-runs skip what exists)
//   node scripts/seed-bitbucket.mts --check      read-only: what Jira shows on each key's Development panel
//
// Env (.env): BB_WORKSPACE, BB_REPO (default from seed/bitbucket.json), BB_TOKEN (Atlassian API token with Bitbucket
// scopes), ATL_EMAIL (its account). --check also needs ATL_SITE and ATL_TOKEN.
// State (key -> PR id) is kept in seed/.bitbucket-state.json so the script is idempotent.
//
// Limits: Bitbucket stamps every PR with the time it is created, so "last updated" is the seeding day; an open PR only
// counts as stalled in the panel 14 days later. All PRs are created by the token's owner; commit authors are the seed
// people (shown as unlinked names).

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SEED = path.join(ROOT, 'seed');
const STATE_FILE = path.join(SEED, '.bitbucket-state.json');
const args = new Set(process.argv.slice(2));
const WRITE = args.has('--write');
const CHECK = args.has('--check');

type Outcome = 'merged' | 'declined' | 'open' | 'draft';
interface PrSpec { key: string; branch: string; title: string; description: string; author: string; files: Record<string, string>; outcome: Outcome; comment?: string }
interface Plan { repo: string; base: { message: string; author: string; files: Record<string, string> }; pullRequests: PrSpec[] }
type State = { prs: Record<string, { id: number; url: string; outcome: Outcome }> };

// .env is read here (no dependency); values already in the environment win.
for (const line of fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n') : []) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
}

const plan: Plan = JSON.parse(fs.readFileSync(path.join(SEED, 'bitbucket.json'), 'utf8'));
const WS = process.env.BB_WORKSPACE ?? '';
const REPO = process.env.BB_REPO || plan.repo;
const API = `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(WS)}/${encodeURIComponent(REPO)}`;

function validate(p: Plan): string[] {
  const errs: string[] = [];
  const keys = new Set<string>();
  for (const pr of p.pullRequests) {
    if (!/^[A-Z][A-Z0-9]+-\d+$/.test(pr.key)) errs.push(`${pr.key}: bad key`);
    if (keys.has(pr.key)) errs.push(`${pr.key}: listed twice`);
    keys.add(pr.key);
    if (!pr.branch.startsWith(`${pr.key}-`)) errs.push(`${pr.key}: branch must start with the key (Jira links by it)`);
    if (!pr.title.startsWith(`${pr.key} `)) errs.push(`${pr.key}: title must start with the key`);
    if (!['merged', 'declined', 'open', 'draft'].includes(pr.outcome)) errs.push(`${pr.key}: bad outcome ${pr.outcome}`);
    if (!Object.keys(pr.files).length) errs.push(`${pr.key}: no files`);
  }
  return errs;
}

const auth = (user: string, token: string) => `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;

async function bb(method: string, url: string, body?: unknown, okStatus: number[] = []): Promise<any> {
  const res = await fetch(url.startsWith('http') ? url : `${API}${url}`, {
    method,
    headers: {
      Authorization: auth(process.env.ATL_EMAIL ?? '', process.env.BB_TOKEN ?? ''),
      Accept: 'application/json',
      ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok && !okStatus.includes(res.status)) throw new Error(`${method} ${url}: ${res.status} ${(await res.text()).slice(0, 400)}`);
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

/** Tip commit of a branch, or undefined if the branch does not exist (an empty repo has no main yet). */
async function tip(branch: string): Promise<string | undefined> {
  const r = await bb('GET', `/refs/branches/${encodeURIComponent(branch)}`, undefined, [404]);
  return r.status === 404 ? undefined : r.json.target.hash;
}

/** One commit on a branch through the /src endpoint (creates the branch from `parent` when it does not exist). */
async function commit(branch: string, message: string, author: string, files: Record<string, string>, parent?: string) {
  const form = new FormData();
  form.append('branch', branch);
  form.append('message', message);
  form.append('author', author);
  if (parent) form.append('parents', parent);
  for (const [p, content] of Object.entries(files)) form.append(p, new Blob([content], { type: 'text/plain' }), p);
  await bb('POST', '/src', form);
}

async function openPr(pr: PrSpec): Promise<{ id: number; url: string }> {
  // Re-run safety: a PR for this branch may exist from an earlier run that stopped before saving state.
  const q = encodeURIComponent(`source.branch.name = "${pr.branch}"`);
  const existing = (await bb('GET', `/pullrequests?q=${q}&state=OPEN&state=MERGED&state=DECLINED`)).json?.values?.[0];
  if (existing) return { id: existing.id, url: existing.links.html.href };
  const body: any = { title: pr.title, description: pr.description, source: { branch: { name: pr.branch } }, destination: { branch: { name: 'main' } }, close_source_branch: pr.outcome === 'merged' };
  if (pr.outcome === 'draft') body.draft = true;
  const r = (await bb('POST', '/pullrequests', body)).json;
  return { id: r.id, url: r.links.html.href };
}

async function seed() {
  const state: State = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { prs: {} };
  const save = () => fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);

  const repo = await bb('GET', '', undefined, [404]);
  if (repo.status === 404) throw new Error(`repo ${WS}/${REPO} not found (or the token cannot see it)`);

  if (!(await tip('main'))) {
    console.log('base: committing to main');
    await commit('main', plan.base.message, plan.base.author, plan.base.files);
  } else console.log('base: main exists, skipped');

  for (const pr of plan.pullRequests) {
    if (state.prs[pr.key]) { console.log(`${pr.key}: PR #${state.prs[pr.key].id} exists, skipped`); continue; }
    const main = await tip('main');
    if (!(await tip(pr.branch))) await commit(pr.branch, pr.title, pr.author, pr.files, main);
    const { id, url } = await openPr(pr);
    if (pr.outcome === 'merged') await bb('POST', `/pullrequests/${id}/merge`, { type: 'pullrequest_merge_parameters', merge_strategy: 'merge_commit', close_source_branch: true, message: `Merged in ${pr.branch} (pull request #${id})\n\n${pr.title}` }, [409]);
    if (pr.outcome === 'declined') {
      if (pr.comment) await bb('POST', `/pullrequests/${id}/comments`, { content: { raw: pr.comment } });
      await bb('POST', `/pullrequests/${id}/decline`, undefined, [409]);
    }
    state.prs[pr.key] = { id, url, outcome: pr.outcome };
    save();
    console.log(`${pr.key}: PR #${id} ${pr.outcome}  ${url}`);
  }
}

/** Read-only: the pull requests Jira's Development panel shows for each key (Jira's dev-status API). */
async function check() {
  const site = (process.env.ATL_SITE ?? '').replace(/\/$/, '');
  const jiraAuth = auth(process.env.ATL_EMAIL ?? '', process.env.ATL_TOKEN ?? '');
  for (const pr of plan.pullRequests) {
    const issue = await fetch(`${site}/rest/api/3/issue/${pr.key}?fields=status,assignee`, { headers: { Authorization: jiraAuth, Accept: 'application/json' } });
    if (!issue.ok) { console.log(`${pr.key}: cannot read the issue (${issue.status})`); continue; }
    const i: any = await issue.json();
    const dev = await fetch(`${site}/rest/dev-status/latest/issue/detail?issueId=${i.id}&applicationType=bitbucket&dataType=pullrequest`, { headers: { Authorization: jiraAuth, Accept: 'application/json' } });
    const d: any = dev.ok ? await dev.json() : {};
    const prs = (d.detail ?? []).flatMap((x: any) => x.pullRequests ?? []).map((p: any) => `${p.id} ${p.status}`);
    console.log(`${pr.key} (${i.fields.status?.name}, ${i.fields.assignee?.displayName ?? 'unassigned'}): expected ${pr.outcome}; Jira shows ${prs.length ? prs.join(', ') : 'no pull request'}`);
  }
}

const errs = validate(plan);
if (errs.length) { console.error(errs.join('\n')); process.exit(1); }

if (CHECK) await check();
else if (!WRITE) {
  console.log(`Dry run (nothing written). Target: ${WS || '<BB_WORKSPACE not set>'}/${REPO}`);
  console.log(`base commit on main: ${Object.keys(plan.base.files).length} files`);
  for (const pr of plan.pullRequests) console.log(`${pr.key}: branch ${pr.branch} -> PR "${pr.title}" -> ${pr.outcome} (${Object.keys(pr.files).length} files)`);
  const missing = ['BB_WORKSPACE', 'BB_TOKEN', 'ATL_EMAIL'].filter((k) => !process.env[k]);
  console.log(missing.length ? `Missing in .env: ${missing.join(', ')}` : 'Env OK. Run with --write to create them.');
} else {
  if (!WS || !process.env.BB_TOKEN || !process.env.ATL_EMAIL) { console.error('Set BB_WORKSPACE, BB_TOKEN and ATL_EMAIL in .env'); process.exit(1); }
  await seed();
}
