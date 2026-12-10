// Pure model of split layout mode: a binary tree that says how a workspace's
// canvas panels are tiled. The panels list stays the only model of which panes
// exist; this tree only arranges them (stored as JSON in `Workspace.split_layout`).
import type { Rect } from "./geometry";

export type SplitDirKey = "h" | "v";
export type SplitNode = { pane: string } | { dir: SplitDirKey; ratio: number; a: SplitNode; b: SplitNode };
type Branch = Extract<SplitNode, { dir: SplitDirKey }>;
export type SplitPath = Array<"a" | "b">;
export type LayoutMode = "canvas" | "split";

export const GUTTER = 4;
export const MIN_W = 120;
export const MIN_H = 80;
const RATIO_MIN = 0.1;
const RATIO_MAX = 0.9;
const MAX_DEPTH = 64;

const isBranch = (n: SplitNode): n is Branch => "dir" in n;
const clampRatio = (r: number): number => Math.min(RATIO_MAX, Math.max(RATIO_MIN, r));

/** The mode a workspace shows: its own non-empty choice, else the global default, else canvas. */
export function resolveLayoutMode(workspaceMode: string | undefined, defaultMode: string | undefined): LayoutMode {
  for (const m of [workspaceMode, defaultMode]) {
    if (m === "split" || m === "canvas") return m;
  }
  return "canvas";
}

/** Parses a stored tree; anything invalid (shape, duplicate ids, absurd depth) is null. */
export function parseSplit(json: string): SplitNode | null {
  if (!json) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  const seen = new Set<string>();
  const walk = (v: unknown, depth: number): SplitNode | null => {
    if (depth > MAX_DEPTH || typeof v !== "object" || v === null || Array.isArray(v)) return null;
    const o = v as Record<string, unknown>;
    if ("pane" in o) {
      if (typeof o.pane !== "string" || o.pane === "" || seen.has(o.pane)) return null;
      seen.add(o.pane);
      return { pane: o.pane };
    }
    if (o.dir !== "h" && o.dir !== "v") return null;
    const a = walk(o.a, depth + 1);
    const b = a && walk(o.b, depth + 1);
    if (!a || !b) return null;
    const ratio = typeof o.ratio === "number" && Number.isFinite(o.ratio) ? clampRatio(o.ratio) : 0.5;
    return { dir: o.dir, ratio, a, b };
  };
  return walk(raw, 0);
}

export function serializeSplit(tree: SplitNode): string {
  return JSON.stringify(tree);
}

/** Pane ids, `a` before `b`. */
export function leaves(tree: SplitNode): string[] {
  return isBranch(tree) ? [...leaves(tree.a), ...leaves(tree.b)] : [tree.pane];
}

/**
 * Splits the leaf `target` (unknown or null: the last leaf) in two; `id` becomes the
 * second child, or the first with `newFirst`. A fresh tree is returned.
 */
export function splitLeaf(
  tree: SplitNode, target: string | null, id: string, dir: SplitDirKey, ratio = 0.5, newFirst = false,
): SplitNode {
  const all = leaves(tree);
  const at = target !== null && all.includes(target) ? target : all[all.length - 1];
  const walk = (n: SplitNode): SplitNode => {
    if (!isBranch(n)) {
      if (n.pane !== at) return n;
      const fresh: SplitNode = { pane: id };
      return newFirst ? { dir, ratio, a: fresh, b: n } : { dir, ratio, a: n, b: fresh };
    }
    return { dir: n.dir, ratio: n.ratio, a: walk(n.a), b: walk(n.b) };
  };
  return walk(tree);
}

/** `splitLeaf` that also starts a tree from nothing. */
export function insertLeaf(tree: SplitNode | null, target: string | null, id: string, dir: SplitDirKey): SplitNode {
  return tree ? splitLeaf(tree, target, id, dir) : { pane: id };
}

/** Removes a leaf; its sibling takes the space. Null when the tree becomes empty. */
export function removeLeaf(tree: SplitNode, id: string): SplitNode | null {
  if (!leaves(tree).includes(id)) return tree;
  const walk = (n: SplitNode): SplitNode | null => {
    if (!isBranch(n)) return n.pane === id ? null : n;
    const a = walk(n.a);
    const b = walk(n.b);
    if (!a) return b;
    if (!b) return a;
    return { dir: n.dir, ratio: n.ratio, a, b };
  };
  return walk(tree);
}

/** Sets the ratio of the branch at `path`; a path that does not lead to a branch changes nothing. */
export function setRatio(tree: SplitNode, path: SplitPath, ratio: number): SplitNode {
  const walk = (n: SplitNode, i: number): SplitNode => {
    if (!isBranch(n)) return n;
    if (i === path.length) return { ...n, ratio: clampRatio(ratio) };
    return path[i] === "a" ? { ...n, a: walk(n.a, i + 1) } : { ...n, b: walk(n.b, i + 1) };
  };
  return walk(tree, 0);
}

/**
 * Brings the tree in line with the panel ids: gone ids drop out (siblings take the
 * space), unknown ids split the focused tile, else the last one. Null for no panels.
 */
export function reconcile(
  tree: SplitNode | null, ids: readonly string[], focusId: string | null, dir: SplitDirKey = "h",
): SplitNode | null {
  if (ids.length === 0) return null;
  const want = new Set(ids);
  let t = tree;
  if (t) {
    for (const id of leaves(t)) if (!want.has(id) && t) t = removeLeaf(t, id);
  }
  const have = new Set(t ? leaves(t) : []);
  const missing = ids.filter((id) => !have.has(id));
  if (missing.length === 0) return t;
  if (!t) return evenChain(missing, dir);
  const all = leaves(t);
  const at = focusId !== null && all.includes(focusId) ? focusId : all[all.length - 1];
  // One reconcile adding several tiles shares the target's space evenly.
  return replaceLeaf(t, at, evenChain([at, ...missing], dir));
}

/** Equal shares along `dir`: ratios 1/n, 1/(n-1), ... */
function evenChain(ids: readonly string[], dir: SplitDirKey): SplitNode {
  if (ids.length === 1) return { pane: ids[0] };
  return { dir, ratio: clampRatio(1 / ids.length), a: { pane: ids[0] }, b: evenChain(ids.slice(1), dir) };
}

function replaceLeaf(tree: SplitNode, id: string, node: SplitNode): SplitNode {
  if (!isBranch(tree)) return tree.pane === id ? node : tree;
  return { ...tree, a: replaceLeaf(tree.a, id, node), b: replaceLeaf(tree.b, id, node) };
}

/** Exchanges two leaves' panes; ratios and shape stay. */
export function swapLeaves(tree: SplitNode, x: string, y: string): SplitNode {
  const all = leaves(tree);
  if (x === y || !all.includes(x) || !all.includes(y)) return tree;
  const walk = (n: SplitNode): SplitNode => {
    if (!isBranch(n)) return n.pane === x ? { pane: y } : n.pane === y ? { pane: x } : n;
    return { ...n, a: walk(n.a), b: walk(n.b) };
  };
  return walk(tree);
}

/** The axis to split a tile along: its longer side. */
export function longerSide(r: Rect): SplitDirKey {
  return r.w >= r.h ? "h" : "v";
}

function need(n: SplitNode, axis: SplitDirKey): number {
  if (!isBranch(n)) return axis === "h" ? MIN_W : MIN_H;
  const a = need(n.a, axis);
  const b = need(n.b, axis);
  return n.dir === axis ? a + GUTTER + b : Math.max(a, b);
}

export interface Divider {
  path: SplitPath;
  dir: SplitDirKey;
  /** The gutter to draw and drag. */
  rect: Rect;
  /** The area the branch divides (for `dragRatio`). */
  parent: Rect;
}

/** Tile rect per pane and one divider per branch, filling `area` with no gaps. */
export function layoutSplit(tree: SplitNode, area: Rect): { tiles: Map<string, Rect>; dividers: Divider[] } {
  const tiles = new Map<string, Rect>();
  const dividers: Divider[] = [];
  const walk = (n: SplitNode, r: Rect, path: SplitPath): void => {
    if (!isBranch(n)) {
      tiles.set(n.pane, r);
      return;
    }
    const wide = n.dir === "h";
    const total = wide ? r.w : r.h;
    const avail = Math.max(0, total - GUTTER);
    const na = need(n.a, n.dir);
    const nb = need(n.b, n.dir);
    let first = Math.round(avail * n.ratio);
    if (na + nb <= avail) first = Math.min(avail - nb, Math.max(na, first));
    else first = Math.round((avail * na) / (na + nb));
    const second = avail - first;
    const ra: Rect = wide ? { x: r.x, y: r.y, w: first, h: r.h } : { x: r.x, y: r.y, w: r.w, h: first };
    const gutter: Rect = wide
      ? { x: r.x + first, y: r.y, w: GUTTER, h: r.h }
      : { x: r.x, y: r.y + first, w: r.w, h: GUTTER };
    const rb: Rect = wide
      ? { x: r.x + first + GUTTER, y: r.y, w: second, h: r.h }
      : { x: r.x, y: r.y + first + GUTTER, w: r.w, h: second };
    dividers.push({ path, dir: n.dir, rect: gutter, parent: r });
    walk(n.a, ra, [...path, "a"]);
    walk(n.b, rb, [...path, "b"]);
  };
  walk(tree, area, []);
  return { tiles, dividers };
}

/** Ratio for a divider dragged to `pos` (client coordinate along the split axis). */
export function dragRatio(parent: Rect, dir: SplitDirKey, pos: number): number {
  const start = dir === "h" ? parent.x : parent.y;
  const size = (dir === "h" ? parent.w : parent.h) - GUTTER;
  if (size <= 0) return 0.5;
  return clampRatio((pos - start - GUTTER / 2) / size);
}

export interface PanelBox extends Rect {
  id: string;
}

function chain(nodes: SplitNode[], weights: number[], dir: SplitDirKey): SplitNode {
  if (nodes.length === 1) return nodes[0];
  const total = weights.reduce((s, w) => s + w, 0);
  const ratio = total > 0 ? clampRatio(weights[0] / total) : 0.5;
  return { dir, ratio, a: nodes[0], b: chain(nodes.slice(1), weights.slice(1), dir) };
}

/**
 * A first tree from the panels' canvas rects: rows by vertical overlap, columns
 * inside a row, ratios from the sizes, so switching keeps the rough arrangement.
 */
export function buildFromRects(items: readonly PanelBox[]): SplitNode | null {
  if (items.length === 0) return null;
  const sorted = [...items].sort((p, q) => p.y - q.y || p.x - q.x);
  const rows: Array<{ top: number; bottom: number; items: PanelBox[] }> = [];
  for (const it of sorted) {
    const row = rows[rows.length - 1];
    if (row) {
      const overlap = Math.min(row.bottom, it.y + it.h) - Math.max(row.top, it.y);
      if (overlap > 0.5 * Math.min(it.h, row.bottom - row.top)) {
        row.items.push(it);
        row.top = Math.min(row.top, it.y);
        row.bottom = Math.max(row.bottom, it.y + it.h);
        continue;
      }
    }
    rows.push({ top: it.y, bottom: it.y + it.h, items: [it] });
  }
  const rowNodes = rows.map((row) => {
    const cols = [...row.items].sort((p, q) => p.x - q.x || p.y - q.y);
    return chain(cols.map((c) => ({ pane: c.id })), cols.map((c) => c.w), "h");
  });
  return chain(rowNodes, rows.map((r) => r.bottom - r.top), "v");
}
