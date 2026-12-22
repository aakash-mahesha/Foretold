// Hand-off to the Jira Coding Agent (roadmap item 7). Before a fix ticket (an open promise such as FERN-24) goes to the
// coding agent, or to any person, Foretold writes the history into the ticket's description: what failed before and how
// it was "fixed", the rules the team wrote that the fix must keep, and the limits a decision put on the system (ADR-003's
// 8-pod cap). The agent reads the description, so the history travels with the work.
//
// Pure: the block is built from plain data, and replacing an earlier block (instead of adding a second one) is done
// on the description's ADF, so both can be tested offline.

import { fixKind } from './stick';
import { sectionsToAdf } from './problem';
import { HANDOFF_END, HANDOFF_TITLE, handoffRange } from './handoff-marker';

export { HANDOFF_END, HANDOFF_TITLE };

export interface HandoffIncident { key: string; title: string; date: string; howFixed?: string; cameBackAfterDays?: number }
export interface HandoffRule { text: string; page: string }
export interface HandoffLimit { decision: string; condition: string; met: boolean; evidence?: string; nextStep?: string }

export interface HandoffInput {
  ticket: { key: string; title: string };
  /** Every occurrence of the problem this ticket was promised for, oldest first. */
  incidents: HandoffIncident[];
  rules: HandoffRule[];
  limits: HandoffLimit[];
  commonError?: string;
  /** YYYY-MM-DD, for the footer. */
  today: string;
}

export interface HandoffSection { heading: string; lines: string[] }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const tidy = (s: string) => clip(s.replace(/\s+/g, ' ').trim(), 220).replace(/[.;\s]+$/, '');

/** The block as sections of plain lines (issue keys in the lines become links when written). */
export function handoffSections(i: HandoffInput): HandoffSection[] {
  const out: HandoffSection[] = [];
  if (i.incidents.length) {
    out.push({
      heading: `What failed before (${i.incidents.length} time${i.incidents.length === 1 ? '' : 's'})`,
      lines: [
        ...(i.commonError ? [`Every time: "${clip(i.commonError, 160)}".`] : []),
        ...i.incidents.map((x) => {
          const kind = fixKind(x.howFixed);
          const fix = x.howFixed ? `${kind === 'stopgap' ? 'stop-gap: ' : 'fixed by: '}${tidy(x.howFixed)}` : 'no fix recorded';
          const back = x.cameBackAfterDays !== undefined ? `; came back after ${x.cameBackAfterDays} days` : '';
          return `${x.key} (${x.date}) ${tidy(x.title)}. ${fix}${back}.`;
        }),
      ],
    });
    const stopgaps = i.incidents.filter((x) => fixKind(x.howFixed) === 'stopgap');
    if (stopgaps.length) {
      out.push({
        heading: 'Do not repeat these: they only relieved the symptom',
        lines: stopgaps.map((x) => `${tidy(x.howFixed ?? '')} (${x.key})`),
      });
    }
  }
  if (i.limits.length) {
    out.push({
      heading: 'Limits from the team\'s decisions',
      lines: i.limits.flatMap((l) => [
        `${l.decision}: ${tidy(l.condition)}${l.met ? ` (already reached${l.evidence ? `: ${tidy(l.evidence)}` : ''})` : ''}.`,
        ...(l.nextStep ? [`${l.decision} says to do then: ${tidy(l.nextStep)}.`] : []),
      ]),
    });
  }
  if (i.rules.length) {
    out.push({ heading: 'Rules the fix must keep', lines: i.rules.map((r) => `${tidy(r.text)} (${r.page}).`) });
  }
  return out;
}

/** ADF nodes of the block: a divider, the title, the sections, and the end line. */
export function handoffAdf(i: HandoffInput, site: string): any[] {
  const sections = sectionsToAdf(handoffSections(i), site).content as any[];
  return [
    { type: 'rule' },
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: HANDOFF_TITLE }] },
    { type: 'paragraph', content: [{ type: 'text', text: `For ${i.ticket.key}, written ${i.today}. It lists only what the person who wrote it can open.`, marks: [{ type: 'em' }] }] },
    ...sections,
    { type: 'paragraph', content: [{ type: 'text', text: HANDOFF_END, marks: [{ type: 'em' }] }] },
  ];
}

/**
 * The description with the block in it: an earlier Foretold block (from its title to its end line, with the divider
 * before it) is replaced; otherwise the block is added at the end. Everything the team wrote stays as it was.
 */
export function mergeDescription(description: any, block: any[]): any {
  const content: any[] = Array.isArray(description?.content) ? [...description.content] : [];
  const r = handoffRange(content);
  if (r) {
    content.splice(r.from, r.to - r.from + 1, ...block);
  } else {
    content.push(...block);
  }
  return { type: 'doc', version: 1, content };
}
