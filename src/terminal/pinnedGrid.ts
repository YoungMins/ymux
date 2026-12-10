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
/// Starts from the ceil estimate and corrects against `proposeGrid` itself
/// (up while short, then down while still exact), so float noise in the
/// division cannot leave the result one cell off and no epsilon is needed.
export function pinnedHostSize(
  cols: number,
  rows: number,
  m: CellMetrics,
): { w: number; h: number } {
  let w = Math.ceil(cols * m.cellW) + m.padH + m.scrollbar;
  let h = Math.ceil(rows * m.cellH) + m.padV;
  while (proposeGrid(w, h, m).cols < cols) w++;
  while (proposeGrid(w, h, m).rows < rows) h++;
  while (w > 1 && proposeGrid(w - 1, h, m).cols >= cols) w--;
  while (h > 1 && proposeGrid(w, h - 1, m).rows >= rows) h--;
  return { w, h };
}
