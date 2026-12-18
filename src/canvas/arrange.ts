// Keyboard "arrange panel" mode, pure half: which key means what, how a rect
// steps (with the same minimum sizes the resize drag uses), the link-target
// list cursor and when the mode must end. No DOM; the controller is in
// arrangeMode.ts. The mode is explicit, so none of this runs unless the user
// entered it: outside it no key is looked at.
import { GRID_PX, resizeRect, type Rect } from "./geometry";
import type { Uuid } from "../types";
import { OPEN_SELECTORS } from "../ui/modalOpen";

/** One arrow press moves/resizes by this many world px (the snap grid). */
export const STEP = GRID_PX;
/** With Ctrl/Cmd held. */
export const BIG_STEP = GRID_PX * 8;

export type ArrangeAction =
  | { kind: "move"; dx: number; dy: number }
  | { kind: "resize"; dw: number; dh: number }
  | { kind: "commit" }
  | { kind: "cancel" }
  | { kind: "link" }
  | { kind: "swallow" };

export interface KeyLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/**
 * What a key does in arrange mode, or null to leave it alone (an IME
 * composition, Alt chords, Ctrl/Cmd combos that are not an arrow).
 * Every other plain key is swallowed (`swallowsKey`).
 */
export function keyToAction(ev: KeyLike): ArrangeAction | null {
  if (ev.isComposing || ev.key === "Process") return null;
  const mod = ev.ctrlKey || ev.metaKey;
  const dir = ARROWS[ev.key];
  if (dir) {
    if (ev.altKey) return null;
    const step = mod ? BIG_STEP : STEP;
    return ev.shiftKey
      ? { kind: "resize", dw: dir[0] * step, dh: dir[1] * step }
      : { kind: "move", dx: dir[0] * step, dy: dir[1] * step };
  }
  if (mod || ev.altKey) return null;
  if (ev.key === "Enter") return { kind: "commit" };
  if (ev.key === "Escape") return { kind: "cancel" };
  if (ev.key === "l" || ev.key === "L") return { kind: "link" };
  return swallowsKey(ev) ? { kind: "swallow" } : null;
}

/**
 * While the mode is on, every key without Ctrl/Meta/Alt (and not part of an
 * IME composition) is ours, handled or not: letters, Space, Tab, Backspace,
 * Home/End, F-keys must not reach the terminal under the hint bar.
 */
export function swallowsKey(ev: KeyLike): boolean {
  if (ev.isComposing || ev.key === "Process") return false;
  return !(ev.ctrlKey || ev.metaKey || ev.altKey);
}

/** The rect after one move/resize action; resize clamps to MIN_W/MIN_H like the drag. */
export function stepRect(r: Rect, a: ArrangeAction): Rect {
  if (a.kind === "move") return { ...r, x: r.x + a.dx, y: r.y + a.dy };
  if (a.kind === "resize") return resizeRect(r, "se", a.dw, a.dh);
  return r;
}

export function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export type EndReason = "closed" | "workspace" | "blur" | "split" | "fullscreen" | "disposed";

export interface ModeWorld {
  panelExists: boolean;
  activeWorkspace: number;
  split: boolean;
  fullscreen: boolean;
}

/** Why the mode has to end now, or null. Window blur is an event, not state. */
export function endReason(startWorkspace: number, w: ModeWorld): EndReason | null {
  if (!w.panelExists) return "closed";
  if (w.activeWorkspace !== startWorkspace) return "workspace";
  if (w.split) return "split";
  if (w.fullscreen) return "fullscreen";
  return null;
}

/** Why the mode cannot start at all (a notice key), or null. */
export function startBlocker(w: { split: boolean; fullscreen: boolean }): "split" | "fullscreen" | null {
  if (w.split) return "split";
  if (w.fullscreen) return "fullscreen";
  return null;
}

export interface LinkTarget {
  id: Uuid;
  title: string;
}

/** Cursor over the link-target list; wraps at both ends. */
export function moveCursor(index: number, count: number, delta: number): number {
  if (count <= 0) return 0;
  return (((index + delta) % count) + count) % count;
}

/** Keys of the link-target list: up/down move, Enter picks, Escape goes back. */
export function pickKey(ev: KeyLike): "up" | "down" | "pick" | "back" | null {
  if (ev.isComposing || ev.ctrlKey || ev.metaKey || ev.altKey) return null;
  if (ev.key === "ArrowUp") return "up";
  if (ev.key === "ArrowDown") return "down";
  if (ev.key === "Enter") return "pick";
  if (ev.key === "Escape") return "back";
  return null;
}

/** Modal overlays (the app's own open-state list: a hidden, always-mounted palette does not match) and context / New panel menus: while one is open the keys are theirs. */
export const OVERLAY_SELECTOR = `${OPEN_SELECTORS}, .context-menu`;

/** A text-entry element outside `root` (the canvas): it needs every key, so the mode must step aside. */
export function editableOutside(target: Element | null, root: Element): boolean {
  if (!target || root.contains(target)) return false;
  if (target.closest("input, textarea, select")) return true;
  const ce = target.closest("[contenteditable]");
  return ce !== null && ce.getAttribute("contenteditable") !== "false";
}
