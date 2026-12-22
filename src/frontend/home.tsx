// Jira global page "Foretold" (Jira shows the title from the manifest, so the page has no heading of its own) (Jira allows one global page per app): Insights for every role, and the triage board.

import React from 'react';
import ForgeReconciler, { Stack, Tab, TabList, TabPanel, Tabs } from '@forge/react';
import { InsightsView } from './insights';
import { TriageBoard } from './board';

const App = () => (
  <Stack space="space.200">
    <Tabs id="deja-vu-home">
      <TabList>
        <Tab>Insights</Tab>
        <Tab>Triage</Tab>
      </TabList>
      <TabPanel><InsightsView /></TabPanel>
      <TabPanel><TriageBoard /></TabPanel>
    </Tabs>
  </Stack>
);

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
