// The Foretold look on every screen. UI Kit only accepts Atlassian design tokens (no hex colours, fonts or images), so the
// Constellation palette is mapped onto the closest tokens:
//   forest night #0D2119 -> color.background.accent.green.bolder (header strips, white text)
//   chartreuse   #D6FF3D -> the lime accents (lozenges, notes, the bar beside section titles)
//   sage         #7FA58C -> the green subtle accents
// Blue is kept out on purpose: no "primary" buttons, no "inprogress"/"information" appearances, notes instead of blue
// information messages. Links and chart colours are drawn by Atlassian and stay as they are.

import React from 'react';
import { Box, Heading, Inline, Stack, Text, xcss } from '@forge/react';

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

const strip = xcss({ backgroundColor: 'color.background.accent.green.bolder', borderRadius: 'radius.large', paddingBlock: 'space.150', paddingInline: 'space.200' });
const note = xcss({
  backgroundColor: 'color.background.accent.lime.subtlest', borderRadius: 'radius.medium', padding: 'space.150',
  borderLeftWidth: 'border.width.selected', borderLeftStyle: 'solid', borderLeftColor: 'color.border.accent.lime',
});
/** A number tile (KPIs, counts): pale lime with a lime top edge. */
export const tileXcss = xcss({
  backgroundColor: 'color.background.accent.lime.subtlest', borderRadius: 'radius.medium', padding: 'space.200', minWidth: '180px',
  borderTopWidth: 'border.width.selected', borderTopStyle: 'solid', borderTopColor: 'color.border.accent.lime',
});
const bar = xcss({ backgroundColor: 'color.background.accent.lime.bolder', borderRadius: 'radius.small', width: '4px', height: '16px' });

/**
 * The dark-green strip at the top of a screen: the headline in white, a line under it, and lozenges or a button on the
 * right (children). Replaces the yellow/blue message boxes that used to open each screen.
 */
export function BrandHeader({ title, subtitle, children }: { title: string; subtitle?: string; children?: React.ReactNode }) {
  return (
    <Box xcss={strip}>
      <Inline space="space.200" alignBlock="center" spread="space-between" shouldWrap>
        <Stack space="space.050">
          <Text weight="bold" color="color.text.inverse">{title}</Text>
          {subtitle ? <Text size="small" color="color.text.inverse">{subtitle}</Text> : null}
        </Stack>
        {children ? <Inline space="space.100" alignBlock="center" shouldWrap>{children}</Inline> : null}
      </Inline>
    </Box>
  );
}

/** A Foretold note (pale lime, lime edge): for information that used to be a blue SectionMessage. */
export function Note({ title, children }: { title?: string; children?: React.ReactNode }) {
  return (
    <Box xcss={note}>
      <Stack space="space.050">
        {title ? <Text weight="bold">{title}</Text> : null}
        {children}
      </Stack>
    </Box>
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
