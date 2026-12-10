// Pure geometry of the link arrows (canvas-local screen px) and the drag decision.
import type { LinkView } from "./linkRouter";
import type { Rect } from "./geometry";

export interface Pt { x: number; y: number }

/** Source right-edge middle, target left-edge middle. */
export function linkAnchors(from: Rect, to: Rect): { a: Pt; b: Pt } {
  return {
    a: { x: from.x + from.w, y: from.y + from.h / 2 },
    b: { x: to.x, y: to.y + to.h / 2 },
  };
}

const r1 = (n: number): number => Math.round(n * 10) / 10 + 0; // + 0 turns -0 into 0

/** Cubic from a to b with horizontal tangents and a bend of at least 40 px. */
export function linkPath(a: Pt, b: Pt): string {
  const k = Math.max(40, Math.abs(b.x - a.x) / 2);
  return `M ${r1(a.x)} ${r1(a.y)} C ${r1(a.x + k)} ${r1(a.y)} ${r1(b.x - k)} ${r1(b.y)} ${r1(b.x)} ${r1(b.y)}`;
}

/** The curve's t = 0.5 point; for this symmetric cubic, the midpoint of a and b. */
export function badgePoint(a: Pt, b: Pt): Pt {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function badgeText(v: LinkView, max: number, hasInstruction = false): string {
  return `${v.rounds}/${max}${hasInstruction ? " ✎" : ""}`;
}
