// What Teamwork Graph says about a promised fix: the code linked to it (pull requests from Bitbucket, GitHub or any
// connected tool) and the team its owner belongs to. Pure functions: the calls are in src/services/graph.ts.
//
// The point is the one fact no ticket shows on its own: "the fix was started and then stalled" (an open pull request
// nobody touched for weeks, or one that was declined), or "the code shipped but the promise was never closed".

export type PrStatus = 'OPEN' | 'DRAFT' | 'MERGED' | 'DECLINED' | 'UNKNOWN';

export interface LinkedPr { title: string; status: PrStatus; url?: string; id?: string; lastUpdatedAt?: string }

export interface Team { id: string; name: string; url?: string; members: string[] }

export type FixState = 'no-code' | 'stalled' | 'in-review' | 'declined' | 'merged-not-closed';

export interface FixTrail {
  key: string;
  state: FixState;
  line: string; // one plain sentence for the panel and the agent
  prs: LinkedPr[];
  team?: Team;
}

const DAY = 86_400_000;
/** An open pull request untouched for this long counts as stalled. */
export const STALL_DAYS = 14;

const days = (iso: string | undefined, now: number) => (iso ? Math.floor((now - Date.parse(iso)) / DAY) : undefined);
const label = (p: LinkedPr) => (p.id ? `PR ${p.id.startsWith('#') ? p.id : `#${p.id}`}` : 'a pull request');

/** The state of a promised (still open) fix from the pull requests linked to it. Newest activity decides. */
export function fixTrail(key: string, prs: LinkedPr[], now = Date.now(), team?: Team): FixTrail {
  const sorted = [...prs].sort((a, b) => (b.lastUpdatedAt ?? '').localeCompare(a.lastUpdatedAt ?? ''));
  const merged = sorted.find((p) => p.status === 'MERGED');
  const open = sorted.find((p) => p.status === 'OPEN' || p.status === 'DRAFT');
  const declined = sorted.find((p) => p.status === 'DECLINED');
  let state: FixState;
  let line: string;
  if (merged) {
    state = 'merged-not-closed';
    const d = days(merged.lastUpdatedAt, now);
    line = `The code for this fix shipped (${label(merged)} merged${d === undefined ? '' : d === 0 ? ' today' : d === 1 ? ' yesterday' : ` ${d} days ago`}), but the promise is still open: check it worked, then close it.`;
  } else if (open) {
    const idle = days(open.lastUpdatedAt, now);
    if (idle !== undefined && idle >= STALL_DAYS) {
      state = 'stalled';
      line = `The fix was started and then stalled: ${label(open)} has had no activity for ${idle} days and is not merged.`;
    } else {
      state = 'in-review';
      line = `The fix is in progress: ${label(open)} is ${open.status === 'DRAFT' ? 'a draft' : 'open'}${idle !== undefined ? `, last updated ${idle === 0 ? 'today' : `${idle} days ago`}` : ''}.`;
    }
  } else if (declined) {
    state = 'declined';
    line = `The fix was tried and dropped: ${label(declined)} was declined, and nothing replaced it.`;
  } else {
    state = 'no-code';
    line = 'No pull request is linked to this promise yet.';
  }
  return { key, state, line, prs: sorted.slice(0, 5), team };
}

/** "Ask the Platform team (Ada Park, Ben Ito)" — or undefined when the owner is in no team. */
export function teamLine(team: Team | undefined): string | undefined {
  if (!team) return undefined;
  const who = team.members.slice(0, 4).join(', ');
  return `Owner's team: ${team.name}${who ? ` (${who}${team.members.length > 4 ? ', …' : ''})` : ''}`;
}
