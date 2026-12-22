// References shown the same way on every Déjà Vu screen: one row per issue or page, never a run of keys in a sentence.
//   OPS-11  Customer charged twice for one order   2026-02-26  [Done]   a repeat of OPS-11

import React from 'react';
import { Box, Inline, Link, Lozenge, Stack, Text, xcss } from '@forge/react';
import { isIssueKey, type Ref } from '../core/ref';
import { brandLook } from './theme';

const row = xcss({ paddingBlock: 'space.050', paddingInline: 'space.100', borderRadius: 'radius.medium', backgroundColor: 'color.background.neutral.subtle.hovered' });
const keyCell = xcss({ minWidth: '72px' });

const short = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Status text -> lozenge look. */
export function statusLook(status?: string): 'success' | 'inprogress' | 'removed' | 'moved' | 'default' {
  const s = (status ?? '').toLowerCase();
  if (/^(done|completed|closed|resolved|canceled|cancelled)$/.test(s)) return 'success';
  if (/revisit|reject|overdue/.test(s)) return 'removed';
  if (/watch|waiting|pending/.test(s)) return 'moved';
  if (/progress|review|open|inprogress/.test(s)) return 'inprogress';
  return 'default';
}

export function RefRow({ r }: { r: Ref }) {
  const issue = isIssueKey(r.key);
  return (
    <Box xcss={row}>
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Box xcss={issue ? keyCell : undefined}>
          <Link href={r.url} openNewTab>{issue ? r.key : short(r.title, 80)}</Link>
        </Box>
        {issue ? <Text size="small">{short(r.title)}</Text> : null}
        {r.date ? <Text size="small" color="color.text.subtlest">{r.date}</Text> : null}
        {r.status ? <Lozenge appearance={brandLook(statusLook(r.status))}>{r.status}</Lozenge> : null}
        {r.note ? <Text size="small" color="color.text.subtlest">{r.note}</Text> : null}
      </Inline>
    </Box>
  );
}

/** A list of references, the first `max` shown, then "+N more". */
export function RefList({ refs, max = 6 }: { refs: Ref[]; max?: number }) {
  if (!refs.length) return null;
  return (
    <Stack space="space.050">
      {refs.slice(0, max).map((r) => <RefRow key={r.key + (r.note ?? '')} r={r} />)}
      {refs.length > max ? <Text size="small" color="color.text.subtlest">{`+${refs.length - max} more`}</Text> : null}
    </Stack>
  );
}

/** A few issue keys as compact links (table cells), linked to `<site>/browse/<key>`; "—" when there are none. */
export function KeyLinks({ keys, site }: { keys: string[]; site: string }) {
  if (!keys.length) return <Text size="small">—</Text>;
  return (
    <Inline space="space.100" shouldWrap>
      {keys.map((k) => <Link key={k} href={`${site}/browse/${k}`} openNewTab>{k}</Link>)}
    </Inline>
  );
}

/** "https://x.atlassian.net/browse/OPS-1" -> "https://x.atlassian.net". */
export const siteOf = (url: string) => url.split('/browse/')[0].split('/wiki/')[0];
