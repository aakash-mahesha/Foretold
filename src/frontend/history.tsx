// Confluence macro "Déjà Vu (Deja Vu): history of this problem" (item 18). Put it in a postmortem template: on every
// postmortem it shows, live, the earlier occurrences of the same problem, how each was fixed and how soon it came
// back, the promises still open, and the decisions involved (with whether they need revisiting).

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  DynamicTable, Heading, Inline, Label, LineChart, Link, Lozenge, SectionMessage, Spinner, Stack, Strong, Text, Textfield, useConfig,
} from '@forge/react';
import { call } from './call';
import { KeyLinks, siteOf } from './refs';
import type { EvidencePack } from '../core/evidence';
import type { ProblemHistory } from '../services/history';
import { BrandHeader, brandLook, BrandTitle, Note } from './theme';

const ordinal = (n: number) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 >= 11 && n % 100 <= 13) || n % 10 > 3 ? 0 : n % 10]}`;

function Timeline({ pack }: { pack: EvidencePack }) {
  // Days until the problem came back, occurrence after occurrence: a falling line means it returns faster.
  const data = pack.occurrences.filter((o) => o.cameBackAfterDays !== undefined).map((o) => ({ occurrence: `${o.key} (${o.date})`, days: o.cameBackAfterDays, series: 'Days until it came back' }));
  if (data.length < 2) return null;
  return <LineChart data={data} xAccessor="occurrence" yAccessor="days" colorAccessor="series" title="How soon it came back after each fix" height={220} hideMenu />;
}

const App = () => {
  const config = useConfig() as { issueKey?: string } | undefined;
  const [h, setH] = useState<ProblemHistory | null>(null);
  const [none, setNone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call<{ history?: ProblemHistory; none?: string; error?: string }>('getProblemHistory', { issueKey: config?.issueKey })
      .then((r) => (r.error ? setError(r.error) : r.none ? setNone(r.none) : setH(r.history ?? null)))
      .catch((e) => setError(String(e)));
  }, [config?.issueKey]);

  if (error) return <SectionMessage appearance="error" title="Déjà Vu could not load the history"><Text>{error}</Text></SectionMessage>;
  if (none) return <Note title="History of this problem"><Text>{none}</Text></Note>;
  if (!h) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Loading the history of this problem…</Text></Inline>;

  const p = h.pack;
  const n = p.pattern?.occurrence ?? 1;
  const rows = p.occurrences.map((o) => ({
    key: o.key,
    cells: [
      { key: 'when', content: <Text>{o.date}</Text> },
      { key: 'item', content: <Link href={o.url} openNewTab>{`${o.key} ${o.title}`}</Link> },
      { key: 'fix', content: <Text size="small">{o.howFixed ?? '—'}</Text> },
      { key: 'back', content: <Text>{o.cameBackAfterDays !== undefined ? `${o.cameBackAfterDays} days` : '—'}</Text> },
      { key: 'open', content: <KeyLinks keys={o.openFollowUps} site={siteOf(o.url)} /> },
    ],
  }));

  return (
    <Stack space="space.200">
      {n > 1 ? (
        <BrandHeader
          title={`History of this problem (${h.issueKey}): the ${ordinal(n)} occurrence`}
          subtitle={`First seen ${p.pattern?.firstSeen ?? '—'}; ${p.pattern?.inLast90Days ?? 0} in the last 90 days.${p.pattern?.commonError ? ` Shared error: "${p.pattern.commonError}".` : ''}`}
        >
          {p.pattern?.trend === 'accelerating' ? <Lozenge appearance="moved" isBold>Coming back faster</Lozenge> : null}
        </BrandHeader>
      ) : <BrandHeader title={`History of this problem (${h.issueKey})`} subtitle="No earlier occurrence of this problem was found." />}

      {rows.length ? (
        <DynamicTable
          head={{ cells: [{ key: 'when', content: 'When' }, { key: 'item', content: 'Earlier occurrence' }, { key: 'fix', content: 'How it was fixed' }, { key: 'back', content: 'Came back after' }, { key: 'open', content: 'Follow-ups still open' }] }}
          rows={rows}
        />
      ) : null}
      <Timeline pack={p} />

      {p.fixDidNotStick.length ? (
        <Stack space="space.050">
          <Strong>Why the fixes did not stick</Strong>
          {p.fixDidNotStick.map((s) => <Text key={s.text} size="small">{`• ${s.text}`}</Text>)}
        </Stack>
      ) : null}

      {p.openPromises.length ? (
        <Stack space="space.050">
          <Strong>Promises from earlier postmortems that are still open</Strong>
          {p.openPromises.map((x) => (
            <Inline key={x.key} space="space.100" alignBlock="center" shouldWrap>
              <Link href={x.url} openNewTab>{`${x.key} ${x.title}`}</Link>
              <Lozenge appearance={brandLook(x.openDuringRepeat ? 'removed' : 'default')}>{`${x.owner}, open ${x.openDays} days`}</Lozenge>
              {x.openDuringRepeat ? <Text size="small">came back while this was open</Text> : null}
            </Inline>
          ))}
        </Stack>
      ) : null}

      {h.decisions.length ? (
        <Stack space="space.050">
          <Strong>Decisions involved</Strong>
          {h.decisions.map((d) => (
            <Inline key={d.page.id} space="space.100" alignBlock="center" shouldWrap>
              <Link href={d.page.url} openNewTab>{d.page.title}</Link>
              <Lozenge appearance={brandLook(d.verdict === 'revisit' ? 'removed' : d.verdict === 'watch' ? 'moved' : 'success')}>{d.verdict === 'revisit' ? 'Revisit' : d.verdict === 'watch' ? 'Watch' : 'OK'}</Lozenge>
              <Text size="small">{d.headline}</Text>
            </Inline>
          ))}
        </Stack>
      ) : null}
      <Text size="small" color="color.text.subtlest">{`Live from Déjà Vu: updates when ${h.issueKey} or the incidents it matches change.${h.hidden ? ` ${h.hidden} item(s) you cannot open are not shown.` : ''}`}</Text>
    </Stack>
  );
};

const Config = () => (
  <Stack space="space.100">
    <Label labelFor="issueKey">Incident key (optional)</Label>
    <Textfield id="issueKey" name="issueKey" placeholder="e.g. OPS-53. Empty: the incident this page links to." />
  </Stack>
);

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
ForgeReconciler.addConfig(<Config />);
