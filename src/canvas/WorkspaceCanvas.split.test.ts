// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneSpec, Workspace } from "../types";
import { addPanel, removePanel } from "./panels";
import { leaves, parseSplit } from "./splitTree";
import { WorkspaceCanvas, type CanvasHost } from "./WorkspaceCanvas";

const spec = (id: string): PaneSpec => ({ id } as unknown as PaneSpec);
const fake = (id: string) => ({
  id, element: document.createElement("div"), scheduleFit: vi.fn(), setCanvasZoom: vi.fn(() => ({ width: 500, height: 300 })),
});

let panes: Map<string, ReturnType<typeof fake>>;
let host: CanvasHost;
let ws: Workspace;
let container: HTMLElement;
let def = "";
let focus: string | null = null;

const rects = (): unknown => JSON.stringify((ws.panels ?? []).map((p) => [p.spec.id, p.x, p.y, p.w, p.h]));

function make(): WorkspaceCanvas {
  const c = new WorkspaceCanvas(container, ws, host);
  c.sync();
  return c;
}

beforeEach(() => {
  document.body.innerHTML = "";
  container = document.createElement("div");
  document.body.appendChild(container);
  def = "";
  focus = null;
  panes = new Map(["a", "b", "c"].map((id) => [id, fake(id)]));
  ws = { id: 1, name: "w", root: {} as any, panels: [] } as unknown as Workspace;
  host = {
    paneOf: (id) => panes.get(id) as any,
    titleOf: (id) => `T-${id}`,
    cardInfo: () => ({ kind: "claude", status: "idle", cwd: "/x" }),
    baseFontPx: () => 14,
    persist: vi.fn(),
    onFocusPanel: vi.fn(),
    onClosePanel: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onPanelContextMenu: vi.fn(),
    minimapEnabled: () => true,
    setMinimapEnabled: vi.fn(),
    defaultLayoutMode: () => def,
    focusedId: () => focus,
  };
  addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 300 });
  addPanel(ws, spec("b"), { x: 500, y: 20, w: 400, h: 300 });
});

describe("split layout mode", () => {
  it("is off by default and resolves workspace choice over the default", () => {
    const c = make();
    expect(c.mode()).toBe("canvas");
    expect(c.isSplit()).toBe(false);
    def = "split";
    c.refreshMode();
    expect(c.isSplit()).toBe(true);
    c.setMode("canvas");
    expect(ws.layout_mode).toBe("canvas");
    def = "canvas";
    c.refreshMode();
    expect(c.isSplit()).toBe(false);
  });

  it("starts in split when the default says so", () => {
    def = "split";
    const c = make();
    expect(c.isSplit()).toBe(true);
    expect(c.element.classList.contains("canvas--split")).toBe(true);
  });

  it("toggling modes never changes the stored panel rects", () => {
    const c = make();
    const before = rects();
    c.toggleMode();
    expect(c.isSplit()).toBe(true);
    expect(ws.layout_mode).toBe("split");
    expect(rects()).toBe(before);
    c.toggleMode();
    expect(c.isSplit()).toBe(false);
    expect(rects()).toBe(before);
    // The tree stays stored for next time.
    expect(parseSplit(ws.split_layout!)).not.toBeNull();
    expect(ws.layout_mode).toBe("canvas");
  });

  it("builds the first tree from the canvas arrangement and tiles the frames with a divider", () => {
    const c = make();
    c.toggleMode();
    const tree = parseSplit(ws.split_layout!)!;
    expect(leaves(tree)).toEqual(["a", "b"]);
    expect(c.element.querySelectorAll(".canvas__divider")).toHaveLength(1);
    const a = c.panelRect("a")!;
    const b = c.panelRect("b")!;
    expect(a.x).toBe(0);
    expect(b.x).toBeCloseTo(a.w + 4, 5);
    expect(a.h).toBe(b.h);
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalled();
  });

  it("splitInsert adds a tile and closing a panel removes its leaf", () => {
    const c = make();
    c.toggleMode();
    addPanel(ws, spec("c"), { x: 0, y: 400, w: 400, h: 300 });
    c.splitInsert("c", "a", "v");
    c.sync();
    expect(leaves(parseSplit(ws.split_layout!)!).sort()).toEqual(["a", "b", "c"]);
    expect(c.panelRect("c")!.x).toBe(c.panelRect("a")!.x);
    expect(c.panelRect("c")!.y).toBeGreaterThan(c.panelRect("a")!.y);
    removePanel(ws, "a");
    c.sync();
    expect(leaves(parseSplit(ws.split_layout!)!).sort()).toEqual(["b", "c"]);
  });

  it("a panel added behind split mode's back is tiled next to the focused one", () => {
    const c = make();
    c.toggleMode();
    focus = "a";
    addPanel(ws, spec("c"), { x: 0, y: 400, w: 400, h: 300 });
    c.sync();
    expect(leaves(parseSplit(ws.split_layout!)!)).toEqual(["a", "c", "b"]);
  });

  it("wheel zoom and panning are off", () => {
    const c = make();
    c.toggleMode();
    const ev = new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, cancelable: true, bubbles: true });
    c.element.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(c.view().zoom).toBe(1);
  });

  it("dragging a divider changes the stored ratio but not the panel rects", () => {
    const c = make();
    c.toggleMode();
    c.element.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1600, bottom: 900, width: 1600, height: 900, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const before = rects();
    const div = c.element.querySelector(".canvas__divider")!;
    div.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true, cancelable: true, clientX: 800, clientY: 100 }));
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 400, clientY: 100 }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 400, clientY: 100 }));
    const t = parseSplit(ws.split_layout!) as { ratio: number };
    expect(t.ratio).toBeLessThan(0.4);
    expect(c.panelRect("a")!.w).toBeLessThan(c.panelRect("b")!.w);
    expect(rects()).toBe(before);
  });

  it("an invalid stored tree is rebuilt", () => {
    ws.layout_mode = "split";
    ws.split_layout = "{not json";
    const c = make();
    expect(c.isSplit()).toBe(true);
    expect(leaves(parseSplit(ws.split_layout)!)).toEqual(["a", "b"]);
  });

  it("a divider drag fits each pane once, at the end", () => {
    const c = make();
    c.toggleMode();
    c.element.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1600, bottom: 900, width: 1600, height: 900, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const fit = panes.get("a")!.scheduleFit;
    fit.mockClear();
    const div = c.element.querySelector(".canvas__divider")!;
    div.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true, cancelable: true, clientX: 800, clientY: 100 }));
    for (const x of [700, 650, 600, 550, 500]) window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: x, clientY: 100 }));
    expect(fit).not.toHaveBeenCalled();
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 500, clientY: 100 }));
    expect(fit).toHaveBeenCalledTimes(1);
  });

  it("tiles stop above the toolbar strip", () => {
    const c = make();
    c.toggleMode();
    const a = c.panelRect("a")!;
    expect(a.y + a.h).toBeLessThanOrEqual(c.areaSize().h - 36);
  });

  it("several panels appearing at once share the focused tile evenly", () => {
    const c = make();
    c.toggleMode();
    focus = "a";
    for (const id of ["c", "d", "e"]) {
      panes.set(id, fake(id));
      addPanel(ws, spec(id), { x: 0, y: 400, w: 400, h: 300 });
    }
    c.sync();
    const sizes = ["a", "c", "d", "e"].map((id) => { const r = c.panelRect(id)!; return r.w * r.h; });
    expect(Math.max(...sizes) / Math.min(...sizes)).toBeLessThan(1.3);
  });

  it("tileOrder and swapTiles work on the tree and leave panel rects alone", () => {
    const c = make();
    c.toggleMode();
    const before = rects();
    expect(c.tileOrder()).toEqual(["a", "b"]);
    const ax = c.panelRect("a")!.x;
    c.swapTiles("a", "b");
    expect(c.tileOrder()).toEqual(["b", "a"]);
    expect(c.panelRect("b")!.x).toBe(ax);
    expect(rects()).toBe(before);
  });
});
