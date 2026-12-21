// Jira global page "Déjà Vu insights": one page, a tab per audience, every number explained and every item linked.
// Built from stored facts (rebuilt weekly with the "this time last year" digest), filtered to what the viewer can open.

import React, { useEffect, useState } from 'react';
import {
  Box, Button, DonutChart, DynamicTable, Heading, HorizontalBarChart, HorizontalStackBarChart, Inline, Link, Lozenge,
  SectionMessage, Spinner, Stack, StackBarChart, Strong, Tab, TabList, TabPanel, Tabs, Text, xcss,
} from '@forge/react';
import { call } from './call';
import { KeyLinks, siteOf } from './refs';
import type { Insights, ProblemSummary } from '../core/insights';
import type { Rule } from '../core/change';

type Data = Insights & { triage?: { settled: number; hoursSaved: number; waiting: number }; known: number; rules: Rule[] };

const tile = xcss({ borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'radius.medium', padding: 'space.200', minWidth: '180px' });
const TREND = { faster: { text: 'Coming back faster', look: 'removed' }, slower: { text: 'Slowing down', look: 'success' }, steady: { text: 'Steady', look: 'moved' }, once: { text: 'Once', look: 'default' } } as const;

function Kpi({ value, label, note }: { value: string | number; label: string; note?: string }) {
  return (
    <Box xcss={tile}>
      <Stack space="space.050">
        <Heading size="large">{String(value)}</Heading>
        <Text><Strong>{label}</Strong></Text>
        {note ? <Text size="small" color="color.text.subtlest">{note}</Text> : null}
      </Stack>
    </Box>
  );
}

function Problems({ items, cols }: { items: ProblemSummary[]; cols: ('impact' | 'promises' | 'error' | 'trend')[] }) {
  if (!items.length) return <Text>No problem has happened more than once.</Text>;
  return (
    <DynamicTable
      head={{ cells: [
        { key: 'p', content: 'Problem (latest occurrence)' }, { key: 'n', content: 'Times' }, { key: 'w', content: 'First / last' },
        ...(cols.includes('trend') ? [{ key: 't', content: 'Trend' }] : []),
        ...(cols.includes('impact') ? [{ key: 'i', content: 'Hours of impact' }] : []),
        ...(cols.includes('promises') ? [{ key: 'o', content: 'Fix promised, still open' }] : []),
        ...(cols.includes('error') ? [{ key: 'e', content: 'Recurring error line' }] : []),
      ] }}
      rows={items.map((p) => ({
        key: p.id,
        cells: [
          { key: 'p', content: <Stack space="space.025"><Link href={p.url} openNewTab>{p.title}</Link><Text size="small">{p.services.join(', ')}</Text></Stack> },
          { key: 'n', content: <Text>{String(p.count)}</Text> },
          { key: 'w', content: <Text size="small">{`${p.first} / ${p.last}`}</Text> },
          ...(cols.includes('trend') ? [{ key: 't', content: <Lozenge appearance={TREND[p.trend].look}>{TREND[p.trend].text}</Lozenge> }] : []),
          ...(cols.includes('impact') ? [{ key: 'i', content: <Text>{String(p.impactHours)}</Text> }] : []),
          ...(cols.includes('promises') ? [{ key: 'o', content: <KeyLinks keys={p.openPromises} site={siteOf(p.url)} /> }] : []),
          ...(cols.includes('error') ? [{ key: 'e', content: <Text size="small">{p.errorLine ?? '—'}</Text> }] : []),
        ],
      }))}
      rowsPerPage={8}
    />
  );
}

/** The insights view, as a component (rendered in the Déjà Vu global page's Insights tab). */
export const InsightsView = () => {
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = (refresh = false) => {
    setBusy(true);
    call<{ insights?: Data; error?: string }>('getInsights', { refresh })
      .then((r) => (r.error ? setError(r.error) : setD(r.insights ?? null))).catch((e) => setError(String(e))).finally(() => setBusy(false));
  };
  useEffect(() => load(), []);

  if (error) return <SectionMessage appearance="error" title="Could not load the insights"><Text>{error}</Text></SectionMessage>;
  if (!d) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Reading your history…</Text></Inline>;

  const k = d.kpi;
  const top = d.problems[0];
  const lastYear = d.lastYear;
  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Text>What your history says, for each role. Every number is counted from issues and pages you can open; each list links its source.</Text>
      </Stack>
      <Tabs id="insights">
        <TabList>
          <Tab>Leadership</Tab>
          <Tab>Customer-facing</Tab>
          <Tab>Planning</Tab>
          <Tab>Engineering</Tab>
          <Tab>This time last year</Tab>
        </TabList>

        <TabPanel>
          <Stack space="space.300">
            <Inline space="space.200" shouldWrap>
              <Kpi value={`${k.repeatRate}%`} label="of incidents were repeats" note={`${k.repeats12m} of ${k.incidents12m} in the last 12 months`} />
              <Kpi value={k.repeatImpactHours12m} label="hours of impact from repeats" note={`of ${k.impactHours12m} hours from all incidents (created to resolved)`} />
              <Kpi value={k.recurringProblems} label="recurring problems" note="happened at least twice" />
              <Kpi value={k.overduePromises} label="overdue postmortem promises" note={`${k.openPromises} open, median age ${k.medianPromiseAgeDays} days`} />
              {d.triage ? <Kpi value={d.triage.hoursSaved} label="meeting hours saved (estimate)" note={`${d.triage.settled} triage cases settled without a meeting`} /> : null}
            </Inline>
            {top ? (
              <SectionMessage appearance="warning" title="The biggest repeat">
                <Stack space="space.100">
                  <Text>{`"${top.title}" has happened ${top.count} times since ${top.first}${top.trend === 'faster' ? ' and is coming back faster' : ''}. ${top.openPromises.length ? `The ${top.openPromises.length === 1 ? 'fix' : `${top.openPromises.length} fixes`} promised for it ${top.openPromises.length === 1 ? 'is' : 'are'} still open:` : 'No promised fix is open for it.'}`}</Text>
                  {top.openPromises.length ? <KeyLinks keys={top.openPromises} site={siteOf(top.url)} /> : null}
                </Stack>
              </SectionMessage>
            ) : null}
            <StackBarChart data={d.byMonth} xAccessor="month" yAccessor="incidents" colorAccessor="kind" title="Incidents per month: first time vs repeat" height={300} hideMenu />
            <Problems items={d.problems} cols={['trend', 'impact', 'promises']} />
          </Stack>
        </TabPanel>

        <TabPanel>
          <Stack space="space.300">
            <Text>Which services customers felt in the last 90 days, what is published on the portal, and what is being done about each repeat. Use it to answer "has this happened before, and is it fixed?".</Text>
            <Inline space="space.200" shouldWrap>
              <Kpi value={d.known} label="known issues on the portal" note="published by agents from the issue panel" />
              <Kpi value={d.byService90.reduce((a, s) => a + s.incidents, 0)} label="incidents in the last 90 days" />
            </Inline>
            {d.byService90.length ? <HorizontalBarChart data={d.byService90} xAccessor="incidents" yAccessor="service" title="Incidents per service, last 90 days" height={260} hideMenu /> : null}
            <Heading size="small">What to tell a customer about each repeat</Heading>
            {d.problems.slice(0, 6).map((p) => (
              <Text key={p.id}>{`• ${p.title}: seen ${p.count} times (last on ${p.last}). ${p.openPromises.length ? `A permanent fix is promised and not finished yet (${p.openPromises.join(', ')}).` : 'No open fix is promised; ask the owning team before promising one.'}`}</Text>
            ))}
          </Stack>
        </TabPanel>

        <TabPanel>
          <Stack space="space.300">
            <Inline space="space.400" shouldWrap alignBlock="start">
              <Box xcss={xcss({ minWidth: '320px' })}>
                {d.promisesByOwner.length ? <HorizontalStackBarChart data={d.promisesByOwner} xAccessor="promises" yAccessor="owner" colorAccessor="kind" title="Open postmortem promises by owner" height={280} hideMenu /> : <Text>No open promises.</Text>}
              </Box>
              <Box xcss={xcss({ minWidth: '280px' })}>
                <DonutChart data={d.promiseAge} valueAccessor="promises" labelAccessor="bucket" colorAccessor="bucket" title="How old the open promises are" height={280} hideMenu />
              </Box>
            </Inline>
            <Text>{`${k.promisesRepeatedWhileOpen} open promise(s) saw their problem come back while they were open. ${d.triage ? `${d.triage.waiting} triage case(s) are waiting for an expert.` : ''}`}</Text>
            <Heading size="small">Decisions to revisit</Heading>
            {d.decisions.length ? d.decisions.map((x) => (
              <Inline key={x.pageId} space="space.100" alignBlock="center" shouldWrap>
                <Lozenge appearance={x.verdict === 'revisit' ? 'removed' : 'moved'}>{x.verdict === 'revisit' ? 'Revisit' : 'Watch'}</Lozenge>
                <Link href={x.url} openNewTab>{x.title}</Link>
                <Text size="small">{x.headline}</Text>
              </Inline>
            )) : <Text>No decision has a matching incident since it was written.</Text>}
          </Stack>
        </TabPanel>

        <TabPanel>
          <Stack space="space.300">
            <Text>The error lines that keep coming back, and the rules your team wrote after outages. Check a migration or diff against them before merging: ask the Déjà Vu agent in Rovo, or call the MCP tool check-change from your IDE.</Text>
            <Problems items={d.problems} cols={['error', 'trend']} />
            <Heading size="small">{`Rules from your guides and ADRs (${d.rules.length})`}</Heading>
            {d.rules.length ? d.rules.map((r) => (
              <Inline key={r.page.id + r.code} space="space.100" alignBlock="center" shouldWrap>
                <Lozenge appearance={r.kind === 'never' ? 'removed' : 'inprogress'}>{r.kind}</Lozenge>
                <Text><Strong>{r.code}</Strong></Text>
                <Link href={r.page.url} openNewTab>{r.page.title}</Link>
              </Inline>
            )) : <Text>No rules found yet. They are read from pages when the pages are indexed.</Text>}
          </Stack>
        </TabPanel>

        <TabPanel>
          <Stack space="space.300">
            <Text>{`A year ago, in the coming three weeks (${lastYear.window}):`}</Text>
            {lastYear.incidents.length ? lastYear.incidents.map((i) => (
              <Inline key={i.key} space="space.100" alignBlock="center" shouldWrap>
                <Lozenge>{i.date.slice(0, 10)}</Lozenge>
                <Link href={i.url} openNewTab>{`${i.key} ${i.title}`}</Link>
                {i.repeat ? <Lozenge appearance="removed">has happened again since</Lozenge> : null}
              </Inline>
            )) : <Text>Nothing happened in these weeks last year.</Text>}
            <Heading size="small">Problems that come back about once a year</Heading>
            {lastYear.yearly.length ? lastYear.yearly.map((y) => (
              <Text key={y.problem}>{`• ${y.title}: ${y.dates.join(', ')}. If nothing changes, expect it again around ${y.expect}.`}</Text>
            )) : <Text>No yearly pattern found.</Text>}
          </Stack>
        </TabPanel>
      </Tabs>
      <Inline space="space.100" alignBlock="center">
        <Text size="small" color="color.text.subtlest">{`Facts from ${d.at.slice(0, 16).replace('T', ' ')} UTC; rebuilt weekly.`}</Text>
        <Button appearance="subtle" isDisabled={busy} onClick={() => load(true)}>Rebuild now</Button>
      </Inline>
    </Stack>
  );
};

