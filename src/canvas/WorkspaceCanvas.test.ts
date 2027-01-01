// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneSpec, Workspace } from "../types";
import { addPanel, findPanel, removePanel, setPanelRect } from "./panels";
import { MINIMAP_H, MINIMAP_W, fromMinimap, minimapBounds, minimapLayout, viewportWorld } from "./minimapModel";
import { WorkspaceCanvas, type CanvasHost } from "./WorkspaceCanvas";

type FakePane = {
  id: string;
  element: HTMLElement;
  scheduleFit: ReturnType<typeof vi.fn>;
  setCanvasZoom?: ReturnType<typeof vi.fn>;
  setCanvasLive?: ReturnType<typeof vi.fn>;
};

function fake(id: string, kind: "term" | "browser" | "plain"): FakePane {
  const p: FakePane = { id, element: document.createElement("div"), scheduleFit: vi.fn() };
  if (kind === "term") p.setCanvasZoom = vi.fn(() => ({ width: 500, height: 300 }));
  if (kind === "browser") p.setCanvasLive = vi.fn();
  return p;
}

const spec = (id: string): PaneSpec => ({ id } as unknown as PaneSpec);

let panes: Map<string, FakePane>;
let host: CanvasHost;
let ws: Workspace;
let container: HTMLElement;

function make(view = { pan_x: 0, pan_y: 0, zoom: 1 }): WorkspaceCanvas {
  ws.view = view;
  const c = new WorkspaceCanvas(container, ws, host);
  c.sync();
  return c;
}

// jsdom measures nothing; a canvas with no size counts as hidden (a workspace switched away from).
let areaPx = 1600;
// A terminal's first layout holds the frame until a real fit lands (next frame); tests run that frame by hand.
let raf: Array<() => void> = [];
afterEach(() => vi.unstubAllGlobals());
const flush = (): void => {
  const run = raf;
  raf = [];
  for (const cb of run) cb();
};
beforeEach(() => {
  areaPx = 1600;
  raf = [];
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    raf.push(cb);
    return raf.length;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => areaPx);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => (areaPx > 0 ? 900 : 0));
  document.body.innerHTML = "";
  container = document.createElement("div");
  document.body.appendChild(container);
  panes = new Map([["a", fake("a", "term")], ["b", fake("b", "plain")], ["w", fake("w", "browser")]]);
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
  };
});

describe("WorkspaceCanvas", () => {
  it("sync creates one frame per panel at world*zoom inside the world layer, translated by the pan", () => {
    addPanel(ws, spec("b"), { x: 100, y: 50, w: 400, h: 200 });
    const c = make({ pan_x: 10, pan_y: 0, zoom: 0.5 });
    const f = c.panelFrame("b")!;
    expect(f.parentElement!.classList.contains("canvas__world")).toBe(true);
    expect(f.parentElement!.style.transform).toBe("translate3d(10px, 0px, 0)");
    expect(c.worldOffset()).toEqual({ x: 10, y: 0 });
    expect(f.style.left).toBe("50px");
    expect(f.style.top).toBe("25px");
    expect(f.style.width).toBe("200px");
    expect(f.style.height).toBe("100px");
    expect(f.querySelector(".canvas-panel__body")!.contains(panes.get("b")!.element)).toBe(true);
  });

  it("sync after removePanel drops the frame and keeps the others' pane elements in place", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
    const c = make();
    const before = panes.get("b")!.element.parentElement;
    removePanel(ws, "a");
    c.sync();
    expect(c.panelFrame("a")).toBeNull();
    expect(panes.get("b")!.element.parentElement).toBe(before);
  });

  it("zoom 0.5 pins the terminal box and never fits", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    expect(panes.get("a")!.setCanvasZoom).toHaveBeenCalledWith(0.5);
    flush(); // the first layout's real fit has landed: the box is measured
    expect(c.panelFrame("a")!.style.height).toBe("324px");
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalledTimes(1); // that first fit only; later zoom never fits
  });

  it("zoom 0.25 shows a card while the pane element stays mounted", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.25 });
    expect(c.panelFrame("a")!.classList.contains("canvas-panel--card")).toBe(true);
    expect(panes.get("a")!.element.isConnected).toBe(true);
    // Out of rendering, not just invisible; shown (and refit pinned) when the card ends.
    const body = c.panelFrame("a")!.querySelector<HTMLElement>(".canvas-panel__body")!;
    expect(body.style.display).toBe("none");
    panes.get("a")!.scheduleFit.mockClear();
    c.setView({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    expect(body.style.display).toBe("");
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalledWith({ pinGrid: true });
  });

  it("ctrl+wheel zooms around the pointer and prevents default", () => {
    addPanel(ws, spec("b"), { x: 0, y: 0, w: 400, h: 200 });
    const c = make();
    const ev = new WheelEvent("wheel", { ctrlKey: true, deltaY: -100, cancelable: true, bubbles: true, clientX: 100, clientY: 100 });
    c.element.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(c.view().zoom).toBeGreaterThan(1);
  });

  it("plain wheel does nothing to the view", () => {
    const c = make();
    c.element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, cancelable: true, bubbles: true }));
    expect(c.view()).toEqual({ pan_x: 0, pan_y: 0, zoom: 1 });
  });

  it("fullscreen hides the others and refits on exit", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
    const c = make();
    c.setFullscreen("a");
    expect(c.panelFrame("b")!.style.visibility).toBe("hidden");
    expect(c.panelFrame("b")!.style.display).toBe("none");
    expect(c.panelFrame("a")!.classList.contains("canvas-panel--fullscreen")).toBe(true);
    c.setFullscreen(null);
    expect(c.panelFrame("b")!.style.visibility).not.toBe("hidden");
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalledWith();
  });

  it("re-boxes a panel whose hotkey bar changed behind a fullscreen one", () => {
    panes.set("b", fake("b", "term"));
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.8 });
    flush();
    const before = parseFloat(c.panelFrame("b")!.style.height);
    c.setFullscreen("a");
    panes.get("b")!.setCanvasZoom!.mockReturnValue({ width: 500, height: 328 });
    c.setFullscreen(null);
    expect(parseFloat(c.panelFrame("b")!.style.height)).toBe(before + 28);
    // The same behind a card.
    c.setView({ pan_x: 0, pan_y: 0, zoom: 0.25 });
    panes.get("b")!.setCanvasZoom!.mockReturnValue({ width: 500, height: 356 });
    c.setView({ pan_x: 0, pan_y: 0, zoom: 0.8 });
    expect(parseFloat(c.panelFrame("b")!.style.height)).toBe(before + 56);
  });

  it("closing the fullscreen panel refits the panels it hid", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
    const c = make();
    c.setFullscreen("a");
    const b = panes.get("b")!;
    b.scheduleFit.mockClear();
    removePanel(ws, "a");
    c.sync();
    expect(c.fullscreenId()).toBeNull();
    expect(c.panelFrame("b")!.style.visibility).not.toBe("hidden");
    expect(b.scheduleFit).toHaveBeenCalled();
  });

  it("refitPanels draws a swapped terminal at its new rect and refits it", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 800, h: 600 });
    const c = make();
    flush();
    expect(c.panelFrame("a")!.style.width).toBe("502px"); // cached box from setCanvasZoom
    setPanelRect(ws, "a", { x: 500, y: 0, w: 800, h: 600 });
    setPanelRect(ws, "b", { x: 0, y: 0, w: 400, h: 200 });
    panes.get("a")!.scheduleFit.mockClear();
    c.refitPanels(["a", "b"]);
    expect(c.panelFrame("a")!.style.width).toBe("800px");
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalled();
  });

  it("native browser is live at any zoom while in view, with the page zoom following", () => {
    addPanel(ws, spec("w"), { x: 100, y: 100, w: 400, h: 300 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    const live = panes.get("w")!.setCanvasLive!;
    expect(live).toHaveBeenLastCalledWith(true, 0.5);
    c.setView({ pan_x: 0, pan_y: 0, zoom: 1 });
    expect(live).toHaveBeenLastCalledWith(true, 1);
    c.setView({ pan_x: 1800, pan_y: 0, zoom: 1 });
    expect(live).toHaveBeenLastCalledWith(false, 1);
  });

  it("a card is never live", () => {
    addPanel(ws, spec("w"), { x: 100, y: 100, w: 400, h: 300 });
    make({ pan_x: 0, pan_y: 0, zoom: 0.25 });
    expect(panes.get("w")!.setCanvasLive!).toHaveBeenLastCalledWith(false, 0.25);
  });

  it("an unmeasured (hidden) canvas hides its browsers and shows them again on resize", () => {
    addPanel(ws, spec("w"), { x: 100, y: 100, w: 400, h: 300 });
    const c = make();
    const live = panes.get("w")!.setCanvasLive!;
    expect(live).toHaveBeenLastCalledWith(true, 1);
    areaPx = 0;
    c.refitPanels(["w"]);
    expect(live).toHaveBeenLastCalledWith(false, 1);
    areaPx = 1600;
    c.refitPanels(["w"]);
    expect(live).toHaveBeenLastCalledWith(true, 1);
  });

  it("a fullscreen browser is shown at 100% whatever the canvas zoom", () => {
    addPanel(ws, spec("w"), { x: 100, y: 100, w: 400, h: 300 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    c.setFullscreen("w");
    expect(panes.get("w")!.setCanvasLive!).toHaveBeenLastCalledWith(true, 1);
  });

  it("a panel move hides the browser for the gesture and shows it once on release", () => {
    addPanel(ws, spec("w"), { x: 100, y: 100, w: 400, h: 300 });
    addPanel(ws, spec("a"), { x: 700, y: 100, w: 400, h: 300 });
    const c = make();
    const live = panes.get("w")!.setCanvasLive!;
    expect(live).toHaveBeenLastCalledWith(true, 1);
    const bar = c.panelFrame("a")!.querySelector<HTMLElement>(".canvas-panel__bar")!;
    bar.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 800, clientY: 110 }));
    expect(live).toHaveBeenLastCalledWith(true, 1); // a press alone is not a gesture
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 820, clientY: 130 }));
    expect(live).toHaveBeenLastCalledWith(false, 1);
    live.mockClear();
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 840, clientY: 150 }));
    expect(live).not.toHaveBeenCalled();
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 840, clientY: 150 }));
    expect(live).toHaveBeenLastCalledWith(true, 1);
    document.body.click(); // consume the click a finished drag swallows
  });

  it("a click without movement on a bar or the background never hides a browser", () => {
    addPanel(ws, spec("w"), { x: 100, y: 100, w: 400, h: 300 });
    addPanel(ws, spec("a"), { x: 700, y: 100, w: 400, h: 300 });
    const c = make();
    const live = panes.get("w")!.setCanvasLive!;
    live.mockClear();
    const bar = c.panelFrame("a")!.querySelector<HTMLElement>(".canvas-panel__bar")!;
    bar.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 800, clientY: 110 }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 800, clientY: 110 }));
    c.element.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 5, clientY: 5 }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 5, clientY: 5 }));
    expect(live).not.toHaveBeenCalledWith(false, expect.anything());
  });

  it("a pure pan re-sends the bounds of a live browser", () => {
    addPanel(ws, spec("w"), { x: 100, y: 100, w: 400, h: 300 });
    const c = make();
    const fit = panes.get("w")!.scheduleFit;
    fit.mockClear();
    c.setView({ pan_x: 20, pan_y: 0, zoom: 1 });
    expect(fit).toHaveBeenCalled();
  });

  it("clicking the paused overlay zooms to 100% and brings the panel into view", () => {
    addPanel(ws, spec("w"), { x: 3300, y: 100, w: 400, h: 300 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    const live = panes.get("w")!.setCanvasLive!;
    expect(live).toHaveBeenLastCalledWith(false, 0.5);
    const o = c.panelFrame("w")!.querySelector<HTMLElement>(".canvas-panel__paused")!;
    expect(o.getAttribute("role")).toBe("button");
    expect(o.tabIndex).toBe(0);
    const down = new Event("pointerdown", { bubbles: true });
    const spy = vi.spyOn(down, "stopPropagation");
    o.dispatchEvent(down);
    expect(spy).toHaveBeenCalled();
    o.click();
    expect(c.view().zoom).toBe(1);
    expect(live).toHaveBeenLastCalledWith(true, 1);
    o.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(host.onToggleFullscreen).not.toHaveBeenCalled();
  });

  it("clicking the overlay of a panel too big for the area toggles fullscreen", () => {
    addPanel(ws, spec("w"), { x: 0, y: 0, w: 5000, h: 300 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    (host.onToggleFullscreen as any).mockImplementation((id: string) => c.setFullscreen(id));
    const live = panes.get("w")!.setCanvasLive!;
    expect(live).toHaveBeenLastCalledWith(false, 0.5);
    const o = c.panelFrame("w")!.querySelector<HTMLElement>(".canvas-panel__paused")!;
    o.click();
    expect(host.onToggleFullscreen).toHaveBeenCalledWith("w");
    expect(c.view().zoom).toBe(1);
    expect(live).toHaveBeenLastCalledWith(true, 1);
    // Fullscreen stays live at another canvas zoom, shown at 100%; a click still restores 100%.
    c.setView({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    expect(live).toHaveBeenLastCalledWith(true, 1);
    o.click();
    expect(c.view().zoom).toBe(1);
  });

  it("a pan moves the world layer and the grid only: no frame is laid out again", () => {
    addPanel(ws, spec("a"), { x: 100, y: 100, w: 400, h: 300 });
    const c = make();
    const f = c.panelFrame("a")!;
    const world = f.parentElement!;
    const grid = c.element.querySelector<HTMLElement>(".canvas__grid")!;
    // A sentinel in left/top: a layout pass would overwrite it.
    f.style.left = "-999px";
    c.setView({ pan_x: 31.4, pan_y: -7.6, zoom: 1 });
    expect(f.style.left).toBe("-999px");
    f.style.left = "100px";
    expect(world.style.transform).toBe("translate3d(31px, -8px, 0)");
    // The dot grid is the pan modulo one cell (24 px at zoom 1).
    expect(grid.style.transform).toBe("translate3d(7px, 16px, 0)");
    // Screen = layer + offset: a hit on the panel's on-screen position finds it.
    expect(c.hitTestPanel(131 + 10, -8 + 110)).toBe("a");
    expect(c.hitTestPanel(10, 10)).toBeNull();
  });

  it("zooming at the cursor keeps the world point under it: layer position * zoom + offset", () => {
    addPanel(ws, spec("a"), { x: 200, y: 100, w: 400, h: 300 });
    const c = make({ pan_x: 40, pan_y: 20, zoom: 1 });
    const before = c.screenToWorld({ x: 300, y: 200 });
    c.zoomTo(0.5, { x: 300, y: 200 });
    const f = c.panelFrame("a")!;
    expect(f.style.left).toBe("100px");
    const off = c.worldOffset();
    expect(f.parentElement!.style.transform).toBe(`translate3d(${off.x}px, ${off.y}px, 0)`);
    const w = c.screenToWorld({ x: 300, y: 200 });
    expect(w.x).toBeCloseTo(before.x, 6);
    expect(w.y).toBeCloseTo(before.y, 6);
    expect(100 + off.x).toBeCloseTo(c.worldToScreen({ x: 200, y: 100 }).x, 0);
  });

  it("the world layer is the identity in fullscreen and in split mode", () => {
    addPanel(ws, spec("a"), { x: 100, y: 100, w: 400, h: 300 });
    addPanel(ws, spec("b"), { x: 600, y: 100, w: 400, h: 300 });
    const c = make({ pan_x: 55, pan_y: 33, zoom: 1 });
    const world = c.panelFrame("a")!.parentElement!;
    c.setFullscreen("a");
    expect(world.style.transform).toBe("");
    expect(c.worldOffset()).toEqual({ x: 0, y: 0 });
    c.setFullscreen(null);
    expect(world.style.transform).toBe("translate3d(55px, 33px, 0)");
    c.setMode("split");
    expect(world.style.transform).toBe("");
    c.setMode("canvas");
    expect(world.style.transform).toBe("translate3d(55px, 33px, 0)");
  });

  it("a panel move drag translates the frame and writes left/top once, on release", () => {
    addPanel(ws, spec("a"), { x: 100, y: 100, w: 400, h: 300 });
    const c = make();
    const f = c.panelFrame("a")!;
    f.style.left = "-999px";
    const bar = f.querySelector<HTMLElement>(".canvas-panel__bar")!;
    bar.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 60, clientY: 30 }));
    expect(c.element.classList.contains("canvas--dragging")).toBe(true);
    expect(f.style.left).toBe("-999px");
    expect(f.style.transform).toMatch(/^translate3d\(/);
    expect(c.panelRect("a")!.x).toBeGreaterThan(100);
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 60, clientY: 30 }));
    document.body.click();
    expect(c.element.classList.contains("canvas--dragging")).toBe(false);
    expect(f.style.transform).toBe("");
    expect(f.style.left).toBe(`${findPanel(ws, "a")!.x}px`);
  });

  it("hitTestPanel picks the highest z", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 400 });
    addPanel(ws, spec("b"), { x: 100, y: 100, w: 400, h: 400 });
    const c = make();
    expect(c.hitTestPanel(150, 150)).toBe("b");
    expect(c.hitTestPanel(10, 10)).toBe("a");
    expect(c.hitTestPanel(900, 900)).toBeNull();
  });

  it("onViewChange / onGeometryChange fire and unsubscribe", () => {
    addPanel(ws, spec("b"), { x: 0, y: 0, w: 400, h: 200 });
    const c = make();
    const v = vi.fn();
    const g = vi.fn();
    const offV = c.onViewChange(v);
    const offG = c.onGeometryChange(g);
    c.setView({ pan_x: 5, pan_y: 0, zoom: 1 });
    expect(v).toHaveBeenCalledTimes(1);
    c.setFullscreen("b");
    expect(g).toHaveBeenCalled();
    offV();
    offG();
    v.mockClear();
    g.mockClear();
    c.setView({ pan_x: 9, pan_y: 0, zoom: 1 });
    c.setFullscreen(null);
    expect(v).not.toHaveBeenCalled();
    expect(g).not.toHaveBeenCalled();
  });

  it("NaN from a view change never reaches the workspace", () => {
    const c = make();
    c.setView({ pan_x: NaN, pan_y: Infinity, zoom: NaN });
    expect(Number.isFinite(ws.view!.pan_x)).toBe(true);
    expect(Number.isFinite(ws.view!.pan_y)).toBe(true);
    expect(Number.isFinite(ws.view!.zoom)).toBe(true);
  });

  it("unmeasured with a previous box keeps it, retries, and stops at the cap", () => {
    vi.useFakeTimers();
    try {
      addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
      const c = make();
      vi.advanceTimersByTime(20); // fake timers own requestAnimationFrame here
      const sz = panes.get("a")!.setCanvasZoom!;
      sz.mockReturnValue("unmeasured");
      c.setView({ pan_x: 0, pan_y: 0, zoom: 0.5 });
      expect(c.panelFrame("a")!.style.height).toBe("324px"); // box from zoom 1 kept
      sz.mockReturnValue({ width: 250, height: 150 });
      vi.advanceTimersByTime(250);
      expect(c.panelFrame("a")!.style.height).toBe("174px");
      sz.mockReturnValue("unmeasured");
      sz.mockClear();
      c.setView({ pan_x: 0, pan_y: 0, zoom: 0.75 });
      vi.advanceTimersByTime(200 * 60);
      const calls = sz.mock.calls.length;
      expect(calls).toBeLessThanOrEqual(22);
      vi.advanceTimersByTime(200 * 60);
      expect(sz.mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose() mid-drag stops the gesture", () => {
    addPanel(ws, spec("b"), { x: 0, y: 0, w: 400, h: 200 });
    const c = make();
    c.element.dispatchEvent(new MouseEvent("pointerdown", { button: 1, bubbles: true, cancelable: true, clientX: 0, clientY: 0 }));
    expect(c.isPanning()).toBe(true);
    c.dispose();
    (host.persist as any).mockClear();
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 50, clientY: 50 }));
    expect(ws.view).toEqual({ pan_x: 0, pan_y: 0, zoom: 1 });
    expect(host.persist).not.toHaveBeenCalled();
  });

  it("Space arms only for a visible canvas and not over a button", () => {
    const c = make();
    Object.defineProperty(c.element, "getClientRects", { value: () => [{}] });
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", bubbles: true, cancelable: true }));
    expect(c.element.classList.contains("canvas--space")).toBe(false);
    const ev = new KeyboardEvent("keydown", { code: "Space", bubbles: true, cancelable: true });
    document.body.dispatchEvent(ev);
    expect(c.element.classList.contains("canvas--space")).toBe(true);
    const hidden = make();
    hidden.element.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", bubbles: true, cancelable: true }));
    expect(hidden.element.classList.contains("canvas--space")).toBe(false);
  });

  it("switching fullscreen A to B restores A", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
    panes.get("b")!.setCanvasZoom = vi.fn(() => ({ width: 500, height: 300 }));
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    c.setFullscreen("a");
    const a = panes.get("a")!;
    a.setCanvasZoom!.mockClear();
    a.scheduleFit.mockClear();
    c.setFullscreen("b");
    expect(a.setCanvasZoom).toHaveBeenLastCalledWith(0.5);
    expect(a.scheduleFit).toHaveBeenCalledWith();
    expect(c.panelFrame("a")!.classList.contains("canvas-panel--fullscreen")).toBe(false);
    expect(c.panelFrame("a")!.style.visibility).toBe("hidden");
  });

  describe("snapping", () => {
    const guides = (c: WorkspaceCanvas): number => c.overlay.querySelectorAll("line.canvas-snap-guide").length;
    const down = (el: Element, x: number, y: number): void => {
      el.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true, cancelable: true, clientX: x, clientY: y }));
    };
    const moveTo = (x: number, y: number, alt = false): void => {
      window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: x, clientY: y, altKey: alt }));
    };
    const setup = (second = true): WorkspaceCanvas => {
      panes.set("a", fake("a", "plain"));
      addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
      if (second) addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
      return make();
    };
    const bar = (c: WorkspaceCanvas): Element => c.panelFrame("a")!.querySelector(".canvas-panel__bar")!;
    const ax = (): number => findPanel(ws, "a")!.x;

    it("move_snaps_to_neighbour_edge", () => {
      const c = setup();
      down(bar(c), 10, 10);
      moveTo(106, 10);
      expect(ax()).toBe(100);
      expect(guides(c)).toBeGreaterThan(0);
      window.dispatchEvent(new MouseEvent("pointerup", { clientX: 106, clientY: 10 }));
      expect(guides(c)).toBe(0);
    });

    it("alt_bypasses_snapping", () => {
      const c = setup();
      down(bar(c), 10, 10);
      moveTo(106, 10, true);
      expect(ax()).toBe(96);
      expect(guides(c)).toBe(0);
    });

    it("resize_snaps_east_edge", () => {
      const c = setup();
      down(c.panelFrame("a")!.querySelector(".canvas-panel__handle--e")!, 400, 100);
      moveTo(497, 100);
      const a = findPanel(ws, "a")!;
      expect(a.x + a.w).toBe(500);
    });

    it("cancelled_gesture_clears_guides", () => {
      const c = setup();
      down(bar(c), 10, 10);
      moveTo(106, 10);
      expect(guides(c)).toBeGreaterThan(0);
      window.dispatchEvent(new Event("blur"));
      expect(guides(c)).toBe(0);
    });

    it("click_below_slop_leaves_an_off_grid_panel_alone", () => {
      panes.set("a", fake("a", "plain"));
      addPanel(ws, spec("a"), { x: 3, y: 2, w: 400, h: 200 });
      addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
      const c = make();
      down(bar(c), 10, 10);
      moveTo(11, 10);
      const a = findPanel(ws, "a")!;
      expect([a.x, a.y]).toEqual([3, 2]);
      window.dispatchEvent(new MouseEvent("pointerup"));
    });

    it("alt_key_during_a_drag_refreshes_the_snap", () => {
      const c = setup();
      down(bar(c), 10, 10);
      moveTo(106, 10);
      expect(ax()).toBe(100);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true }));
      expect(ax()).toBe(96);
      expect(guides(c)).toBe(0);
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt" }));
      expect(ax()).toBe(100);
    });

    it("move_does_not_snap_to_itself", () => {
      const c = setup(false);
      down(bar(c), 10, 10);
      moveTo(23, 13);
      const a = findPanel(ws, "a")!;
      expect([a.x, a.y]).toEqual([16, 0]);
    });
  });

  it("refitAll refits shown panels, pinned at zoom != 1, skipping cards and hidden ones", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    for (const p of panes.values()) p.scheduleFit.mockClear();
    c.refitAll();
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalledWith({ pinGrid: true });
    expect(panes.get("b")!.scheduleFit).toHaveBeenCalledWith({ pinGrid: true });
    // Behind a fullscreen panel: skipped; the fullscreen one is not pinned.
    c.setFullscreen("a");
    for (const p of panes.values()) p.scheduleFit.mockClear();
    c.refitAll();
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalledWith({ pinGrid: false });
    expect(panes.get("b")!.scheduleFit).not.toHaveBeenCalled();
    c.setFullscreen(null);
    // Cards are skipped.
    c.setView({ pan_x: 0, pan_y: 0, zoom: 0.25 });
    for (const p of panes.values()) p.scheduleFit.mockClear();
    c.refitAll();
    expect(panes.get("a")!.scheduleFit).not.toHaveBeenCalled();
    // At 100% a plain fit.
    c.setView({ pan_x: 0, pan_y: 0, zoom: 1 });
    for (const p of panes.values()) p.scheduleFit.mockClear();
    c.refitAll();
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalledWith({ pinGrid: false });
  });
});

describe("first layout of a terminal panel", () => {
  it("at zoom != 1 draws the stored rect, fits for real, and never shrinks the stored rect to xterm's 80x24", () => {
    const a = panes.get("a")!;
    a.setCanvasZoom!.mockReturnValue({ width: 100, height: 60 }); // xterm's default grid before any fit
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 1293, h: 700 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.945 });
    expect(a.setCanvasZoom).toHaveBeenCalledWith(0.945);
    expect(a.scheduleFit).toHaveBeenCalledTimes(1);
    expect(a.scheduleFit).toHaveBeenCalledWith();
    const p = findPanel(ws, "a")!;
    expect(p.w).toBe(1293);
    expect(p.h).toBe(700);
    expect(parseFloat(c.panelFrame("a")!.style.width)).toBeCloseTo(1293 * 0.945 + 0.5, 3);
    // The real fit lands, then the settled grid is measured.
    a.setCanvasZoom!.mockReturnValue({ width: 1200, height: 640 });
    flush();
    expect(c.panelFrame("a")!.style.width).toBe("1202px");
  });

  it("at zoom 1 leaves the stored rect alone", () => {
    const a = panes.get("a")!;
    a.setCanvasZoom!.mockReturnValue({ width: 100, height: 60 });
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 1293, h: 700 });
    const c = make();
    const p = findPanel(ws, "a")!;
    expect(p.w).toBe(1293);
    expect(p.h).toBe(700);
    expect(parseFloat(c.panelFrame("a")!.style.width)).toBe(1293.5); // held with half a pixel of slack
    expect(a.scheduleFit).toHaveBeenCalledWith();
  });

  it("after the first fit a zoom change takes the normal path: no second real fit", () => {
    const a = panes.get("a")!;
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.8 });
    flush();
    expect(a.scheduleFit).toHaveBeenCalledTimes(1);
    a.setCanvasZoom!.mockClear();
    a.setCanvasZoom!.mockReturnValue({ width: 250, height: 150 });
    c.setView({ pan_x: 0, pan_y: 0, zoom: 0.6 });
    flush();
    expect(a.setCanvasZoom).toHaveBeenCalledWith(0.6);
    expect(a.scheduleFit).toHaveBeenCalledTimes(1);
    expect(c.panelFrame("a")!.style.width).toBe("252px");
    expect(raf.length).toBe(0);
  });

  it("does not fit while the pane has no layout box; the next visible apply does", () => {
    const a = panes.get("a")!;
    a.setCanvasZoom!.mockReturnValue({ width: 100, height: 60 });
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 1293, h: 700 });
    areaPx = 0;
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.9 });
    flush();
    expect(a.scheduleFit).not.toHaveBeenCalled();
    expect(findPanel(ws, "a")!.w).toBe(1293);
    areaPx = 1600;
    c.setView({ pan_x: 0, pan_y: 0, zoom: 0.8 });
    expect(a.scheduleFit).toHaveBeenCalledTimes(1);
    expect(findPanel(ws, "a")!.w).toBe(1293);
  });

  it("does not fit while wheeling; the wheel-end pass does", () => {
    const a = panes.get("a")!;
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.9 });
    flush();
    // A fresh canvas whose first layout happens mid-wheel.
    document.body.innerHTML = "";
    container = document.createElement("div");
    document.body.appendChild(container);
    a.scheduleFit.mockClear();
    ws.panels = [];
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    ws.view = { pan_x: 0, pan_y: 0, zoom: 0.9 };
    const c2 = new WorkspaceCanvas(container, ws, host);
    (c2 as any).wheeling = true;
    c2.sync();
    expect(a.scheduleFit).not.toHaveBeenCalled();
    (c2 as any).wheeling = false;
    c2.setView({ pan_x: 0, pan_y: 0, zoom: 0.8 });
    expect(a.scheduleFit).toHaveBeenCalledTimes(1);
    c.dispose();
  });

  it.each([7.25, 7.3, 8.4, 9.05, 7.7, 8.0121])("a rect saved from a fitted grid fits to the same grid after a restart (cell %s px)", (cellW) => {
    const zoom = 0.9447331054820292;
    const cellH = 17;
    const a = panes.get("a")!;
    let calls = 0;
    // FitAddon's floor over the frame's current body; the first call is before any size is set.
    const grid = (c: WorkspaceCanvas): { cols: number; rows: number } => {
      const fr = c.panelFrame("a")!;
      return {
        cols: Math.floor((parseFloat(fr.style.width) - 2) / cellW),
        rows: Math.floor((parseFloat(fr.style.height) - 24) / cellH),
      };
    };
    const session = (rect: { w: number; h: number }): { cols: number; rows: number; w: number; h: number } => {
      document.body.innerHTML = "";
      container = document.createElement("div");
      document.body.appendChild(container);
      ws.panels = [];
      addPanel(ws, spec("a"), { x: 0, y: 0, ...rect });
      calls = 0;
      let c!: WorkspaceCanvas;
      a.setCanvasZoom!.mockImplementation(() => {
        if (calls++ === 0) return { width: 580, height: 408 }; // 80x24, before the fit
        const g = grid(c);
        return { width: g.cols * cellW, height: g.rows * cellH };
      });
      c = make({ pan_x: 0, pan_y: 0, zoom });
      flush();
      const p = findPanel(ws, "a")!;
      return { ...grid(c), w: p.w, h: p.h };
    };
    const first = session({ w: 1293, h: 700 });
    const second = session({ w: first.w, h: first.h });
    const third = session({ w: second.w, h: second.h });
    expect(second.cols).toBe(first.cols);
    expect(second.rows).toBe(first.rows);
    expect(third.cols).toBe(first.cols);
    expect(third.rows).toBe(first.rows);
    expect(second.w).toBeCloseTo(first.w, 6);
    expect(third.h).toBeCloseTo(first.h, 6);
  });
});

describe("minimap", () => {
  let enabled: boolean;
  let c: WorkspaceCanvas;
  const build = (): void => {
    host.minimapEnabled = () => enabled;
    host.setMinimapEnabled = vi.fn((on: boolean) => {
      enabled = on;
      c.refreshMinimap();
    });
  };
  beforeEach(() => {
    enabled = true;
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  });
  afterEach(() => vi.restoreAllMocks());

  it("minimap_shows_one_rect_per_panel_and_the_viewport", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
    build();
    c = make();
    const m = c.minimapElement()!;
    expect(m.querySelectorAll(".canvas-minimap__panel").length).toBe(2);
    expect(m.querySelectorAll(".canvas-minimap__view").length).toBe(1);
  });

  it("minimap_colours_by_agent_status", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 500, y: 0, w: 400, h: 200 });
    host.cardInfo = (id) => ({ kind: "claude", status: id === "a" ? "working" : id === "b" ? "waiting" : "idle", cwd: "/x" });
    build();
    c = make();
    const rects = c.minimapElement()!.querySelectorAll(".canvas-minimap__panel");
    expect(rects[0].classList.contains("canvas-minimap__panel--running")).toBe(true);
    expect(rects[1].classList.contains("canvas-minimap__panel--attention")).toBe(true);
  });

  it("minimap_click_pans_to_that_point", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 2000, y: 1000, w: 400, h: 200 });
    build();
    c = make();
    const m = c.minimapElement()!;
    m.getBoundingClientRect = () => ({ left: 0, top: 0, right: 180, bottom: 120, width: 180, height: 120, x: 0, y: 0, toJSON: () => ({}) });
    const rects = c.panelRects().map((r) => r.rect);
    const vp = viewportWorld(c.view(), c.areaSize());
    const bounds = minimapBounds(rects, vp);
    const layout = minimapLayout(bounds, { w: MINIMAP_W, h: MINIMAP_H });
    const want = fromMinimap(layout, bounds, { x: 90, y: 60 });
    const zoom = c.view().zoom;
    m.dispatchEvent(new MouseEvent("pointerdown", { button: 0, clientX: 90, clientY: 60, bubbles: true }));
    window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    const centre = c.viewportCenterWorld();
    expect(centre.x).toBeCloseTo(want.x);
    expect(centre.y).toBeCloseTo(want.y);
    expect(c.view().zoom).toBe(zoom);
  });

  it("minimap_hidden_when_disabled_and_in_fullscreen", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    enabled = false;
    build();
    c = make();
    const m = c.minimapElement()!;
    expect(m.style.display).toBe("none");
    enabled = true;
    c.refreshMinimap();
    expect(m.style.display).toBe("");
    c.setFullscreen("a");
    expect(m.style.display).toBe("none");
    c.setFullscreen(null);
    expect(m.style.display).toBe("");
  });

  it("toolbar_toggle_flips_the_setting", () => {
    // consume any swallowNextClick listener an earlier test left on window
    window.dispatchEvent(new MouseEvent("click"));
    build();
    c = make();
    const btn = c.toolbar.querySelector<HTMLButtonElement>(".canvas__minimap-toggle")!;
    btn.click();
    expect(host.setMinimapEnabled).toHaveBeenLastCalledWith(false);
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    btn.click();
    expect(host.setMinimapEnabled).toHaveBeenLastCalledWith(true);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
  });

  it("minimap_with_no_panels_renders_only_the_viewport", () => {
    build();
    c = make();
    const m = c.minimapElement()!;
    expect(m.querySelectorAll(".canvas-minimap__panel").length).toBe(0);
    expect(m.querySelectorAll(".canvas-minimap__view").length).toBe(1);
  });

  it("dispose_clears_the_minimap_timer", () => {
    vi.useFakeTimers();
    try {
      addPanel(ws, spec("b"), { x: 0, y: 0, w: 400, h: 200 });
      build();
      c = make();
      const m = c.minimapElement()!;
      c.dispose();
      expect(vi.getTimerCount()).toBe(0);
      expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();
      expect(m.isConnected).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("selection", () => {
  const down = (target: Element, init: MouseEventInit = {}): void => {
    target.dispatchEvent(new MouseEvent("pointerdown", { button: 0, bubbles: true, cancelable: true, ...init }));
  };
  const barOf = (c: WorkspaceCanvas, id: string): Element => c.panelFrame(id)!.querySelector(".canvas-panel__bar")!;
  const three = (): WorkspaceCanvas => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("b"), { x: 600, y: 0, w: 400, h: 200 });
    addPanel(ws, spec("w"), { x: 0, y: 400, w: 400, h: 200 });
    const c = make();
    flush();
    return c;
  };

  it("shift+click on a title bar toggles; plain click on the background clears", () => {
    const c = three();
    down(barOf(c, "a"), { shiftKey: true });
    down(barOf(c, "b"), { shiftKey: true });
    expect(c.selectedIds()).toEqual(["a", "b"]);
    expect(c.panelFrame("a")!.classList.contains("canvas-panel--selected")).toBe(true);
    expect(c.element.querySelector(".canvas__align")).not.toBeNull();
    down(barOf(c, "a"), { shiftKey: true });
    expect(c.selectedIds()).toEqual(["b"]);
    expect(c.element.querySelector(".canvas__align")).toBeNull();
    down(c.element);
    expect(c.selectedIds()).toEqual([]);
  });

  it("a plain press on a panel outside the selection clears it; closed panels are dropped", () => {
    const c = three();
    down(barOf(c, "a"), { shiftKey: true });
    down(barOf(c, "b"), { shiftKey: true });
    removePanel(ws, "b");
    c.sync();
    expect(c.selectedIds()).toEqual(["a"]);
    down(barOf(c, "w"));
    expect(c.selectedIds()).toEqual([]);
  });

  it("dragging a selected bar moves the whole selection and emits geometry", () => {
    const c = three();
    down(barOf(c, "a"), { shiftKey: true });
    down(barOf(c, "b"), { shiftKey: true });
    const geo = vi.fn();
    c.onGeometryChange(geo);
    down(barOf(c, "a"), { clientX: 10, clientY: 10 });
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 90, clientY: 50 }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 90, clientY: 50 }));
    document.body.click(); // consumes the click swallowed after a drag
    expect(geo).toHaveBeenCalled();
    const a = findPanel(ws, "a")!;
    const b = findPanel(ws, "b")!;
    expect(b.x - a.x).toBe(600);
    expect(a.x).toBeGreaterThan(0);
    expect(findPanel(ws, "w")!.x).toBe(0);
    expect(host.persist).toHaveBeenCalled();
  });

  it("align bar button applies the action with one save", () => {
    const c = three();
    for (const id of ["a", "b", "w"]) down(barOf(c, id), { shiftKey: true });
    (host.persist as any).mockClear();
    expect(c.selectedIds()).toEqual(["a", "b", "w"]);
    const btn = c.element.querySelector<HTMLButtonElement>('[data-align="left"]')!;
    btn.click();
    expect(["a", "b", "w"].map((id) => findPanel(ws, id)!.x)).toEqual([0, 0, 0]);
    expect(host.persist).toHaveBeenCalledTimes(1);
  });

  it("Escape clears the selection", () => {
    const c = three();
    Object.defineProperty(c.element, "getClientRects", { value: () => [{}] });
    down(barOf(c, "a"), { shiftKey: true });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(c.selectedIds()).toEqual([]);
  });

  it("a modifier-click on a title bar blurs a focused pane input so Escape clears the selection", () => {
    const c = three();
    Object.defineProperty(c.element, "getClientRects", { value: () => [{}] });
    const pane = document.createElement("div");
    pane.className = "pane";
    const input = document.createElement("textarea");
    pane.appendChild(input);
    document.body.appendChild(pane);
    input.focus();
    expect(document.activeElement).toBe(input);
    down(barOf(c, "a"), { shiftKey: true });
    down(barOf(c, "b"), { ctrlKey: true });
    expect(document.activeElement).not.toBe(input);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(c.selectedIds()).toEqual([]);
    pane.remove();
  });

  it("align at zoom != 1 moves panels but leaves stored w/h untouched", () => {
    const c = three();
    c.setView({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    for (const id of ["a", "b"]) down(barOf(c, id), { shiftKey: true });
    const sizes = (): number[][] => ["a", "b"].map((id) => [findPanel(ws, id)!.w, findPanel(ws, id)!.h]);
    const stored = sizes();
    c.alignSelection("bottom");
    c.alignSelection("right");
    expect(sizes()).toEqual(stored);
    const [a, b] = [findPanel(ws, "a")!, findPanel(ws, "b")!];
    expect(a.x + a.w).toBe(b.x + b.w);
  });

  it("shift+drag on the empty canvas selects the panels it touches", () => {
    const c = three();
    c.element.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1600, bottom: 900, width: 1600, height: 900, x: 0, y: 0, toJSON() {} }) as DOMRect;
    down(c.element, { shiftKey: true, clientX: 500, clientY: 300 });
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 100, clientY: 100 }));
    expect(c.selectedIds()).toEqual(["a"]);
    window.dispatchEvent(new MouseEvent("pointermove", { buttons: 1, clientX: 100, clientY: 450 }));
    window.dispatchEvent(new MouseEvent("pointerup", { clientX: 100, clientY: 450 }));
    expect(c.selectedIds()).toEqual(["a", "w"]);
    expect(c.element.querySelector(".canvas__band")).toBeNull();
    expect(c.view()).toEqual({ pan_x: 0, pan_y: 0, zoom: 1 });
  });
});
