// Thin wrappers over the Jira and Confluence REST APIs.
// Background work runs as the app; anything a user triggers that writes runs as that user (asUser).

import api, { route } from '@forge/api';
import { JIRA_FIELDS } from '../core/doc';

type Who = 'app' | 'user';
const client = (who: Who) => (who === 'user' ? api.asUser() : api.asApp());

async function json(res: { ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<any> }, what: string): Promise<any> {
  if (!res.ok) throw new Error(`${what} failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? {} : res.json();
}

const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

export const jira = {
  async fields(): Promise<any[]> {
    return json(await api.asApp().requestJira(route`/rest/api/3/field`, { headers: { Accept: 'application/json' } }), 'list fields');
  },

  async baseUrl(): Promise<string> {
    const r = await json(await api.asApp().requestJira(route`/rest/api/3/serverInfo`, { headers: { Accept: 'application/json' } }), 'server info');
    return String(r.baseUrl).replace(/\/$/, '');
  },

  async activeUserNames(): Promise<string[]> {
    const names: string[] = [];
    for (let start = 0; start < 2000; start += 100) {
      const page = await json(await api.asApp().requestJira(route`/rest/api/3/users/search?startAt=${start}&maxResults=100`, { headers: { Accept: 'application/json' } }), 'list users');
      names.push(...page.filter((u: any) => u.accountType === 'atlassian' && u.active).map((u: any) => u.displayName));
      if (page.length < 100) break;
    }
    return names;
  },

  async issue(key: string, extraFields: string[], who: Who = 'app'): Promise<any> {
    const fields = [...JIRA_FIELDS, ...extraFields].join(',');
    return json(await client(who).requestJira(route`/rest/api/3/issue/${key}?fields=${fields}`, { headers: { Accept: 'application/json' } }), `read ${key}`);
  },

  async search(jql: string, extraFields: string[], nextPageToken?: string): Promise<{ issues: any[]; nextPageToken?: string }> {
    const body = { jql, fields: [...JIRA_FIELDS, ...extraFields], maxResults: 50, ...(nextPageToken ? { nextPageToken } : {}) };
    return json(await api.asApp().requestJira(route`/rest/api/3/search/jql`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }), 'search issues');
  },

  /** Which of these issue keys the current user can see (one JQL search, as the user). */
  async visibleKeys(keys: string[]): Promise<Set<string>> {
    if (!keys.length) return new Set();
    const body = { jql: `key in (${keys.map((k) => `"${k.replace(/"/g, '')}"`).join(',')})`, fields: ['summary'], maxResults: 100 };
    const r = await json(await api.asUser().requestJira(route`/rest/api/3/search/jql`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }), 'check visibility');
    return new Set((r.issues ?? []).map((i: any) => i.key));
  },

  /** visibleKeys for any number of keys (100 per search). */
  async visibleKeysAll(keys: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    const uniq = [...new Set(keys)];
    for (let i = 0; i < uniq.length; i += 100) for (const k of await this.visibleKeys(uniq.slice(i, i + 100))) out.add(k);
    return out;
  },

  /** Whether this account may browse the issue (as the app, Jira's own permission check). False if unsure. */
  async userCanView(accountId: string, issueKey: string): Promise<boolean> {
    const res = await api.asApp().requestJira(route`/rest/api/3/user/viewissue/search?issueKey=${issueKey}&accountId=${accountId}&maxResults=1`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return false;
    const users = await res.json();
    return Array.isArray(users) && users.some((u: any) => u.accountId === accountId);
  },

  /** Display name for an account id (as the app); undefined if the user cannot be read. */
  async userName(accountId: string): Promise<string | undefined> {
    const res = await api.asApp().requestJira(route`/rest/api/3/user?accountId=${accountId}`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return undefined;
    return (await res.json())?.displayName;
  },

  async link(fromKey: string, toKey: string, who: Who = 'user'): Promise<void> {
    await json(await client(who).requestJira(route`/rest/api/3/issueLink`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ type: { name: 'Relates' }, outwardIssue: { key: fromKey }, inwardIssue: { key: toKey } }),
    }), `link ${fromKey} to ${toKey}`);
  },

  /** Typed link: `outwardKey` <outward verb> `inwardKey`, e.g. Problem/Incident: the Problem "causes" the incident. */
  async linkTyped(typeName: string, outwardKey: string, inwardKey: string, who: Who = 'user'): Promise<void> {
    const res = await client(who).requestJira(route`/rest/api/3/issueLink`, {
      method: 'POST', headers: JSON_HEADERS,
      body: JSON.stringify({ type: { name: typeName }, outwardIssue: { key: outwardKey }, inwardIssue: { key: inwardKey } }),
    });
    if (!res.ok) throw new Error(`link ${outwardKey} ${typeName} ${inwardKey} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  },

  /** The site's link type whose name matches (e.g. /problem/i -> "Problem/Incident"). */
  async linkTypeName(match: RegExp): Promise<string | undefined> {
    const r = await json(await api.asApp().requestJira(route`/rest/api/3/issueLinkType`, { headers: { Accept: 'application/json' } }), 'link types');
    return (r.issueLinkTypes ?? []).find((t: any) => match.test(t.name))?.name;
  },

  /** A project's id, type and (non-subtask) issue types, for UI modification contexts. */
  async projectTypes(projectKey: string): Promise<{ id: string; type: string; issueTypes: { id: string; name: string }[] }> {
    const p = await json(await api.asApp().requestJira(route`/rest/api/3/project/${projectKey}`, { headers: { Accept: 'application/json' } }), `project ${projectKey}`);
    return { id: String(p.id), type: String(p.projectTypeKey ?? ''), issueTypes: (p.issueTypes ?? []).filter((t: any) => !t.subtask).map((t: any) => ({ id: String(t.id), name: String(t.name) })) };
  },

  /** UI modifications (apps) REST API: only the app itself calls it. */
  async createUiModification(body: unknown): Promise<string> {
    const r = await json(await api.asApp().requestJira(route`/rest/api/3/uiModifications`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) }), 'create UI modification');
    return String(r.id);
  },
  async updateUiModification(id: string, body: unknown): Promise<boolean> {
    const res = await api.asApp().requestJira(route`/rest/api/3/uiModifications/${id}`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) });
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`update UI modification: ${res.status} ${await res.text()}`);
    return true;
  },
  async deleteUiModification(id: string): Promise<void> {
    const res = await api.asApp().requestJira(route`/rest/api/3/uiModifications/${id}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`delete UI modification: ${res.status} ${await res.text()}`);
  },

  /** Issue type id by name in a project (e.g. "Problem" in OPS), or undefined when the project has none. */
  async issueTypeId(projectKey: string, match: RegExp): Promise<string | undefined> {
    const p = await json(await api.asApp().requestJira(route`/rest/api/3/project/${projectKey}`, { headers: { Accept: 'application/json' } }), `project ${projectKey}`);
    return (p.issueTypes ?? []).find((t: any) => match.test(t.name))?.id;
  },

  async editLabels(key: string, add: string[], remove: string[], who: Who = 'user'): Promise<void> {
    const labels = [...add.map((l) => ({ add: l })), ...remove.map((l) => ({ remove: l }))];
    const res = await client(who).requestJira(route`/rest/api/3/issue/${key}`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ update: { labels } }) });
    if (!res.ok) throw new Error(`labels on ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  },

  /** Scrum boards of a project with their active and future sprints (Jira Software). Empty when there are none. */
  async scrumSprints(projectKey: string, who: Who = 'user'): Promise<{ boardId: number; board: string; sprints: { id: number; name: string; state: string }[] }[]> {
    const res = await client(who).requestJira(route`/rest/agile/1.0/board?projectKeyOrId=${projectKey}&type=scrum&maxResults=20`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return []; // no Jira Software, no access, or no boards: the backlog still works
    const boards = (await res.json()).values ?? [];
    const out = [];
    for (const b of boards) {
      const s = await client(who).requestJira(route`/rest/agile/1.0/board/${b.id}/sprint?state=active,future&maxResults=20`, { headers: { Accept: 'application/json' } });
      const sprints = s.ok ? ((await s.json()).values ?? []).map((x: any) => ({ id: x.id, name: x.name, state: x.state })) : [];
      out.push({ boardId: b.id, board: b.name, sprints });
    }
    return out;
  },

  /** Move issues into a sprint (Jira Software). */
  async moveToSprint(sprintId: number, keys: string[], who: Who = 'user'): Promise<void> {
    const res = await client(who).requestJira(route`/rest/agile/1.0/sprint/${sprintId}/issue`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ issues: keys }) });
    if (!res.ok) throw new Error(`move ${keys.join(', ')} to sprint ${sprintId} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  },

  /** The current user's permissions in a project, for the given permission keys. */
  async myPermissions(projectKey: string, keys: string[]): Promise<Record<string, boolean>> {
    const r = await json(await api.asUser().requestJira(route`/rest/api/3/mypermissions?projectKey=${projectKey}&permissions=${keys.join(',')}`, { headers: { Accept: 'application/json' } }), 'my permissions');
    return Object.fromEntries(keys.map((k) => [k, !!r.permissions?.[k]?.havePermission]));
  },

  /** Whether the current user is a Jira administrator (global permission). */
  async isJiraAdmin(): Promise<boolean> {
    const r = await json(await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`, { headers: { Accept: 'application/json' } }), 'my permissions');
    return !!r.permissions?.ADMINISTER?.havePermission;
  },

  async assign(key: string, accountId: string | null, who: Who = 'user'): Promise<void> {
    const res = await client(who).requestJira(route`/rest/api/3/issue/${key}/assignee`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ accountId }) });
    if (!res.ok) throw new Error(`assign ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  },

  /** Replace the issue's description (ADF), as the user by default: Jira refuses it when they cannot edit the issue. */
  async setDescription(key: string, adf: unknown, who: Who = 'user'): Promise<void> {
    const res = await client(who).requestJira(route`/rest/api/3/issue/${key}`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ fields: { description: adf } }) });
    if (!res.ok) throw new Error(`update the description of ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  },

  /**
   * An app account (not a person) the current user can assign this issue to, by display name, e.g. "Jira Coding Agent".
   * Read as the user, so it is only found when the agent is set up for this project and the user may see it.
   */
  async assignableApp(issueKey: string, name: string): Promise<{ accountId: string; name: string } | undefined> {
    const res = await api.asUser().requestJira(route`/rest/api/3/user/assignable/search?issueKey=${issueKey}&query=${name}&maxResults=20`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return undefined;
    const u = (await res.json()).find((x: any) => x.accountType === 'app' && x.active !== false && String(x.displayName).toLowerCase() === name.toLowerCase());
    return u ? { accountId: u.accountId, name: u.displayName } : undefined;
  },

  /** Account id of the project lead (as the app). */
  async projectLead(projectKey: string): Promise<{ accountId: string; name: string } | undefined> {
    const res = await api.asApp().requestJira(route`/rest/api/3/project/${projectKey}`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return undefined;
    const lead = (await res.json()).lead;
    return lead?.accountId ? { accountId: lead.accountId, name: lead.displayName } : undefined;
  },

  /** First active user whose name matches (as the app), for settings that name a person. */
  async findUser(query: string): Promise<{ accountId: string; name: string } | undefined> {
    const res = await api.asApp().requestJira(route`/rest/api/3/user/search?query=${query}&maxResults=5`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return undefined;
    const users = (await res.json()).filter((u: any) => u.accountType === 'atlassian' && u.active);
    const exact = users.find((u: any) => u.accountId === query || u.displayName?.toLowerCase() === query.toLowerCase()) ?? users[0];
    return exact ? { accountId: exact.accountId, name: exact.displayName } : undefined;
  },

  async createIssue(fields: Record<string, unknown>, who: Who = 'user'): Promise<{ key: string; id: string }> {
    return json(await client(who).requestJira(route`/rest/api/3/issue`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ fields }) }), 'create issue');
  },

  /** Issue entity property, written as the app. Holds no data beyond a version: the glance's display condition only checks it exists. */
  async setProperty(key: string, property: string, value: unknown): Promise<void> {
    // Jira answers 200/201 with an empty body here, so the response is checked, not parsed.
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}/properties/${property}`, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(value) });
    if (!res.ok) throw new Error(`set ${property} on ${key} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  },

  async deleteProperty(key: string, property: string): Promise<void> {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}/properties/${property}`, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error(`delete ${property} on ${key} failed: ${res.status}`);
  },

  async comment(key: string, adfBody: unknown, who: Who = 'user'): Promise<{ id: string }> {
    return json(await client(who).requestJira(route`/rest/api/3/issue/${key}/comment`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ body: adfBody }) }), `comment on ${key}`);
  },
};

// Confluence v1 content listing is gone for apps (410), so pages are read with the v2 API and adapted to the
// v1-like shape that mapConfluencePage (shared with the eval) understands.
async function v2ToV1(page: any, spaceKey: string): Promise<any> {
  const labels = await json(await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${page.id}/labels?limit=100`, { headers: { Accept: 'application/json' } }), `labels of ${page.id}`).catch(() => ({ results: [] }));
  return {
    id: page.id, title: page.title,
    body: { storage: { value: page.body?.storage?.value ?? '' } },
    metadata: { labels: { results: (labels.results ?? []).map((l: any) => ({ name: l.name })) } },
    history: { createdDate: page.createdAt },
    version: { when: page.version?.createdAt },
    space: { key: spaceKey },
    _links: { webui: page._links?.webui },
  };
}

const spaceCache = new Map<string, { id: string; key: string }>();
async function spaceByKey(key: string): Promise<{ id: string; key: string }> {
  const hit = spaceCache.get(key);
  if (hit) return hit;
  const r = await json(await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?keys=${key}`, { headers: { Accept: 'application/json' } }), `find space ${key}`);
  const sp = r.results?.[0];
  if (!sp) throw new Error(`Confluence space ${key} not found`);
  const v = { id: String(sp.id), key: sp.key };
  spaceCache.set(key, v);
  return v;
}
async function spaceKeyById(id: string): Promise<string> {
  for (const v of spaceCache.values()) if (v.id === id) return v.key;
  const sp = await json(await api.asApp().requestConfluence(route`/wiki/api/v2/spaces/${id}`, { headers: { Accept: 'application/json' } }), `read space ${id}`);
  spaceCache.set(sp.key, { id: String(sp.id), key: sp.key });
  return sp.key;
}

export const confluence = {
  async page(id: string): Promise<any> {
    const p = await json(await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${id}?body-format=storage`, { headers: { Accept: 'application/json' } }), `read page ${id}`);
    return v2ToV1(p, await spaceKeyById(String(p.spaceId)));
  },

  /** True if the current user can read the page. */
  async canView(id: string): Promise<boolean> {
    const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${id}`, { headers: { Accept: 'application/json' } });
    return res.ok;
  },

  /** Which of these page ids the current user can read (5 checks at a time; unknown counts as hidden). */
  async visiblePages(ids: string[]): Promise<Set<string>> {
    const uniq = [...new Set(ids.filter((id) => /^\d+$/.test(id)))];
    const out = new Set<string>();
    for (let i = 0; i < uniq.length; i += 5) {
      const batch = uniq.slice(i, i + 5);
      const ok = await Promise.all(batch.map((id) => this.canView(id).catch(() => false)));
      batch.forEach((id, j) => { if (ok[j]) out.add(id); });
    }
    return out;
  },

  /** One page of pages in a space (cursor-based). */
  async pages(spaceKey: string, cursor?: string): Promise<{ results: any[]; next?: string }> {
    const sp = await spaceByKey(spaceKey);
    const r = cursor
      ? await json(await api.asApp().requestConfluence(route`/wiki/api/v2/spaces/${sp.id}/pages?body-format=storage&limit=25&status=current&cursor=${cursor}`, { headers: { Accept: 'application/json' } }), `list pages in ${spaceKey}`)
      : await json(await api.asApp().requestConfluence(route`/wiki/api/v2/spaces/${sp.id}/pages?body-format=storage&limit=25&status=current`, { headers: { Accept: 'application/json' } }), `list pages in ${spaceKey}`);
    const next = r._links?.next ? new URL(r._links.next, 'https://x').searchParams.get('cursor') ?? undefined : undefined;
    return { results: await Promise.all((r.results ?? []).map((p: any) => v2ToV1(p, spaceKey))), next };
  },

  /** Ids of pages changed in the last N days in the given spaces (v1 search is still supported). */
  /**
   * One page of pages modified in the last N days. Pages by cursor: this search ignores `start` and returns the
   * first page again for any offset, so paging by offset never ends. `next` is the cursor for the following page.
   */
  async recentlyModifiedIds(spaceKeys: string[], sinceDays: number, cursor?: string): Promise<{ ids: string[]; next?: string; total: number }> {
    const cql = `type=page AND space IN (${spaceKeys.map((k) => `"${k.replace(/"/g, '')}"`).join(',')}) AND lastmodified >= now("-${sinceDays | 0}d")`;
    const r = await json(await api.asApp().requestConfluence(cursor
      ? route`/wiki/rest/api/search?cql=${cql}&limit=25&cursor=${cursor}`
      : route`/wiki/rest/api/search?cql=${cql}&limit=25`, { headers: { Accept: 'application/json' } }), 'search recent pages');
    const ids = (r.results ?? []).map((x: any) => String(x.content?.id ?? '')).filter(Boolean);
    const next = r._links?.next ? new URL(r._links.next, 'https://x').searchParams.get('cursor') ?? undefined : undefined;
    return { ids, next, total: Number(r.totalSize ?? r.size ?? ids.length) };
  },
};
