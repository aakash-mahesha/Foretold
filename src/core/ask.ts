// "Ask Foretold": the question the panel and the badge flyout put into Rovo chat for the Foretold agent.
// Pure, so the wording can be checked without a deploy. The agent answers from get-evidence (see src/agent/prompt.md).

/** Must match the rovo:agent module in manifest.yml. */
export const FORETOLD_AGENT = { key: 'deja-vu-agent', name: 'Foretold' } as const;

export interface AskFacts {
  key: string; // issue key, e.g. OPS-51
  mode: 'incident' | 'promise' | 'other';
  priorRepeats: number; // earlier occurrences the viewer can open
  openPromises: number; // open postmortem promises the viewer can open
}

/** One question, chosen by what Foretold already knows about the issue. Always names the issue key. */
export function askPrompt(f: AskFacts): string {
  if (f.mode === 'promise') {
    return `${f.key} is an open postmortem promise. Which incidents was it promised for, has the problem come back since, and should it be escalated?`;
  }
  if (f.mode === 'incident' && f.priorRepeats > 0) {
    return `Why does ${f.key} keep coming back, why didn't the earlier fixes stick, and what should we do now?`;
  }
  if (f.mode === 'incident' && f.openPromises > 0) {
    return `${f.key} has open follow-ups from earlier postmortems. What are they, and what should we do now?`;
  }
  return `Has anything like ${f.key} happened before, and what should we read first?`;
}
