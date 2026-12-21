// JSM portal subheader (item 8, portal deflection): "known issues right now", above the request form. Shows only what an agent published
// from the issue panel: the problem, how many people reported it, and the workaround. A customer who has the same
// problem does not need to raise another request.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Heading, SectionMessage, Stack, Strong, Text } from '@forge/react';
import { call } from './call';

interface Known { title: string; workaround?: string; reports: number; since: string }

const ago = (iso: string) => {
  const h = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 3_600_000));
  return h < 1 ? 'in the last hour' : h < 48 ? `in the last ${h} hours` : `in the last ${Math.round(h / 24)} days`;
};

const App = () => {
  const [items, setItems] = useState<Known[] | null>(null);
  useEffect(() => { call<{ items?: Known[] }>('getKnownIssues').then((r) => setItems(r.items ?? [])).catch(() => setItems([])); }, []);
  if (!items || !items.length) return null;
  return (
    <SectionMessage appearance="information" title="Known issues right now">
      <Stack space="space.150">
        <Text>Our team is already working on these. If yours is one of them, you do not need to raise a new request: we will fix it and post an update.</Text>
        {items.slice(0, 5).map((k) => (
          <Stack key={k.title} space="space.050">
            <Heading size="xsmall">{k.title}</Heading>
            <Text size="small">{`Reported ${k.reports} time${k.reports === 1 ? '' : 's'} ${ago(k.since)}.`}</Text>
            {k.workaround ? <Text size="small"><Strong>Workaround:</Strong> {k.workaround}</Text> : null}
          </Stack>
        ))}
      </Stack>
    </SectionMessage>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
