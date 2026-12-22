// The markers of Foretold's history block in a ticket description (see core/handoff.ts). Kept in a file with no imports,
// so the indexer (core/doc.ts) can strip the block without importing the hand-off code.

/** The heading that starts Foretold's block in a description, and the line that ends it. */
export const HANDOFF_TITLE = 'History for whoever fixes this (written by Foretold)';
export const HANDOFF_END = 'End of the Foretold history. Clicking "Write the history" again replaces this block.';

const textOf = (node: any): string => (node?.text ?? '') + (node?.content ?? []).map(textOf).join('');

/** Where the block sits in a description's top-level nodes (from the divider before it to its end line), if present. */
export function handoffRange(content: any[]): { from: number; to: number } | undefined {
  const start = content.findIndex((n) => n?.type === 'heading' && textOf(n).trim() === HANDOFF_TITLE);
  if (start < 0) return undefined;
  const endRel = content.slice(start).findIndex((n) => n?.type === 'paragraph' && textOf(n).trim() === HANDOFF_END);
  const to = endRel >= 0 ? start + endRel : content.length - 1;
  const from = start > 0 && content[start - 1]?.type === 'rule' ? start - 1 : start;
  return { from, to };
}

/**
 * The description without Foretold's block. The indexer reads descriptions to match tickets; the block lists other
 * incidents' titles and fixes, and indexing it would make a fix ticket look like every incident it summarises.
 */
export function withoutHandoff(description: any): any {
  if (!Array.isArray(description?.content)) return description;
  const r = handoffRange(description.content);
  if (!r) return description;
  return { ...description, content: [...description.content.slice(0, r.from), ...description.content.slice(r.to + 1)] };
}
