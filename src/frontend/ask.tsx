// "Ask Déjà Vu" button: opens Rovo chat with the Déjà Vu agent and a ready-made question about this issue.
// Hidden when Rovo is not enabled on the site, so it never shows a button that cannot work.

import React, { useEffect, useState } from 'react';
import { Button, Inline, Text } from '@forge/react';
import { rovo } from '@forge/bridge';
import { DEJA_VU_AGENT, askPrompt } from '../core/ask';
import type { AskFacts } from '../core/ask';

/** Pass `facts` for an issue (the question is chosen from them) or a ready `prompt` (pages, decisions). */
export function AskDejaVu({ facts, prompt, hint }: { facts?: AskFacts; prompt?: string; hint?: string }) {
  const [enabled, setEnabled] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    rovo.isEnabled().then(setEnabled).catch(() => setEnabled(false));
  }, []);

  if (!enabled) return null;

  const open = () => {
    setFailed(false);
    rovo.open({ type: 'forge', agentKey: DEJA_VU_AGENT.key, agentName: DEJA_VU_AGENT.name, prompt: prompt ?? (facts ? askPrompt(facts) : 'What should I know about the history here?') })
      .catch((e) => { console.warn('deja-vu: could not open Rovo', e); setFailed(true); });
  };

  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <Button appearance="discovery" onClick={open}>Ask Déjà Vu</Button>
      <Text size="small" color="color.text.subtlest">{failed ? 'Rovo chat could not be opened here. Ask the Déjà Vu agent in Rovo instead.' : hint ?? 'Rovo explains the pattern, why fixes did not stick, and what to do now.'}</Text>
    </Inline>
  );
}
