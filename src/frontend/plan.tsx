// "Before you start" (item 5): opened from a sprint's or the backlog's menu. For every planned item, what history
// says about the area it touches, with the issue or page behind each warning, and a chart of the risks.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  BarChart, Box, Heading, Inline, Link, Lozenge, SectionMessage, Spinner, Stack, Strong, Text, useProductContext, xcss,
} from '@forge/react';
import { call } from './call';
import { RefList } from './refs';
import type { PlanReport } from '../core/plan';
import { BrandHeader, brandLook } from './theme';

const card = xcss({ borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'radius.medium', padding: 'space.150' });
// Short names for the chart axis.
const LABEL = { incidents: 'Broke before', decision: 'Decision to revisit', rejected: 'Rejected idea', debt: 'Open promises' } as const;
const LOOK = { high: 'removed', medium: 'moved', none: 'success' } as const;

const App = () => {
  const ctx = useProductContext();
  const [r, setR] = useState<(PlanReport & { scope: string; skipped?: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!ctx) return;
    const ext: any = ctx.extension ?? {};
    call<{ report?: PlanReport & { scope: string }; error?: string }>('getPlan', { sprintId: ext.sprint?.id ?? ext.sprintId, project: ext.project?.key })
      .then((x) => (x.error ? setError(x.error) : setR(x.report ?? null))).catch((e) => setError(String(e)));
  }, [ctx]);

  if (error) return <SectionMessage appearance="error" title="Déjà Vu could not check this plan"><Text>{error}</Text></SectionMessage>;
  if (!r) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Checking the planned items against your history…</Text></Inline>;

  const chart = (Object.keys(LABEL) as (keyof typeof LABEL)[]).map((k) => ({ risk: LABEL[k], items: r.counts[k] })).filter((x) => x.items > 0);
  return (
    <Stack space="space.200">
      <BrandHeader title={`Before you start: ${r.scope}`} subtitle={`${r.risky} of ${r.items.length} planned stories and epics touch history worth knowing about. Each warning links the incident, decision or promise behind it.`} />
      {r.skipped ? <Text size="small" color="color.text.subtlest">{`${r.skipped} postmortem follow-up(s) and incident tickets are left out: they are the promises themselves, shown as warnings where they apply.`}</Text> : null}
      {chart.length ? <BarChart data={chart} xAccessor="risk" yAccessor="items" title="Planned items per kind of risk" height={240} hideMenu /> : null}
      {r.items.filter((i) => i.risk !== 'none').map((i) => (
        <Box key={i.key} xcss={card}>
          <Stack space="space.100">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance={brandLook(LOOK[i.risk])}>{i.risk === 'high' ? 'High risk' : 'Worth a look'}</Lozenge>
              <Link href={i.url} openNewTab>{`${i.key} ${i.title}`}</Link>
              {i.status ? <Lozenge>{i.status}</Lozenge> : null}
            </Inline>
            {i.flags.map((f) => (
              <Stack key={f.kind + f.headline} space="space.075">
                <Text size="small"><Strong>{f.headline}</Strong></Text>
                <RefList refs={f.refs} max={5} />
              </Stack>
            ))}
          </Stack>
        </Box>
      ))}
      {r.items.some((i) => i.risk === 'none') ? (
        <Text size="small" color="color.text.subtlest">{`No history found for: ${r.items.filter((i) => i.risk === 'none').map((i) => i.key).join(', ')}.`}</Text>
      ) : null}
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
