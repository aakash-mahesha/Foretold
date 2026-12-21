// Confluence page banner (item 15, living decisions): on a decision page (ADR, RFC, design, guide) whose stated
// risk has come true since it was written. Silent on every other page and on decisions with no matching incident.
// Reads the stored decision health (computed when the page or a matching incident changes), filtered to the viewer.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { BarChart, Box, Button, Inline, Link, Lozenge, SectionMessage, Stack, Strong, Text, xcss } from '@forge/react';
import { call } from './call';
import { RefList } from './refs';
import { AskDejaVu } from './ask';
import type { DecisionHealth } from '../core/revisit';

type Health = DecisionHealth & { hidden: number };

const quote = xcss({ borderLeftWidth: 'border.width.selected', borderLeftStyle: 'solid', borderLeftColor: 'color.border.warning', paddingLeft: 'space.100' });

const App = () => {
  const [h, setH] = useState<Health | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    call<{ health?: Health }>('getDecision').then((r) => setH(r.health ?? null)).catch(() => setH(null));
  }, []);

  if (!h || h.verdict === 'quiet') return null;
  const met = h.conditions.filter((c) => c.met);
  const manual = h.conditions.filter((c) => !c.checkable);

  return (
    <SectionMessage appearance={h.verdict === 'revisit' ? 'warning' : 'information'} title={`Déjà Vu: ${h.headline}`}>
      <Stack space="space.150">
        {h.risk ? <Text><Strong>Risk this page named:</Strong> {h.risk}</Text> : null}
        {met.map((c) => (
          <Stack key={c.text} space="space.050">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance="removed">Condition met</Lozenge>
              <Text>{`Revisit when ${c.text}`}</Text>
            </Inline>
            {c.evidence ? (
              <Box xcss={quote}>
                <Text size="small"><Link href={c.evidence.url} openNewTab>{c.evidence.key}</Link>{` (${c.evidence.date}): "${c.evidence.quote}"`}</Text>
              </Box>
            ) : null}
          </Stack>
        ))}
        <Stack space="space.075">
          <Text size="small"><Strong>{`Incidents since it was written (${h.incidents.length})`}</Strong>{h.hidden ? ` and ${h.hidden} you cannot open` : ''}</Text>
          <RefList refs={h.incidents.map((i) => ({ key: i.key, title: i.title, url: i.url, date: i.date }))} max={4} />
        </Stack>
        {h.openPromises.length ? (
          <Stack space="space.075">
            <Text size="small"><Strong>Still open from those postmortems</Strong></Text>
            <RefList refs={h.openPromises.map((p) => ({ key: p.key, title: p.title, url: p.url, status: p.overdueDays ? 'Overdue' : 'Open', note: `${p.owner}, open ${p.openDays} days${p.overdueDays ? `, ${p.overdueDays} overdue` : ''}` }))} />
          </Stack>
        ) : null}
        {h.nextStep ? <Text size="small"><Strong>What this page said to do then:</Strong> {h.nextStep}</Text> : null}
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Button appearance="subtle" onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'Show details'}</Button>
          <AskDejaVu prompt={`Should we revisit the decision "${h.page.title}"? Which incidents since it was written match its stated risk, which revisit conditions are met, and what should we do now?`} hint="Rovo explains what changed since this decision and what to do." />
        </Inline>
        {open ? (
          <Stack space="space.150">
            <BarChart data={h.byQuarter} xAccessor="quarter" yAccessor="incidents" title="Incidents matching this page's risk, per quarter" height={220} hideMenu />
            {h.incidents.map((i) => (
              <Stack key={i.key} space="space.025">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Link href={i.url} openNewTab>{`${i.key} ${i.title}`}</Link>
                  <Lozenge>{i.date}</Lozenge>
                </Inline>
                <Text size="small" color="color.text.subtlest">{i.why.slice(0, 3).join(' · ')}</Text>
              </Stack>
            ))}
            {manual.length ? <Text size="small" color="color.text.subtlest">{`Not checked automatically (no number to compare): ${manual.map((c) => c.text).join('; ')}.`}</Text> : null}
            <Text size="small" color="color.text.subtlest">{`Checked ${h.at.slice(0, 16).replace('T', ' ')} UTC, when this page or a matching incident last changed.`}</Text>
          </Stack>
        ) : null}
      </Stack>
    </SectionMessage>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
