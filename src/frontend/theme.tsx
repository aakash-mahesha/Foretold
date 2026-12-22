// The Foretold look on every screen. UI Kit only accepts Atlassian design tokens (no hex colours, fonts or images), so the
// Constellation palette is mapped onto the closest tokens:
//   forest night #0D2119 -> color.background.accent.green.bolder (header strips, white text)
//   chartreuse   #D6FF3D -> the lime accents (lozenges, notes, the bar beside section titles)
//   sage         #7FA58C -> the green subtle accents
// Blue is kept out on purpose: no "primary" buttons, no "inprogress"/"information" appearances, notes instead of blue
// information messages. Links and chart colours are drawn by Atlassian and stay as they are.

import React from 'react';
import { Box, Heading, Inline, Lozenge, Stack, Text, xcss } from '@forge/react';

/** Lozenge appearances in the Foretold palette. Use these names instead of the blue legacy ones. */
export const look = {
  active: 'accent-lime',   // open, in progress, waiting on someone (was the blue "inprogress")
  good: 'success',         // done, fixed
  info: 'accent-teal',     // neutral facts that still need to stand out (was the blue "new")
  watch: 'moved',          // stop-gaps, overdue soon, needs attention
  bad: 'removed',          // failed, different cause, rejected
  plain: 'default',
} as const;
export type Look = (typeof look)[keyof typeof look];

/** Old appearance names -> the Foretold ones (keeps call sites that still say 'inprogress' or 'new' on brand). */
export function brandLook(a?: string): Look {
  switch (a) {
    case 'inprogress': return look.active;
    case 'new': return look.info;
    case 'success': return look.good;
    case 'moved': return look.watch;
    case 'removed': return look.bad;
    default: return look.plain;
  }
}

// Soft, frameless surfaces: tinted backgrounds and round corners instead of borders and solid slabs.
const header = xcss({ backgroundColor: 'color.background.accent.green.subtlest', borderRadius: 'radius.xlarge', paddingBlock: 'space.150', paddingInline: 'space.200' });
const star = xcss({ backgroundColor: 'color.background.accent.lime.bolder', borderRadius: 'radius.full', width: '10px', height: '10px' });
const soft = { borderRadius: 'radius.large', paddingBlock: 'space.150', paddingInline: 'space.200' } as const;
const notes = {
  info: xcss({ ...soft, backgroundColor: 'color.background.accent.lime.subtlest' }),
  warning: xcss({ ...soft, backgroundColor: 'color.background.accent.orange.subtlest' }),
  danger: xcss({ ...soft, backgroundColor: 'color.background.accent.red.subtlest' }),
};
const cardBody = xcss({ paddingInline: 'space.200', paddingBlockStart: 'space.150', paddingBlockEnd: 'space.050' });
/** A number tile (KPIs, counts): a pale lime pebble. */
export const tileXcss = xcss({ backgroundColor: 'color.background.accent.lime.subtlest', borderRadius: 'radius.xlarge', padding: 'space.200', minWidth: '180px' });
/** A group of related items (a plan warning, a queue cluster): a soft grey pebble, no border. */
export const pebble = xcss({ backgroundColor: 'color.background.accent.gray.subtlest', borderRadius: 'radius.xlarge', padding: 'space.200' });
/**
 * One item in a list (an incident, a promise, a page): no box, just a thin sage thread on the left, so a list of
 * items reads as one flowing timeline instead of a stack of boxes.
 */
export const flowRow = xcss({
  paddingBlock: 'space.075', paddingInlineStart: 'space.150',
  borderLeftWidth: 'border.width.selected', borderLeftStyle: 'solid', borderLeftColor: 'color.border.accent.green',
});
const bar = xcss({ backgroundColor: 'color.background.accent.lime.bolder', borderRadius: 'radius.small', width: '4px', height: '16px' });

/**
 * The headline at the top of a screen: a lime dot (the constellation's star), the headline in dark green on a pale green
 * band with round corners, a line under it, and lozenges or a button on the right (children). Replaces the yellow/blue message boxes that used to open each screen.
 */
export function BrandHeader({ title, subtitle, children }: { title: string; subtitle?: string; children?: React.ReactNode }) {
  return (
    <Box xcss={header}>
      <Inline space="space.200" alignBlock="center" spread="space-between" shouldWrap>
        <Inline space="space.150" alignBlock="center">
          <Box xcss={star} />
          <Stack space="space.025">
            <Text weight="bold" color="color.text.accent.green.bolder">{title}</Text>
            {subtitle ? <Text size="small" color="color.text.subtle">{subtitle}</Text> : null}
          </Stack>
        </Inline>
        {children ? <Inline space="space.100" alignBlock="center" shouldWrap>{children}</Inline> : null}
      </Inline>
    </Box>
  );
}

export type Tone = 'info' | 'warning' | 'danger';

/** A Foretold note: a pale lime pebble (info), or pale orange/red for warnings, never blue. */
export function Note({ title, tone = 'info', children }: { title?: string; tone?: Tone; children?: React.ReactNode }) {
  return (
    <Box xcss={notes[tone]}>
      <Stack space="space.050">
        {title ? <Text weight="bold">{title}</Text> : null}
        {children}
      </Stack>
    </Box>
  );
}

/**
 * A Foretold card: the pale headline band on top (with a status chip and an optional action on the right), the
 * content flowing under it, no frame. Used for the banners and risk cards that used to be yellow boxes.
 */
export function BrandCard({ title, tone = 'info', badge, action, children }: {
  title: string; tone?: Tone; badge?: string; action?: React.ReactNode; children?: React.ReactNode;
}) {
  const chip = tone === 'warning' ? <Lozenge appearance="moved">{badge ?? 'Needs attention'}</Lozenge>
    : tone === 'danger' ? <Lozenge appearance="removed">{badge ?? 'Act now'}</Lozenge>
      : badge ? <Lozenge appearance="accent-lime">{badge}</Lozenge> : null;
  return (
    <Stack space="space.0">
      <BrandHeader title={title}>{chip}{action}</BrandHeader>
      {children ? <Box xcss={cardBody}>{children}</Box> : null}
    </Stack>
  );
}

/** A section title with the lime bar in front of it. */
export function BrandTitle({ children }: { children: string }) {
  return (
    <Inline space="space.100" alignBlock="center">
      <Box xcss={bar} />
      <Heading size="xsmall">{children}</Heading>
    </Inline>
  );
}

/** A titled section: lime-bar title, then its content. */
export function BrandSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Stack space="space.100">
      <BrandTitle>{title}</BrandTitle>
      {children}
    </Stack>
  );
}
