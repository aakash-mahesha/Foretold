// Admin page: what is indexed, re-index buttons, settings (projects, spaces, date field, service aliases), audit log.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, Heading, Inline, Link, SectionMessage, Spinner, Stack, Text, TextArea } from '@forge/react';
import { call } from './call';

interface AdminData {
  /** Which install this page belongs to: Jira and Confluence keep separate copies of everything below. */
  product?: 'jira' | 'confluence';
  settings: unknown;
  status: { state: string; mode?: string; startedAt?: string; finishedAt?: string; issues: number; pages: number; errors: number; lastError?: string; heartbeatAt?: string };
  kinds: Record<string, number>;
  audit: { at: string; account_id: string; action: string; target: string }[];
  badgeEnabled: boolean;
  ageing?: AgeingRun;
  duplicateWarning?: { id: string; projects: string[]; contexts: number; at: string } | null;
  cost?: { pause: Pause; today: Usage; month?: Usage; days: Usage[] };
  llm?: { enabled: boolean; cap: number; usage?: { month: string; calls: number; inputTokens: number; outputTokens: number; credits: number; refused: number } };
}

interface Usage { day: string; sqlReads: number; sqlWrites: number; events: number; jobs: number; viewAnalyses: number; skipped: number }
interface Pause { paused: boolean; reason?: 'admin' | 'budget'; since?: string; until?: string; writesToday: number; budget: number }

const n = (x: number) => x.toLocaleString('en-US');
const usageLine = (u: Usage) => `SQL ${n(u.sqlReads)} reads, ${n(u.sqlWrites)} writes · ${n(u.events)} issue/page events · ${n(u.jobs)} queue and scheduled jobs · ${n(u.viewAnalyses)} analyses started by a view${u.skipped ? ` · ${n(u.skipped)} skipped while paused` : ''}`;

interface AgeingRun {
  at: string; mode: 'off' | 'suggest' | 'notify'; minDays: number;
  aged: { key: string; title: string; url: string; owner: string; ageDays: number; repeats: string[] }[];
  alerted: string[]; skipped: { key: string; why: string }[];
}

const App = () => {
  const [data, setData] = useState<AdminData | null>(null);
  const [json, setJson] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmPause, setConfirmPause] = useState(false);

  const load = () => call<AdminData>('adminStatus').then((d) => { setData(d); setJson((j) => j || JSON.stringify(d.settings, null, 2)); });
  useEffect(() => { load(); }, []);

  if (!data) return <Inline space="space.100"><Spinner size="small" /><Text>Loading…</Text></Inline>;
  const total = Object.values(data.kinds).reduce((a, b) => a + b, 0);
  const inConfluence = data.product === 'confluence';
  const st = data.status;
  // Same rule as crawlIsLive (src/store/settings.ts): "running" with no saved progress for 30 minutes means the crawl died.
  const lastBeat = st.heartbeatAt ?? st.startedAt;
  const stalled = st.state === 'running' && (!lastBeat || Date.now() - new Date(lastBeat).getTime() >= 30 * 60_000);
  const stateText = stalled ? `stalled (no progress since ${(lastBeat ?? '').slice(0, 16).replace('T', ' ')}; start a new run to replace it)` : st.state;

  const save = async () => {
    const r = await call<{ ok?: boolean; error?: string; settings?: unknown }>('saveSettings', { json });
    setMsg(r.error ? { ok: false, text: r.error } : { ok: true, text: 'Settings saved. Run "Index everything" to apply them to existing items.' });
    if (r.settings) setJson(JSON.stringify(r.settings, null, 2));
    if (!r.error) load(); // the budget and pause state depend on the settings
  };
  const useDemo = async () => {
    const r = await call<{ ok?: boolean; error?: string; settings?: unknown }>('useDemoSettings');
    setMsg(r.error ? { ok: false, text: r.error } : { ok: true, text: 'Demo settings applied (Fernway projects OPS and FERN, space FERN). Now click "Index everything".' });
    if (r.settings) setJson(JSON.stringify(r.settings, null, 2));
  };
  const reindex = async (mode: 'full' | 'recent') => {
    const r = await call<{ ok?: boolean; error?: string }>('indexNow', { mode });
    setMsg(r.error ? { ok: false, text: r.error } : { ok: true, text: 'Indexing started in the background. Refresh in a minute to see progress.' });
    load();
  };
  const checkAgeing = async () => {
    setMsg({ ok: true, text: 'Checking promises…' });
    const r = await call<{ ok?: boolean; error?: string; ageing?: AgeingRun }>('checkPromiseAgeingNow');
    setMsg(r.error ? { ok: false, text: r.error } : { ok: true, text: `Promise check done: ${r.ageing?.aged.length ?? 0} aged, ${r.ageing?.alerted.length ?? 0} alerted.` });
    load();
  };
  const setPaused = async (paused: boolean) => {
    setConfirmPause(false);
    const r = await call<{ pause?: Pause; error?: string }>('setPaused', { paused });
    setMsg(r.error ? { ok: false, text: r.error } : { ok: true, text: paused ? 'Déjà Vu is paused. Panels and banners keep showing what is stored; nothing new runs.' : 'Déjà Vu is running again. Events from while it was paused were not processed: run "Index everything" to catch up.' });
    load();
  };
  const setDuplicate = async (enabled: boolean) => {
    const r = await call<{ state?: { projects: string[]; contexts: number } | null; error?: string }>('setDuplicateWarning', { enabled });
    setMsg(r.error ? { ok: false, text: r.error } : { ok: true, text: r.state ? `Create-screen warning on for ${r.state.projects.join(', ')} (${r.state.contexts} issue types).` : 'Create-screen warning turned off.' });
    load();
  };
  const toggleBadge = async () => {
    const r = await call<{ ok?: boolean; error?: string; badgeEnabled?: boolean; settings?: unknown }>('setBadgeEnabled', { enabled: !data.badgeEnabled });
    setMsg(r.error ? { ok: false, text: r.error } : { ok: true, text: r.badgeEnabled ? 'Issue badge turned on. Badges appear as the background pass reaches each ticket.' : 'Issue badge turned off. It disappears from every issue now; hidden glances are cleaned up in the background.' });
    if (r.settings) setJson(JSON.stringify(r.settings, null, 2));
    load();
  };

  return (
    <Stack space="space.300">
      <Heading size="medium">Déjà Vu</Heading>
      {msg ? <SectionMessage appearance={msg.ok ? 'success' : 'error'}><Text>{msg.text}</Text></SectionMessage> : null}
      <SectionMessage appearance="information" title={inConfluence ? 'This page covers Déjà Vu in Confluence' : 'This page covers Déjà Vu in Jira'}>
        <Text>{inConfluence
          ? 'Atlassian keeps each app install\'s data apart, so Confluence has its own copy of the index, settings, pause switch and budget. Everything here applies to the Confluence banners (decisions, runbooks, re-proposals, meeting notes). The Jira copy is managed on the Jira admin page (Jira settings → Apps → Déjà Vu). Both copies refresh themselves every hour.'
          : 'Atlassian keeps each app install\'s data apart, so Jira has its own copy of the index, settings, pause switch and budget. Everything here applies to Jira (issue panel, badge, queue page, JQL, gadget, automation, Rovo in Jira). The Confluence banners use their own copy, managed in Confluence settings → Apps → Déjà Vu. Both copies refresh themselves every hour.'}</Text>
      </SectionMessage>

      {data.cost ? (
        <Stack space="space.100">
          <Heading size="small">Cost and kill switch</Heading>
          {data.cost.pause.paused ? (
            <SectionMessage appearance="warning" title={data.cost.pause.reason === 'admin' ? 'Déjà Vu is paused' : "Background work is paused: today's SQL budget is used up"}>
              <Text>{data.cost.pause.reason === 'admin'
                ? `Paused by an admin since ${(data.cost.pause.since ?? '').slice(0, 16).replace('T', ' ')} UTC. No events, jobs, AI calls or new analyses run; panels and banners show what is stored.`
                : `${n(data.cost.pause.writesToday)} SQL writes today, budget ${n(data.cost.pause.budget)}. Events and jobs are skipped until ${(data.cost.pause.until ?? '').slice(0, 16).replace('T', ' ')} UTC; views keep working. Raise "sqlDailyWriteBudget" below to continue sooner, and check why so much was written.`}</Text>
            </SectionMessage>
          ) : null}
          <Text>{`Today: ${usageLine(data.cost.today)}.`}</Text>
          {data.cost.month ? <Text>{`This month (${data.cost.month.day}): ${usageLine(data.cost.month)}.`}</Text> : null}
          <Text>{`AI this month: ${data.llm?.usage?.calls ?? 0} of ${data.llm?.cap ?? 0} calls${data.llm?.enabled === false ? ' (AI switched off)' : ''}.`}</Text>
          <Text size="small">{`Counted by Déjà Vu itself (Forge does not show an app its bill), so treat these as estimates. Daily SQL write budget: ${data.cost.pause.budget ? n(data.cost.pause.budget) : 'no limit'} ("sqlDailyWriteBudget" in the settings; 0 = no limit): when today's writes reach it, background work stops until midnight UTC by itself.`}</Text>
          {data.cost.days.length > 1 ? data.cost.days.map((d) => <Text key={d.day} size="small">{`${d.day}: SQL ${n(d.sqlWrites)} writes, ${n(d.sqlReads)} reads, ${n(d.events)} events, ${n(d.jobs)} jobs`}</Text>) : null}
          <Inline space="space.100">
            {data.cost.pause.paused && data.cost.pause.reason === 'admin'
              ? <Button appearance="primary" onClick={() => setPaused(false)}>Resume Déjà Vu</Button>
              : confirmPause
                ? <><Button appearance="warning" onClick={() => setPaused(true)}>Yes, pause everything</Button><Button appearance="subtle" onClick={() => setConfirmPause(false)}>Cancel</Button></>
                : <Button onClick={() => setConfirmPause(true)}>Pause Déjà Vu</Button>}
          </Inline>
          {confirmPause ? <Text size="small">Pausing stops all background work, every AI call, the create-screen warning and new analyses, at once and for everyone. Nothing stored is deleted. Events that happen while paused are not processed later; run "Index everything" after resuming.</Text> : null}
        </Stack>
      ) : null}

      <Stack space="space.100">
        <Heading size="small">Index</Heading>
        <Text>{`${total} items indexed: ${Object.entries(data.kinds).map(([k, n]) => `${n} ${k}`).join(', ') || 'none yet'}.`}</Text>
        <Text>{`Last run: ${stateText}${st.mode ? ` (${st.mode === 'recent' ? 'recent changes' : 'everything'})` : ''}${st.startedAt ? `, started ${st.startedAt.slice(0, 16).replace('T', ' ')}` : ''}${st.finishedAt ? `, finished ${st.finishedAt.slice(0, 16).replace('T', ' ')}` : ''} · ${st.issues} issues, ${st.pages} pages, ${st.errors} errors`}</Text>
        {st.lastError ? <Text size="small" color="color.text.danger">{st.lastError}</Text> : null}
        <Inline space="space.100">
          <Button appearance="primary" onClick={() => reindex('full')}>Index everything</Button>
          <Button onClick={() => reindex('recent')}>Index recent changes</Button>
          <Button appearance="subtle" onClick={load}>Refresh</Button>
        </Inline>
      </Stack>

      {inConfluence ? null : <Stack space="space.100">
        <Heading size="small">Issue badge</Heading>
        <Text>{`The "History" badge on incidents and promises (e.g. "Seen 4 times before") is ${data.badgeEnabled ? 'on' : 'off'}. It loads on every issue view; switching it off leaves the panel, Rovo agent and indexing running.`}</Text>
        <Inline space="space.100">
          <Button onClick={toggleBadge}>{data.badgeEnabled ? 'Turn badge off' : 'Turn badge on'}</Button>
        </Inline>
      </Stack>}

      <Stack space="space.100">
        <Heading size="small">Triage AI (Forge LLM)</Heading>
        <Text>{data.llm ? `${data.llm.enabled ? 'On' : 'Off'} · ${data.llm.usage?.calls ?? 0} of ${data.llm.cap} calls used in ${data.llm.usage?.month ?? 'this month'} · ${(data.llm.usage?.inputTokens ?? 0) + (data.llm.usage?.outputTokens ?? 0)} tokens · ${data.llm.usage?.credits ?? 0} credits${data.llm.usage?.refused ? ` · ${data.llm.usage.refused} calls used the free template instead` : ''}` : 'Not available.'}</Text>
        <Text size="small">Triage briefs and fix-ticket drafts use Forge LLM, billed to the app developer. Set "llmEnabled": false or a different "llmMonthlyCalls" in the settings below; when off or over the cap, a free template is used.</Text>
      </Stack>

      {inConfluence ? null : <Stack space="space.100">
        <Heading size="small">Expert pings</Heading>
        <Text>{notifyLine(data.settings as any)}</Text>
        <Text size="small">"suggest" (default): suggested experts are shown in the issue panel and on the triage board; nobody is pinged. "notify": on a new Highest or High incident that repeats a known problem, one comment mentions the top expert (two if close), only people who can open the issue and are not already on it, once per issue, at most 3 pings per person per day. The comment never includes the history or the brief. Set "triageNotify" and optionally "triageNotifyProjects" (e.g. ["OPS"]) below; "triageResponders" lists SRE/on-call people who work on every service.</Text>
      </Stack>}

      {inConfluence ? null : <Stack space="space.100">
        <Heading size="small">Promise ageing</Heading>
        <Text>{ageingLine(data.settings as any, data.ageing)}</Text>
        {data.ageing?.aged.length ? data.ageing.aged.slice(0, 10).map((p) => (
          <Text key={p.key} size="small"><Link href={p.url}>{p.key}</Link>{` ${p.title} · ${p.owner} · open ${p.ageDays} days · came back ${p.repeats.length}× since${p.repeats.length ? ` (${p.repeats.join(', ')})` : ''}${data.ageing!.alerted.includes(p.key) ? ' · alerted' : ''}`}</Text>
        )) : null}
        <Text size="small">Weekly, with the digest: open action items at least "promiseAlertDays" old (default 90) whose problem has happened again since they were opened. "suggest" (default): listed here only. "notify": also one comment on the item mentioning its assignee (only if they can open it), again only after a new repeat, at most 10 a week; it says the age and how many times the problem came back, nothing else. "off": nothing. Set "promiseAlerts" below.</Text>
        <Inline space="space.100">
          <Button onClick={checkAgeing}>Check now</Button>
        </Inline>
      </Stack>}

      {inConfluence ? null : <Stack space="space.100">
        <Heading size="small">Duplicate warning on the create screen</Heading>
        <Text>{data.duplicateWarning ? `On for ${data.duplicateWarning.projects.join(', ')} (${data.duplicateWarning.contexts} issue types), since ${data.duplicateWarning.at.slice(0, 10)}.` : 'Off.'}</Text>
        <Text size="small">When someone leaves the Summary or Description field in the Create dialog, Déjà Vu checks the history and writes one line under Summary if the issue looks like an earlier one ("this may be a repeat of OPS-23 …", or "possibly already tracked as FERN-24 …"). It only names issues that person can open, never changes a field, and uses no AI. It applies to the projects in "jiraProjects". This feature is why the app asks for the Jira permissions "manage:jira-configuration" and "manage:jira-project": Jira requires them for any app that adds to the Create dialog. Déjà Vu uses them only to turn this warning on and off.</Text>
        <Inline space="space.100">
          <Button onClick={() => setDuplicate(true)}>{data.duplicateWarning ? 'Update projects' : 'Turn on'}</Button>
          {data.duplicateWarning ? <Button appearance="subtle" onClick={() => setDuplicate(false)}>Turn off</Button> : null}
        </Inline>
      </Stack>}

      <Stack space="space.100">
        <Heading size="small">Settings</Heading>
        <Text size="small">jiraProjects / confluenceSpaces: what to index (empty project list = all projects). occurredFieldName: date-time field with when an incident really happened. entities: services and shared resources with their aliases (old names, nicknames).</Text>
        <TextArea value={json} onChange={(e: any) => setJson(e.target.value)} resize="vertical" />
        <Inline space="space.100">
          <Button appearance="primary" onClick={save}>Save settings</Button>
          <Button onClick={useDemo}>Use demo settings</Button>
        </Inline>
      </Stack>

      <Stack space="space.100">
        <Heading size="small">Recent actions (audit log)</Heading>
        {data.audit.length ? data.audit.map((a, i) => <Text key={i} size="small">{`${a.at.slice(0, 16).replace('T', ' ')} · ${a.action} · ${a.target}`}</Text>) : <Text size="small">No write actions yet.</Text>}
      </Stack>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);

/** The expert-ping setting in words. */
function notifyLine(s: { triageNotify?: string; triageNotifyProjects?: string[] } | undefined): string {
  if (s?.triageNotify !== 'notify') return 'Suggest only: experts are shown, nobody is pinged.';
  return `Notify: experts are pinged on new repeat incidents in ${s.triageNotifyProjects?.length ? s.triageNotifyProjects.join(', ') : 'every indexed project'}.`;
}

/** The promise-ageing setting and the last run, in words. */
function ageingLine(s: { promiseAlerts?: string; promiseAlertDays?: number } | undefined, run: AgeingRun | undefined): string {
  const mode = s?.promiseAlerts ?? 'suggest';
  const what = mode === 'off' ? 'Off: action items are not checked.' : mode === 'notify' ? 'Notify: assignees of aged action items get one comment.' : 'Suggest only: aged action items are listed here; nobody is mentioned.';
  if (!run) return `${what} Not checked yet (runs weekly, or click "Check now").`;
  return `${what} Last check ${run.at.slice(0, 16).replace('T', ' ')}: ${run.aged.length} aged (open ${run.minDays}+ days and came back since)${run.mode === 'notify' ? `, ${run.alerted.length} alerted` : ''}.`;
}
