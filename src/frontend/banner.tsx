// Confluence page banner (item 15, living decisions): on a decision page (ADR, RFC, design, guide) whose stated
// risk has come true since it was written. Silent on every other page and on decisions with no matching incident.
// Also (item 16): on a proposal that brings back an idea the team rejected, what was rejected and why; and (item 17)
// on a runbook, steps that went wrong before, old service names, and fixes to it; and (item 19) on meeting notes,
// action items that already have tickets.
// Reads the stored decision health (computed when the page or a matching incident changes), filtered to the viewer.
// Every banner opens expanded; ▴ minimises it to its title (until the page is reloaded), ▾ expands it again.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { BarChart, Box, Button, Inline, Link, Lozenge, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, SectionMessage, Stack, Strong, Text, xcss } from '@forge/react';
import { call } from './call';
import { RefList } from './refs';
import { AskDejaVu } from './ask';
import type { DecisionHealth } from '../core/revisit';
import { headline } from '../core/reproposal';
import type { Reproposal } from '../core/reproposal';
import type { RunbookView } from '../core/runbook';
import type { MeetingCheck } from '../core/meetings';
import { brandLook, Note } from './theme';

type Meeting = MeetingCheck & { headline: string };

type Health = DecisionHealth & { hidden: number };

type Look = 'information' | 'warning' | 'error' | 'success' | 'discovery';

/** A banner section that starts open and can be minimised to its title. */
const Banner = ({ appearance, title, children }: { appearance: Look; title: string; children: React.ReactNode }) => {
  const [open, setOpen] = useState(true);
  const body = (
    <Stack space="space.150">
      <Inline alignInline="end">
        <Button appearance="subtle" spacing="compact" onClick={() => setOpen(!open)}>{open ? '▴ Minimise' : '▾ Expand'}</Button>
      </Inline>
      {open ? children : null}
    </Stack>
  );
  // Warnings and errors keep Atlassian's yellow/red (they mean something); everything else is a Foretold note, never blue.
  if (appearance === 'warning' || appearance === 'error') return <SectionMessage appearance={appearance} title={title}>{body}</SectionMessage>;
  return <Note title={title}>{body}</Note>;
};

const quote = xcss({ borderLeftWidth: 'border.width.selected', borderLeftStyle: 'solid', borderLeftColor: 'color.border.warning', paddingLeft: 'space.100' });

const App = () => {
  const [h, setH] = useState<Health | null>(null);
  const [rp, setRp] = useState<Reproposal | null>(null);
  const [rb, setRb] = useState<RunbookView | null>(null);
  const [mt, setMt] = useState<Meeting | null>(null);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    call<{ health?: Health; reproposal?: Reproposal; runbook?: RunbookView; meeting?: Meeting; paused?: boolean }>('getDecision')
      .then((r) => { setH(r.health ?? null); setRp(r.reproposal ?? null); setRb(r.runbook ?? null); setMt(r.meeting ?? null); setPaused(r.paused === true); })
      .catch(() => setH(null));
  }, []);
  const showHealth = !!h && h.verdict !== 'quiet';
  if (!showHealth && !rp && !rb && !mt) return null;
  return (
    <Stack space="space.200">
      {paused ? <Text size="small" color="color.text.warning">Déjà Vu is paused by an admin: showing saved results; nothing new is analysed until it is resumed.</Text> : null}
      {mt ? <MeetingBanner m={mt} /> : null}
      {rb ? <RunbookBanner r={rb} /> : null}
      {rp ? <ReproposalBanner r={rp} /> : null}
      {showHealth ? <DecisionBanner h={h!} /> : null}
    </Stack>
  );
};

/** Item 19: action items on these meeting notes that are already tickets. */
const MeetingBanner = ({ m }: { m: Meeting }) => {
  const found = m.tasks.filter((t) => t.ticket && t.verdict !== 'new');
  return (
    <Banner appearance="information" title={`Déjà Vu: ${m.headline}`}>
      <Stack space="space.150">
        {found.map((t) => (
          <Stack key={t.task.id} space="space.050">
            <Text size="small"><Strong>{t.task.owner ? `${t.task.owner}: ` : ''}</Strong>{t.task.text}</Text>
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Text size="small">{t.verdict === 'possible' ? 'Possibly' : t.ticket!.done ? 'Already done in' : 'Already tracked in'}</Text>
              <Link href={t.ticket!.url} openNewTab>{`${t.ticket!.key} ${t.ticket!.title}`}</Link>
              <Lozenge appearance={brandLook(t.ticket!.done ? 'success' : 'inprogress')}>{t.ticket!.status}</Lozenge>
              {t.ticket!.assignee ? <Text size="small" color="color.text.subtlest">{t.ticket!.assignee}</Text> : null}
            </Inline>
          </Stack>
        ))}
        <Text size="small" color="color.text.subtlest">{m.judged === 'llm'
          ? `Matched by Déjà Vu AI against existing Jira work; ticket status and owner are from Jira. ${m.tasks.length - found.length} other action item${m.tasks.length - found.length === 1 ? ' looks' : 's look'} new. Checked ${m.at.slice(0, 16).replace('T', ' ')} UTC.`
          : `Not checked by AI (${m.note ?? 'unavailable'}): "possibly" means the ticket is the closest match, not that it is the same work. Checked ${m.at.slice(0, 16).replace('T', ' ')} UTC.`}</Text>
      </Stack>
    </Banner>
  );
};

/** Item 17: what history says about this runbook. Quotes are the incident's or postmortem's own words. */
const RunbookBanner = ({ r }: { r: RunbookView }) => (
  <Banner appearance={r.level} title={`Déjà Vu: ${r.headline}`}>
    <Stack space="space.150">
      {r.harms.map((x) => (
        <Stack key={x.source.key} space="space.075">
          {x.step && x.stepText ? <Text><Strong>{`Step ${x.step} says:`}</Strong> {x.stepText}</Text> : null}
          <Box xcss={quote}>
            <Text size="small"><Link href={x.source.url} openNewTab>{x.source.title}</Link>{x.source.date ? ` (${x.source.date})` : ''}{`: "${x.quote}"`}</Text>
          </Box>
          {x.stillThere && x.token ? <Text size="small">{`"${x.token}" is still in ${x.step ? 'that step' : 'this page'}.`}</Text> : null}
        </Stack>
      ))}
      {r.stale.map((n) => (
        <Text key={n.from} size="small">
          <Strong>{`${n.from} → ${n.to}`}</Strong>{`: renamed${n.on ? ` on ${n.on}` : ''}, and this page still says "${n.from}" ${n.count} time${n.count === 1 ? '' : 's'}. Commands that use the old name may no longer work. Source: `}<Link href={n.source.url} openNewTab>{n.source.title}</Link>
        </Text>
      ))}
      {r.fixes.length ? (
        <Stack space="space.075">
          <Text size="small"><Strong>Fixes to this runbook</Strong></Text>
          <RefList refs={r.fixes.map((f) => ({ key: f.key, title: f.title, url: f.url, status: f.done ? 'Done' : 'Open', note: f.done ? 'closed, but the step above is still here' : `open ${f.openDays} days` }))} />
        </Stack>
      ) : null}
      <Text size="small" color="color.text.subtlest">{`From the incidents, postmortems and tickets that cite this runbook. Checked ${r.at.slice(0, 16).replace('T', ' ')} UTC, when it or something citing it last changed.`}</Text>
      <AskDejaVu prompt="Is this runbook safe to follow? What went wrong when it was followed before, what was supposed to change, and what should be fixed on this page?" hint="Rovo reviews this runbook against its history." />
    </Stack>
  </Banner>
);

/** Item 16: this proposal brings back an idea the team rejected. Facts about the rejection come from that page. */
const ReproposalBanner = ({ r }: { r: Reproposal }) => (
  <Stack space="space.150">
    {r.matches.map((m) => (
      <Banner key={m.page.id} appearance={m.verdict === 'reproposes' ? 'warning' : 'information'} title={`Déjà Vu: ${headline(m)}`}>
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Link href={m.page.url} openNewTab>{m.page.title}</Link>
            <Lozenge appearance="removed">{m.rejection.date ? `Rejected ${m.rejection.date}` : 'Rejected'}</Lozenge>
          </Inline>
          {m.idea ? <Text><Strong>Same idea:</Strong> {m.idea}</Text> : null}
          {m.rejection.objections.length ? (
            <Stack space="space.050">
              <Text size="small"><Strong>Why it was rejected</Strong></Text>
              {m.rejection.objections.slice(0, 3).map((o) => <Box key={o} xcss={quote}><Text size="small">{o}</Text></Box>)}
            </Stack>
          ) : m.rejection.decision ? <Box xcss={quote}><Text size="small">{m.rejection.decision}</Text></Box> : null}
          {m.rejection.revisitWhen ? <Text size="small"><Strong>It said to revisit only when:</Strong> {m.rejection.revisitWhen}</Text> : null}
          {m.basis.length ? (
            <Stack space="space.075">
              <Text size="small"><Strong>What the rejection relied on</Strong></Text>
              <RefList refs={m.basis.map((b) => ({ key: b.key, title: b.title, url: b.url, status: b.status }))} max={4} />
            </Stack>
          ) : null}
          {m.differs && !/^nothing\.?$/i.test(m.differs) ? <Text size="small"><Strong>What is new this time:</Strong> {m.differs}</Text> : null}
          <Text size="small" color="color.text.subtlest">{m.verdict === 'reproposes'
            ? `Judged by Déjà Vu AI from the two proposals; the rejection details are quoted from the rejected page. Checked ${r.at.slice(0, 16).replace('T', ' ')} UTC.`
            : `Not judged by AI (${r.note ?? 'unavailable'}): the two pages only overlap in the services they touch. Checked ${r.at.slice(0, 16).replace('T', ' ')} UTC.`}</Text>
          <AskDejaVu prompt={`Does the proposal on this page re-propose "${m.page.title}", which was rejected? What were the reasons, are they still true, and what would need to change?`} hint="Rovo compares this proposal with the rejected one." />
        </Stack>
      </Banner>
    ))}
  </Stack>
);

/** Item 15: the decision's stated risk came true since it was written. */
const DecisionBanner = ({ h }: { h: Health }) => {
  const [open, setOpen] = useState(false);
  const met = h.conditions.filter((c) => c.met);
  const manual = h.conditions.filter((c) => !c.checkable);

  return (
    <Banner appearance={h.verdict === 'revisit' ? 'warning' : 'information'} title={`Déjà Vu: ${h.headline}`}>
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
        <Text size="small" color="color.text.subtlest">{`${h.revisitedAt ? `Counting incidents since this decision was last revisited on ${h.revisitedAt}. ` : ''}Revisited this decision? Add a line "Revisited: ${new Date().toISOString().slice(0, 10)}" to the page (or set its status to Superseded): this banner clears, and comes back only if a matching incident happens after that date.`}</Text>
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Button appearance="subtle" onClick={() => setOpen(true)}>Show details</Button>
          <AskDejaVu prompt={`Should we revisit the decision "${h.page.title}"? Which incidents since it was written match its stated risk, which revisit conditions are met, and what should we do now?`} hint="Rovo explains what changed since this decision and what to do." />
        </Inline>
        {/* Details open in a pop-up: the banner area has a fixed height and does not scroll. */}
        <ModalTransition>
          {open ? (
            <Modal onClose={() => setOpen(false)} width="large">
              <ModalHeader><ModalTitle>{h.page.title}</ModalTitle></ModalHeader>
              <ModalBody>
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
              </ModalBody>
              <ModalFooter><Button onClick={() => setOpen(false)}>Close</Button></ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
      </Stack>
    </Banner>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
