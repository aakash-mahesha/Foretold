// Workflow rule handlers (item 6). Jira calls these during a transition; they read stored data only.

import { noteOnResolve, validateResolve } from './services/guard';

const keyOf = (event: any): string | undefined => event?.issue?.key ?? event?.issue?.fields?.key;

/** Validator: a repeat incident cannot be resolved without a linked follow-up. Fails open if anything goes wrong. */
export async function validateRepeatResolve(event: any): Promise<{ result: boolean; errorMessage?: string }> {
  const key = keyOf(event);
  if (!key) return { result: true };
  try { return await validateResolve(String(key)); }
  catch (e) { console.warn(`deja-vu: validator on ${key} failed open`, e); return { result: true }; }
}

/** Post function: on resolving a repeat, comment the open promises and the drafted follow-up, once. */
export async function noteRepeatResolve(event: any): Promise<void> {
  const key = keyOf(event);
  if (!key) return;
  await noteOnResolve(String(key)).catch((e) => console.warn(`deja-vu: resolve note on ${key} failed`, e));
}
