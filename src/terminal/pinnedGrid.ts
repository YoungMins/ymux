// Grid arithmetic behind the canvas zoom: a terminal keeps its cols/rows while
// its font (and so its box) scales, so the host size that shows a given grid
// is computed here instead of being fitted.

export interface CellMetrics {
  cellW: number;
  cellH: number;
  padH: number;
  padV: number;
  scrollbar: number;
}

/// Exact mirror of `@xterm/addon-fit` `FitAddon.proposeDimensions`: the host
/// size is parseInt-truncated, with the same minimums.
export function proposeGrid(
  hostW: number,
  hostH: number,
  m: CellMetrics,
): { cols: number; rows: number } {
  const w = Math.max(0, Math.trunc(hostW));
  const h = Math.trunc(hostH);
  return {
    cols: Math.max(2, Math.floor((w - m.padH - m.scrollbar) / m.cellW)),
    rows: Math.max(1, Math.floor((h - m.padV) / m.cellH)),
  };
}

/// Smallest integer host size whose `proposeGrid` is exactly `{cols, rows}`.
/// The 1e-9 slack absorbs float noise in `cols * cellW` so an exact integer is not
/// rounded one up past the smallest size.
export function pinnedHostSize(
  cols: number,
  rows: number,
  m: CellMetrics,
): { w: number; h: number } {
  return {
    w: Math.ceil(cols * m.cellW - 1e-9) + m.padH + m.scrollbar,
    h: Math.ceil(rows * m.cellH - 1e-9) + m.padV,
  };
}
