// Entry point: every function referenced from manifest.yml is exported here.
//
// Cost guardrails: background entry points (events, queue jobs, the weekly digest) are skipped while Foretold is
// paused (src/store/pause.ts), and every run adds what it did to the admin page's usage counters when it ends.

import { handler as resolverHandler } from './resolvers';
import * as actions from './actions';
import * as triggers from './triggers';
import { glanceStatus as glance } from './glance';
import { noteRepeatResolve as note, validateRepeatResolve as validate } from './guards';
import { weeklyDigest as digest } from './services/insights';
import * as jql from './services/jql';
import { backgroundPaused } from './store/pause';
import { countWork, flushUsage } from './store/usage';
import { noteProduct } from './store/product';

type Fn = (...args: any[]) => any;

/** Any run: note which install it belongs to, and save its usage counts when it ends. */
function metered<F extends Fn>(fn: F): F {
  return (async (...args: any[]) => {
    noteProduct(args);
    try { return await fn(...args); } finally { await flushUsage().catch(() => undefined); }
  }) as F;
}

/** Background work: skipped while paused (admin pause or the daily SQL budget), counted otherwise. */
function background<F extends Fn>(name: string, kind: 'events' | 'jobs', fn: F): F {
  return metered((async (...args: any[]) => {
    if (await backgroundPaused().catch(() => false)) { countWork('skipped'); console.info(`deja-vu: paused, ${name} skipped`); return undefined; }
    countWork(kind);
    return fn(...args);
  }) as F);
}

export const handler = metered(resolverHandler);

export const findRelatedAction = metered(actions.findRelatedAction);
export const getEvidenceAction = metered(actions.getEvidenceAction);
export const followupDebtAction = metered(actions.followupDebtAction);
export const linkRelatedAction = metered(actions.linkRelatedAction);
export const escalateAction = metered(actions.escalateAction);
export const respondToTriageAction = metered(actions.respondToTriageAction);
export const getTriageAction = metered(actions.getTriageAction);
export const getDecisionsAction = metered(actions.getDecisionsAction);
export const proposeProblemAction = metered(actions.proposeProblemAction);
export const checkPlanAction = metered(actions.checkPlanAction);
export const checkChangeAction = metered(actions.checkChangeAction);
export const checkDeployAction = metered(actions.checkDeployAction);
// Jira Automation action (item 22).
export const automationHistoryAction = metered(actions.automationHistoryAction);

export const onIssueEvent = background('issue event', 'events', triggers.onIssueEvent);
export const onPageEvent = background('page event', 'events', triggers.onPageEvent);
export const indexWorker = background('queue job', 'jobs', triggers.indexWorker);
export const weeklyDigest = background('weekly digest', 'jobs', digest);
// Hourly, in both installs: re-index what changed recently. Each install has its own storage and gets only its own
// product's events, so this is how Jira changes reach the Confluence banners (and page edits the Jira side).
export const hourlyRefresh = background('hourly refresh', 'jobs', triggers.hourlyRefresh);
// Kept but not wired in manifest.yml (see src/triggers.ts).
export const onLifecycle = triggers.onLifecycle;

export const glanceStatus = metered(glance);
// JQL functions (item 4): Jira calls them during a search; they answer even when the SQL budget paused background work.
export const jqlRepeatsOf = metered(jql.jqlRepeatsOf);
export const jqlOpenPromises = metered(jql.jqlOpenPromises);
export const jqlDejaVu = metered(jql.jqlDejaVu);
// Workflow rules must answer even when paused (a validator that fails would block transitions).
export const validateRepeatResolve = metered(validate);
export const noteRepeatResolve = metered(note);
