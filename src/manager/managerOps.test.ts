import { describe, expect, it, vi } from "vitest";
import {
  ManagerCaps,
  handleManagerRequest,
  type HostLink,
  type HostPanel,
  type HostTerminal,
  type HostWorkspace,
  type ManagerHost,
} from "./managerOps";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const M = "00000000-0000-4000-8000-0000000000ff";

interface Fake extends ManagerHost {
  calls: string[];
  writes: string[];
  panels_: HostPanel[];
  workspaces_: HostWorkspace[];
  links_: HostLink[];
  term: HostTerminal | null;
  dirty: Set<string>;
  split: boolean;
  nextId: number;
  roleTexts: string[];
}

function term(writes: string[], rows: string[] = []): HostTerminal {
  return {
    screenText: () => rows,
    screenLogicalText: () => rows,
    pasteText: (t) => (writes.push(t), true),
    pasteFlushed: async () => true,
    typeText: (t) => (writes.push(t), true),
  };
}

function fake(): Fake {
  const f: Fake = {
    calls: [],
    writes: [],
    panels_: [
      { id: A, workspace: 1, kind: "terminal", title: "a", cwd: "/p", agent: null, status: null },
      { id: B, workspace: 2, kind: "terminal", title: "b", cwd: "/p", agent: null, status: null },
      { id: M, workspace: 9, kind: "terminal", title: "Manager", cwd: "/m", agent: "claude", status: "idle" },
    ],
    workspaces_: [
      { id: 1, name: "one", active: true, archived: false, mode: "canvas", panels: 1 },
      { id: 2, name: "two", active: false, archived: false, mode: "canvas", panels: 1 },
      { id: 9, name: "Manager", active: false, archived: false, mode: "canvas", panels: 1 },
    ],
    links_: [],
    term: null,
    dirty: new Set(),
    split: false,
    nextId: 0x100,
    roleTexts: [],
    queueRoleSetup: (id, text) => {
      f.calls.push(`role:${id}`);
      f.roleTexts.push(text);
      return true;
    },
    managerPaneId: () => M,
    managerWorkspaceId: () => 9,
    workspaces: () => f.workspaces_,
    panels: (ws) => f.panels_.filter((p) => ws === undefined || p.workspace === ws),
    workspaceOfPanel: (id) => f.panels_.find((p) => p.id === id)?.workspace ?? null,
    isOpen: (id) => f.panels_.some((p) => p.id === id),
    createWorkspace: async (name) => {
      f.calls.push(`createWorkspace:${name}`);
      return 5;
    },
    renameWorkspace: () => true,
    switchWorkspace: async (id) => {
      f.calls.push(`switch:${id}`);
    },
    archiveWorkspace: async (id) => {
      f.calls.push(`archive:${id}`);
      return true;
    },
    spawnPanel: async (req) => {
      f.calls.push(`spawn:${req.workspace}`);
      const id = `00000000-0000-4000-8000-${(f.nextId++).toString(16).padStart(12, "0")}`;
      f.panels_.push({ id, workspace: req.workspace, kind: "terminal", title: "", cwd: req.cwd, agent: null, status: null });
      return { id };
    },
    closePanel: async (id) => {
      f.panels_ = f.panels_.filter((p) => p.id !== id);
      return true;
    },
    isDirtyEditor: (id) => f.dirty.has(id),
    layoutOrigin: () => ({ x: 0, y: 0 }),
    movePanel: (id) => (f.split ? "unsupported" : f.isOpen(id) ? "ok" : "gone"),
    terminal: () => f.term,
    hasAgent: () => false,
    sendToAgent: async () => "sent",
    links: () => f.links_,
    createLink: () => ({ refusal: "duplicate" }),
    deleteLink: (id) => {
      f.links_ = f.links_.filter((l) => l.id !== id);
    },
    startChain: () => "started",
    stopChains: () => "stopped",
    chainActive: () => true,
    linkLog: () => null,
  };
  return f;
}

const req = (tool: string, args: Record<string, unknown>) => ({ id: 1, tool, args, deadline_ms: 0 });
const spawnArgs = (ws: number) => ({ workspace: ws, kind: "shell", cwd: "/p" });

describe("handleManagerRequest", () => {
  it("spawns into an inactive workspace without switching", async () => {
    const h = fake();
    const r = (await handleManagerRequest(h, req("panel_spawn", spawnArgs(2)), new ManagerCaps())) as {
      result: string;
      panel: string;
    };
    expect(r.result).toBe("ok");
    expect(r.panel).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.calls).toEqual(["spawn:2"]);
  });

  it("panel_spawn into an unknown workspace is gone", async () => {
    const r = await handleManagerRequest(fake(), req("panel_spawn", spawnArgs(77)), new ManagerCaps());
    expect(r).toEqual({ result: "gone" });
  });

  it("panel_close refuses a dirty editor", async () => {
    const h = fake();
    h.dirty.add(A);
    expect(await handleManagerRequest(h, req("panel_close", { panel: A }), new ManagerCaps())).toEqual({
      result: "unsaved",
    });
    expect(h.isOpen(A)).toBe(true);
  });

  it("panel_close of the manager's own pane is refused", async () => {
    expect(await handleManagerRequest(fake(), req("panel_close", { panel: M }), new ManagerCaps())).toEqual({
      result: "refused",
    });
  });

  it("the Manager workspace cannot be archived", async () => {
    const h = fake();
    expect(await handleManagerRequest(h, req("workspace_archive", { workspace: 9 }), new ManagerCaps())).toEqual({
      result: "refused",
    });
    expect(h.calls).toEqual([]);
  });

  it("the 25th manager panel is full; closing one frees a slot", async () => {
    const h = fake();
    const caps = new ManagerCaps();
    const ids: string[] = [];
    for (let i = 0; i < 24; i++) {
      const r = (await handleManagerRequest(h, req("panel_spawn", spawnArgs(1)), caps)) as { panel: string };
      ids.push(r.panel);
    }
    expect(await handleManagerRequest(h, req("panel_spawn", spawnArgs(1)), caps)).toEqual({ result: "full" });
    await handleManagerRequest(h, req("panel_close", { panel: ids[0] }), caps);
    const again = (await handleManagerRequest(h, req("panel_spawn", spawnArgs(1)), caps)) as { result: string };
    expect(again.result).toBe("ok");
  });

  it("the 9th chain is full", async () => {
    const h = fake();
    const caps = new ManagerCaps();
    for (let i = 0; i < 8; i++) {
      const id = `00000000-0000-4000-8000-0000000001${i.toString(16).padStart(2, "0")}`;
      h.panels_.push({ id, workspace: 1, kind: "terminal", title: "", cwd: "", agent: "claude", status: null });
      expect(await handleManagerRequest(h, req("link_start", { panel: id, text: "go" }), caps)).toEqual({
        result: "started",
      });
    }
    expect(await handleManagerRequest(h, req("link_start", { panel: A, text: "go" }), caps)).toEqual({
      result: "full",
    });
  });

  it("panel_type on a shell pastes then sends CR through the pane's write path", async () => {
    const h = fake();
    h.term = term(h.writes);
    expect(
      await handleManagerRequest(h, req("panel_type", { panel: A, text: "ls", submit: true }), new ManagerCaps()),
    ).toEqual({ result: "sent" });
    expect(h.writes).toEqual(["ls", "\r"]);
  });

  it("panel_type past the deadline pastes but does not submit", async () => {
    const h = fake();
    h.term = term(h.writes);
    const late = { ...req("panel_type", { panel: A, text: "ls", submit: true }), deadline_ms: Date.now() - 1 };
    expect(await handleManagerRequest(h, late, new ManagerCaps())).toEqual({ result: "pasted" });
    expect(h.writes).toEqual(["ls"]);
  });

  it("panel_close treats an editor with a cold draft as unsaved", async () => {
    const h = fake();
    h.isDirtyEditor = async (id) => id === A;
    expect(await handleManagerRequest(h, req("panel_close", { panel: A }), new ManagerCaps())).toEqual({
      result: "unsaved",
    });
  });

  it("panel_type refuses control characters for a shell", async () => {
    const h = fake();
    h.term = term(h.writes);
    expect(
      await handleManagerRequest(h, req("panel_type", { panel: A, text: "a\u001bb", submit: false }), new ManagerCaps()),
    ).toEqual({ result: "failed" });
    expect(h.writes).toEqual([]);
  });

  it("panel_type maps no-paste to failed", async () => {
    const h = fake();
    h.hasAgent = () => true;
    h.sendToAgent = async () => "no-paste";
    h.term = term(h.writes);
    expect(
      await handleManagerRequest(h, req("panel_type", { panel: A, text: "x", submit: true }), new ManagerCaps()),
    ).toEqual({ result: "failed" });
  });

  it("panel_read always has a string status", async () => {
    const h = fake();
    h.term = term(h.writes, ["a", "b"]);
    expect(await handleManagerRequest(h, req("panel_read", { panel: A, lines: 80 }), new ManagerCaps())).toEqual({
      lines: ["a", "b"],
      status: "",
      menu: false,
    });
  });

  it("panel_read of an unknown panel is gone", async () => {
    const h = fake();
    h.term = term(h.writes, ["a"]);
    const unknown = "00000000-0000-4000-8000-0000000000dd";
    expect(await handleManagerRequest(h, req("panel_read", { panel: unknown, lines: 5 }), new ManagerCaps())).toEqual({
      result: "gone",
    });
  });

  it("panel_escape and a shell's Enter answer gone when nothing was written", async () => {
    const h = fake();
    h.term = { ...term(h.writes), typeText: () => false };
    expect(await handleManagerRequest(h, req("panel_escape", { panel: A }), new ManagerCaps())).toEqual({
      result: "gone",
    });
    expect(
      await handleManagerRequest(h, req("panel_type", { panel: A, text: "ls", submit: true }), new ManagerCaps()),
    ).toEqual({ result: "gone" });
    h.term = term(h.writes);
    expect(await handleManagerRequest(h, req("panel_escape", { panel: A }), new ManagerCaps())).toEqual({
      result: "ok",
    });
  });

  it("link_start is refused when one of the panel's links ends at the manager pane", async () => {
    const h = fake();
    h.links_ = [{ id: "L1", from: A, to: M, enabled: true, max_rounds: 3, instruction: "", active: false, workspace: 9 }];
    const started: string[] = [];
    h.startChain = (id) => (started.push(id), "started");
    expect(await handleManagerRequest(h, req("link_start", { panel: A, text: "go" }), new ManagerCaps())).toEqual({
      result: "refused",
    });
    expect(started).toEqual([]);
    // A link elsewhere does not matter.
    h.links_ = [{ id: "L2", from: A, to: B, enabled: true, max_rounds: 3, instruction: "", active: false, workspace: 1 }];
    expect(await handleManagerRequest(h, req("link_start", { panel: A, text: "go" }), new ManagerCaps())).toEqual({
      result: "started",
    });
  });

  it("link_start with `to` starts a pair chain, or answers gone for a closed peer", async () => {
    const h = fake();
    h.links_ = [{ id: "L1", from: A, to: M, enabled: true, max_rounds: 3, instruction: "", active: false, workspace: 9 }];
    const started: unknown[][] = [];
    h.startChain = (...a) => (started.push(a), "started");
    const caps = new ManagerCaps();
    expect(await handleManagerRequest(h, req("link_start", { panel: A, text: "go", to: B }), caps)).toEqual({
      result: "started",
    });
    expect(started).toEqual([[A, "go", B]]);
    expect(
      await handleManagerRequest(h, req("link_start", { panel: A, text: "go", to: "00000000-0000-4000-8000-0000000000ee" }), caps),
    ).toEqual({ result: "gone" });
    expect(started).toHaveLength(1);
  });

  it("link_log answers the host's conversation, or gone for an unknown link", async () => {
    const h = fake();
    expect(await handleManagerRequest(h, req("link_log", { link: "L1" }), new ManagerCaps())).toEqual({ result: "gone" });
    const log = { active: false, end: "no" as const, entries: [] };
    h.linkLog = (id) => (id === "L1" ? log : null);
    expect(await handleManagerRequest(h, req("link_log", { link: "L1" }), new ManagerCaps())).toEqual(log);
  });

  it("link_remove of a link that touches the manager pane is refused", async () => {
    const h = fake();
    h.links_ = [{ id: "L1", from: M, to: A, enabled: true, max_rounds: 3, instruction: "", active: false, workspace: 9 }];
    expect(await handleManagerRequest(h, req("link_remove", { link: "L1" }), new ManagerCaps())).toEqual({
      result: "refused",
    });
    expect(h.links_).toHaveLength(1);
  });

  it("link_create across workspaces is cross-workspace", async () => {
    expect(await handleManagerRequest(fake(), req("link_create", { from: A, to: B }), new ManagerCaps())).toEqual({
      result: "cross-workspace",
    });
  });

  it("panel_move in split mode is unsupported", async () => {
    const h = fake();
    h.split = true;
    expect(
      await handleManagerRequest(h, req("panel_move", { panel: A, x: 0, y: 0, w: 10, h: 10 }), new ManagerCaps()),
    ).toEqual({ result: "unsupported" });
  });

  it("recipe_apply into a new workspace places the roles, links them and drops the seed shell", async () => {
    const h = fake();
    const rects: unknown[] = [];
    const spawn = h.spawnPanel;
    h.spawnPanel = async (r) => {
      rects.push(r.rect);
      return spawn(r);
    };
    h.createWorkspace = async () => {
      h.workspaces_.push({ id: 5, name: "r", active: false, archived: false, mode: "canvas", panels: 1 });
      h.panels_.push({ id: "00000000-0000-4000-8000-0000000000ee", workspace: 5, kind: "terminal", title: "", cwd: "", agent: null, status: null });
      return 5;
    };
    const made: string[] = [];
    const rounds: Array<number | undefined> = [];
    h.createLink = (from, to, opts) => {
      made.push(`${from}>${to}`);
      rounds.push(opts.max_rounds);
      return { refusal: "duplicate" };
    };
    const recipe = {
      name: "duo",
      roles: [
        { id: "lead", agent: "claude", flags: "", cwd: "/p" },
        { id: "dev", agent: "codex", flags: "", cwd: "/p" },
      ],
      links: [
        { from: "lead", to: "dev", instruction: "go", max_rounds: 0 },
        { from: "dev", to: "lead", instruction: "", max_rounds: 5000 },
      ],
    };
    const r = (await handleManagerRequest(h, req("recipe_apply", { recipe, project_dir: "/p" }), new ManagerCaps())) as {
      result: string;
      workspace: number;
      panels: Record<string, string>;
    };
    expect(r.result).toBe("ok");
    expect(r.workspace).toBe(5);
    expect(Object.keys(r.panels)).toEqual(["lead", "dev"]);
    expect(rects).toEqual([
      { x: 0, y: 0, w: 720, h: 460 },
      { x: 744, y: 0, w: 720, h: 460 },
    ]);
    expect(made).toEqual([`${r.panels.lead}>${r.panels.dev}`, `${r.panels.dev}>${r.panels.lead}`]);
    // 0 = default; nothing the manager writes goes past 99 (rule 21: never unlimited).
    expect(rounds).toEqual([undefined, 99]);
    expect(h.panels(5).map((p) => p.id)).toEqual(Object.values(r.panels));
    expect(h.calls.filter((c) => c.startsWith("switch"))).toEqual([]);
  });

  describe("recipe role messages", () => {
    const apply = async (h: Fake, roles: unknown[], done: string) =>
      (await handleManagerRequest(
        h,
        req("recipe_apply", { recipe: { name: "duo", roles, done }, workspace: 1, project_dir: "/p" }),
        new ManagerCaps(),
      )) as { result: string; panels: Record<string, string> };
    const role = (id: string, instruction: string) => ({ id, agent: "claude", flags: "", cwd: "/p", instruction });

    it("queues each role its message once all panels and links exist", async () => {
      const h = fake();
      const r = await apply(h, [role("lead", "Plan."), role("dev", "Build.")], "Green.");
      expect(h.calls.slice(-2)).toEqual([`role:${r.panels.lead}`, `role:${r.panels.dev}`]);
      expect(h.roleTexts[0]).toContain('Your role in "duo" is "lead".\nPlan.\nThe work is finished when: Green.');
      expect(h.roleTexts[1]).toContain('is "dev".\nBuild.');
    });

    it("sends nothing to a blank role, or when a spawn fails part-way", async () => {
      const h = fake();
      const r = await apply(h, [role("lead", ""), role("dev", "Build.")], "");
      expect(h.calls.filter((c) => c.startsWith("role:"))).toEqual([`role:${r.panels.dev}`]);
      const broken = fake();
      const spawn = broken.spawnPanel;
      let n = 0;
      broken.spawnPanel = async (q) => (n++ === 0 ? spawn(q) : { err: "failed" });
      expect((await apply(broken, [role("lead", "Plan."), role("dev", "Build.")], "")).result).toBe("failed");
      expect(broken.roleTexts).toEqual([]);
    });
  });

  it("an unknown tool is failed", async () => {
    expect(await handleManagerRequest(fake(), req("nope", {}), new ManagerCaps())).toEqual({ result: "failed" });
  });

  it("a throwing host method is failed and never throws", async () => {
    const h = fake();
    h.closePanel = async () => {
      throw new Error("boom");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await handleManagerRequest(h, req("panel_close", { panel: A }), new ManagerCaps())).toEqual({
      result: "failed",
    });
    warn.mockRestore();
  });
});
