// Pure align / distribute / arrange for a canvas selection: rects in, rects
// out (same order). Results sit on the 8 px grid; overlapping is allowed.
import { GAP, GRID_PX, snapMove, type Rect, type SnapGuide } from "./geometry";

const snap = (v: number): number => Math.round(v / GRID_PX) * GRID_PX;

export function boundsOf(rects: readonly Rect[]): Rect {
  if (rects.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const x2 = Math.max(...rects.map((r) => r.x + r.w));
  const y2 = Math.max(...rects.map((r) => r.y + r.h));
  return { x, y, w: x2 - x, h: y2 - y };
}

// Exact alignment wins over the grid: the shared edge / centre is snapped once,
// every panel is placed against it (its own x / y may be off-grid).
const mapX = (rs: readonly Rect[], f: (r: Rect, b: Rect) => number): Rect[] => {
  const b = boundsOf(rs);
  return rs.map((r) => ({ ...r, x: f(r, b) }));
};
const mapY = (rs: readonly Rect[], f: (r: Rect, b: Rect) => number): Rect[] => {
  const b = boundsOf(rs);
  return rs.map((r) => ({ ...r, y: f(r, b) }));
};

export const alignLeft = (rs: readonly Rect[]): Rect[] => mapX(rs, (_, b) => snap(b.x));
export const alignCenterX = (rs: readonly Rect[]): Rect[] => mapX(rs, (r, b) => snap(b.x + b.w / 2) - r.w / 2);
export const alignRight = (rs: readonly Rect[]): Rect[] => mapX(rs, (r, b) => snap(b.x + b.w) - r.w);
export const alignTop = (rs: readonly Rect[]): Rect[] => mapY(rs, (_, b) => snap(b.y));
export const alignMiddleY = (rs: readonly Rect[]): Rect[] => mapY(rs, (r, b) => snap(b.y + b.h / 2) - r.h / 2);
export const alignBottom = (rs: readonly Rect[]): Rect[] => mapY(rs, (r, b) => snap(b.y + b.h) - r.h);

function distribute(rs: readonly Rect[], a: "x" | "y"): Rect[] {
  if (rs.length < 3) return rs.map((r) => ({ ...r }));
  const s = a === "x" ? "w" : "h";
  const order = rs.map((_, i) => i).sort((i, j) => rs[i][a] - rs[j][a] || i - j);
  const first = rs[order[0]];
  const span = Math.max(...rs.map((r) => r[a] + r[s])) - first[a];
  const total = rs.reduce((n, r) => n + r[s], 0);
  const gap = (span - total) / (rs.length - 1);
  const out = rs.map((r) => ({ ...r }));
  let at = first[a];
  order.forEach((idx, k) => {
    // Outer panels stay put; only the inner ones are placed.
    if (k > 0 && k < order.length - 1) out[idx][a] = snap(at);
    at += rs[idx][s] + gap;
  });
  return out;
}

export const distributeH = (rs: readonly Rect[]): Rect[] => distribute(rs, "x");
export const distributeV = (rs: readonly Rect[]): Rect[] => distribute(rs, "y");

export const sameWidth = (rs: readonly Rect[]): Rect[] => {
  const w = Math.max(...rs.map((r) => r.w));
  return rs.map((r) => ({ ...r, w }));
};
export const sameHeight = (rs: readonly Rect[]): Rect[] => {
  const h = Math.max(...rs.map((r) => r.h));
  return rs.map((r) => ({ ...r, h }));
};

/** Reading order, ~sqrt(n) columns, 16 px gaps, from the selection's top-left; sizes kept. */
export function arrangeGrid(rs: readonly Rect[]): Rect[] {
  const n = rs.length;
  if (n === 0) return [];
  const b = boundsOf(rs);
  const x0 = snap(b.x);
  const y0 = snap(b.y);
  const cols = n <= 2 ? n : Math.ceil(Math.sqrt(n));
  const order = rs.map((_, i) => i).sort((i, j) => rs[i].y - rs[j].y || rs[i].x - rs[j].x || i - j);
  const colW: number[] = Array(cols).fill(0);
  const rowH: number[] = Array(Math.ceil(n / cols)).fill(0);
  order.forEach((idx, k) => {
    colW[k % cols] = Math.max(colW[k % cols], rs[idx].w);
    rowH[Math.floor(k / cols)] = Math.max(rowH[Math.floor(k / cols)], rs[idx].h);
  });
  const colX: number[] = [];
  let x = x0;
  for (const w of colW) {
    colX.push(x);
    x += Math.ceil(w / GRID_PX) * GRID_PX + GAP;
  }
  const rowY: number[] = [];
  let y = y0;
  for (const h of rowH) {
    rowY.push(y);
    y += Math.ceil(h / GRID_PX) * GRID_PX + GAP;
  }
  const out = rs.map((r) => ({ ...r }));
  order.forEach((idx, k) => {
    out[idx].x = colX[k % cols];
    out[idx].y = rowY[Math.floor(k / cols)];
  });
  return out;
}

export interface GroupMove { rects: Rect[]; guides: SnapGuide[] }

/**
 * Move a group by (dx, dy) world px from `starts`: the geometry snap runs on
 * the group's bounding box, every member gets the box's resulting delta.
 * `alt` skips snapping.
 */
export function moveGroup(
  starts: readonly Rect[], dx: number, dy: number, others: readonly Rect[], zoom: number, alt = false,
): GroupMove {
  const b = boundsOf(starts);
  const raw: Rect = { ...b, x: b.x + dx, y: b.y + dy };
  const s = alt ? { rect: raw, guides: [] as SnapGuide[] } : snapMove(raw, others, zoom);
  const ox = s.rect.x - b.x;
  const oy = s.rect.y - b.y;
  return { rects: starts.map((r) => ({ ...r, x: r.x + ox, y: r.y + oy })), guides: s.guides };
}

export type AlignAction =
  | "left" | "centerX" | "right" | "top" | "middleY" | "bottom"
  | "distH" | "distV" | "sameW" | "sameH" | "grid";

export const ALIGN_ACTIONS: readonly AlignAction[] =
  ["left", "centerX", "right", "top", "middleY", "bottom", "distH", "distV", "sameW", "sameH", "grid"];

const FNS: Record<AlignAction, (rs: readonly Rect[]) => Rect[]> = {
  left: alignLeft, centerX: alignCenterX, right: alignRight, top: alignTop, middleY: alignMiddleY,
  bottom: alignBottom, distH: distributeH, distV: distributeV, sameW: sameWidth, sameH: sameHeight, grid: arrangeGrid,
};

/** Selection size an action needs (distribute wants 3+). */
export const alignMinCount = (a: AlignAction): number => (a === "distH" || a === "distV" ? 3 : 2);

export const runAlign = (a: AlignAction, rs: readonly Rect[]): Rect[] => FNS[a](rs);
