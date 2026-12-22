// Queue page (item 11): the service project's open incidents grouped by the known problem each one repeats, so an
// agent handles a group once (link them all to the Problem) instead of ticket by ticket. Every write is a click,
// done as the person, after a confirm.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Box, Button, Heading, Inline, Link, Lozenge, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, SectionMessage, Spinner, Stack, Strong, Text, xcss } from '@forge/react';
import { view } from '@forge/bridge';
import { call } from './call';
import type { QueueCluster, QueueView } from '../core/queue';
import { BrandHeader, brandLook } from './theme';

const box = xcss({ borderColor: 'color.border', borderWidth: 'border.width', borderStyle: 'solid', borderRadius: 'radius.medium', padding: 'space.150' });
const short = (t: string, n = 80) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);

const App = () => {
  const [project, setProject] = useState<string>('');
  const [v, setV] = useState<(QueueView & { hidden: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string; url?: string } | null>(null);
  const [confirm, setConfirm] = useState<{ c: QueueCluster; action: 'link' | 'create' } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (p: string) => {
    setError(null);
    call<{ view?: QueueView & { hidden: number }; error?: string }>('getQueueGroups', { project: p })
      .then((r) => (r.error ? setError(r.error) : setV(r.view ?? null))).catch((e) => setError(String(e)));
  };
  useEffect(() => {
    view.getContext().then((ctx: any) => { const p = ctx?.extension?.project?.key ?? ''; setProject(p); load(p); }).catch(() => load(''));
  }, []);

  const act = async () => {
    if (!confirm) return;
    setBusy(true);
    const name = confirm.action === 'link' ? 'linkQueueGroup' : 'createQueueProblem';
    const r = await call<{ result?: { key: string; url?: string; linked: string[] }; error?: string }>(name, { project, problem: confirm.c.problem });
    setBusy(false); setConfirm(null);
    if (r.error || !r.result) setNotice({ ok: false, text: r.error ?? 'Nothing was done.' });
    else setNotice({ ok: true, text: confirm.action === 'link' ? `Linked ${r.result.linked.join(', ') || 'nothing new'} to ${r.result.key}.` : `Created ${r.result.key} and linked ${r.result.linked.length} incidents to it.`, url: r.result.url });
    load(project);
  };

  if (error) return <SectionMessage appearance="error" title="Déjà Vu could not group this queue"><Text>{error}</Text></SectionMessage>;
  if (!v) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Grouping open incidents by known cause…</Text></Inline>;
  const grouped = v.clusters.reduce((n, c) => n + c.open.length, 0);

  return (
    <Stack space="space.200">
      <BrandHeader title="Open incidents by known cause" subtitle={v.openTotal ? `${grouped} of ${v.openTotal} open incident${v.openTotal > 1 ? 's' : ''} repeat a known problem, in ${v.clusters.length} group${v.clusters.length === 1 ? '' : 's'}. Handle each group once: link its tickets to the Problem, and push the fix that is still open.` : 'No open incidents in this project.'} />
      {notice ? <SectionMessage appearance={notice.ok ? 'success' : 'error'}><Text>{notice.text} {notice.url ? <Link href={notice.url} openNewTab>Open it</Link> : null}</Text></SectionMessage> : null}

      {v.clusters.map((c) => (
        <Box key={c.problem} xcss={box}>
          <Stack space="space.100">
            <Inline space="space.100" alignBlock="center" shouldWrap>
              <Lozenge appearance="removed">{`${c.open.length} open`}</Lozenge>
              <Lozenge>{`${c.past.length} earlier`}</Lozenge>
              <Text><Strong>{short(c.title, 90)}</Strong></Text>
            </Inline>
            <Inline space="space.100" shouldWrap>
              <Text size="small">Open:</Text>
              {c.open.map((o) => <Link key={o.key} href={o.url} openNewTab>{`${o.key} ${short(o.title, 50)}`}</Link>)}
            </Inline>
            <Text size="small" color="color.text.subtle">{`Earlier: ${c.past.slice(0, 6).map((p) => `${p.key} (${p.date})`).join(', ')}${c.past.length > 6 ? ` and ${c.past.length - 6} more` : ''}`}</Text>
            {c.promises.length ? (
              <Inline space="space.100" shouldWrap>
                <Text size="small">Fixes promised and still open:</Text>
                {c.promises.map((p) => <Link key={p.key} href={p.url} openNewTab>{`${p.key} ${short(p.title, 50)} (${p.owner})`}</Link>)}
              </Inline>
            ) : null}
            {c.problemRecord ? (
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Text size="small">Problem:</Text>
                <Link href={c.problemRecord.url} openNewTab>{`${c.problemRecord.key} ${short(c.problemRecord.title, 60)}`}</Link>
                <Lozenge appearance={brandLook(c.problemRecord.done ? 'success' : 'inprogress')}>{c.problemRecord.status ?? (c.problemRecord.done ? 'Done' : 'Open')}</Lozenge>
                {c.unlinked.length ? <Button isDisabled={busy} onClick={() => setConfirm({ c, action: 'link' })}>{`Link ${c.unlinked.length} open ticket${c.unlinked.length > 1 ? 's' : ''} to ${c.problemRecord.key}`}</Button> : <Text size="small" color="color.text.subtlest">Every open ticket is linked to it.</Text>}
              </Inline>
            ) : (
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Text size="small">No Problem record yet.</Text>
                <Button isDisabled={busy} onClick={() => setConfirm({ c, action: 'create' })}>Create a Problem for this group</Button>
              </Inline>
            )}
          </Stack>
        </Box>
      ))}

      {v.alone.length ? (
        <Stack space="space.050">
          <Text size="small"><Strong>New, no earlier occurrence:</Strong></Text>
          {v.alone.map((o) => <Link key={o.key} href={o.url} openNewTab>{`${o.key} ${short(o.title, 70)}`}</Link>)}
        </Stack>
      ) : null}

      <Text size="small" color="color.text.subtlest">{`Grouped ${v.at.slice(0, 16).replace('T', ' ')} UTC from the repeat links Déjà Vu keeps (the same problems as the insights page); no AI.${v.hidden ? ` ${v.hidden} item${v.hidden > 1 ? 's' : ''} you cannot open ${v.hidden > 1 ? 'are' : 'is'} left out.` : ''}`}</Text>

      <ModalTransition>
        {confirm ? (
          <Modal onClose={() => setConfirm(null)}>
            <ModalHeader><ModalTitle>{confirm.action === 'link' ? `Link to ${confirm.c.problemRecord?.key}?` : 'Create a Problem?'}</ModalTitle></ModalHeader>
            <ModalBody>
              <Text>{confirm.action === 'link'
                ? `Déjà Vu will link ${confirm.c.unlinked.join(', ')} to ${confirm.c.problemRecord?.key} as you.`
                : `Déjà Vu will create a Problem as you from ${confirm.c.open[0].key} (the same draft as the Problem card: the incidents, fixes, open promises and decisions) and link the group's incidents to it. It needs the configured number of occurrences.`}</Text>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setConfirm(null)}>Cancel</Button>
              <Button isDisabled={busy} onClick={act}>{confirm.action === 'link' ? 'Link them' : 'Create Problem'}</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
