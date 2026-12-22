// Duplicate warning on the create screen (item 3): a Jira UI modification. It runs in an invisible frame inside the
// Create dialog. When the person leaves the Summary or Description field, it asks the backend whether the issue looks
// like an earlier one and puts the answer in the Summary field's help text (the only message a UI modification can
// show). It never changes a value. If anything fails, the dialog stays as it was.

import { uiModificationsApi } from '@forge/jira-bridge';
import { view } from '@forge/bridge';
import { call } from './call';

let original: string | undefined; // the Summary help text before Foretold changed it
let lastAsked = '';

// Browser-console lines (prefix "Foretold duplicate warning") show how far it got: loaded, field change seen, answer.
const log = (...a: unknown[]) => console.info('Foretold duplicate warning:', ...a);

uiModificationsApi.onInit(({ api }) => {
  original = api.getFieldById('summary')?.getDescription() ?? '';
  log('loaded in the Create dialog', { hasSummary: !!api.getFieldById('summary'), hasDescription: !!api.getFieldById('description') });
}, () => ['summary']);

uiModificationsApi.onChange(async ({ api, change }) => {
  const changed = change.current?.getId();
  log('field changed', changed);
  if (changed !== 'summary' && changed !== 'description') return;
  const summaryField = api.getFieldById('summary');
  if (!summaryField) return;
  const summary = String(summaryField.getValue() ?? '');
  const description = api.getFieldById('description')?.getValue();
  const typed = api.getFieldById('issuetype')?.getValue() as { name?: string } | undefined;
  const ctx: any = await view.getContext().catch(() => undefined);
  const issueTypeName = typed?.name ?? ctx?.extension?.issueType?.name ?? '';
  const ask = JSON.stringify([summary, description, issueTypeName]);
  if (ask === lastAsked) return;
  lastAsked = ask;
  const r = await call<{ hint?: { text: string } }>('getDuplicateHint', { summary, description, issueTypeName }).catch((e) => { log('call failed', e); return undefined; });
  log(r?.hint ? 'hint shown' : 'no hint');
  summaryField.setDescription(r?.hint?.text ?? original ?? '');
}, () => ['summary']);
