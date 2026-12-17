// Pure geometry of the link arrows (canvas-local screen px) and the drag decision.
import type { LinkView } from "./linkRouter";
import type { Rect } from "./geometry";

export interface Pt { x: number; y: number }

export type Side = "left" | "right" | "top" | "bottom";

const OUT: Record<Side, Pt> = {
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
  top: { x: 0, y: -1 },
  bottom: { x: 0, y: 1 },
};

/** The side a drag from `side` is assumed to arrive at. */
export const OPPOSITE: Record<Side, Side> = { left: "right", right: "left", top: "bottom", bottom: "top" };

function edgeMiddle(r: Rect, s: Side): Pt {
  switch (s) {
    case "left": return { x: r.x, y: r.y + r.h / 2 };
    case "right": return { x: r.x + r.w, y: r.y + r.h / 2 };
    case "top": return { x: r.x + r.w / 2, y: r.y };
    case "bottom": return { x: r.x + r.w / 2, y: r.y + r.h };
  }
}

/**
 * Edge middles joined by a link. Mostly stacked rects (the vertical gap beats
 * the horizontal one) use bottom->top / top->bottom, otherwise right->left /
 * left->right toward the target; overlapping rects keep right->left.
 */
export function linkAnchors(from: Rect, to: Rect): { a: Pt; b: Pt; sa: Side; sb: Side } {
  const hgap = Math.max(to.x - (from.x + from.w), from.x - (to.x + to.w));
  const vgap = Math.max(to.y - (from.y + from.h), from.y - (to.y + to.h));
  let sa: Side = "right";
  if (hgap > 0 || vgap > 0) {
    if (vgap > hgap) sa = to.y + to.h / 2 >= from.y + from.h / 2 ? "bottom" : "top";
    else sa = to.x + to.w / 2 >= from.x + from.w / 2 ? "right" : "left";
  }
  const sb = OPPOSITE[sa];
  return { a: edgeMiddle(from, sa), b: edgeMiddle(to, sb), sa, sb };
}

const r1 = (n: number): number => Math.round(n * 10) / 10 + 0; // + 0 turns -0 into 0

/** Control points: tangents follow the sides, bend of at least 40 px. */
function controls(a: Pt, b: Pt, sa: Side, sb: Side): { c1: Pt; c2: Pt } {
  const k = Math.max(40, (sa === "left" || sa === "right" ? Math.abs(b.x - a.x) : Math.abs(b.y - a.y)) / 2);
  return {
    c1: { x: a.x + OUT[sa].x * k, y: a.y + OUT[sa].y * k },
    c2: { x: b.x + OUT[sb].x * k, y: b.y + OUT[sb].y * k },
  };
}

/** Cubic from a to b leaving side sa and entering side sb. */
export function linkPath(a: Pt, b: Pt, sa: Side = "right", sb: Side = "left"): string {
  const { c1, c2 } = controls(a, b, sa, sb);
  return `M ${r1(a.x)} ${r1(a.y)} C ${r1(c1.x)} ${r1(c1.y)} ${r1(c2.x)} ${r1(c2.y)} ${r1(b.x)} ${r1(b.y)}`;
}

/** The curve's t = 0.5 point. */
export function badgePoint(a: Pt, b: Pt, sa: Side = "right", sb: Side = "left"): Pt {
  const { c1, c2 } = controls(a, b, sa, sb);
  return {
    x: (a.x + 3 * c1.x + 3 * c2.x + b.x) / 8,
    y: (a.y + 3 * c1.y + 3 * c2.y + b.y) / 8,
  };
}

/** Width of the chip behind a badge label: about 6.6px a character plus padding. */
export function badgeWidth(label: string): number {
  return Math.max(26, Math.round([...label].length * 6.6 + 14));
}

export function badgeText(v: LinkView, max: number, hasInstruction = false): string {
  return `${v.rounds}/${max === 0 ? "∞" : max}${hasInstruction ? " ✎" : ""}`;
}
