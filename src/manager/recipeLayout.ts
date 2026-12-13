// Where a recipe's panels go: a grid of two columns, filled row by row.

import type { Rect } from "../canvas/geometry";

export const ROLE_W = 720;
export const ROLE_H = 460;
export const ROLE_GAP = 24;
const COLUMNS = 2;

/// `n` rectangles, the first at `origin`, none overlapping.
export function rolesRects(n: number, origin: { x: number; y: number }): Rect[] {
  const out: Rect[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      x: origin.x + (i % COLUMNS) * (ROLE_W + ROLE_GAP),
      y: origin.y + Math.floor(i / COLUMNS) * (ROLE_H + ROLE_GAP),
      w: ROLE_W,
      h: ROLE_H,
    });
  }
  return out;
}
