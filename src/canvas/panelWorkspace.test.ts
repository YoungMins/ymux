import { describe, expect, it } from "vitest";
import type { CanvasPanel, LayoutNode, PaneSpec, Workspace } from "../types";
import { workspaceIdOfPanel } from "./panels";

const spec = (id: string): PaneSpec => ({ id, shell: "pwsh", env: [] }) as PaneSpec;
const panel = (id: string): CanvasPanel => ({ x: 0, y: 0, w: 400, h: 300, z: 1, spec: spec(id) });
const ws = (id: number, panels: CanvasPanel[]): Workspace => ({
  id,
  name: "w",
  root: { kind: "pane", ...spec("root") } as LayoutNode,
  panels,
});

describe("workspaceIdOfPanel", () => {
  it("finds a panel from the model, so a workspace with no live panes still resolves", () => {
    const list = [ws(1, [panel("p1")]), ws(4, [panel("p2")])];
    expect(workspaceIdOfPanel(list, "p2")).toBe(4);
    expect(workspaceIdOfPanel(list, "p1")).toBe(1);
    expect(workspaceIdOfPanel(list, "nope")).toBeNull();
  });
});
