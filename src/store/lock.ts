// A best-effort "one at a time" guard in KVS, for work that a page view may start (a banner's first check) and that
// the page can ask for twice at the same moment. KVS has no compare-and-set, so it writes a token and reads it back:
// only the caller whose token survived goes ahead. Two callers can still both pass in a tight race; this only cuts
// the usual duplicate (for example two banner loads spending two AI calls), it is not a correctness lock.

import { kvs } from '@forge/kvs';
import { adminPaused } from './pause';
import { countWork } from './usage';

/** Run `fn` unless another caller holds `name` (held at most `ttlMs`); returns undefined when busy. */
export async function onceAtATime<T>(name: string, fn: () => Promise<T>, ttlMs = 60_000): Promise<T | undefined> {
  // These are analyses a view starts; none while an admin has paused Foretold (callers show what is stored).
  if (await adminPaused().catch(() => false)) return undefined;
  const key = `lock:${name}`;
  const held = await kvs.get<{ token: string; at: number }>(key);
  if (held && Date.now() - held.at < ttlMs) return undefined;
  const token = `${Date.now()}:${Math.random().toString(36).slice(2)}`;
  await kvs.set(key, { token, at: Date.now() });
  if ((await kvs.get<{ token: string }>(key))?.token !== token) return undefined;
  countWork('viewAnalyses');
  try { return await fn(); } finally { await kvs.delete(key).catch(() => undefined); }
}
