import type { CSSProperties } from 'react';

export type ClassValue = string | false | null | undefined | 0;

/** Join truthy class names. */
export function cx(...values: ClassValue[]): string {
  return values.filter(Boolean).join(' ');
}

/** Inline style that sets the `--gap` custom property used by `.stack` and `.row`. */
export const gap = (px: number): CSSProperties => ({ '--gap': `${px}px` }) as CSSProperties;

/** Inline style with CSS custom properties (typed escape hatch for `--var` keys). */
export const vars = (values: Record<string, string | number>): CSSProperties => values as CSSProperties;

let counter = 0;

/** Client-side id for optimistic rows and DOM ids (no crypto dependency). */
export function localId(prefix = 'local'): string {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}
