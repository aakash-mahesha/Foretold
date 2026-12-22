// Teamwork Graph (Atlassian's connected graph of work, people and code; Forge Preview API), read as the viewer.
//
// For each open promise: the pull requests linked to it (Bitbucket, GitHub, ... through Jira's development
// integrations) and its owner's team. Every Teamwork Graph result is permission-filtered for the user by Atlassian,
// and the promise keys themselves are checked with a Jira search as the user first. If the graph is unavailable, a
// scope was not granted, or nothing is linked, the answer is simply "no code linked" or nothing: never an error.

import api, { route } from '@forge/api';
import { fixTrail } from '../core/graph';
import type { FixTrail, LinkedPr, PrStatus, Team } from '../core/graph';

const MAX = 6;

const PRS_AND_TEAMS = `query dejavu_fixTrail($wi: ID!, $u: ID!, $withTeam: Boolean!) {
  prs: jiraWorkItemLinkedExternalPullRequests(id: $wi, first: 10) {
    edges { node { ... on ExternalPullRequest { title status url displayId lastUpdatedAt } } }
  }
  teams: atlassianUserInTeams(userId: $u, first: 1) @include(if: $withTeam) {
    edges { node { ... on AtlassianTeam { id displayName profileUrl } } }
  }
}`;

const MEMBERS = `query dejavu_teamMembers($t: ID!) {
  members: atlassianTeamMembers(teamAri: $t, first: 8) { edges { node { ... on AtlassianUser { name } } } }
}`;

async function graph(query: string, variables: Record<string, unknown>): Promise<any> {
  const res = await (api.asUser() as any).requestTeamworkGraph(query, variables);
  const json: any = await res.json().catch(() => ({}));
  if (json?.errors?.length) console.warn(`deja-vu: teamwork graph: ${json.errors.map((e: any) => e?.message).join('; ').slice(0, 300)}`);
  return json?.data ?? {};
}

const nodes = (conn: any): any[] => (conn?.edges ?? []).map((e: any) => e?.node).filter(Boolean);

/** Issue ids and owners of the keys the user can open (as the user). */
async function issuesOf(keys: string[]): Promise<{ key: string; id: string; owner?: string }[]> {
  const body = { jql: `key in (${keys.map((k) => `"${k.replace(/"/g, '')}"`).join(',')})`, fields: ['assignee'], maxResults: MAX };
  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) return [];
  const r: any = await res.json();
  return (r.issues ?? []).map((i: any) => ({ key: String(i.key), id: String(i.id), owner: i.fields?.assignee?.accountId }));
}

/** The fix trail of each promise the user can open (at most 6), in the order given. */
export async function fixTrails(keys: string[], cloudId: string): Promise<FixTrail[]> {
  const want = [...new Set(keys.filter((k) => /^[A-Z][A-Z0-9_]+-\d+$/.test(k)))].slice(0, MAX);
  if (!want.length || !cloudId) return [];
  const issues = await issuesOf(want);
  const teams = new Map<string, Promise<Team | undefined>>(); // one team lookup per owner
  const teamOf = (owner: string, raw: any): Promise<Team | undefined> => {
    if (!teams.has(owner)) teams.set(owner, (async () => {
      const t = nodes(raw)[0];
      if (!t?.id) return undefined;
      const m = await graph(MEMBERS, { t: t.id }).catch(() => ({}));
      return { id: String(t.id), name: String(t.displayName ?? 'team'), url: t.profileUrl ?? undefined, members: nodes(m.members).map((u) => String(u.name ?? '')).filter(Boolean) };
    })());
    return teams.get(owner)!;
  };
  const now = Date.now();
  const out = await Promise.all(issues.map(async (i) => {
    try {
      const d = await graph(PRS_AND_TEAMS, { wi: `ari:cloud:jira:${cloudId}:issue/${i.id}`, u: `ari:cloud:identity::user/${i.owner ?? 'none'}`, withTeam: !!i.owner });
      // No answer at all (scope not granted, graph unavailable): say nothing rather than "nobody started the fix".
      if (!d || d.prs == null) return undefined;
      const prs: LinkedPr[] = nodes(d.prs).map((p) => ({ title: String(p.title ?? ''), status: (String(p.status ?? 'UNKNOWN').toUpperCase() as PrStatus), url: p.url ?? undefined, id: p.displayId ? String(p.displayId) : undefined, lastUpdatedAt: p.lastUpdatedAt ?? undefined }));
      const team = i.owner ? await teamOf(i.owner, d.teams).catch(() => undefined) : undefined;
      return fixTrail(i.key, prs, now, team);
    } catch (e) {
      console.warn(`deja-vu: fix trail for ${i.key} unavailable`, e);
      return undefined;
    }
  }));
  const byKey = new Map(out.filter((t): t is FixTrail => !!t).map((t) => [t.key, t]));
  const trails = want.map((k) => byKey.get(k)).filter((t): t is FixTrail => !!t);
  console.info(`deja-vu: fix trails ${trails.map((t) => `${t.key}=${t.state}(${t.prs.length} PR${t.team ? `, team ${t.team.name}` : ''})`).join(' ') || 'none'}`);
  return trails;
}
