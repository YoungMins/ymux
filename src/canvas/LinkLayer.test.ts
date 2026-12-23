// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mountLinkLayer } from "./LinkLayer";
import { WorkspaceManager } from "../workspace/WorkspaceManager";
import { PromptQueues } from "../workspace/promptQueue";
import { LinkTeacher } from "./linkTeach";
import { t } from "../i18n/i18n";

const SVG = "http://www.w3.org/2000/svg";

/** A real teacher that queues into `queues`, as the manager's wiring does. */
const teacherFor = (ws: { links: unknown[] }, queues: PromptQueues, title: (id: string) => string, pump: (id: string) => void) =>
  new LinkTeacher({
    linksOfPane: () => ws.links as never,
    titleOf: title,
    hasAgent: () => true,
    busy: () => false,
    send: (id, text, tag) => (queues.add(id, text, tag), pump(id), true),
  });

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

function mount(realManager?: WorkspaceManager): () => void {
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
    linkLog: { lastChainOfLink: () => null },
    tabLabelFor: (id: string) => id,
    linkSummary: () => ({ active: false }),
    canStartLinkConversation: () => true,
  };
  return mountLinkLayer(canvas as never, 1, realManager ?? manager as never);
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
  it("queues the edited protocol for both agents from the arrow menu without starting a chain", () => {
    const ws = { id: 1, links: [{ id: "ab", from: "a", to: "b", enabled: true, max_rounds: 3 }] };
    const queues = new PromptQueues();
    const pump = vi.fn();
    const manager = Object.assign(Object.create(WorkspaceManager.prototype), {
      config: { workspaces: [ws] }, linkListeners: new Set(), persistDebounced: vi.fn(),
      tabLabelFor: () => "Antigravity", isLinkable, linkView: () => ({ state: "idle", rounds: 0 }),
      _agents: { a: { lead: {} }, b: { lead: {} } },
      promptQueues: queues, queueChanged: vi.fn(), pumpQueue: pump,
      linkCtl: { busy: () => false, log: { lastChainOfLink: () => null }, teacher: teacherFor(ws, queues, () => "Antigravity", pump) },
    });
    const dispose = mount(manager);
    flush();
    overlay.querySelector(".canvas-link__badge")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    const menu = document.querySelector<HTMLElement>(".link-popover")!;
    menu.querySelector("textarea")!.value = "review";
    Array.from(menu.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).at(-1)!.click();
    expect(ws.links[1]).toMatchObject({ from: "b", to: "a", instruction: "review", enabled: true });
    Array.from(menu.querySelectorAll("button")).find((b) => b.textContent === t("links.share"))!.click();
    expect(pump.mock.calls).toEqual([["a"], ["b"]]);
    expect(queues.list("a")[0]).toContain('[ymux-send to="Antigravity #2"]');
    expect(queues.list("b")[0]).toContain('[ymux-send to="Antigravity"]');
    for (const id of ["a", "b"]) {
      expect(queues.list(id)[0]).toContain("Shared instruction: review");
      expect(queues.list(id)[0]).toContain("[ymux-reply: yes]");
    }
    dispose();
  });
  it("shares the instruction of each direction with both agents", () => {
    const ws = { id: 1, links: [
      { id: "ab", from: "a", to: "b", enabled: true, max_rounds: 0, instruction: "ask the server" },
      { id: "ba", from: "b", to: "a", enabled: true, max_rounds: 0, instruction: "ask the client" },
    ] };
    const queues = new PromptQueues();
    const manager: WorkspaceManager = Object.assign(Object.create(WorkspaceManager.prototype), {
      config: { workspaces: [ws] }, tabLabelFor: (id: string) => id, isLinkable,
      _agents: { a: { lead: {} }, b: { lead: {} } },
      promptQueues: queues, queueChanged: vi.fn(), pumpQueue: vi.fn(),
      linkCtl: { busy: () => false, teacher: teacherFor(ws, queues, (id) => id, () => {}) },
    });
    manager.shareLinkProtocol("ab");
    for (const id of ["a", "b"]) {
      expect(queues.list(id)[0]).toContain('Instruction for messages from "a" to "b": ask the server');
      expect(queues.list(id)[0]).toContain('Instruction for messages from "b" to "a": ask the client');
    }
  });
  it("deleting or disabling a link forgets the send held on it", () => {
    for (const act of [
      (m: WorkspaceManager) => m.deleteLink("ab"),
      (m: WorkspaceManager) => m.updateLink("ab", { enabled: false }),
    ]) {
      const ws = { id: 1, links: [{ id: "ab", from: "a", to: "b", enabled: true, max_rounds: 3 }] };
      const calls: string[] = [];
      const manager: WorkspaceManager = Object.assign(Object.create(WorkspaceManager.prototype), {
        config: { workspaces: [ws] }, linkListeners: new Set(), persistDebounced: vi.fn(),
        linkCtl: {
          dropHeld: (id: string) => calls.push(`drop ${id}`),
          endChainOf: () => calls.push("end"),
          teacher: { unlinked: () => {} },
        },
      });
      act(manager);
      // Dropped first: ending the chain may free the peer and flush it.
      expect(calls).toEqual(["drop ab", "end"]);
    }
  });
  it("separates opposing arrows and opens their controls by right-click", () => {
    const link = { id: "ab", from: "a", to: "b", enabled: true, max_rounds: 3 };
    links = [link, { ...link, id: "ba", from: "b", to: "a" }];
    const dispose = mount();
    flush();
    const chips = overlay.querySelectorAll(".canvas-link__badge");
    expect(chips[0].getAttribute("transform")).not.toEqual(chips[1].getAttribute("transform"));
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    overlay.querySelector(".canvas-link__hit")!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(document.querySelector(".link-popover textarea")).toBeTruthy();
    dispose();
  });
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
