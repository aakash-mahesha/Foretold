// Forge LLM, with a monthly cap. Every call goes through `ask`, which:
//   - refuses when the admin switched the LLM off or this month's call cap is reached (callers then use their
//     free template instead, so triage never stops);
//   - picks the cheapest active Claude model (a "haiku" class model when there is one), re-checked daily;
//   - records calls, tokens and credits per month in KVS, shown on the admin page.
// Forge LLM is billed to the app developer with no free tier, which is why the cap exists.

import { chat, list } from '@forge/llm';
import { kvs } from '@forge/kvs';
import { getSettings } from '../store/settings';
import { adminPaused } from '../store/pause';

/** Default cap: calls per calendar month (UTC) when the admin has not set one. */
export const DEFAULT_MONTHLY_CALLS = 200;

const MODEL_KEY = 'llm-model';
const usageKey = (d = new Date()) => `llm-usage:${d.toISOString().slice(0, 7)}`;

export interface LlmUsage {
  month: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  credits: number; // from the model's published pricing (credits per million tokens)
  refused: number; // calls not made because of the switch or the cap
}

interface ModelChoice { model: string; inPerM: number; outPerM: number; at: number }

async function pickModel(): Promise<ModelChoice> {
  const cached = await kvs.get<ModelChoice>(MODEL_KEY);
  if (cached && Date.now() - cached.at < 86_400_000) return cached;
  const { models } = await list();
  const active = models.filter((m) => m.status === 'active');
  const cost = (m: (typeof active)[number]) => (m.pricing?.inputCreditsPerMillionTokens ?? 0) + (m.pricing?.outputCreditsPerMillionTokens ?? 0) * 5;
  const pool = active.filter((m) => m.class === 'haiku').length ? active.filter((m) => m.class === 'haiku') : active;
  const best = [...pool].sort((a, b) => cost(a) - cost(b))[0];
  if (!best) throw new Error('No active Forge LLM model is available.');
  const choice = { model: best.model, inPerM: best.pricing?.inputCreditsPerMillionTokens ?? 0, outPerM: best.pricing?.outputCreditsPerMillionTokens ?? 0, at: Date.now() };
  await kvs.set(MODEL_KEY, choice);
  return choice;
}

export async function getUsage(): Promise<LlmUsage> {
  const month = new Date().toISOString().slice(0, 7);
  return (await kvs.get<LlmUsage>(usageKey())) ?? { month, calls: 0, inputTokens: 0, outputTokens: 0, credits: 0, refused: 0 };
}

/** Why the LLM may not be used right now, or undefined when it may. */
export async function llmBlocked(): Promise<string | undefined> {
  const [settings, usage] = await Promise.all([getSettings(), getUsage()]);
  if (await adminPaused().catch(() => false)) return 'Déjà Vu is paused by a Jira admin';
  if (settings.llmEnabled === false) return 'the LLM is switched off in Déjà Vu settings';
  const cap = settings.llmMonthlyCalls ?? DEFAULT_MONTHLY_CALLS;
  if (usage.calls >= cap) return `this month's cap of ${cap} LLM calls is reached`;
  return undefined;
}

/**
 * One LLM call. Returns the text, or `{ refused }` when the switch or cap blocks it (nothing is spent).
 * Throws on a model error; callers catch it and fall back to their template.
 */
export async function ask(system: string, user: string, maxTokens: number): Promise<{ text: string; model: string } | { refused: string }> {
  const blocked = await llmBlocked();
  if (blocked) {
    const u = await getUsage();
    await kvs.set(usageKey(), { ...u, refused: u.refused + 1 });
    return { refused: blocked };
  }
  const m = await pickModel();
  const res = await chat({
    model: m.model,
    temperature: 0.2, // facts, not creativity
    max_completion_tokens: maxTokens,
    messages: [
      { role: 'system', content: [{ type: 'text', text: system }] },
      { role: 'user', content: [{ type: 'text', text: user }] },
    ],
  });
  const choice = res.choices?.[0];
  const content = choice?.message?.content;
  // Only text parts are the answer; other part types (such as reasoning) are skipped.
  const text = typeof content === 'string' ? content : (content ?? []).filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('');
  const inTok = res.usage?.input_tokens ?? 0, outTok = res.usage?.output_tokens ?? 0;
  const u = await getUsage();
  await kvs.set(usageKey(), {
    ...u, calls: u.calls + 1, inputTokens: u.inputTokens + inTok, outputTokens: u.outputTokens + outTok,
    credits: Math.round((u.credits + (inTok * m.inPerM + outTok * m.outPerM) / 1e6) * 1e4) / 1e4,
  });
  console.info(`deja-vu: llm ${m.model} ${inTok} in / ${outTok} out tokens, finish ${choice?.finish_reason ?? '?'}, ${text.trim().length} chars`);
  // An empty answer (for example cut off at the token limit) is a failure: the caller uses its template.
  if (!text.trim()) {
    // Shape only (types and lengths), to diagnose answers that carry no text part.
    const shape = JSON.stringify(res, (k, v) => (typeof v === 'string' && k !== 'type' && k !== 'role' && k !== 'finish_reason' ? `<${v.length} chars>` : v)).slice(0, 900);
    console.warn(`deja-vu: llm answer without text, shape ${shape}`);
  }
  if (!text.trim()) throw new Error(`empty LLM answer (finish reason ${choice?.finish_reason ?? 'unknown'})`);
  return { text: text.trim(), model: m.model };
}
