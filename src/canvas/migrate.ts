// One-time migration of a split/tabs layout tree into canvas panels.
import { nodeToSpec } from "../layout/LayoutTree";
import type { CanvasPanel, LayoutNode, Workspace } from "../types";
import { FALLBACK_AREA, normalizeView, type Rect, type Size } from "./geometry";

const clampRatio = (r: number): number =>
  Math.min(0.95, Math.max(0.05, Number.isFinite(r) ? r : 0.5));

export function treeToPanels(root: LayoutNode, area: Size): CanvasPanel[] {
  const out: CanvasPanel[] = [];
  const place = (node: LayoutNode, r: Rect): void => {
    if (node.kind === "pane") {
      out.push({ x: r.x, y: r.y, w: r.w, h: r.h, z: out.length + 1, spec: nodeToSpec(node) });
    } else if (node.kind === "split") {
      const k = clampRatio(node.ratio);
      if (node.direction === "horizontal") {
        const aw = r.w * k;
        place(node.a, { x: r.x, y: r.y, w: aw, h: r.h });
        place(node.b, { x: r.x + aw, y: r.y, w: r.w - aw, h: r.h });
      } else {
        const ah = r.h * k;
        place(node.a, { x: r.x, y: r.y, w: r.w, h: ah });
        place(node.b, { x: r.x, y: r.y + ah, w: r.w, h: r.h - ah });
      }
    } else {
      const n = node.children.length;
      const wide = r.w >= r.h;
      node.children.forEach((c, i) => {
        place(
          c,
          wide
            ? { x: r.x + (r.w / n) * i, y: r.y, w: r.w / n, h: r.h }
            : { x: r.x, y: r.y + (r.h / n) * i, w: r.w, h: r.h / n },
        );
      });
    }
  };
  place(root, { x: 0, y: 0, w: area.w, h: area.h });
  return out;
}

/** panels empty and root has panes: fill panels from root (root untouched). */
export function migrateWorkspace(ws: Workspace, area: Size): boolean {
  if ((ws.panels?.length ?? 0) > 0) return false;
  const panels = treeToPanels(ws.root, area);
  if (panels.length === 0) return false;
  ws.panels = panels;
  ws.view = normalizeView({ pan_x: 0, pan_y: 0, zoom: 1 });
  return true;
}

export function measureArea(el: HTMLElement | null): Size {
  const w = el?.clientWidth ?? 0;
  const h = el?.clientHeight ?? 0;
  return w > 0 && h > 0 ? { w, h } : { ...FALLBACK_AREA };
}
