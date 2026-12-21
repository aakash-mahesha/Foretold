// Jira global page "Déjà Vu" (Jira allows one global page per app): Insights for every role, and the triage board.

import React from 'react';
import ForgeReconciler, { Heading, Stack, Tab, TabList, TabPanel, Tabs } from '@forge/react';
import { InsightsView } from './insights';
import { TriageBoard } from './board';

const App = () => (
  <Stack space="space.200">
    <Heading size="large">Déjà Vu</Heading>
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
