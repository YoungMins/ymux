// Pure canvas geometry. World units are CSS px at zoom 1;
// screen (canvas-local) = world * zoom + pan.
import type { CanvasView, Uuid } from "../types";

export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 2;
export const MIN_W = 240;
export const MIN_H = 120;
export const CARD_FONT_PX = 6;
export const GAP = 16;

export interface Point { x: number; y: number }
export interface Size { w: number; h: number }
export interface Rect { x: number; y: number; w: number; h: number }
export type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export const FALLBACK_AREA: Size = { w: 1600, h: 900 };
export const DEFAULT_PANEL: Size = { w: 800, h: 500 };
/** A new memo panel (a sticky note, not a terminal). */
export const MEMO_PANEL: Size = { w: 260, h: 220 };
/** The chat view's column (`.chat-col` in chat.css), in ems of its font. */
export const CHAT_COLUMN_EM = 52;
/** What stands beside that column: scrollbar, the pane's padding, the frame's border. */
export const CHAT_SIDES_PX = 10 + 2 * 4 + 2;
export const CHAT_PANEL_H = 760;

const MAX_STEPS = 64;

const fin = (n: unknown, d: number): number => (typeof n === "number" && Number.isFinite(n) ? n : d);
const clampZoom = (z: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

export function normalizeView(v: Partial<CanvasView> | undefined | null): CanvasView {
  return {
    pan_x: fin(v?.pan_x, 0),
    pan_y: fin(v?.pan_y, 0),
    zoom: clampZoom(fin(v?.zoom, 1)),
  };
}

export function sanitizeRect(r: Rect, fallback: Rect): Rect {
  return {
    x: fin(r.x, fallback.x),
    y: fin(r.y, fallback.y),
    w: fin(r.w, fallback.w),
    h: fin(r.h, fallback.h),
  };
}

export function worldToScreen(v: CanvasView, p: Point): Point {
  return { x: p.x * v.zoom + v.pan_x, y: p.y * v.zoom + v.pan_y };
}

export function screenToWorld(v: CanvasView, p: Point): Point {
  return { x: (p.x - v.pan_x) / v.zoom, y: (p.y - v.pan_y) / v.zoom };
}

export function rectToScreen(v: CanvasView, r: Rect): Rect {
  const o = worldToScreen(v, r);
  return { x: o.x, y: o.y, w: r.w * v.zoom, h: r.h * v.zoom };
}

/**
 * The world layer's translation: the pan, rounded to whole pixels so text in
 * the (never repainted) panels stays crisp. Panels sit at world * zoom inside
 * the layer; screen = layer position + this offset.
 */
export function layerOffset(v: CanvasView): Point {
  return { x: Math.round(v.pan_x), y: Math.round(v.pan_y) };
}

/** A world rect as laid out inside the world layer (no pan). */
export function rectToLayer(zoom: number, r: Rect): Rect {
  return { x: r.x * zoom, y: r.y * zoom, w: r.w * zoom, h: r.h * zoom };
}

/** A rect inside the world layer, in the canvas element's own coordinates. */
export function layerRectToScreen(r: Rect, off: Point): Rect {
  return { x: r.x + off.x, y: r.y + off.y, w: r.w, h: r.h };
}

/** Where the dot grid's (cell-sized, one cell oversized on every side) layer sits: `off` modulo `cell`, in [0, cell). */
export function gridOffset(off: Point, cell: number): Point {
  const m = (n: number): number => (cell > 0 ? ((n % cell) + cell) % cell : 0);
  return { x: m(off.x), y: m(off.y) };
}

/** `anchor` is in screen px; the world point under it stays put. */
export function zoomAt(v: CanvasView, anchor: Point, nextZoom: number): CanvasView {
  const zoom = clampZoom(fin(nextZoom, v.zoom));
  const w = screenToWorld(v, anchor);
  return { pan_x: anchor.x - w.x * zoom, pan_y: anchor.y - w.y * zoom, zoom };
}

export function panBy(v: CanvasView, dx: number, dy: number): CanvasView {
  return { ...v, pan_x: v.pan_x + dx, pan_y: v.pan_y + dy };
}

/** World deltas; clamps to MIN_W/MIN_H with the opposite edge fixed. */
export function resizeRect(r: Rect, edge: Edge, dx: number, dy: number): Rect {
  let { x, y, w, h } = r;
  const right = r.x + r.w;
  const bottom = r.y + r.h;
  if (edge.includes("e")) w = Math.max(MIN_W, r.w + dx);
  if (edge.includes("s")) h = Math.max(MIN_H, r.h + dy);
  if (edge.includes("w")) {
    w = Math.max(MIN_W, r.w - dx);
    x = right - w;
  }
  if (edge.includes("n")) {
    h = Math.max(MIN_H, r.h - dy);
    y = bottom - h;
  }
  return { x, y, w, h };
}

export const SNAP_PX = 6;
export const GRID_PX = 8;

/** A line in world coordinates: axis "x" is vertical at x = at spanning y from..to; "y" is horizontal. */
export interface SnapGuide { axis: "x" | "y"; at: number; from: number; to: number }
export interface SnapResult { rect: Rect; guides: SnapGuide[] }

type Axis = "x" | "y";
interface AxisMatch { delta: number; at: number; other: Rect }

const SIZE: Record<Axis, "w" | "h"> = { x: "w", y: "h" };
const finiteRect = (r: Rect): boolean =>
  Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h);
const grid = (v: number): number => Math.round(v / GRID_PX) * GRID_PX;
const threshold = (zoom: number): number => SNAP_PX / (Number.isFinite(zoom) && zoom > 0 ? zoom : 1);
/** start, centre, end of a rect on one axis. */
const extent = (r: Rect, a: Axis): number[] => [r[a], r[a] + r[SIZE[a]] / 2, r[a] + r[SIZE[a]]];

/** Smallest |delta| <= thr; ties go to the earlier other, then the earlier value, then the earlier target. */
function snapAxis(values: readonly number[], others: readonly Rect[], a: Axis, thr: number): AxisMatch | null {
  let best: AxisMatch | null = null;
  for (const other of others) {
    const targets = extent(other, a);
    for (const v of values) {
      for (const t of targets) {
        const d = t - v;
        if (Math.abs(d) <= thr && (best === null || Math.abs(d) < Math.abs(best.delta))) {
          best = { delta: d, at: t, other };
        }
      }
    }
  }
  return best;
}

function guideFor(a: Axis, m: AxisMatch, rect: Rect): SnapGuide {
  const b: Axis = a === "x" ? "y" : "x";
  const o = m.other;
  return {
    axis: a,
    at: m.at,
    from: Math.min(rect[b], o[b]),
    to: Math.max(rect[b] + rect[SIZE[b]], o[b] + o[SIZE[b]]),
  };
}

/** `rect` is the raw dragged rect; w/h are kept. Panel edges/centres win over the grid, per axis. */
export function snapMove(rect: Rect, others: readonly Rect[], zoom: number): SnapResult {
  const thr = threshold(zoom);
  const near = others.filter(finiteRect);
  const out = { ...rect };
  const matches: Partial<Record<Axis, AxisMatch>> = {};
  for (const a of ["x", "y"] as const) {
    const m = snapAxis(extent(rect, a), near, a, thr);
    if (m) matches[a] = m;
    out[a] = m ? rect[a] + m.delta : grid(rect[a]);
  }
  const guides: SnapGuide[] = [];
  for (const a of ["x", "y"] as const) {
    const m = matches[a];
    if (m) guides.push(guideFor(a, m, out));
  }
  return { rect: out, guides };
}

/** `rect` is the raw (clamped) resizeRect result; only the edges named in `edge` move. */
export function snapResize(rect: Rect, edge: Edge, others: readonly Rect[], zoom: number): SnapResult {
  const thr = threshold(zoom);
  const near = others.filter(finiteRect);
  const out = { ...rect };
  const matches: Partial<Record<Axis, AxisMatch>> = {};
  const axes: [Axis, string, string, number][] = [["x", "w", "e", MIN_W], ["y", "n", "s", MIN_H]];
  for (const [a, low, high, min] of axes) {
    const size = SIZE[a];
    const start = rect[a];
    const end = start + rect[size];
    const isHigh = edge.includes(high);
    if (!isHigh && !edge.includes(low)) continue;
    const v = isHigh ? end : start;
    const m = snapAxis([v], near, a, thr);
    const snapped = m ? v + m.delta : grid(v);
    const newSize = isHigh ? snapped - start : end - snapped;
    if (!(newSize >= min)) continue;
    out[size] = newSize;
    if (!isHigh) out[a] = snapped;
    if (m) matches[a] = m;
  }
  const guides: SnapGuide[] = [];
  for (const a of ["x", "y"] as const) {
    const m = matches[a];
    if (m) guides.push(guideFor(a, m, out));
  }
  return { rect: out, guides };
}

/** Open intervals: touching is not overlapping. */
export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export function placeBeside(anchor: Rect, side: "right" | "below", others: readonly Rect[]): Rect {
  const right = side === "right";
  const r: Rect = {
    x: right ? anchor.x + anchor.w + GAP : anchor.x,
    y: right ? anchor.y : anchor.y + anchor.h + GAP,
    w: anchor.w,
    h: anchor.h,
  };
  for (let i = 0; i < MAX_STEPS; i++) {
    const hit = others.find((o) => overlaps(r, o));
    if (!hit) break;
    if (right) r.x = hit.x + hit.w + GAP;
    else r.y = hit.y + hit.h + GAP;
  }
  return r;
}

export function placeAtCenter(center: Point, size: Size, others: readonly Rect[]): Rect {
  const r: Rect = { x: center.x - size.w / 2, y: center.y - size.h / 2, w: size.w, h: size.h };
  for (let i = 0; i < MAX_STEPS && others.some((o) => overlaps(r, o)); i++) {
    r.x += 32;
    r.y += 32;
  }
  return r;
}

export function viewportCenterWorld(v: CanvasView, area: Size): Point {
  return screenToWorld(v, { x: area.w / 2, y: area.h / 2 });
}

export function isCard(baseFontPx: number, zoom: number): boolean {
  return baseFontPx * zoom < CARD_FONT_PX;
}

export function intersectsArea(v: CanvasView, r: Rect, area: Size): boolean {
  const s = rectToScreen(v, r);
  return s.x < area.w && s.x + s.w > 0 && s.y < area.h && s.y + s.h > 0;
}

/** Zoom within this of 1 counts as 100% (wheel/fit leave floats like 0.99999). */
export const ZOOM_FULL_EPS = 0.001;
export function isFullZoom(zoom: number): boolean {
  return Math.abs(zoom - 1) < ZOOM_FULL_EPS;
}

/** Page zoom range of a live native browser (mirrors the backend clamp). */
export const BROWSER_ZOOM_MIN = 0.25;
export const BROWSER_ZOOM_MAX = 5;
export function browserPageZoom(zoom: number): number {
  return Math.min(BROWSER_ZOOM_MAX, Math.max(BROWSER_ZOOM_MIN, zoom));
}

/**
 * Whether a panel's native browser child window is shown: the canvas has a real
 * size (a hidden workspace measures 0), no gesture is under way (it would lag a
 * frame behind), the panel is not a card, and it is the fullscreen panel or in
 * view while nothing is fullscreen.
 */
export function browserLive(o: {
  measured: boolean;
  busy: boolean;
  card: boolean;
  isFullscreen: boolean;
  anyFullscreen: boolean;
  inView: boolean;
}): boolean {
  return o.measured && !o.busy && !o.card && (o.isFullscreen || (!o.anyFullscreen && o.inView));
}

/**
 * The view (zoom exactly 1) that shows `r` centred in `area`, or null when it
 * is larger than the area and cannot fit at 100%.
 */
export function bringIntoView(r: Rect, area: Size): CanvasView | null {
  if (r.w > area.w || r.h > area.h) return null;
  return {
    pan_x: area.w / 2 - (r.x + r.w / 2),
    pan_y: area.h / 2 - (r.y + r.h / 2),
    zoom: 1,
  };
}

/** `r` shrunk (same centre) until it fits in `area` less `margin` per side. */
export function shrinkToArea(r: Rect, area: Size, margin: number): Rect {
  const w = Math.min(r.w, Math.max(1, area.w - 2 * margin));
  const h = Math.min(r.h, Math.max(1, area.h - 2 * margin));
  return { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h };
}

/** A new panel that opens as a chat: its text column exactly full, cut to `area`. */
export function chatPanelSize(fontPx: number, area: Size, height = CHAT_PANEL_H): Size {
  const r = { x: 0, y: 0, w: Math.ceil(CHAT_COLUMN_EM * fontPx) + CHAT_SIDES_PX, h: height };
  const { w, h } = shrinkToArea(r, area, 24);
  return { w, h };
}

/** Fully inside (the native browser rule). */
export function insideArea(v: CanvasView, r: Rect, area: Size): boolean {
  const s = rectToScreen(v, r);
  return s.x >= 0 && s.y >= 0 && s.x + s.w <= area.w && s.y + s.h <= area.h;
}

/**
 * `insideArea`, and the panel's screen rect overlaps none of `avoid` (the
 * canvas's own toolbar, minimap and align bar, which a native webview would
 * paint over). Empty rects are ignored.
 */
export function insideAreaAvoiding(v: CanvasView, r: Rect, area: Size, avoid: readonly Rect[]): boolean {
  if (!insideArea(v, r, area)) return false;
  const s = rectToScreen(v, r);
  return !avoid.some(
    (a) => a.w > 0 && a.h > 0 && s.x < a.x + a.w && s.x + s.w > a.x && s.y < a.y + a.h && s.y + s.h > a.y,
  );
}

export function isPanelShown(o: {
  v: CanvasView; r: Rect; area: Size; baseFontPx: number; fullscreenId: Uuid | null; id: Uuid;
}): boolean {
  const fullscreen = o.fullscreenId === o.id;
  if (o.fullscreenId !== null && !fullscreen) return false;
  return (fullscreen || intersectsArea(o.v, o.r, o.area)) && !isCard(o.baseFontPx, o.v.zoom);
}

function fit(start: number, len: number, extent: number): number {
  // Returns the shift that brings [start, start+len] into [0, extent]; the
  // start edge wins when the span is larger than the extent.
  let d = 0;
  if (start + len > extent) d = extent - (start + len);
  if (start + d < 0) d = -start;
  return d;
}

/** Minimal pan so `r` is inside `area` (top-left wins if larger). */
export function ensureVisible(v: CanvasView, r: Rect, area: Size): CanvasView {
  const s = rectToScreen(v, r);
  const dx = fit(s.x, s.w, area.w);
  const dy = fit(s.y, s.h, area.h);
  return dx === 0 && dy === 0 ? v : { ...v, pan_x: v.pan_x + dx, pan_y: v.pan_y + dy };
}

/** Fan-out grid of `n` cells filled row by row, centred on `center`. */
export function gridRects(n: number, center: Point, cell: Size): Rect[] {
  if (n <= 0) return [];
  const cols = n <= 2 ? n : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const totalW = cols * cell.w + (cols - 1) * GAP;
  const totalH = rows * cell.h + (rows - 1) * GAP;
  const x0 = center.x - totalW / 2;
  const y0 = center.y - totalH / 2;
  const out: Rect[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      x: x0 + (i % cols) * (cell.w + GAP),
      y: y0 + Math.floor(i / cols) * (cell.h + GAP),
      w: cell.w,
      h: cell.h,
    });
  }
  return out;
}
