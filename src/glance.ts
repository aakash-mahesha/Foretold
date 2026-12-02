// Issue glance status (dynamicProperties): the coloured tag next to the "History" label, e.g. "Seen 4 times before".
// Jira calls this when the issue opens and again after the glance's side panel closes.
//
// Render fast or render nothing: one stored read plus one permission check as the viewer, under a time limit.
// Any failure, a timeout, an unknown viewer, or a ticket without a stored badge returns {} (no tag).
// Whether the glance shows at all is decided earlier, by its display condition (see services/badge.ts).

import { readBadge } from './services/badge';

const LIMIT_MS = 1500;

type Glance = { status?: { type: 'lozenge'; value: { label: string; type: 'default' | 'moved' } } };

function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms))]);
}

export async function glanceStatus(payload: any, context?: any): Promise<Glance> {
  const issueKey: string | undefined = payload?.extension?.issue?.key ?? payload?.context?.extension?.issue?.key;
  const accountId: string | undefined = context?.principal?.accountId ?? payload?.context?.accountId ?? payload?.accountId ?? context?.accountId;
  // Fail closed: without a known viewer the permission check cannot run as them.
  if (!issueKey || !accountId) return {};
  try {
    const v = await within(readBadge(issueKey), LIMIT_MS);
    if (!v?.text) return {};
    return { status: { type: 'lozenge', value: { label: v.text.label, type: v.text.tone === 'warning' ? 'moved' : 'default' } } };
  } catch (e) {
    console.warn(`deja-vu: glance for ${issueKey} skipped`, e);
    return {};
  }
}
