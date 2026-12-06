/**
 * Which looks are hand-drawn and the colors each one brings. Kept apart from
 * the drawing code so the background can read a look's accent without it.
 */
import type { Look } from '../../lib/settings';

export type HandLook = Exclude<Look, 'standard'>;

export interface LookInfo {
  /** Dark looks build on the midnight theme, light ones on the light theme. */
  dark: boolean;
  accent: string;
  /** Swatch colors for the picker: page, panel, ink, accent, second accent. */
  swatch: [string, string, string, string, string];
}

export const LOOK_INFO: Record<HandLook, LookInfo> = {
  ink: {
    dark: true,
    accent: '#8b7cf6',
    swatch: ['#0c0e13', '#12151c', '#e6e9f0', '#8b7cf6', '#f5a524'],
  },
  sketchbook: {
    dark: false,
    accent: '#6d5ce6',
    swatch: ['#f2ede3', '#fbf8f1', '#2c2b31', '#6d5ce6', '#e0922a'],
  },
  riso: {
    dark: false,
    accent: '#4636c4',
    swatch: ['#f1eadc', '#ffd9cf', '#4636c4', '#ff6b57', '#ffb8ab'],
  },
  blueprint: {
    dark: true,
    accent: '#b4a9ff',
    swatch: ['#14244f', '#18295a', '#eef3ff', '#b4a9ff', '#ffd27a'],
  },
  neon: {
    dark: true,
    accent: '#8b7cf6',
    swatch: ['#09090f', '#0f0f18', '#f6f3ff', '#8b7cf6', '#ff4fa3'],
  },
  sticker: {
    dark: true,
    accent: '#8b7cf6',
    swatch: ['#1c1736', '#272047', '#f6f3ff', '#ffb547', '#5fd3a4'],
  },
};

export function isHandLook(look: Look | string | undefined): look is HandLook {
  return !!look && look !== 'standard' && look in LOOK_INFO;
}

/** The accent in use: a hand-drawn look's own, or the chosen one. */
export function lookAccent(look: Look, accent: string): string {
  return isHandLook(look) ? LOOK_INFO[look].accent : accent;
}
