// Glance flyout (opened from the "History" badge): the facts behind the badge, nothing more.
// It lists exactly the items the badge counted for this viewer (same stored row, same permission filter),
// with owners and an Escalate button. Full evidence, match reasons and documents to read stay in the issue panel.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Button, Heading, Inline, Link, Lozenge, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition,
  SectionMessage, Spinner, Stack, Text,
} from '@forge/react';
import { call } from './call';
import { AskForetold } from './ask';
import type { BadgeDetail } from '../services/badge';
import { BrandTitle, brandLook } from './theme';

type Promise_ = BadgeDetail['promises'][number];

const App = () => {
  const [d, setD] = useState<BadgeDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Promise_ | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    call<{ detail?: BadgeDetail; error?: string }>('getBadgeDetail')
      .then((r) => (r.error ? setError(r.error) : setD(r.detail ?? null)))
      .catch((e) => setError(String(e)));
  }, []);

  if (error) return <SectionMessage appearance="error" title="Foretold could not load this"><Text>{error}</Text></SectionMessage>;
  if (!d) return <Inline space="space.100" alignBlock="center"><Spinner size="small" /><Text>Loading…</Text></Inline>;
  if (!d.label) return <Text>Nothing to report for this ticket.</Text>;

  const escalate = async () => {
    if (!confirm) return;
    setBusy(true);
    const r = await call<{ ok?: boolean; mentioned?: string; error?: string }>('escalate', { actionKey: confirm.key });
    setBusy(false);
    setNotice(r.error ? { ok: false, text: r.error } : { ok: true, text: `Escalated ${confirm.key}${r.mentioned ? ` to ${r.mentioned}` : ''}: a comment was added.` });
    setConfirm(null);
  };

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={brandLook(d.tone === 'warning' ? 'moved' : 'default')}>{d.label}</Lozenge>
      </Inline>
      {notice ? <SectionMessage appearance={notice.ok ? 'success' : 'error'}><Text>{notice.text}</Text></SectionMessage> : null}

      {d.mode === 'promise' && d.promise ? (
        <Stack space="space.100">
          <Text>{`Owner: ${d.promise.owner}${d.promise.due ? ` · due ${d.promise.due}` : ' · no due date'}${d.promise.status ? ` · ${d.promise.status}` : ''}`}</Text>
          {d.sources.length ? (
            <Stack space="space.050">
              <BrandTitle>{d.sources.length === 1 ? 'Promised after this incident' : 'Promised after these incidents'}</BrandTitle>
              {d.sources.map((s) => <Text key={s.key}><Link href={s.url} openNewTab>{`${s.key} ${s.title}`}</Link>{` · ${s.date}`}</Text>)}
            </Stack>
          ) : null}
        </Stack>
      ) : null}

      {d.promises.length ? (
        <Stack space="space.100">
          <BrandTitle>{d.promises.length === 1 ? 'Open promise' : 'Open promises'}</BrandTitle>
          {d.promises.map((p) => (
            <Stack key={p.key} space="space.050">
              <Link href={p.url} openNewTab>{`${p.key} ${p.title}`}</Link>
              <Inline space="space.100" alignBlock="center" shouldWrap>
                <Text size="small">{`${p.owner} · open ${p.open}${p.late ? ` · ${p.late} late` : ''}`}</Text>
                <Button appearance="warning" spacing="compact" isDisabled={busy} onClick={() => setConfirm(p)}>Escalate</Button>
              </Inline>
            </Stack>
          ))}
        </Stack>
      ) : null}

      {d.repeats.length ? (
        <Stack space="space.100">
          <BrandTitle>{d.repeats.length === 1 ? 'Earlier occurrence' : `${d.repeats.length} earlier occurrences`}</BrandTitle>
          {d.repeats.map((h) => (
            <Stack key={h.key} space="space.050">
              <Link href={h.url} openNewTab>{`${h.key} ${h.title}`}</Link>
              <Text size="small">{`${h.date}${h.resolution ? ` · Fix: ${h.resolution}` : ''}`}</Text>
            </Stack>
          ))}
        </Stack>
      ) : null}

      <AskForetold facts={{ key: d.key, mode: d.mode ?? 'other', priorRepeats: d.repeats.length, openPromises: d.promises.length }} hint="Rovo explains why it keeps coming back and what to do now." />

      <Text size="small" color="color.text.subtlest">Why each one matched, postmortems and documents to read first: Apps → Foretold on this issue.</Text>

      <ModalTransition>
        {confirm ? (
          <Modal onClose={() => setConfirm(null)}>
            <ModalHeader><ModalTitle>{`Escalate ${confirm.key}?`}</ModalTitle></ModalHeader>
            <ModalBody>
              <Text>{`Foretold will add a comment to ${confirm.key} mentioning ${confirm.owner === 'Unassigned' ? 'nobody (it is unassigned)' : confirm.owner}, saying how long it has been open. The comment is posted as you.`}</Text>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setConfirm(null)}>Cancel</Button>
              <Button appearance="warning" isDisabled={busy} onClick={escalate}>Escalate</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
