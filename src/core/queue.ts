// Queue clustering by known cause (item 11). On a service project's queue page: the open incidents grouped by the
// recurring problem each one is (the same problems as the insights page: incidents joined by the matcher's repeat
// links, src/core/insights.ts problemsOf). For each group: the earlier occurrences, the fixes promised for it that
// are still open, and the Problem record if one exists, with one click to link the open tickets to it (or to create
// it). Open incidents with no earlier occurrence are listed apart as new.
//
// Pure: the eval scores the grouping offline.

import type { IncidentFact, PromiseFact } from './insights';

export interface QueueRef { key: string; title: string; url: string; date?: string; status?: string }

export interface QueueCluster {
  /** The problem's id: the key of its first occurrence. */
  problem: string;
  /** What to call it: the first occurrence's title. */
  title: string;
  open: QueueRef[]; // newest first
  past: QueueRef[]; // newest first
  promises: (QueueRef & { owner: string })[];
  /** A JSM Problem one of its incidents is linked to. */
  problemRecord?: QueueRef & { done: boolean };
  /** Open incidents not linked to that Problem yet. */
  unlinked: string[];
  services: string[];
}

export interface QueueView { project: string; clusters: QueueCluster[]; alone: QueueRef[]; openTotal: number; at: string }

const ref = (i: IncidentFact): QueueRef => ({ key: i.key, title: i.title, url: i.url, date: i.date.slice(0, 10), status: i.status });

/**
 * `incidents`: every indexed incident (all projects: a problem can span them); `causeLinks`: for each incident key,
 * the keys of issues it is linked to as a cause/problem; `problemRecords`: those of them that are Problem issues.
 */
export function queueClusters(project: string, incidents: IncidentFact[], promises: PromiseFact[], causeLinks: Map<string, string[]>, problemRecords: Map<string, QueueRef & { done: boolean }>, now = new Date().toISOString()): QueueView {
  const inProject = (k: string) => k.split('-')[0] === project;
  const byProblem = new Map<string, IncidentFact[]>();
  for (const i of incidents) byProblem.set(i.problem, [...(byProblem.get(i.problem) ?? []), i]);
  const clusters: QueueCluster[] = [];
  const alone: QueueRef[] = [];
  let openTotal = 0;
  for (const [problem, members] of byProblem) {
    const open = members.filter((i) => i.status !== 'done' && inProject(i.key)).sort((a, b) => b.date.localeCompare(a.date));
    if (!open.length) continue;
    openTotal += open.length;
    const past = members.filter((i) => !open.includes(i)).sort((a, b) => b.date.localeCompare(a.date));
    if (open.length + past.length < 2) { alone.push(ref(open[0])); continue; }
    const first = [...members].sort((a, b) => a.date.localeCompare(b.date))[0];
    const record = members.flatMap((i) => causeLinks.get(i.key) ?? []).map((k) => problemRecords.get(k)).find((x) => !!x);
    const linkedToRecord = (k: string) => !!record && (causeLinks.get(k) ?? []).includes(record.key);
    clusters.push({
      problem, title: first.title,
      open: open.map(ref), past: past.map(ref),
      promises: promises.filter((p) => p.problem === problem && p.status !== 'done').map((p) => ({ key: p.key, title: p.title, url: p.url, owner: p.owner, date: p.createdAt.slice(0, 10) })),
      problemRecord: record, unlinked: record ? open.filter((i) => !linkedToRecord(i.key)).map((i) => i.key) : open.map((i) => i.key),
      services: [...new Set(members.flatMap((i) => i.services))],
    });
  }
  clusters.sort((a, b) => b.open.length - a.open.length || b.past.length - a.past.length || b.open[0].date!.localeCompare(a.open[0].date!));
  return { project, clusters, alone: alone.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')), openTotal, at: now };
}

/** The view one person may see: items they cannot open are left out, and counts follow. */
export function queueForViewer(v: QueueView, canSee: (key: string) => boolean): QueueView & { hidden: number } {
  let hidden = 0;
  const keep = <T extends { key: string }>(xs: T[]) => { const out = xs.filter((x) => canSee(x.key)); hidden += xs.length - out.length; return out; };
  const clusters = v.clusters.map((c) => {
    const open = keep(c.open);
    const record = c.problemRecord && canSee(c.problemRecord.key) ? c.problemRecord : undefined;
    return { ...c, open, past: keep(c.past), promises: keep(c.promises), problemRecord: record, unlinked: c.unlinked.filter((k) => open.some((o) => o.key === k)), title: canSee(c.problem) ? c.title : open[0]?.title ?? c.title };
  }).filter((c) => c.open.length && c.open.length + c.past.length >= 2);
  return { ...v, clusters, alone: keep(v.alone), hidden };
}
