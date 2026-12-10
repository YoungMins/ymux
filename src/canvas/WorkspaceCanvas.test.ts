// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneSpec, Workspace } from "../types";
import { addPanel, removePanel } from "./panels";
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

beforeEach(() => {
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
  };
});

describe("WorkspaceCanvas", () => {
  it("sync creates one frame per panel at world*zoom+pan", () => {
    addPanel(ws, spec("b"), { x: 100, y: 50, w: 400, h: 200 });
    const c = make({ pan_x: 10, pan_y: 0, zoom: 0.5 });
    const f = c.panelFrame("b")!;
    expect(f.style.left).toBe("60px");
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
    expect(c.panelFrame("a")!.style.height).toBe("322px");
    expect(panes.get("a")!.scheduleFit).not.toHaveBeenCalled();
  });

  it("zoom 0.25 shows a card while the pane element stays mounted", () => {
    addPanel(ws, spec("a"), { x: 0, y: 0, w: 400, h: 200 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.25 });
    expect(c.panelFrame("a")!.classList.contains("canvas-panel--card")).toBe(true);
    expect(panes.get("a")!.element.isConnected).toBe(true);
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
    expect(c.panelFrame("a")!.classList.contains("canvas-panel--fullscreen")).toBe(true);
    c.setFullscreen(null);
    expect(c.panelFrame("b")!.style.visibility).not.toBe("hidden");
    expect(panes.get("a")!.scheduleFit).toHaveBeenCalledWith();
  });

  it("native browser is live only at 100% and fully inside the area", () => {
    addPanel(ws, spec("w"), { x: 100, y: 100, w: 400, h: 300 });
    const c = make({ pan_x: 0, pan_y: 0, zoom: 0.5 });
    const live = panes.get("w")!.setCanvasLive!;
    expect(live).toHaveBeenLastCalledWith(false);
    c.setView({ pan_x: 0, pan_y: 0, zoom: 1 });
    expect(live).toHaveBeenLastCalledWith(true);
    c.setView({ pan_x: 1400, pan_y: 0, zoom: 1 });
    expect(live).toHaveBeenLastCalledWith(false);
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
});
