// Triage board (Jira global page "Foretold triage"): every triage case the viewer can open, its state,
// who was asked, who answered, and an estimate of the meeting time saved (with its assumption shown).

import React, { useEffect, useState } from 'react';
import { Box, DynamicTable, Heading, Inline, Link, Lozenge, SectionMessage, Spinner, Stack, Strong, Text, User } from '@forge/react';
import { call } from './call';
import { KeyLinks } from './refs';
import type { TriageCase } from '../core/triage';
import { BrandHeader, brandLook, Note, tileXcss } from './theme';

interface Board {
  cases: TriageCase[];
  counts: Record<TriageCase['state'], number>;
  settled: number;
  minutesPerCase: number;
  hoursSaved: number;
  hidden: number;
  site: string;
}

const STATE: Record<TriageCase['state'], { text: string; look: 'new' | 'inprogress' | 'moved' | 'success' | 'removed' }> = {
  new: { text: 'New', look: 'new' },
  'awaiting-expert': { text: 'Waiting for an expert', look: 'moved' },
  'awaiting-approval': { text: 'Waiting for the scrum master', look: 'inprogress' },
  done: { text: 'Done', look: 'success' },
  dismissed: { text: 'Dismissed', look: 'removed' },
};
const ANSWER: Record<string, string> = { same: 'taking it', related: 'related', 'not-mine': 'not mine' };
const when = (iso: string) => iso.slice(0, 16).replace('T', ' ');

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <Box xcss={tileXcss}>
      <Stack space="space.050">
        <Heading size="medium">{String(value)}</Heading>
        <Text size="small">{label}</Text>
      </Stack>
    </Box>
  );
}

/** The triage board, as a component (rendered in the Foretold global page's Triage tab). */
export const TriageBoard = () => {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    call<{ board?: Board; error?: string }>('getBoard').then((r) => (r.error ? setError(r.error) : setBoard(r.board ?? null))).catch((e) => setError(String(e)));
  }, []);

  if (error) return <SectionMessage appearance="error" title="Could not load the triage board"><Text>{error}</Text></SectionMessage>;
  if (!board) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Loading triage cases…</Text></Inline>;

  const rows = board.cases.map((c) => ({
    key: c.issueKey,
    cells: [
      { key: 'issue', content: <Stack space="space.025"><Link href={c.summary?.url || `${board.site}/browse/${c.issueKey}`} openNewTab>{`${c.issueKey} ${c.summary?.title ?? ''}`}</Link><Text size="small">{c.summary?.services.join(', ') ?? ''}</Text></Stack> },
      { key: 'occ', content: <Text>{c.summary?.occurrence ? `#${c.summary.occurrence}` : '—'}</Text> },
      { key: 'state', content: <Lozenge appearance={brandLook(STATE[c.state].look)}>{STATE[c.state].text}</Lozenge> },
      { key: 'asked', content: <Stack space="space.025">{c.experts.slice(0, 3).map((e) => (e.accountId ? <User key={e.accountId} accountId={e.accountId} /> : <Text key={e.name}>{e.name}</Text>))}</Stack> },
      { key: 'answers', content: <Text size="small">{c.responses.length ? c.responses.map((r) => `${r.name ?? 'someone'}: ${ANSWER[r.answer]}`).join(' · ') : 'No answer yet'}</Text> },
      { key: 'promises', content: <KeyLinks keys={c.summary?.openPromises ?? []} site={board.site} /> },
      { key: 'updated', content: <Text size="small">{when(c.updatedAt)}</Text> },
    ],
  }));

  return (
    <Stack space="space.300">
      <BrandHeader title="Triage" subtitle="New issues that look like earlier ones, who was asked, and who took them. Experts answer from the issue panel or in Rovo, so cases are settled without a triage meeting." />

      <Inline space="space.600" shouldWrap>
        <Stat label="Waiting for an expert" value={board.counts['awaiting-expert'] + board.counts.new} />
        <Stat label="Waiting for the scrum master" value={board.counts['awaiting-approval']} />
        <Stat label="Done" value={board.counts.done} />
        <Stat label="Estimated meeting hours saved" value={board.hoursSaved} />
      </Inline>
      <Text size="small" color="color.text.subtlest">{`Estimate: ${board.settled} case${board.settled === 1 ? '' : 's'} settled without a meeting × ${board.minutesPerCase} minutes each (an assumption; an admin can change "triageMinutesPerCase" in Foretold settings).${board.hidden ? ` ${board.hidden} case(s) on issues you cannot open are not shown.` : ''}`}</Text>

      {rows.length ? (
        <DynamicTable
          head={{ cells: [
            { key: 'issue', content: 'Issue' }, { key: 'occ', content: 'Occurrence' }, { key: 'state', content: 'State' },
            { key: 'asked', content: 'Asked' }, { key: 'answers', content: 'Answers' }, { key: 'promises', content: 'Open promises' },
            { key: 'updated', content: 'Last activity (UTC)' },
          ] }}
          rows={rows}
          rowsPerPage={25}
        />
      ) : <Note title="No triage cases yet"><Text>A case opens when a new or changed issue looks like earlier history.</Text></Note>}
      <Text size="small"><Strong>Tip:</Strong> ask the Foretold agent in Rovo "what's in triage today?" or "who should take OPS-53?".</Text>
    </Stack>
  );
};

