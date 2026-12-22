// Configuration form of the Jira Automation action "Déjà Vu (Deja Vu): find related history" (item 22). One input, the work
// item to look up; it defaults to the smart value {{issue.key}}, so most rules need no change. Automation enables
// "Next" only after the form has submitted its state once, so the default is submitted when the form opens.

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { HelperMessage, Label, Stack, Text, Textfield, useProductContext } from '@forge/react';
import { view } from '@forge/bridge';

const DEFAULT_KEY = '{{issue.key}}';

const App = () => {
  const ctx = useProductContext();
  const saved: string | undefined = (ctx?.extension as any)?.data?.inputs?.issueKey;
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => {
    if (!ctx || key !== null) return;
    const first = saved || DEFAULT_KEY;
    setKey(first);
    view.submit({ issueKey: first });
  }, [ctx]);
  if (key === null) return null;
  return (
    <Stack space="space.100">
      <Label labelFor="issueKey">Work item</Label>
      <Textfield id="issueKey" name="issueKey" value={key} onChange={(e: any) => { const v = e?.target?.value ?? ''; setKey(v); view.submit({ issueKey: v }); }} />
      <HelperMessage>{`A key such as OPS-51, or a smart value. Leave ${DEFAULT_KEY} to use the rule's work item.`}</HelperMessage>
      <Text size="small">
        Later steps can use the results as smart values, written like {'{{fetchedDejavuHistory.summary}}'}: isRepeat,
        occurrence, earlierKeys, lastKey, lastFix, openPromises, overduePromises, promiseKeys, readFirstUrl and summary.
        For example, add a comment with {'{{fetchedDejavuHistory.summary}}'}, or a condition on
        {' {{fetchedDejavuHistory.isRepeat}}'} equals true. Only items the rule's actor can open are counted.
      </Text>
    </Stack>
  );
};

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
