/// What a panel's frame does with the canvas zoom on a layout pass (pure).
///
/// - `defer`: the panel is not on screen (card mode, or another panel is
///   fullscreen). Its font is not touched; the pass that shows it applies the
///   zoom before the refit, so nothing is lost.
/// - `track`: a wheel-zoom gesture is running and the pane already has a box at
///   an applied zoom. The frame is scaled by a CSS transform instead of
///   re-fonting the terminal once per notch.
/// - `apply`: call `setCanvasZoom`.
/// - `keep`: already applied at this zoom.
export type ZoomAction = "defer" | "track" | "apply" | "keep";

export function zoomAction(o: {
  shown: boolean;
  wheeling: boolean;
  hasBox: boolean;
  appliedZoom: number;
  zoom: number;
}): ZoomAction {
  if (!o.shown) return "defer";
  if (o.appliedZoom === o.zoom) return "keep";
  if (o.wheeling && o.hasBox && Number.isFinite(o.appliedZoom) && o.appliedZoom > 0) return "track";
  return "apply";
}
