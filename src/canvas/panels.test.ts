import { describe, expect, it } from "vitest";
import type { AgentLink, CanvasPanel, LayoutNode, PaneSpec, Workspace } from "../types";
import {
  addPanel, findPanel, findPanelSpec, mutatePanelSpec, panelList, panelSpecs, raisePanel,
  readingOrder, removePanel, removePanelKeepingOne, sanitizePanels, setPanelRect, swapPanelRects, worktreePathsOf,
} from "./panels";

const spec = (id: string, extra: Partial<PaneSpec> = {}): PaneSpec => ({ id, shell: "pwsh", env: [], ...extra });
const panel = (id: string, x: number, y: number, z = 1): CanvasPanel => ({ x, y, w: 400, h: 300, z, spec: spec(id) });
const ws = (over: Partial<Workspace> = {}): Workspace => ({
  id: 1, name: "w", root: { kind: "pane", ...spec("root") } as LayoutNode, ...over,
});
const link = (id: string, from: string, to: string): AgentLink => ({ id, from, to, max_rounds: 10, enabled: true });

describe("panels", () => {
  it("panelSpecs falls back to the root tree only while panels is empty", () => {
    const root: LayoutNode = {
      kind: "split", direction: "horizontal", ratio: 0.5,
      a: { kind: "pane", ...spec("a") }, b: { kind: "pane", ...spec("b") },
    };
    expect(panelSpecs(ws({ root })).map((s) => s.id)).toEqual(["a", "b"]);
    expect(panelSpecs(ws({ root, panels: [panel("c", 0, 0)] })).map((s) => s.id)).toEqual(["c"]);
    expect(findPanelSpec(ws({ root }), "b")?.id).toBe("b");
    expect(findPanelSpec(ws({ root, panels: [panel("c", 0, 0)] }), "b")).toBeNull();
    expect(panelList(ws())).toEqual([]);
  });
  it("mutatePanelSpec keeps every PaneSpec field", () => {
    const full: PaneSpec = {
      id: "p", title: "t", shell: "pwsh", cwd: "C:/x", startup_cmd: "ls", env: [["A", "B"]],
      pane_kind: "terminal", url: "u", hotkeys: [], bg_color: "#000000", worktree_path: "w",
      file_path: "f", account: "acc",
    };
    const w = ws({ panels: [{ x: 0, y: 0, w: 300, h: 200, z: 1, spec: structuredClone(full) }] });
    expect(mutatePanelSpec(w, "p", (s) => { s.title = "new"; })).toBe(true);
    expect(w.panels![0].spec).toEqual({ ...full, title: "new" });
    expect(mutatePanelSpec(w, "zz", () => {})).toBe(false);
  });
  it("mutatePanelSpec falls back to the root tree while panels is empty", () => {
    const root: LayoutNode = {
      kind: "split", direction: "horizontal", ratio: 0.5,
      a: { kind: "pane", ...spec("a") }, b: { kind: "pane", ...spec("b") },
    };
    const w = ws({ root });
    expect(mutatePanelSpec(w, "b", (s) => { s.account = "x"; })).toBe(true);
    expect(findPanelSpec(w, "b")?.account).toBe("x");
    expect(findPanelSpec(w, "a")?.account).not.toBe("x");
    expect(mutatePanelSpec(w, "zz", () => {})).toBe(false);
    // Once panels exist the root tree is no longer consulted.
    const w2 = ws({ root, panels: [panel("c", 0, 0)] });
    expect(mutatePanelSpec(w2, "b", () => {})).toBe(false);
  });
  it("removePanel drops links touching it", () => {
    const w = ws({
      panels: [panel("a", 0, 0), panel("b", 0, 0), panel("c", 0, 0)],
      links: [link("1", "a", "b"), link("2", "b", "c"), link("3", "c", "a")],
    });
    expect(removePanel(w, "b")).toBe(true);
    expect(w.panels!.map((p) => p.spec.id)).toEqual(["a", "c"]);
    expect(w.links!.map((l) => l.id)).toEqual(["3"]);
    expect(removePanel(w, "b")).toBe(false);
  });
  it("addPanel and raisePanel put the panel on top", () => {
    const w = ws({ panels: [panel("a", 0, 0, 3), panel("b", 0, 0, 1)] });
    const c = addPanel(w, spec("c"), { x: 1, y: 2, w: 300, h: 200 });
    expect(c.z).toBe(4);
    expect(findPanel(w, "c")).toBe(c);
    expect(raisePanel(w, "c")).toBe(false);
    expect(raisePanel(w, "b")).toBe(true);
    expect(findPanel(w, "b")!.z).toBe(5);
    const fresh = ws();
    expect(addPanel(fresh, spec("x"), { x: 0, y: 0, w: 300, h: 200 }).z).toBe(1);
    expect(fresh.panels).toHaveLength(1);
  });
  it("setPanelRect and swapPanelRects", () => {
    const w = ws({ panels: [panel("a", 0, 0), panel("b", 500, 0)] });
    expect(setPanelRect(w, "a", { x: NaN, y: 7, w: 123, h: 456 })).toBe(true);
    expect(findPanel(w, "a")).toMatchObject({ x: 0, y: 7, w: 123, h: 456 });
    expect(swapPanelRects(w, "a", "b")).toBe(true);
    expect(findPanel(w, "a")).toMatchObject({ x: 500, y: 0, w: 400, h: 300 });
    expect(findPanel(w, "b")).toMatchObject({ x: 0, y: 7, w: 123, h: 456 });
    expect(swapPanelRects(w, "a", "nope")).toBe(false);
    expect(setPanelRect(w, "nope", { x: 0, y: 0, w: 1, h: 1 })).toBe(false);
  });
  it("readingOrder is rows then columns", () => {
    const w = ws({ panels: [panel("r", 500, 0), panel("l", 0, 0), panel("d", 0, 400)] });
    expect(readingOrder(w).map((s) => s.id)).toEqual(["l", "r", "d"]);
  });
  it("worktreePathsOf collects non-empty paths", () => {
    const w = ws({ panels: [
      { ...panel("a", 0, 0), spec: spec("a", { worktree_path: "/wt/a" }) }, panel("b", 0, 0),
    ] });
    expect(worktreePathsOf(w)).toEqual(["/wt/a"]);
  });
  it("sanitizePanels repairs NaN geometry", () => {
    const w = ws({ panels: [{ x: NaN, y: 5, w: Infinity, h: 100, z: 1.5, spec: spec("a") }] });
    expect(sanitizePanels(w)).toBe(true);
    expect(w.panels![0]).toMatchObject({ x: 0, y: 0, w: 800, h: 500, z: 1 });
    expect(sanitizePanels(w)).toBe(false);
  });
  it("removePanelKeepingOne never leaves a canvas workspace without panels", () => {
    const w = ws({ panels: [panel("a", 0, 0), panel("b", 500, 0, 2)], links: [link("1", "a", "b")] });
    const mk = () => spec("fresh");
    expect(removePanelKeepingOne(w, "a", mk, { x: 0, y: 0 }, { w: 1000, h: 600 })).toEqual({ removed: true, replacement: null });
    expect(w.links).toEqual([]);
    const last = removePanelKeepingOne(w, "b", mk, { x: 100, y: 50 }, { w: 1000, h: 600 });
    expect(last.removed).toBe(true);
    expect(w.panels).toHaveLength(1);
    expect(last.replacement).toBe(w.panels![0]);
    expect(w.panels![0]).toMatchObject({ x: -400, y: -250, w: 1000, h: 600, spec: { id: "fresh" } });
    expect(panelSpecs(w).map((s) => s.id)).toEqual(["fresh"]);
    expect(removePanelKeepingOne(w, "nope", mk, { x: 0, y: 0 }, { w: 1, h: 1 })).toEqual({ removed: false, replacement: null });
    expect(w.panels).toHaveLength(1);
  });
  it("JSON round-trip of a workspace keeps panels, links, view and root", () => {
    const w = ws({
      panels: [panel("a", 1, 2)], links: [link("1", "a", "a")],
      view: { pan_x: 3, pan_y: 4, zoom: 0.5 },
    });
    expect(JSON.parse(JSON.stringify(w))).toEqual(w);
  });
});
