// A banner row appearing above the workspace host shortens the canvas by `d`
// from the top. Moving the view's pan by -d keeps every panel where it was on
// screen, so the bottom row (the prompt line) stays visible. Pure: the canvas
// applies the returned view as a translate only (no panel rect change, no PTY
// resize, nothing saved by itself).

import type { CanvasView } from "../types";

export interface BannerShift {
  /** The banner height (px) this canvas's view is currently compensated for. */
  applied: number;
  /** The pan_y from before the first compensation, to give back exactly. */
  base: number | null;
  /** The pan_y the compensation produced: if it is still there, the user did not pan meanwhile. */
  last: number;
}

export const NO_SHIFT: BannerShift = { applied: 0, base: null, last: 0 };

/** Bring `view` in step with a banner stack of height `h`. */
export function syncBannerShift(view: CanvasView, st: BannerShift, h: number): { view: CanvasView; state: BannerShift } {
  const next = Number.isFinite(h) ? Math.max(0, Math.round(h)) : 0;
  if (next === st.applied) return { view, state: st };
  if (next === 0 && st.base !== null && view.pan_y === st.last) {
    return { view: { ...view, pan_y: st.base }, state: NO_SHIFT };
  }
  const base = st.applied === 0 ? view.pan_y : st.base;
  const y = view.pan_y - (next - st.applied);
  return { view: { ...view, pan_y: y }, state: { applied: next, base: next === 0 ? null : base, last: y } };
}

/** The view without the banner compensation: what a save stores, so a restart never drifts by the banner's height. */
export function unshiftedView(view: CanvasView, st: BannerShift): CanvasView {
  if (st.applied === 0) return view;
  if (st.base !== null && view.pan_y === st.last) return { ...view, pan_y: st.base };
  return { ...view, pan_y: view.pan_y + st.applied };
}