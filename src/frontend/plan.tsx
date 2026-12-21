// "Before you start" (item 5): opened from a sprint's or the backlog's menu. For every planned item, what history
// says about the area it touches, with the issue or page behind each warning, and a chart of the risks.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Heading, HorizontalBarChart, Inline, Link, Lozenge, SectionMessage, Spinner, Stack, Strong, Text, useProductContext, xcss,
} from '@forge/react';
import { call } from './call';
import type { PlanReport } from '../core/plan';

const card = xcss({ borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'radius.medium', padding: 'space.150' });
const LABEL = { incidents: 'Touches what broke before', decision: 'Builds on a decision to revisit', rejected: 'Resembles a rejected idea', debt: 'Open promises in the area' } as const;
const LOOK = { high: 'removed', medium: 'moved', none: 'success' } as const;

const App = () => {
  const ctx = useProductContext();
  const [r, setR] = useState<(PlanReport & { scope: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!ctx) return;
    const ext: any = ctx.extension ?? {};
    call<{ report?: PlanReport & { scope: string }; error?: string }>('getPlan', { sprintId: ext.sprint?.id ?? ext.sprintId, project: ext.project?.key })
      .then((x) => (x.error ? setError(x.error) : setR(x.report ?? null))).catch((e) => setError(String(e)));
  }, [ctx]);

  if (error) return <SectionMessage appearance="error" title="Déjà Vu could not check this plan"><Text>{error}</Text></SectionMessage>;
  if (!r) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Checking the planned items against your history…</Text></Inline>;

  const chart = (Object.keys(LABEL) as (keyof typeof LABEL)[]).map((k) => ({ risk: LABEL[k], items: r.counts[k] }));
  return (
    <Stack space="space.200">
      <Heading size="medium">{`Before you start ${r.scope}`}</Heading>
      <Text>{`${r.risky} of ${r.items.length} planned items touch history worth knowing about. Each warning links the incident, decision or promise behind it.`}</Text>
      {r.items.length ? <HorizontalBarChart data={chart} xAccessor="items" yAccessor="risk" title="Planned items per kind of risk" height={200} hideMenu /> : null}
      {r.items.filter((i) => i.risk !== 'none').map((i) => (
        <Box key={i.key} xcss={card}>
          <Stack space="space.100">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance={LOOK[i.risk]}>{i.risk === 'high' ? 'High risk' : 'Worth a look'}</Lozenge>
              <Link href={i.url} openNewTab>{`${i.key} ${i.title}`}</Link>
              {i.status ? <Lozenge>{i.status}</Lozenge> : null}
            </Inline>
            {i.flags.map((f) => (
              <Text key={f.kind + f.text} size="small"><Strong>{`${LABEL[f.kind]}: `}</Strong>{f.text}</Text>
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
