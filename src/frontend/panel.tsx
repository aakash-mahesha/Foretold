// Issue panel: "Has this happened before?" answered inside the issue, with the past fix, the open
// follow-up debt and the documents to read first. Every write is a button the user clicks (and confirms).

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Heading, Inline, Label, LineChart, Link, Lozenge, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition,
  SectionMessage, Select, Spinner, Stack, Strong, Text, Textfield, User, UserPicker, xcss,
} from '@forge/react';
import { call } from './call';
import { AskForetold } from './ask';
import type { DebtItem, Hit, RelatedResult } from '../core/match';
import type { Expert, ExpertResponse, FixDraft, TriageBrief, TriageCase } from '../core/triage';
import type { ProblemProposal } from '../core/problem';
import type { ApprovalView } from '../services/approval';
import type { ChangeRisk, RiskRef } from '../core/changerisk';
import type { FixTrail } from '../core/graph';
import { teamLine } from '../core/graph';
import { debtSummary, docPurpose, matchLabel, occurrenceRows, occurrencesSummary, promisedAfter, readableReasons, relatedSummary } from '../core/explain';
import { BrandCard, BrandHeader, brandLook, BrandTitle, flowRow, Note } from './theme';

const ordinal = (n: number) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 >= 11 && n % 100 <= 13) || n % 10 > 3 ? 0 : n % 10]}`;
const day = (iso?: string) => (iso ? iso.slice(0, 10) : '');
const statusLozenge = (h: Hit) => (h.status === 'done' ? 'success' : h.status === 'inprogress' ? 'inprogress' : 'new');

const rowBox = flowRow;
const short = (t: string, n = 80) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);

/** The raw match evidence, readable, shown only on request. */
function Why({ hit }: { hit: Hit }) {
  return <Text size="small" color="color.text.subtlest">{`Why it matched: ${readableReasons(hit).join(' · ')}`}</Text>;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Stack space="space.100">
      <BrandTitle>{title}</BrandTitle>
      {children}
    </Stack>
  );
}

const STATE_LABEL: Record<TriageCase['state'], { text: string; look: 'new' | 'inprogress' | 'moved' | 'success' | 'removed' }> = {
  new: { text: 'New', look: 'new' },
  'awaiting-expert': { text: 'Waiting for an expert', look: 'moved' },
  'awaiting-approval': { text: 'Waiting for the scrum master', look: 'inprogress' },
  done: { text: 'Done', look: 'success' },
  dismissed: { text: 'Dismissed', look: 'removed' },
};
const ANSWER_LABEL: Record<ExpertResponse['answer'], string> = { same: 'same problem, taking it', related: 'related, different cause', 'not-mine': 'not mine' };

/** The triage case: who is asked, who answered what, and the viewer's own answer buttons. */
function CaseCard(p: {
  tcase: TriageCase; me: string; busy: boolean; picking: boolean; suggest?: string;
  setPicking: (v: boolean) => void; setSuggest: (v?: string) => void; answer: (a: ExpertResponse['answer']) => void;
}) {
  const c = p.tcase;
  const mine = c.responses.find((r) => r.accountId === p.me);
  const open = c.state === 'awaiting-expert' || c.state === 'awaiting-approval';
  const isExpert = c.experts.some((e) => e.accountId === p.me);
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center">
        <Text><Strong>Triage case</Strong></Text>
        <Lozenge appearance={brandLook(STATE_LABEL[c.state].look)}>{STATE_LABEL[c.state].text}</Lozenge>
      </Inline>
      <Text size="small"><Strong>Asked</Strong></Text>
      {c.experts.map((e) => (
        <Inline key={e.accountId ?? e.name} space="space.100" alignBlock="center" shouldWrap>
          {e.accountId ? <User accountId={e.accountId} /> : <Text>{e.name}</Text>}
          <Text size="small">{e.reasons.join('; ')}</Text>
        </Inline>
      ))}
      {c.responses.length ? (
        <Stack space="space.050">
          <Text size="small"><Strong>Answers</Strong></Text>
          {c.responses.map((r) => <Text key={r.accountId} size="small">{`${r.name ?? 'Someone'}: ${ANSWER_LABEL[r.answer]} · ${r.at.slice(0, 16).replace('T', ' ')} UTC`}</Text>)}
        </Stack>
      ) : null}
      {c.state === 'awaiting-approval' && c.owner ? <SectionMessage appearance="success"><Text>{`${c.owner.name ?? 'An expert'} took it. The fix-ticket draft is attached below, ready for the scrum master to approve into a sprint.`}</Text></SectionMessage> : null}
      {open ? (
        <Stack space="space.100">
          <Text size="small">{`${mine ? `Your answer: ${ANSWER_LABEL[mine.answer]}. You can change it.` : isExpert ? 'You were asked: have you seen this before?' : 'Have you seen this before? Your answer is recorded as you.'}`}</Text>
          <Inline space="space.100" shouldWrap>
            <Button isDisabled={p.busy} onClick={() => p.answer('same')}>Same problem, I'll take it</Button>
            <Button isDisabled={p.busy} onClick={() => p.answer('related')}>Related, different cause</Button>
            <Button appearance="subtle" isDisabled={p.busy} onClick={() => p.setPicking(!p.picking)}>Not mine…</Button>
          </Inline>
          {p.picking ? (
            <Stack space="space.100">
              <UserPicker label="Who should look at this instead? (optional)" name="suggest" onChange={(u: any) => p.setSuggest(u?.id ?? undefined)} />
              <Button isDisabled={p.busy} onClick={() => p.answer('not-mine')}>{p.suggest ? 'Not mine, ask them' : 'Not mine'}</Button>
            </Stack>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  );
}

/**
 * Scrum master approval: once an expert took the case, create the fix ticket (or move the open promise that already
 * covers it) into a sprint of the target project, or the backlog. Every write runs as the person clicking.
 */
function ApprovalCard({ tcase, onDone }: { tcase: TriageCase; onDone: (c: TriageCase) => void }) {
  const [view, setView] = useState<ApprovalView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState('');
  const [assignee, setAssignee] = useState<string | undefined>(undefined);
  const [sprint, setSprint] = useState<number | undefined>(undefined);
  const [done, setDone] = useState<{ key: string; url: string; created: boolean; sprint?: string; linked: string[] } | null>(null);

  useEffect(() => {
    if (tcase.state !== 'awaiting-approval') return;
    call<{ approval?: ApprovalView; error?: string }>('getApproval').then((r) => {
      if (r.error || !r.approval) return setError(r.error ?? 'Could not load the approval.');
      setView(r.approval); setTitle(r.approval.defaults.title); setAssignee(r.approval.defaults.assigneeId);
      const active = r.approval.boards.flatMap((b) => b.sprints).find((x) => x.state === 'active');
      setSprint(active?.id);
    });
  }, [tcase.state]);

  if (tcase.state === 'done' && tcase.approval?.createdKey) {
    return <SectionMessage appearance="success"><Text>{`Approved: ${tcase.approval.createdKey}${tcase.approval.sprintId ? ' is in the sprint' : ' is in the backlog'}. Triage of this issue is done.`}</Text></SectionMessage>;
  }
  if (tcase.state !== 'awaiting-approval') return null;
  if (error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!view) return <Spinner size="small" />;

  const sprints = view.boards.flatMap((b) => b.sprints.map((x) => ({ label: `${x.name}${x.state === 'active' ? ' (active)' : ''} · ${b.board}`, value: x.id })));
  const options = [...sprints, { label: 'Backlog (no sprint)', value: -1 }];
  const chosen = options.find((o) => o.value === (sprint ?? -1));
  const canSprint = sprint === undefined || view.permissions.manageSprints;
  const blocked = !canSprint ? 'Adding to a sprint needs the Manage sprints permission. Choose the backlog, or ask your scrum master.' : undefined;

  const go = async (reuse: boolean) => {
    setBusy(true); setError(null);
    const r = await call<{ result?: { key: string; url: string; created: boolean; sprint?: string; linked: string[]; case: TriageCase }; error?: string }>('approveFix', { title, assigneeId: assignee, sprintId: sprint, reuse });
    setBusy(false);
    if (r.error || !r.result) return setError(r.error ?? 'Could not approve.');
    setDone(r.result); onDone(r.result.case);
  };
  const drop = async () => {
    setBusy(true); setError(null);
    const r = await call<{ case?: TriageCase; error?: string }>('dismissCase');
    setBusy(false);
    if (r.error || !r.case) return setError(r.error ?? 'Could not dismiss.');
    onDone(r.case);
  };

  if (done) {
    return (
      <SectionMessage appearance="success">
        <Text>{`${done.created ? 'Created' : 'Moved'} `}<Link href={done.url} openNewTab>{done.key}</Link>{`${done.sprint ? ` into ${done.sprint}` : ' (backlog)'}${done.linked.length ? `, linked to ${done.linked.join(', ')}` : ''}.`}</Text>
      </SectionMessage>
    );
  }
  return (
    <Stack space="space.100">
      <Text><Strong>Approve the fix ticket</Strong></Text>
      <Label labelFor="dv-title">Title</Label>
      <Textfield id="dv-title" name="title" value={title} onChange={(e: any) => setTitle(e.target.value)} />
      <Text size="small">{`Project: ${view.defaults.project}`}</Text>
      <UserPicker label="Assignee" name="assignee" defaultValue={view.defaults.assigneeId} onChange={(u: any) => setAssignee(u?.id ?? undefined)} />
      <Label labelFor="dv-sprint">Sprint</Label>
      <Select inputId="dv-sprint" name="sprint" options={options} value={chosen} onChange={(o: any) => setSprint(o?.value === -1 || o === null ? undefined : o.value)} />
      {!sprints.length ? <Text size="small" color="color.text.subtlest">{`${view.defaults.project} has no scrum board with an open sprint: the ticket goes to the backlog.`}</Text> : null}
      {view.defaults.reuseKey ? <Note><Text>{`${view.defaults.reuseKey} is an open promise that already covers this fix. Moving it avoids a duplicate ticket.`}</Text></Note> : null}
      {blocked ? <Note tone="warning"><Text>{blocked}</Text></Note> : null}
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
      <Inline space="space.100" shouldWrap alignBlock="center">
        {view.defaults.reuseKey ? <Button isDisabled={busy || !!blocked} onClick={() => go(true)}>{`Move ${view.defaults.reuseKey} ${sprint !== undefined ? 'into the sprint' : 'to the assignee'}`}</Button> : null}
        <Button isDisabled={busy || !!blocked || !view.permissions.createIssues || !title.trim()} onClick={() => go(false)}>Create new ticket</Button>
        <Button appearance="subtle" isDisabled={busy} onClick={drop}>Dismiss</Button>
        {busy ? <Spinner size="small" /> : null}
      </Inline>
      {!view.permissions.createIssues ? <Text size="small" color="color.text.subtlest">{`You cannot create issues in ${view.defaults.project}.`}</Text> : null}
    </Stack>
  );
}

/**
 * Triage: a short brief (capped Forge LLM, else a free template), who to ask, and a draft fix ticket.
 * The brief is written when the issue is created or changed and shown here as stored; opening the panel only
 * reads it. A brief is written on a click only for an issue that has none yet. The draft is written on a click.
 */
function Triage() {
  const [brief, setBrief] = useState<{ brief: TriageBrief; experts: Expert[]; note?: string } | null>(null);
  const [draft, setDraft] = useState<{ draft: FixDraft; note?: string } | null>(null);
  const [busy, setBusy] = useState<'brief' | 'draft' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The date matters: a brief is kept while the evidence is the same, so day counts in it ("170 days overdue") date from then.
  const written = (at?: string) => (at ? ` on ${at.slice(0, 10)}` : '');
  const source = (x: { source: string; model?: string; at?: string }) => (x.source === 'llm' ? `Written by AI (${x.model ?? 'Forge LLM'})${written(x.at)} from the evidence below` : `Template${written(x.at)} from the evidence below`);

  const [checked, setChecked] = useState(false);
  const [notApplicable, setNotApplicable] = useState(false); // change requests: the change-risk card replaces triage
  const getBrief = async (create: boolean) => {
    setBusy('brief'); setError(null);
    const r = await call<{ brief?: TriageBrief; experts?: Expert[]; note?: string; error?: string; missing?: boolean; notApplicable?: boolean }>('getTriageBrief', { create });
    setBusy(null); setChecked(true);
    if (r.notApplicable) return setNotApplicable(true);
    if (r.missing) return;
    if (r.error || !r.brief) return setError(r.error ?? 'No brief.');
    setBrief({ brief: r.brief, experts: r.experts ?? [], note: r.note });
  };
  useEffect(() => { getBrief(false); loadCase(); }, []);

  // ---- triage case: suggested experts answer here (or in Rovo) ----
  const [tcase, setCase] = useState<TriageCase | null>(null);
  const [me, setMe] = useState<string>('');
  const [picking, setPicking] = useState(false);
  const [suggest, setSuggest] = useState<string | undefined>(undefined);
  const loadCase = async () => {
    const r = await call<{ case?: TriageCase | null; me?: string; error?: string }>('getCase');
    if (r.error) return setError(r.error);
    setCase(r.case ?? null); setMe(r.me ?? '');
  };
  const answer = async (a: ExpertResponse['answer']) => {
    setBusy('brief'); setError(null);
    const r = await call<{ case?: TriageCase; draft?: { draft: FixDraft; note?: string }; error?: string }>('respondToTriage', { answer: a, suggest: a === 'not-mine' ? suggest : undefined });
    setBusy(null);
    if (r.error || !r.case) return setError(r.error ?? 'Could not record the answer.');
    setCase(r.case); setPicking(false); setSuggest(undefined);
    if (r.draft) setDraft(r.draft);
  };
  const getDraft = async () => {
    setBusy('draft'); setError(null);
    const r = await call<{ draft?: FixDraft; note?: string; error?: string }>('getFixDraft', {});
    setBusy(null);
    if (r.error || !r.draft) return setError(r.error ?? 'No draft.');
    setDraft({ draft: r.draft, note: r.note });
  };

  if (notApplicable) return null;
  return (
    <Section title="Triage">
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
      {!brief ? (
        <Inline space="space.100" alignBlock="center">
          {checked ? <Button isDisabled={!!busy} onClick={() => getBrief(true)}>Write triage brief</Button> : null}
          {busy === 'brief' ? <Spinner size="small" /> : null}
        </Inline>
      ) : (
        <Stack space="space.100">
          {brief.brief.text.split('\n').filter(Boolean).map((line, i) => <Text key={i}>{line}</Text>)}
          <Text size="small" color="color.text.subtlest">{`${source(brief.brief)}${brief.note ? ` · ${brief.note}` : ''}`}</Text>
          {tcase ? <Stack space="space.150"><CaseCard tcase={tcase} me={me} busy={!!busy} picking={picking} setPicking={setPicking} setSuggest={setSuggest} suggest={suggest} answer={answer} /><ApprovalCard tcase={tcase} onDone={setCase} /></Stack>
            : brief.experts.length ? (
            <Stack space="space.050">
              <Text><Strong>Who to ask</Strong></Text>
              {brief.experts.map((e) => <Text key={e.name} size="small">{`${e.name} — ${e.reasons.join('; ')}`}</Text>)}
            </Stack>
          ) : null}
          {!draft ? (
            <Inline space="space.100" alignBlock="center">
              <Button isDisabled={!!busy} onClick={getDraft}>Draft fix ticket</Button>
              {busy === 'draft' ? <Spinner size="small" /> : null}
            </Inline>
          ) : (
            <Stack space="space.050">
              <Text><Strong>{`Draft: ${draft.draft.title}`}</Strong></Text>
              {draft.draft.reuseKey ? <Note><Text>{`${draft.draft.reuseKey} is an open promise that already covers this fix: reuse it rather than creating a duplicate.`}</Text></Note> : null}
              {draft.draft.description.split('\n').filter(Boolean).map((line, i) => <Text key={i} size="small">{line}</Text>)}
              {draft.draft.steps.map((st, i) => <Text key={`s${i}`} size="small">{`${i + 1}. ${st}`}</Text>)}
              <Text size="small" color="color.text.subtlest">{`${source(draft.draft)}${draft.note ? ` · ${draft.note}` : ''} · Draft only: nothing is created until the scrum master approves it above.`}</Text>
            </Stack>
          )}
        </Stack>
      )}
    </Section>
  );
}

/**
 * Change-risk memory (item 10), for the approvers of a JSM change request: what the team's own history says about
 * this change, each reason with its source. Shown on Change requests only. Read only: never sets the Change risk field.
 */
/**
 * Hand-off (item 7), on an open fix ticket such as FERN-24: preview the history Foretold would write into the
 * description, then (after a confirm dialog) write it, and optionally assign the ticket to the Jira Coding Agent,
 * which reads the description. Both writes run as the viewer; the buttons are off when they may not edit or assign.
 */
interface HandoffView {
  key: string; title: string; applies: boolean; sections: { heading: string; lines: string[] }[];
  canEdit: boolean; canAssign: boolean; agent?: { accountId: string; name: string }; assignee?: string; notes: string[];
}
function HandoffCard() {
  const [v, setV] = useState<HandoffView | null>(null);
  const [preview, setPreview] = useState(false);
  const [confirm, setConfirm] = useState<null | 'write' | 'assign'>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  useEffect(() => { call<{ view?: HandoffView }>('getHandoff').then((r) => setV(r.view ?? null)).catch(() => setV(null)); }, []);
  if (!v || !v.applies) return null;
  const agent = v.agent?.name ?? 'Jira Coding Agent';
  const run = async () => {
    const assign = confirm === 'assign';
    setBusy(true); setConfirm(null);
    const r = await call<{ ok?: boolean; assigned?: boolean; agent?: string; error?: string }>('applyHandoff', { assign });
    setBusy(false);
    setDone(r.error ? { kind: 'error', text: r.error } : { kind: 'success', text: `The history is in ${v.key}'s description${r.assigned ? `, and ${v.key} is assigned to ${r.agent}. Next: reload the issue, open Agent sessions and start ${r.agent} on your repository` : '. Reload the issue to see it'}.` });
  };
  return (
    <Section title="Hand off with the history">
      <Text>{`Whoever picks up ${v.key} (a person or ${agent}) reads its description. Foretold can write what failed before, the stop-gaps not to repeat, and the limits your decisions set, into it.`}</Text>
      {v.notes.map((n) => <Note key={n} tone="warning"><Text size="small">{n}</Text></Note>)}
      {done ? (done.kind === 'error' ? <SectionMessage appearance="error"><Text>{done.text}</Text></SectionMessage> : <Note title="Done"><Text>{done.text}</Text></Note>) : null}
      <Inline space="space.100" shouldWrap>
        <Button appearance="subtle" onClick={() => setPreview(!preview)}>{preview ? 'Hide the history' : `Preview the history (${v.sections.reduce((n, x) => n + x.lines.length, 0)} lines)`}</Button>
        <Button isDisabled={busy || !v.canEdit || !v.sections.length} onClick={() => setConfirm('write')}>Write the history</Button>
        {v.agent ? <Button isDisabled={busy || !v.canEdit || !v.canAssign || !v.sections.length} onClick={() => setConfirm('assign')}>{`Write it and assign to ${agent}`}</Button> : null}
      </Inline>
      {preview ? (
        <Stack space="space.150">
          {v.sections.length ? v.sections.map((sec) => (
            <Stack key={sec.heading} space="space.050">
              <Text weight="bold">{sec.heading}</Text>
              {sec.lines.map((l, i) => <Box key={i} xcss={rowBox}><Text size="small">{l}</Text></Box>)}
            </Stack>
          )) : <Text size="small" color="color.text.subtlest">Nothing to write: no history is visible to you for this ticket.</Text>}
        </Stack>
      ) : null}
      <ModalTransition>
        {confirm ? (
          <Modal onClose={() => setConfirm(null)}>
            <ModalHeader><ModalTitle>{confirm === 'assign' ? `Hand ${v.key} to ${agent}?` : `Write the history into ${v.key}?`}</ModalTitle></ModalHeader>
            <ModalBody>
              <Text>{`Foretold will add a section "History for whoever fixes this" at the end of ${v.key}'s description, as you (an earlier Foretold section is replaced; the rest of the description stays).${confirm === 'assign' ? ` Then it assigns ${v.key} to ${agent}${v.assignee ? `, instead of ${v.assignee}` : ''}. To start it, open Agent sessions on the ticket and start ${agent} on your repository: it works from this description.` : ''}`}</Text>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setConfirm(null)}>Cancel</Button>
              <Button isDisabled={busy} onClick={run}>{confirm === 'assign' ? 'Write and assign' : 'Write the history'}</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Section>
  );
}

function ChangeRiskCard() {
  const [risk, setRisk] = useState<(ChangeRisk & { hidden: number }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { call<{ risk?: (ChangeRisk & { hidden: number }) | null }>('getChangeRisk').then((r) => setRisk(r.risk ?? null)).catch(() => setRisk(null)); }, []);
  if (!risk) return null;
  const recheck = async () => {
    setBusy(true); setError(null);
    const r = await call<{ risk?: (ChangeRisk & { hidden: number }) | null; error?: string }>('recheckChangeRisk');
    setBusy(false);
    if (r.error) setError(r.error); else if (r.risk) setRisk(r.risk);
  };
  const tone = risk.level === 'high' ? 'warning' : 'info';
  const badge = risk.level === 'high' ? 'High risk' : risk.level === 'medium' ? 'Medium risk' : 'Low risk';
  const refLink = (ref: RiskRef) => <Link key={ref.key} href={ref.url} openNewTab>{/^[A-Z][A-Z0-9]+-\d+$/.test(ref.key) ? `${ref.key} ${short(ref.title, 60)}` : short(ref.title, 70)}</Link>;
  return (
    <Section title="Change risk from your history">
      <BrandCard title={risk.headline} tone={tone} badge={badge}>
        <Stack space="space.100">
          {risk.reasons.map((r, i) => (
            <Box key={i} xcss={rowBox}>
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Lozenge appearance={brandLook(r.level === 'high' ? 'removed' : 'moved')}>{r.level === 'high' ? 'High' : 'Medium'}</Lozenge>
                  <Text size="small">{r.text}</Text>
                </Inline>
                {r.quote ? <Text size="small" color="color.text.subtle">{`“${r.quote}”`}</Text> : null}
                <Inline space="space.100" shouldWrap>{r.refs.map(refLink)}</Inline>
              </Stack>
            </Box>
          ))}
          {risk.follows.length ? <Inline space="space.100" alignBlock="center" shouldWrap><Lozenge appearance="success">Follows</Lozenge>{risk.follows.map(refLink)}</Inline> : null}
          {risk.timing ? <Text size="small">{`Timing: ${risk.timing.text}`}</Text> : null}
        </Stack>
      </BrandCard>
      {error ? <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage> : null}
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Text size="small" color="color.text.subtlest">{`For the change approvers. Read only: Foretold does not set this request's Change risk field. Assessed ${risk.at.slice(0, 16).replace('T', ' ')} UTC from your incidents, postmortems, decisions and written rules${risk.hidden ? `; ${risk.hidden} item${risk.hidden > 1 ? 's' : ''} you cannot open ${risk.hidden > 1 ? 'are' : 'is'} left out` : ''}.`}</Text>
        <Button appearance="subtle" spacing="compact" isDisabled={busy} onClick={recheck}>Re-check</Button>
      </Inline>
    </Section>
  );
}

/** JSM problem management: propose a Problem once the same incident has happened N times, or link to the existing one. */
function ProblemCard({ issueKey }: { issueKey: string }) {
  const [p, setP] = useState<ProblemProposal | null>(null);
  const [preview, setPreview] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ kind: 'success' | 'error'; text: string; url?: string } | null>(null);
  const load = () => { call<{ proposal?: ProblemProposal }>('getProblem').then((r) => setP(r.proposal ?? null)).catch(() => setP(null)); };
  useEffect(load, []);
  if (!p || p.state === 'below-threshold' || p.state === 'not-an-incident') return null;

  const create = async () => {
    setBusy(true);
    const r = await call<{ key?: string; url?: string; linked?: string[]; error?: string }>('createProblem');
    setBusy(false); setConfirm(false);
    setDone(r.error ? { kind: 'error', text: r.error } : { kind: 'success', text: `Created ${r.key} and linked ${r.linked?.length ?? 0} incidents to it.`, url: r.url });
    if (!r.error) load();
  };
  const link = async () => {
    setBusy(true);
    const r = await call<{ key?: string; linked?: string[]; error?: string }>('linkToProblem');
    setBusy(false);
    setDone(r.error ? { kind: 'error', text: r.error } : { kind: 'success', text: `Linked ${r.linked?.join(', ')} to ${r.key}.` });
    if (!r.error) load();
  };

  return (
    <Section title="Problem management">
      {done ? <SectionMessage appearance={done.kind}><Text>{done.text} {done.url ? <Link href={done.url} openNewTab>Open it</Link> : null}</Text></SectionMessage> : null}
      {p.state === 'linked' && p.existing ? (
        <Stack space="space.100">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text>Known problem:</Text>
            <Link href={p.existing.url} openNewTab>{`${p.existing.key} ${p.existing.title}`}</Link>
            <Lozenge appearance={brandLook(p.existing.done ? 'success' : 'inprogress')}>{p.existing.status}</Lozenge>
          </Inline>
          {p.existing.done ? <Text size="small">That problem is closed, but the failure came back: consider reopening it.</Text> : null}
          {p.unlinked.length ? <Button isDisabled={busy} onClick={link}>{`Link ${p.unlinked.join(', ')} to ${p.existing.key}`}</Button> : <Text size="small" color="color.text.subtlest">Every occurrence is linked to it.</Text>}
        </Stack>
      ) : p.draft ? (
        <Note title={`This is occurrence ${p.occurrence}: time for a Problem record`}>
          <Stack space="space.100">
            <Text>{`It has happened ${p.occurrence} times (Foretold proposes a Problem from ${p.threshold}). A Problem links all ${p.draft.incidents.length} incidents and holds the root-cause work, so the next occurrence is not treated as new.`}</Text>
            <Text><Strong>{p.draft.summary}</Strong></Text>
            {preview ? p.draft.sections.map((sec) => (
              <Stack key={sec.heading} space="space.025">
                <Text size="small"><Strong>{sec.heading}</Strong></Text>
                {sec.lines.map((l, i) => <Text key={i} size="small">{`• ${l}`}</Text>)}
              </Stack>
            )) : null}
            <Inline space="space.100" shouldWrap>
              <Button isDisabled={busy} onClick={() => setConfirm(true)}>{`Create Problem and link ${p.draft.incidents.length} incidents`}</Button>
              <Button appearance="subtle" onClick={() => setPreview(!preview)}>{preview ? 'Hide draft' : 'Preview draft'}</Button>
            </Inline>
          </Stack>
        </Note>
      ) : null}
      <ModalTransition>
        {confirm && p.draft ? (
          <Modal onClose={() => setConfirm(false)}>
            <ModalHeader><ModalTitle>Create this Problem?</ModalTitle></ModalHeader>
            <ModalBody>
              <Text>{`Foretold will create a Problem in ${issueKey.split('-')[0]} as you, titled "${p.draft.summary}", and link ${p.draft.incidents.join(', ')} to it ("causes"). The description lists the incidents, fixes, open promises and decisions, each with its link.`}</Text>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setConfirm(false)}>Cancel</Button>
              <Button isDisabled={busy} onClick={create}>Create Problem</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Section>
  );
}

/** Portal deflection: publish this incident to the customer portal as a known issue (adds the label known-issue). */
function PortalToggle() {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { call<{ published?: boolean }>('getPublished').then((r) => setOn(!!r.published)).catch(() => setOn(null)); }, []);
  if (on === null) return null;
  const flip = async () => {
    setBusy(true);
    const r = await call<{ ok?: boolean; error?: string }>('setPublished', { on: !on });
    setBusy(false);
    if (r.error) return setMsg(r.error);
    setOn(!on);
    setMsg(!on ? 'Published: customers see it on the portal request form within a minute.' : 'Removed from the portal.');
  };
  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Button isDisabled={busy} onClick={flip}>{on ? 'Remove from customer portal' : 'Show on customer portal as a known issue'}</Button>
      <Text size="small" color="color.text.subtlest">{msg ?? (on ? 'Customers see the title, the workaround section and the report count.' : 'Customers raising the same problem see it and its workaround instead of opening another request.')}</Text>
    </Inline>
  );
}

/** How soon the problem came back after each occurrence: a falling line means it returns faster. */
/** Teamwork Graph: where the promised fix really stands (linked pull requests) and who owns it. */
const TRAIL_LOZENGE: Record<FixTrail['state'], { text: string; appearance: 'removed' | 'success' | 'inprogress' | 'default' }> = {
  stalled: { text: 'fix stalled', appearance: 'removed' },
  declined: { text: 'fix dropped', appearance: 'removed' },
  'merged-not-closed': { text: 'code shipped, promise open', appearance: 'success' },
  'in-review': { text: 'fix in review', appearance: 'inprogress' },
  'no-code': { text: 'no code yet', appearance: 'default' },
};
function FixTrailLine({ t }: { t: FixTrail }) {
  const l = TRAIL_LOZENGE[t.state];
  const team = teamLine(t.team);
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={l.appearance}>{l.text}</Lozenge>
        <Text size="small">{t.line}</Text>
      </Inline>
      {t.prs.length ? (
        <Inline space="space.100" shouldWrap>
          {t.prs.slice(0, 3).map((p, i) => (p.url ? <Link key={i} href={p.url} openNewTab>{`${p.id ? `#${p.id.replace(/^#/, '')} ` : ''}${short(p.title, 50)} (${p.status.toLowerCase()})`}</Link> : <Text key={i} size="small">{`${short(p.title, 50)} (${p.status.toLowerCase()})`}</Text>))}
        </Inline>
      ) : null}
      {team ? <Text size="small" color="color.text.subtle">{team}</Text> : null}
      <Text size="small" color="color.text.subtlest">From Teamwork Graph</Text>
    </Stack>
  );
}

function ComebackChart({ res }: { res: RelatedResult }) {
  const all = [...res.recurrence.items.map((h) => ({ key: h.key, at: h.occurredAt })), { key: res.query.key, at: res.query.occurredAt }]
    .sort((a, b) => a.at.localeCompare(b.at));
  const data = all.slice(1).map((x, i) => ({ occurrence: x.key, days: Math.round((Date.parse(x.at) - Date.parse(all[i].at)) / 86_400_000), series: 'Days since the previous occurrence' }));
  if (data.length < 2) return null;
  return <LineChart data={data} xAccessor="occurrence" yAccessor="days" colorAccessor="series" title="Days between occurrences" height={180} hideMenu />;
}

const App = () => {
  const [res, setRes] = useState<RelatedResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [confirm, setConfirm] = useState<DebtItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState(false);
  const [showRelated, setShowRelated] = useState(false);

  const [waiting, setWaiting] = useState<'indexing' | 'unconfigured' | null>(null);
  const [analysedAt, setAnalysedAt] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const load = () => {
    setError(null);
    call<{ result?: RelatedResult; analysedAt?: string; error?: string; indexing?: boolean; unconfigured?: boolean; paused?: boolean }>('getRelated')
      .then((r) => {
        if (r.error) return setError(r.error);
        if (r.indexing) return setWaiting('indexing');
        if (r.unconfigured) return setWaiting('unconfigured');
        setWaiting(null); setRes(r.result ?? null); setAnalysedAt(r.analysedAt ?? null); setPaused(r.paused === true);
      })
      .catch((e) => setError(String(e)));
  };
  useEffect(load, []);
  const [trails, setTrails] = useState<Record<string, FixTrail>>({});
  useEffect(() => {
    const keys = (res?.debt ?? []).filter((d) => d.promised !== false).map((d) => d.key);
    if (!keys.length) return;
    call<{ trails?: FixTrail[] }>('getFixTrails', { keys })
      .then((r) => setTrails(Object.fromEntries((r.trails ?? []).map((t) => [t.key, t]))))
      .catch(() => undefined);
  }, [res]);

  if (waiting === 'indexing') return <Note title="Foretold is indexing this site"><Text>The first index of your history is being built in the background. Reopen this issue in a minute or two.</Text></Note>;
  if (waiting === 'unconfigured') return <Note title="Foretold is not set up yet"><Text>A Jira admin can choose what to index under Apps → Foretold (or click "Use demo settings" there).</Text></Note>;
  if (error) return <SectionMessage appearance="error" title="Foretold could not check this issue"><Text>{error}</Text></SectionMessage>;
  if (!res) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Looking for earlier occurrences…</Text></Inline>;

  const rec = res.recurrence;
  // Promised for this problem vs. open work only reached through a shared document (stored results without the flag count as promised).
  const promised = res.debt.filter((d) => d.promised !== false);
  const nearby = res.debt.filter((d) => d.promised === false);
  const rows = occurrenceRows(rec.items, res.query);
  // Postmortems first, then the pages to read (runbooks, decisions, designs).
  const docs = [...res.postmortems.slice(0, 2), ...res.background.slice(0, 4)];
  const unlinked = rec.items.filter((h) => !h.reasons.some((r) => r.text.startsWith('linked in Jira')));

  const recheck = async () => {
    setBusy(true);
    const r = await call<{ result?: RelatedResult; analysedAt?: string; error?: string }>('recheck');
    setBusy(false);
    if (r.error) return setNotice({ kind: 'error', text: r.error });
    setRes(r.result ?? null); setAnalysedAt(r.analysedAt ?? null);
    setNotice({ kind: 'success', text: 'Checked again just now.' });
  };
  const linkAll = async () => {
    setBusy(true);
    const r = await call<{ ok?: boolean; linked?: string[]; error?: string }>('linkRepeats', { keys: unlinked.map((h) => h.key) });
    setBusy(false);
    setNotice(r.error ? { kind: 'error', text: r.error } : { kind: 'success', text: `Linked ${r.linked?.length ?? 0} past occurrence(s) to ${res.query.key}.` });
    if (!r.error) load();
  };
  const doEscalate = async () => {
    if (!confirm) return;
    setBusy(true);
    const r = await call<{ ok?: boolean; mentioned?: string; days?: number; error?: string }>('escalate', { actionKey: confirm.key });
    setBusy(false);
    setConfirm(null);
    setNotice(r.error ? { kind: 'error', text: r.error } : { kind: 'success', text: `Escalated ${confirm.key}${r.mentioned ? ` to ${r.mentioned}` : ''}: a comment was added.` });
  };

  return (
    <Stack space="space.200">
      {notice ? <SectionMessage appearance={notice.kind === 'success' ? 'success' : 'error'}><Text>{notice.text}</Text></SectionMessage> : null}

      <ChangeRiskCard />
      <HandoffCard />

      {rec.count ? (
        <BrandHeader
          title={`${ordinal(rec.count)} occurrence`}
          subtitle={`First seen ${day(rec.firstSeen)}. ${promised.length ? `${promised.length} follow-up${promised.length > 1 ? 's' : ''} from earlier postmortems ${promised.length > 1 ? 'are' : 'is'} still open.` : 'No open follow-ups from earlier postmortems.'}`}
        >
          {rec.last90Days > 1 ? <Lozenge appearance="accent-lime">{`${rec.last90Days} in the last 90 days`}</Lozenge> : null}
          {promised.length ? <Lozenge appearance="moved">{`${promised.length} promise${promised.length > 1 ? 's' : ''} open`}</Lozenge> : null}
        </BrandHeader>
      ) : res.query.kind === 'incident' ? (
        <Note title="No earlier incident with the same cause"><Text>Related history, if any, is listed below.</Text></Note>
      ) : null}

      {rec.items.length >= 2 ? <ComebackChart res={res} /> : null}

      <AskForetold facts={{ key: res.query.key, mode: res.query.kind === 'incident' ? 'incident' : 'other', priorRepeats: rec.items.length, openPromises: promised.length }} />

      {rec.count || res.debt.length ? <Triage /> : null}

      {res.query.kind === 'incident' && rec.count ? <ProblemCard issueKey={res.query.key} /> : null}
      {res.query.kind === 'incident' ? <PortalToggle /> : null}

      {promised.length ? (
        <Section title="Promised fixes that are not done">
          <Text size="small">{debtSummary(promised)}</Text>
          {promised.map((d) => (
            <Box key={d.id} xcss={rowBox}>
              <Stack space="space.075">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Link href={d.url} openNewTab>{d.key}</Link>
                  <Text size="small">{short(d.title)}</Text>
                </Inline>
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  {d.overdueDays ? <Lozenge appearance="removed">{`${d.overdueDays} days overdue`}</Lozenge> : <Lozenge appearance="moved">{`open ${d.ageDays} days`}</Lozenge>}
                  {d.statusText ? <Lozenge appearance={brandLook(statusLozenge(d))}>{d.statusText}</Lozenge> : null}
                  <Text size="small" color="color.text.subtle">{`${d.assignee?.name ?? 'Unassigned'}${promisedAfter(d.via) ? ` · promised after ${promisedAfter(d.via)}` : ''}`}</Text>
                  <Button appearance="subtle" spacing="compact" isDisabled={busy} onClick={() => setConfirm(d)}>Escalate</Button>
                </Inline>
                {trails[d.key] ? <FixTrailLine t={trails[d.key]} /> : null}
                {why ? <Why hit={d} /> : null}
              </Stack>
            </Box>
          ))}
        </Section>
      ) : null}

      {nearby.length ? (
        <Section title="Also open on the same system">
          <Text size="small" color="color.text.subtlest">Open work from other problems, connected through a shared page. Not promised for this one.</Text>
          {nearby.map((d) => (
            <Box key={d.id} xcss={rowBox}>
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Link href={d.url} openNewTab>{d.key}</Link>
                <Text size="small">{short(d.title)}</Text>
                <Text size="small" color="color.text.subtle">{`${d.assignee?.name ?? 'Unassigned'} · open ${d.ageDays} days`}</Text>
              </Inline>
            </Box>
          ))}
        </Section>
      ) : null}

      {rows.length ? (
        <Section title="How it was fixed before">
          <Text size="small">{occurrencesSummary(rows)}</Text>
          {rows.map((r) => (
            <Box key={r.hit.id} xcss={rowBox}>
              <Stack space="space.075">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Lozenge>{r.date}</Lozenge>
                  <Link href={r.hit.url} openNewTab>{r.hit.key}</Link>
                  <Text size="small">{short(r.hit.title)}</Text>
                </Inline>
                <Inline space="space.100" alignBlock="start" shouldWrap>
                  {r.fixKind === 'stopgap' ? <Lozenge appearance="moved">Stop-gap</Lozenge> : r.fix ? <Lozenge appearance="success">Fix</Lozenge> : r.hit.status !== 'done' ? <Lozenge appearance="accent-lime">Still open</Lozenge> : <Lozenge>No fix recorded</Lozenge>}
                  {r.fix ? <Text size="small">{short(r.fix, 180)}</Text> : null}
                </Inline>
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Text size="small" color="color.text.subtle">{r.hit.status === 'done' ? `Came back after ${r.cameBackAfterDays} days` : `${r.cameBackAfterDays} days before this one`}</Text>
                  <Lozenge appearance={brandLook(matchLabel(r.hit).look)}>{matchLabel(r.hit).text}</Lozenge>
                </Inline>
                {why ? <Why hit={r.hit} /> : null}
              </Stack>
            </Box>
          ))}
          {unlinked.length ? <Button isDisabled={busy} onClick={linkAll}>{`Link ${unlinked.length} past occurrence${unlinked.length > 1 ? 's' : ''} to this issue`}</Button> : null}
        </Section>
      ) : null}

      {docs.length ? (
        <Section title="Read before you act">
          <Text size="small">{`${docs.length === 1 ? 'One page explains' : `${docs.length} pages explain`} this problem: what was learned, how to handle it, and why it is set up this way.`}</Text>
          {docs.map((h) => {
            const d = docPurpose(h);
            return (
              <Box key={h.id} xcss={rowBox}>
                <Stack space="space.050">
                  <Inline space="space.100" alignBlock="center" shouldWrap>
                    <Lozenge appearance={brandLook(d.kind === 'Postmortem' ? 'removed' : d.kind === 'Runbook' ? 'inprogress' : d.kind === 'Decision' ? 'moved' : 'default')}>{d.kind}</Lozenge>
                    <Link href={h.url} openNewTab>{short(h.title, 90)}</Link>
                  </Inline>
                  <Text size="small" color="color.text.subtle">{`${d.purpose}${d.source ? ` · ${d.source}` : ''} · written ${day(h.occurredAt)}`}</Text>
                  {why ? <Why hit={h} /> : null}
                </Stack>
              </Box>
            );
          })}
        </Section>
      ) : null}

      {res.related.length ? (
        <Section title="Looks similar, probably not the same">
          <Inline space="space.100" alignBlock="center" shouldWrap>
            <Text size="small">{relatedSummary(res.related.slice(0, 4))}</Text>
            <Button appearance="subtle" spacing="compact" onClick={() => setShowRelated(!showRelated)}>{showRelated ? 'Hide' : 'Show them'}</Button>
          </Inline>
          {showRelated ? res.related.slice(0, 4).map((h) => (
            <Box key={h.id} xcss={rowBox}>
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center" shouldWrap>
                  <Link href={h.url} openNewTab>{h.id.startsWith('jira:') ? h.key : short(h.title, 90)}</Link>
                  {h.id.startsWith('jira:') ? <Text size="small">{short(h.title)}</Text> : null}
                  <Lozenge appearance={brandLook(matchLabel(h).look)}>{matchLabel(h).text}</Lozenge>
                </Inline>
                {why ? <Why hit={h} /> : null}
              </Stack>
            </Box>
          )) : null}
        </Section>
      ) : null}

      {rows.length || docs.length || promised.length ? (
        <Button appearance="subtle" spacing="compact" onClick={() => setWhy(!why)}>{why ? 'Hide why each item matched' : 'Show why each item matched'}</Button>
      ) : null}

      {!rec.count && !res.debt.length && !docs.length && !res.related.length
        ? <Text>Nothing in the indexed history looks related to this issue.</Text> : null}

      {paused ? <Text size="small" color="color.text.warning">Foretold is paused by an admin: showing saved results; nothing new is analysed until it is resumed.</Text> : null}
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Text size="small" color="color.text.subtlest">{`Analysed ${analysedAt ? analysedAt.slice(0, 16).replace('T', ' ') + ' UTC' : ''} when this issue was created or last changed · deterministic match over ${res.stats.indexed} indexed items, each result says why it matched.`}</Text>
        <Button appearance="subtle" isDisabled={busy} onClick={recheck}>Re-check</Button>
      </Inline>

      <ModalTransition>
        {confirm ? (
          <Modal onClose={() => setConfirm(null)}>
            <ModalHeader><ModalTitle>Escalate {confirm.key}?</ModalTitle></ModalHeader>
            <ModalBody>
              <Text>{`Foretold will add a comment to ${confirm.key} mentioning ${confirm.assignee?.name ?? 'nobody (it is unassigned)'}, saying it has been open ${confirm.ageDays} days and that ${res.query.key} looks like a repeat. The comment is posted as you.`}</Text>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setConfirm(null)}>Cancel</Button>
              <Button appearance="warning" isDisabled={busy} onClick={doEscalate}>Escalate</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
