import { describe, it, expect } from "vitest";
import {
  buildAgentTree,
  isExpanded,
  newlyWaitingPanes,
  noLongerWaitingPanes,
  paneLabel,
  parseExpanded,
  showsAgentTrackingHint,
  workspaceIdOfPane,
  type TreeLabels,
} from "./agentTree";
import { newBrowserPane, newPane, paneNode } from "../layout/LayoutTree";
import type { AgentSnapshot, CanvasPanel, PaneSpec, Workspace } from "../types";
import type { PaneStatus } from "../terminal/paneStatus";

const labels: TreeLabels = { terminal: "pane", browser: "Browser", subagent: "subagent", git: "깃" };

const a: PaneSpec = { ...newPane("pwsh"), title: "build" };
const b: PaneSpec = newPane("Git Bash");
const c: PaneSpec = newBrowserPane("https://example.com");

const pnl = (spec: PaneSpec, i: number): CanvasPanel => ({ x: i * 100, y: 0, w: 400, h: 300, z: i + 1, spec });

const workspaces: Workspace[] = [
  { id: 1, name: "one", root: paneNode(a), panels: [a, b, c].map(pnl) },
  { id: 3, name: "three", root: paneNode(newPane("zsh")), panels: [pnl(newPane("zsh"), 0)] },
];

describe("buildAgentTree", () => {
  it("one row per panel, in panel order, agents attached", () => {
    const tree = buildAgentTree(workspaces, {}, () => "idle", labels);
    expect(tree.map((w) => w.wsId)).toEqual([1, 3]);
    expect(tree[0].panes.map((p) => p.paneId)).toEqual([a.id, b.id, c.id]);
    expect(tree[0].panes.map((p) => p.label)).toEqual(["build", "Git Bash", "https://example.com"]);
    expect(tree[1].panes).toHaveLength(1);
    expect(tree[0].panes[0]).not.toHaveProperty("tabs");
  });

  it("attaches agents to their pane, subagents nested under the lead", () => {
    const agents: AgentSnapshot = {
      [b.id]: {
        lead: { kind: "claude", status: "working", source: "hook", tool: "Bash" },
        subagents: [
          { id: "s1", agent_type: "Explore", status: "working" },
          { id: "s2", agent_type: "", status: "done" },
        ],
      },
    };
    const tree = buildAgentTree(workspaces, agents, () => "idle", labels);
    const rows = tree[0].panes[1].agents;
    expect(rows.map((r) => [r.label, r.status, r.depth])).toEqual([
      ["claude", "working", 1],
      ["Explore", "working", 2],
      ["subagent", "done", 2],
    ]);
    expect(rows[0].tool).toBe("Bash");
    expect(tree[0].panes[0].agents).toEqual([]);
  });

  it("derives a process-only lead's status from the pane status", () => {
    const agents: AgentSnapshot = {
      [a.id]: { lead: { kind: "codex", status: "idle", source: "process", tool: null }, subagents: [] },
    };
    const statusOf = (id: string): PaneStatus => (id === a.id ? "attention" : "idle");
    const tree = buildAgentTree(workspaces, agents, statusOf, labels);
    expect(tree[0].panes[0].status).toBe("attention");
    expect(tree[0].panes[0].agents[0].status).toBe("waiting");
  });

  it("ignores agent entries for pane ids not in any layout", () => {
    const agents: AgentSnapshot = {
      "00000000-0000-4000-8000-000000000000": {
        lead: { kind: "claude", status: "working", source: "hook", tool: null },
        subagents: [],
      },
    };
    const tree = buildAgentTree(workspaces, agents, () => "idle", labels);
    expect(tree.flatMap((w) => w.panes.flatMap((p) => p.agents))).toEqual([]);
  });
});

describe("paneLabel", () => {
  it("falls back to shell, then to the generic label", () => {
    expect(paneLabel({ ...newPane(""), title: null }, labels)).toBe("pane");
    expect(paneLabel({ ...newBrowserPane(""), title: null }, labels)).toBe("Browser");
    expect(paneLabel({ ...c, title: "Docs" }, labels)).toBe("Docs");
  });

  it("names an editor pane by its file", () => {
    const ed: PaneSpec = { ...newPane(""), pane_kind: "editor", file_path: "C:\\w\\main.rs" };
    expect(paneLabel(ed, labels)).toBe("main.rs");
    expect(paneLabel({ ...ed, title: "Notes" }, labels)).toBe("Notes");
  });

  it("names a git pane by its repository folder", () => {
    const git: PaneSpec = { ...newPane("", "C:/src/ymux"), pane_kind: "git" };
    expect(paneLabel(git, labels)).toBe("ymux");
    expect(paneLabel({ ...git, cwd: "D:\\작업\\저장소" }, labels)).toBe("저장소");
    expect(paneLabel({ ...git, cwd: null }, labels)).toBe("깃");
  });
});

describe("workspaceIdOfPane", () => {
  it("workspaceIdOfPane finds a pane in panels, or returns null", () => {
    expect(workspaceIdOfPane(workspaces, c.id)).toBe(1);
    expect(workspaceIdOfPane(workspaces, "missing")).toBeNull();
  });
});

describe("newlyWaitingPanes", () => {
  it("reports only panes whose lead just entered waiting", () => {
    const working = { kind: "claude", status: "working", source: "hook", tool: null } as const;
    const waiting = { ...working, status: "waiting" } as const;
    const prev: AgentSnapshot = { p1: { lead: waiting, subagents: [] }, p2: { lead: working, subagents: [] } };
    const next: AgentSnapshot = {
      p1: { lead: waiting, subagents: [] },
      p2: { lead: waiting, subagents: [] },
      p3: { lead: waiting, subagents: [] },
    };
    expect(newlyWaitingPanes(prev, next).sort()).toEqual(["p2", "p3"]);
  });
});

describe("noLongerWaitingPanes", () => {
  it("reports panes whose lead was waiting and now is not, or is gone", () => {
    const working = { kind: "claude", status: "working", source: "hook", tool: null } as const;
    const waiting = { ...working, status: "waiting" } as const;
    const prev: AgentSnapshot = {
      p1: { lead: waiting, subagents: [] },
      p2: { lead: waiting, subagents: [] },
      p3: { lead: waiting, subagents: [] },
      p4: { lead: working, subagents: [] },
      p5: { lead: null, subagents: [] },
    };
    const next: AgentSnapshot = {
      p1: { lead: waiting, subagents: [] },
      p2: { lead: working, subagents: [] },
      p4: { lead: waiting, subagents: [] },
      p5: { lead: null, subagents: [] },
    };
    expect(noLongerWaitingPanes(prev, next).sort()).toEqual(["p2", "p3"]);
  });
});

describe("expansion state", () => {
  it("defaults every workspace to expanded and survives garbage", () => {
    expect(parseExpanded(null)).toEqual({});
    expect(parseExpanded("not json")).toEqual({});
    expect(parseExpanded("[1,2]")).toEqual({});
    expect(parseExpanded('{"1":false,"2":"x"}')).toEqual({ "1": false });
    expect(isExpanded({}, 4)).toBe(true);
    expect(isExpanded({ "4": false }, 4)).toBe(false);
  });
});

describe("showsAgentTrackingHint", () => {
  it("shows the hint when tracking is off and the panel is open", () => {
    expect(showsAgentTrackingHint({ agentTracking: false, panelCollapsed: false })).toBe(true);
  });

  it("hides it once tracking is on", () => {
    expect(showsAgentTrackingHint({ agentTracking: true, panelCollapsed: false })).toBe(false);
  });

  it("shows nothing while the panel is collapsed", () => {
    expect(showsAgentTrackingHint({ agentTracking: false, panelCollapsed: true })).toBe(false);
    expect(showsAgentTrackingHint({ agentTracking: true, panelCollapsed: true })).toBe(false);
  });
});

describe("paneLabel for Files and editor panels", () => {
  const l: TreeLabels = { ...labels, files: "Files", editor: "Editor" };
  const spec = (over: Partial<PaneSpec>): PaneSpec => ({ ...newPane("pwsh"), ...over });

  it("names a Files panel by its title, else its folder, else the Files label", () => {
    expect(paneLabel(spec({ pane_kind: "files", title: "Docs", cwd: "C:\\a\\b" }), l)).toBe("Docs");
    expect(paneLabel(spec({ pane_kind: "files", title: "", cwd: "C:\\a\\b" }), l)).toBe("b");
    expect(paneLabel(spec({ pane_kind: "files", title: "", cwd: "" }), l)).toBe("Files");
  });

  it("names an editor with no file by the Editor label, and never Browser", () => {
    expect(paneLabel(spec({ pane_kind: "editor", title: "", file_path: "" }), l)).toBe("Editor");
    expect(paneLabel(spec({ pane_kind: "editor", file_path: "C:\\x\\main.rs" }), l)).toBe("main.rs");
    expect(paneLabel(spec({ pane_kind: "files", cwd: "" }), labels)).not.toBe("Browser");
  });
});