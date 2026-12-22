// Dashboard gadget "Déjà Vu (Deja Vu): is it getting better?" (Phase 7): the repeat rate and the promise debt month by month,
// from the insights facts, counting only what the viewer can open. Edit mode picks the lines and how many months.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button, Inline, Label, LineChart, Select, SectionMessage, Spinner, Stack, Strong, Text, useProductContext,
} from '@forge/react';
import { view } from '@forge/bridge';
import { call } from './call';
import type { Insights } from '../core/insights';

type Show = 'both' | 'repeats' | 'promises';
interface Config { show?: Show; months?: number }
type Data = Pick<Insights, 'at' | 'kpi' | 'trend'>;

const SHOW = [
  { label: 'Repeat rate and promise debt', value: 'both' },
  { label: 'Repeat rate only', value: 'repeats' },
  { label: 'Promise debt only', value: 'promises' },
];
const MONTHS = [{ label: 'Last 6 months', value: 6 }, { label: 'Last 12 months', value: 12 }];

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-12" -> "Dec 26". */
function shortMonth(m: string): string {
  const [y, mo] = m.split('-');
  return `${MONTH_NAMES[Number(mo) - 1] ?? mo} ${y.slice(2)}`;
}

const Edit = ({ config }: { config: Config }) => {
  const [show, setShow] = useState<Show>(config.show ?? 'both');
  const [months, setMonths] = useState<number>(config.months ?? 12);
  return (
    <Stack space="space.150">
      <Label labelFor="dv-show">Show</Label>
      <Select inputId="dv-show" options={SHOW} value={SHOW.find((o) => o.value === show)} onChange={(o: any) => setShow(o.value)} />
      <Label labelFor="dv-months">Period</Label>
      <Select inputId="dv-months" options={MONTHS} value={MONTHS.find((o) => o.value === months)} onChange={(o: any) => setMonths(o.value)} />
      <Inline space="space.100">
        <Button appearance="primary" onClick={() => view.submit({ show, months })}>Save</Button>
        <Button onClick={() => view.close()}>Cancel</Button>
      </Inline>
    </Stack>
  );
};

const Trend = ({ config }: { config: Config }) => {
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call<{ data?: Data; error?: string }>('getGadgetTrend').then((x) => (x.error ? setError(x.error) : setD(x.data ?? null))).catch((e) => setError(String(e)));
  }, []);
  if (error) return <SectionMessage appearance="error" title="Déjà Vu could not load the trend"><Text>{error}</Text></SectionMessage>;
  if (!d) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Loading…</Text></Inline>;

  const show = config.show ?? 'both';
  const rows = d.trend.slice(-(config.months ?? 12));
  const first = rows[0], last = rows[rows.length - 1];
  // Short legend and axis labels: a gadget is narrow, and long ones are cut off. The details go in the subtitle.
  const rate = rows.map((r) => ({ month: shortMonth(r.month), series: 'Repeat rate %', value: r.repeatRate3m }));
  const debt = rows.flatMap((r) => [
    { month: shortMonth(r.month), series: 'Open', value: r.openPromises },
    { month: shortMonth(r.month), series: 'Overdue', value: r.overduePromises },
  ]);
  const change = (a: number, b: number, unit = '') => (b === a ? 'no change' : `${b > a ? 'up' : 'down'} from ${a}${unit}`);
  return (
    <Stack space="space.150">
      {last ? (
        <Text>
          {show !== 'promises' ? <><Strong>{`${last.repeatRate3m}%`}</Strong>{` of the last 3 months' incidents were repeats (${change(first.repeatRate3m, last.repeatRate3m, '%')}). `}</> : null}
          {show !== 'repeats' ? <><Strong>{`${last.openPromises}`}</Strong>{` postmortem promises open, ${last.overduePromises} overdue (${change(first.openPromises, last.openPromises)}).`}</> : null}
        </Text>
      ) : <Text>No incidents or promises yet.</Text>}
      {show !== 'promises' ? <LineChart data={rate} xAccessor="month" yAccessor="value" colorAccessor="series" title="Is the same trouble coming back?" subtitle="Share of incidents that repeat an earlier one (3-month window)" height={220} hideMenu /> : null}
      {show !== 'repeats' ? <LineChart data={debt} xAccessor="month" yAccessor="value" colorAccessor="series" title="Promise debt" subtitle="Open and overdue postmortem promises at each month's end" height={220} hideMenu /> : null}
      <Text size="small" color="color.text.subtlest">{`Counts only issues you can open. Facts from ${d.at.slice(0, 10)}.`}</Text>
    </Stack>
  );
};

const App = () => {
  const ctx = useProductContext();
  if (!ctx) return <Spinner size="small" />;
  const ext: any = ctx.extension ?? {};
  const config: Config = ext.gadgetConfiguration ?? {};
  return ext.entryPoint === 'edit' ? <Edit config={config} /> : <Trend config={config} />;
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
