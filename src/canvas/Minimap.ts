// DOM overlay for the canvas minimap: one rect per panel plus the viewport.
// Geometry comes from minimapModel; this file only draws and handles the drag.
import { followPointer, swallowNextClick } from "../ui/pointerDrag";
import type { Uuid } from "../types";
import type { Rect } from "./geometry";
import {
  MINIMAP_H, MINIMAP_W, fromMinimap, minimapBounds, minimapLayout, toMinimap, viewportWorld,
} from "./minimapModel";
import type { CanvasHost, WorkspaceCanvas } from "./WorkspaceCanvas";

const REFRESH_MS = 2000;
// AgentStatus values (working|waiting|done|idle) plus the plain-terminal ones.
const STATUS_CLASS: Record<string, string> = {
  working: "running", running: "running", waiting: "attention", attention: "attention", done: "done",
};

export class Minimap {
  private readonly box: HTMLElement;
  private readonly panelEls = new Map<Uuid, HTMLElement>();
  private readonly viewEl: HTMLElement;
  private timer: ReturnType<typeof setInterval> | null = null;
  private visible = false;
  private readonly unsubs: Array<() => void> = [];
  private cancelDrag: (() => void) | null = null;
  private frame_: number | null = null;
  private frameIsRaf = false;
  /** The map's frame while it is dragged, so it does not rescale under the pointer. */
  private frozen: { bounds: Rect; layout: ReturnType<typeof minimapLayout> } | null = null;

  constructor(private readonly canvas: WorkspaceCanvas, private readonly host: CanvasHost) {
    this.box = document.createElement("div");
    this.box.className = "canvas-minimap";
    this.box.style.display = "none";
    this.viewEl = document.createElement("div");
    this.viewEl.className = "canvas-minimap__view";
    this.box.appendChild(this.viewEl);
    canvas.element.appendChild(this.box);
    this.box.addEventListener("pointerdown", (e) => this.onDown(e));
    this.unsubs.push(canvas.onViewChange(() => this.update()), canvas.onGeometryChange(() => this.update()));
    this.setVisible(host.minimapEnabled());
  }

  get element(): HTMLElement {
    return this.box;
  }

  setVisible(on: boolean): void {
    const show = on && this.canvas.fullscreenId() === null && !this.canvas.isSplit();
    if (show === this.visible && this.box.style.display === (show ? "" : "none")) return;
    this.visible = show;
    this.box.style.display = show ? "" : "none";
    if (show) {
      this.draw();
      if (!this.timer) this.timer = setInterval(() => this.update(), REFRESH_MS);
    } else if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Redraw at most once per animation frame, however many view/geometry events arrive. */
  update(): void {
    // Showing or hiding is immediate; only the redraw is coalesced.
    const want = this.host.minimapEnabled() && this.canvas.fullscreenId() === null && !this.canvas.isSplit();
    if (want !== this.visible) {
      this.setVisible(want);
      return;
    }
    if (this.frame_ !== null) return;
    const run = (): void => {
      this.frame_ = null;
      this.draw();
    };
    this.frameIsRaf = typeof requestAnimationFrame === "function";
    this.frame_ = this.frameIsRaf ? requestAnimationFrame(run) : (setTimeout(run, 16) as unknown as number);
  }

  private draw(): void {
    const want = this.host.minimapEnabled() && this.canvas.fullscreenId() === null && !this.canvas.isSplit();
    if (want !== this.visible) {
      this.setVisible(want);
      return;
    }
    if (!this.visible) return;
    // Hidden workspace: draw once when it is shown again (resize or the next tick).
    if (this.canvas.element.getClientRects().length === 0) return;
    const { bounds, layout, rects } = this.frame();
    const live = new Set<Uuid>();
    for (const { id, rect } of rects) {
      live.add(id);
      let el = this.panelEls.get(id);
      if (!el) {
        el = document.createElement("div");
        this.panelEls.set(id, el);
        this.box.insertBefore(el, this.viewEl);
      }
      const cls = STATUS_CLASS[this.host.cardInfo(id).status];
      const className = "canvas-minimap__panel" + (cls ? ` canvas-minimap__panel--${cls}` : "");
      if (el.className !== className) el.className = className;
      place(el, toMinimap(layout, bounds, rect));
    }
    for (const [id, el] of this.panelEls) {
      if (!live.has(id)) {
        el.remove();
        this.panelEls.delete(id);
      }
    }
    place(this.viewEl, toMinimap(layout, bounds, viewportWorld(this.canvas.view(), this.canvas.areaSize())));
  }

  dispose(): void {
    this.cancelDrag?.();
    if (this.frame_ !== null) {
      if (this.frameIsRaf) cancelAnimationFrame(this.frame_);
      else clearTimeout(this.frame_);
      this.frame_ = null;
    }
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    this.box.remove();
  }

  private frame(): { bounds: Rect; layout: ReturnType<typeof minimapLayout>; rects: Array<{ id: Uuid; rect: Rect }> } {
    const rects = this.canvas.panelRects();
    if (this.frozen) return { ...this.frozen, rects };
    const vp = viewportWorld(this.canvas.view(), this.canvas.areaSize());
    const bounds = minimapBounds(rects.map((r) => r.rect), vp);
    return { bounds, layout: minimapLayout(bounds, { w: MINIMAP_W, h: MINIMAP_H }), rects };
  }

  private onDown(ev: PointerEvent): void {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    ev.preventDefault();
    this.cancelDrag?.();
    // The map is fixed for the whole drag so the thumb tracks the pointer.
    this.frozen = null;
    const { bounds, layout } = this.frame();
    this.frozen = { bounds, layout };
    const to = (e: PointerEvent): void => {
      const o = this.box.getBoundingClientRect();
      this.canvas.centerOn(fromMinimap(layout, bounds, { x: e.clientX - o.left, y: e.clientY - o.top }));
    };
    let moved = false;
    to(ev);
    this.cancelDrag = followPointer(
      (e) => {
        moved = true;
        to(e);
      },
      () => {
        this.cancelDrag = null;
        this.frozen = null;
        if (moved) swallowNextClick();
        this.update();
      },
    );
  }
}

function place(el: HTMLElement, r: Rect): void {
  el.style.left = `${r.x}px`;
  el.style.top = `${r.y}px`;
  el.style.width = `${r.w}px`;
  el.style.height = `${r.h}px`;
}
