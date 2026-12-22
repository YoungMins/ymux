import { describe, expect, it } from "vitest";
import type { LayoutNode, Workspace } from "../types";
import { measureArea, migrateWorkspace, treeToPanels } from "./migrate";

const pane = (id: string): LayoutNode => ({ kind: "pane", id, shell: "pwsh", env: [] });
const rectOf = (p: { x: number; y: number; w: number; h: number }) => ({ x: p.x, y: p.y, w: p.w, h: p.h });

describe("treeToPanels", () => {
  it("split ratios become rects in the area", () => {
    const root: LayoutNode = {
      kind: "split", direction: "horizontal", ratio: 0.25, a: pane("a"),
      b: { kind: "split", direction: "vertical", ratio: 0.5, a: pane("b"), b: pane("c") },
    };
    const panels = treeToPanels(root, { w: 1600, h: 900 });
    expect(panels.map(rectOf)).toEqual([
      { x: 0, y: 0, w: 400, h: 900 },
      { x: 400, y: 0, w: 1200, h: 450 },
      { x: 400, y: 450, w: 1200, h: 450 },
    ]);
    expect(panels.map((p) => p.z)).toEqual([1, 2, 3]);
    expect(panels.map((p) => p.spec.id)).toEqual(["a", "b", "c"]);
  });

  it("tab children sit side by side along the longer side", () => {
    const root: LayoutNode = { kind: "tabs", id: "t", active: 0, children: [pane("a"), pane("b"), pane("c")] };
    expect(treeToPanels(root, { w: 1200, h: 900 }).map(rectOf)).toEqual([
      { x: 0, y: 0, w: 400, h: 900 }, { x: 400, y: 0, w: 400, h: 900 }, { x: 800, y: 0, w: 400, h: 900 },
    ]);
    expect(treeToPanels(root, { w: 600, h: 1500 }).map(rectOf)).toEqual([
      { x: 0, y: 0, w: 600, h: 500 }, { x: 0, y: 500, w: 600, h: 500 }, { x: 0, y: 1000, w: 600, h: 500 },
    ]);
  });

  it("every PaneSpec field survives migration", () => {
    const root: LayoutNode = {
      kind: "pane", id: "p1", title: "T", shell: "bash", cwd: "C:\\w", startup_cmd: "claude",
      env: [["K", "V"]], pane_kind: "editor", url: "http://x", hotkeys: [{ label: "L", keys: "k" } as never],
      bg_color: "#112233", worktree_path: "C:\\wt", file_path: "C:\\a.md", account: "acc1",
      note_text: "memo\ntext", note_color: "blue", preview_path: "C:\\site\\index.html", view_mode: "chat",
    };
    const s = treeToPanels(root, { w: 100, h: 100 })[0].spec;
    expect(s.id).toBe("p1");
    expect(s.title).toBe("T");
    expect(s.shell).toBe("bash");
    expect(s.cwd).toBe("C:\\w");
    expect(s.startup_cmd).toBe("claude");
    expect(s.env).toEqual([["K", "V"]]);
    expect(s.pane_kind).toBe("editor");
    expect(s.url).toBe("http://x");
    expect(s.hotkeys).toEqual([{ label: "L", keys: "k" }]);
    expect(s.bg_color).toBe("#112233");
    expect(s.worktree_path).toBe("C:\\wt");
    expect(s.file_path).toBe("C:\\a.md");
    expect(s.account).toBe("acc1");
    expect(s.note_text).toBe("memo\ntext");
    expect(s.note_color).toBe("blue");
    expect(s.preview_path).toBe("C:\\site\\index.html");
    expect(s.view_mode).toBe("chat");
  });

  it("ratio outside 0.05..0.95 is clamped", () => {
    const root: LayoutNode = { kind: "split", direction: "horizontal", ratio: 0, a: pane("a"), b: pane("b") };
    expect(treeToPanels(root, { w: 1000, h: 100 }).map((p) => p.w)).toEqual([50, 950]);
    const hi: LayoutNode = { kind: "split", direction: "vertical", ratio: 2, a: pane("a"), b: pane("b") };
    expect(treeToPanels(hi, { w: 100, h: 1000 }).map((p) => p.h)).toEqual([950, 50]);
  });
});

describe("migrateWorkspace", () => {
  it("runs once and never rewrites root", () => {
    const ws: Workspace = { id: 1, name: "w", root: { kind: "split", direction: "horizontal", ratio: 0.5, a: pane("a"), b: pane("b") } };
    const before = JSON.stringify(ws.root);
    expect(migrateWorkspace(ws, { w: 800, h: 600 })).toBe(true);
    expect(ws.panels).toHaveLength(2);
    expect(ws.view).toEqual({ pan_x: 0, pan_y: 0, zoom: 1 });
    expect(migrateWorkspace(ws, { w: 800, h: 600 })).toBe(false);
    expect(JSON.stringify(ws.root)).toBe(before);
  });
});

describe("measureArea", () => {
  it("falls back to 1600x900 for a null or hidden (0x0) element", () => {
    expect(measureArea(null)).toEqual({ w: 1600, h: 900 });
    expect(measureArea({ clientWidth: 0, clientHeight: 0 } as HTMLElement)).toEqual({ w: 1600, h: 900 });
    expect(measureArea({ clientWidth: 1000, clientHeight: 700 } as HTMLElement)).toEqual({ w: 1000, h: 700 });
  });
});
