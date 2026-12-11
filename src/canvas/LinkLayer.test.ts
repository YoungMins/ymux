// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountLinkLayer } from "./LinkLayer";

const SVG = "http://www.w3.org/2000/svg";

let links: Array<{ id: string; from: string; to: string; enabled: boolean; max_rounds: number }>;
let rects: Record<string, { x: number; y: number; w: number; h: number }>;
let structure: number;
let offset: { x: number; y: number };
let viewCbs: Array<(v: { zoom: number }) => void>;
let geoCbs: Array<() => void>;
let linkCbs: Array<() => void>;
let isLinkable: ReturnType<typeof vi.fn>;
let panelIds: ReturnType<typeof vi.fn>;
let overlay: SVGSVGElement;
let rafs: Array<() => void>;

function mount(): () => void {
  overlay = document.createElementNS(SVG, "svg") as SVGSVGElement;
  const canvas = {
    overlay,
    toolbar: document.createElement("div"),
    element: document.createElement("div"),
    panelFrame: () => document.createElement("div"),
    hitTestPanel: () => null,
    panelRect: (id: string) => rects[id] ?? null,
    panelIds,
    structureVersion: () => structure,
    worldOffset: () => offset,
    fullscreenId: () => null,
    view: () => ({ pan_x: 0, pan_y: 0, zoom: 1 }),
    onViewChange: (cb: (v: { zoom: number }) => void) => (viewCbs.push(cb), () => {}),
    onGeometryChange: (cb: () => void) => (geoCbs.push(cb), () => {}),
  };
  const manager = {
    linksOf: () => links,
    linkView: () => ({ state: "idle" }),
    isLinkable,
    onLinksChange: (cb: () => void) => (linkCbs.push(cb), () => {}),
    linkLog: {},
  };
  return mountLinkLayer(canvas as never, 1, manager as never);
}

const flush = (): void => {
  const run = rafs;
  rafs = [];
  for (const f of run) f();
};

beforeEach(() => {
  links = [];
  rects = { a: { x: 0, y: 0, w: 100, h: 100 }, b: { x: 300, y: 0, w: 100, h: 100 } };
  structure = 1;
  offset = { x: 0, y: 0 };
  viewCbs = [];
  geoCbs = [];
  linkCbs = [];
  isLinkable = vi.fn(() => true);
  panelIds = vi.fn(() => ["a", "b"]);
  rafs = [];
  vi.stubGlobal("requestAnimationFrame", (f: () => void) => (rafs.push(f), rafs.length));
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

describe("LinkLayer", () => {
  it("does no per-panel work with no links: a geometry change after the first draw touches nothing", () => {
    mount();
    flush();
    expect(panelIds).toHaveBeenCalledTimes(1);
    const calls = isLinkable.mock.calls.length;
    for (let i = 0; i < 5; i++) {
      geoCbs.forEach((cb) => cb());
      viewCbs.forEach((cb) => cb({ zoom: 0.5 + i / 10 }));
      flush();
    }
    expect(panelIds).toHaveBeenCalledTimes(1);
    expect(isLinkable.mock.calls.length).toBe(calls);
    expect(overlay.querySelectorAll(".canvas-link").length).toBe(0);
  });

  it("handles are re-synced only when the panel set changes", () => {
    links = [{ id: "l1", from: "a", to: "b", enabled: true, max_rounds: 3 }];
    mount();
    flush();
    geoCbs.forEach((cb) => cb());
    flush();
    expect(panelIds).toHaveBeenCalledTimes(1);
    structure = 2;
    geoCbs.forEach((cb) => cb());
    flush();
    expect(panelIds).toHaveBeenCalledTimes(2);
  });

  it("keeps link nodes by id and updates the path in place", () => {
    links = [{ id: "l1", from: "a", to: "b", enabled: true, max_rounds: 3 }];
    mount();
    flush();
    const g = overlay.querySelector(".canvas-links > g")!;
    const vis = g.querySelector(".canvas-link")!;
    const d0 = vis.getAttribute("d");
    expect(d0).toBeTruthy();
    rects.b = { x: 500, y: 200, w: 100, h: 100 };
    geoCbs.forEach((cb) => cb());
    flush();
    expect(overlay.querySelector(".canvas-links > g")).toBe(g);
    expect(g.querySelector(".canvas-link")).toBe(vis);
    expect(vis.getAttribute("d")).not.toBe(d0);
    expect(g.querySelectorAll(".canvas-link__hit")[0].getAttribute("d")).toBe(vis.getAttribute("d"));
    links = [];
    linkCbs.forEach((cb) => cb());
    flush();
    expect(overlay.querySelectorAll(".canvas-links > g").length).toBe(0);
  });

  it("a pan moves the group's translate at once, without redrawing", () => {
    links = [{ id: "l1", from: "a", to: "b", enabled: true, max_rounds: 3 }];
    mount();
    flush();
    const group = overlay.querySelector(".canvas-links")!;
    const vis = overlay.querySelector(".canvas-link")!;
    const d0 = vis.getAttribute("d");
    offset = { x: 40, y: -12 };
    viewCbs.forEach((cb) => cb({ zoom: 1 }));
    expect(group.getAttribute("transform")).toBe("translate(40 -12)");
    expect(rafs.length).toBe(0);
    expect(vis.getAttribute("d")).toBe(d0);
  });
});
