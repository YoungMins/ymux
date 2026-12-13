// Pure helpers over a workspace's canvas panel list.
import { panes } from "../layout/LayoutTree";
import type { CanvasPanel, PaneSpec, Uuid, Workspace } from "../types";
import { DEFAULT_PANEL, placeAtCenter, sanitizeRect, type Point, type Rect, type Size } from "./geometry";

export function panelList(ws: Workspace): CanvasPanel[] {
  return ws.panels ?? [];
}

/** Panels' specs in array order; the root tree's panes while panels is empty. */
export function panelSpecs(ws: Workspace): PaneSpec[] {
  const list = panelList(ws);
  return list.length > 0 ? list.map((p) => p.spec) : panes(ws.root);
}

export function findPanel(ws: Workspace, id: Uuid): CanvasPanel | null {
  return panelList(ws).find((p) => p.spec.id === id) ?? null;
}

export function findPanelSpec(ws: Workspace, id: Uuid): PaneSpec | null {
  return panelSpecs(ws).find((s) => s.id === id) ?? null;
}

/** The id of the workspace whose model holds panel `id` (shown this run or not), or null. */
export function workspaceIdOfPanel(workspaces: readonly Workspace[], id: Uuid): number | null {
  for (const ws of workspaces) if (findPanelSpec(ws, id)) return ws.id;
  return null;
}

/** Patches `panel.spec` in place (no field copy, so no field can be dropped). */
export function mutatePanelSpec(ws: Workspace, id: Uuid, patch: (s: PaneSpec) => void): boolean {
  const p = findPanel(ws, id);
  if (!p) return false;
  patch(p.spec);
  return true;
}

const maxZ = (ws: Workspace): number => panelList(ws).reduce((m, p) => Math.max(m, p.z), 0);

export function addPanel(ws: Workspace, spec: PaneSpec, rect: Rect): CanvasPanel {
  const panel: CanvasPanel = { x: rect.x, y: rect.y, w: rect.w, h: rect.h, z: maxZ(ws) + 1, spec };
  (ws.panels ??= []).push(panel);
  return panel;
}

/** Also drops links with `from === id || to === id`. */
export function removePanel(ws: Workspace, id: Uuid): boolean {
  const i = panelList(ws).findIndex((p) => p.spec.id === id);
  if (i < 0) return false;
  ws.panels!.splice(i, 1);
  if (ws.links) ws.links = ws.links.filter((l) => l.from !== id && l.to !== id);
  return true;
}

/**
 * `removePanel`, but a canvas workspace never reaches zero panels (migration
 * would resurrect the old root layout): closing the last one adds the panel
 * `makeSpec()` makes, filling `area` around `center`. Returns that panel, or
 * null when others remain; `removed` is false for an unknown id.
 */
export function removePanelKeepingOne(
  ws: Workspace,
  id: Uuid,
  makeSpec: () => PaneSpec,
  center: Point,
  area: Size,
): { removed: boolean; replacement: CanvasPanel | null } {
  if (!removePanel(ws, id)) return { removed: false, replacement: null };
  if (panelList(ws).length > 0) return { removed: true, replacement: null };
  return { removed: true, replacement: addPanel(ws, makeSpec(), placeAtCenter(center, area, [])) };
}

/** z = max + 1 unless already on top. */
export function raisePanel(ws: Workspace, id: Uuid): boolean {
  const p = findPanel(ws, id);
  if (!p) return false;
  const top = maxZ(ws);
  const unique = panelList(ws).filter((q) => q.z === top).length === 1;
  if (p.z === top && unique) return false;
  p.z = top + 1;
  return true;
}

export function setPanelRect(ws: Workspace, id: Uuid, r: Rect): boolean {
  const p = findPanel(ws, id);
  if (!p) return false;
  const next = sanitizeRect(r, p);
  p.x = next.x;
  p.y = next.y;
  p.w = next.w;
  p.h = next.h;
  return true;
}

export function swapPanelRects(ws: Workspace, a: Uuid, b: Uuid): boolean {
  const pa = findPanel(ws, a);
  const pb = findPanel(ws, b);
  if (!pa || !pb) return false;
  const ra: Rect = { x: pa.x, y: pa.y, w: pa.w, h: pa.h };
  const rb: Rect = { x: pb.x, y: pb.y, w: pb.w, h: pb.h };
  setPanelRect(ws, a, rb);
  setPanelRect(ws, b, ra);
  return true;
}

/** Sorted by y, then x, then array index. */
export function readingOrder(ws: Workspace): PaneSpec[] {
  const list = panelList(ws);
  if (list.length === 0) return panes(ws.root);
  return list
    .map((p, i) => ({ p, i }))
    .sort((a, b) => a.p.y - b.p.y || a.p.x - b.p.x || a.i - b.i)
    .map(({ p }) => p.spec);
}

export function worktreePathsOf(ws: Workspace): string[] {
  return panelSpecs(ws).flatMap((s) => (s.worktree_path ? [s.worktree_path] : []));
}

/** Non-finite rect fields -> DEFAULT_PANEL at 0,0; non-integer z -> index + 1. */
export function sanitizePanels(ws: Workspace): boolean {
  let changed = false;
  panelList(ws).forEach((p, i) => {
    const bad = [p.x, p.y, p.w, p.h].some((n) => !Number.isFinite(n));
    if (bad) {
      p.x = 0;
      p.y = 0;
      p.w = DEFAULT_PANEL.w;
      p.h = DEFAULT_PANEL.h;
      changed = true;
    }
    if (!Number.isInteger(p.z)) {
      p.z = i + 1;
      changed = true;
    }
  });
  return changed;
}

/**
 * The fullscreen id after inserting panel `newId`: a panel added while another
 * is fullscreen would sit hidden behind it while focus moves to it, so
 * fullscreen is handed over. null (no fullscreen) stays null.
 */
export function fullscreenAfterInsert(current: Uuid | null, newId: Uuid): Uuid | null {
  return current === null ? null : newId;
}
