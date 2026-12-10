// Pure model behind the canvas minimap: which world rect the box shows, and
// the maps between world and minimap pixels. No DOM.
import type { CanvasView } from "../types";
import { normalizeView, screenToWorld, type Point, type Rect, type Size } from "./geometry";

export const MINIMAP_W = 180;
export const MINIMAP_H = 120;
const PAD = 0.05;

/** minimap px = (world - bounds origin) * scale + offset */
export interface MinimapLayout { scale: number; ox: number; oy: number }

const finite = (r: Rect): boolean =>
  Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h);

/** The world rect the viewport shows. */
export function viewportWorld(view: CanvasView, area: Size): Rect {
  const v = normalizeView(view);
  const o = screenToWorld(v, { x: 0, y: 0 });
  return { x: o.x, y: o.y, w: area.w / v.zoom, h: area.h / v.zoom };
}

/** Union of the finite panels and the viewport, padded by 5% on every side. */
export function minimapBounds(panels: readonly Rect[], viewport: Rect): Rect {
  let x0 = viewport.x, y0 = viewport.y, x1 = viewport.x + viewport.w, y1 = viewport.y + viewport.h;
  for (const p of panels) {
    if (!finite(p)) continue;
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x + p.w);
    y1 = Math.max(y1, p.y + p.h);
  }
  const px = (x1 - x0) * PAD;
  const py = (y1 - y0) * PAD;
  return { x: x0 - px, y: y0 - py, w: x1 - x0 + 2 * px, h: y1 - y0 + 2 * py };
}

/** Uniform scale; the content is centred in the box. */
export function minimapLayout(bounds: Rect, box: Size): MinimapLayout {
  const ratios = [box.w / bounds.w, box.h / bounds.h].filter((n) => Number.isFinite(n) && n > 0);
  const scale = ratios.length ? Math.min(...ratios) : 1;
  return {
    scale,
    ox: (box.w - bounds.w * scale) / 2,
    oy: (box.h - bounds.h * scale) / 2,
  };
}

export function toMinimap(l: MinimapLayout, bounds: Rect, r: Rect): Rect {
  return {
    x: (r.x - bounds.x) * l.scale + l.ox,
    y: (r.y - bounds.y) * l.scale + l.oy,
    w: r.w * l.scale,
    h: r.h * l.scale,
  };
}

/** Minimap px to world. */
export function fromMinimap(l: MinimapLayout, bounds: Rect, p: Point): Point {
  return { x: (p.x - l.ox) / l.scale + bounds.x, y: (p.y - l.oy) / l.scale + bounds.y };
}

/** Pan so `world` is the viewport centre; zoom unchanged. */
export function viewCenteredOn(view: CanvasView, area: Size, world: Point): CanvasView {
  const v = normalizeView(view);
  return normalizeView({
    pan_x: area.w / 2 - world.x * v.zoom,
    pan_y: area.h / 2 - world.y * v.zoom,
    zoom: v.zoom,
  });
}
