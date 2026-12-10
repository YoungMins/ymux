import type { CanvasPanel, PaneSpec } from "../types";
import { GAP, MIN_H, MIN_W, gridRects, type Point, type Size } from "../canvas/geometry";

/// Fan-out layout on the canvas: one panel per lane in spec order, in the
/// `gridRects` grid centred on `center` (z 1..n in lane order).
export function fanoutPanels(specs: PaneSpec[], center: Point, cell: Size): CanvasPanel[] {
  if (specs.length === 0) throw new Error("fanoutPanels: no panes");
  return gridRects(specs.length, center, cell).map((r, i) => ({
    x: r.x,
    y: r.y,
    w: r.w,
    h: r.h,
    z: i + 1,
    spec: specs[i],
  }));
}

/// The grid cell that fills `area` for `n` lanes (same cols/rows as
/// `gridRects`), never below the minimum panel size.
export function fanoutCell(n: number, area: Size): Size {
  const cols = n <= 2 ? Math.max(1, n) : Math.ceil(Math.sqrt(n));
  const rows = Math.max(1, Math.ceil(n / cols));
  return {
    w: Math.max(MIN_W, Math.floor((area.w - GAP * (cols - 1)) / cols)),
    h: Math.max(MIN_H, Math.floor((area.h - GAP * (rows - 1)) / rows)),
  };
}
