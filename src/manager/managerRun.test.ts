// The manager's one run state: a start from the PC and one from a phone share
// it, so two cannot make two managers, a Stop while starting leaves nothing
// behind, and a failure maps to the protocol's fixed words.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
let startGate: Promise<void> = Promise.resolve();
let startFails: { kind: string } | null = null;
let spawnGate: Promise<void> = Promise.resolve();
let spawnFails = false;
let savedRoot = "/work";

vi.mock("../canvas/panels", () => ({ panelSpecs: () => [] }));

vi.mock("../ipc/bridge", () => ({
  errorKind: (e: unknown) => (e as { kind?: string }).kind ?? "other",
  onManagerRequest: () => Promise.resolve(() => {}),
  managerApi: {
    start: async (_pane: string, resume: boolean) => {
      calls.push(`api.start:${resume}`);
      await startGate;
      if (startFails) throw startFails;
      return { argv: ["/bin/claude", "--x"], cwd: "/work" };
    },
    stop: async () => {
      calls.push("api.stop");
    },
    reply: async () => {},
    getRoot: async () => savedRoot,
  },
}));

type Mod = typeof import("./managerWiring");

interface FakeManager {
  tracking: boolean;
  panes: string[];
  managerPane: string | null;
  workspace: number;
  stuck?: boolean;
  [k: string]: unknown;
}

function fakeManager(over: Partial<FakeManager> = {}): FakeManager & Record<string, unknown> {
  const m: FakeManager & Record<string, unknown> = {
    tracking: true,
    panes: [],
    managerPane: null,
    workspace: 0,
    workspaces: [] as { id: number }[],
    defaultShell: "sh",
    flush: async () => true,
    agentTrackingOn: () => m.tracking,
    managerWorkspaceId: () => m.workspace,
    createWorkspaceNamed: async () => {
      calls.push("ws.create");
      return 7;
    },
    setManagerWorkspaceId: (id: number) => {
      m.workspace = id;
      (m.workspaces as { id: number }[]).push({ id });
    },
    setAutoResume: () => {},
    keepLast: () => {},
    setManagerPane: (id: string | null) => {
      m.managerPane = id;
    },
    closePanelById: async (id: string) => {
      calls.push(`close:${id === m.managerPane ? "manager" : "other"}`);
      m.panes = m.panes.filter((p) => p !== id);
      return true;
    },
    closeManagerPane: async (id: string) => {
      calls.push(`close:${id === m.managerPane ? "manager" : "other"}`);
      if (m.stuck) return false;
      m.panes = m.panes.filter((p) => p !== id);
      return true;
    },
    panelIsOpen: (id: string) => m.panes.includes(id),
    defaultShellFamily: () => "posix",
    spawnPanelIn: async (_ws: number, spec: { id: string }) => {
      calls.push("spawn");
      await spawnGate;
      m.panes.push(spec.id);
      // Strict: a shell that did not come up leaves its pane for the caller.
      if (spawnFails) return null;
      return spec.id;
    },
    forgetStartupCommand: () => {},
    ...over,
  };
  return m;
}

let mod: Mod;
let release: () => void;

beforeEach(async () => {
  calls.length = 0;
  startFails = null;
  spawnFails = false;
  savedRoot = "/work";
  startGate = Promise.resolve();
  spawnGate = Promise.resolve();
  vi.resetModules();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mod = await import("./managerWiring");
});

/// Hold the backend start until `release()`.
function holdStart(): void {
  startGate = new Promise<void>((r) => (release = r));
}
function holdSpawn(): void {
  spawnGate = new Promise<void>((r) => (release = r));
}
const asM = (m: unknown) => m as Parameters<Mod["startManager"]>[0];
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("error words", () => {
  it("maps backend kinds to the protocol's fixed words, anything else to other", () => {
    expect(mod.errorWord("tracking_off")).toBe("tracking");
    expect(mod.errorWord("need-tracking")).toBe("tracking");
    expect(mod.errorWord("agent_missing")).toBe("agent_missing");
    expect(mod.errorWord("workspace_limit")).toBe("workspace_limit");
    for (const k of ["quote", "spawn", "io", "C:\\secret\\path", "", "invalid"]) {
      expect(mod.errorWord(k), k).toBe("other");
    }
  });
});

describe("one start path, one state", () => {
  it("does not launch the stale default if saving the selected agent fails", async () => {
    const m = fakeManager({ flush: async () => false });
    const result = await mod.startManager(asM(m), { resume: true });
    expect(result.ok).toBe(false);
    expect(calls).not.toContain("api.start:true");
  });
  it("goes off -> starting -> on, and reports the state to listeners", async () => {
    const seen: string[] = [];
    mod.onManagerRunChange(() => seen.push(mod.managerRunState().state));
    expect(mod.managerRunState()).toEqual({ state: "off", error: "" });
    const m = fakeManager();
    const r = await mod.startManager(asM(m), { resume: true });
    expect(r).toMatchObject({ ok: true, workspace: 7 });
    expect(mod.managerRunState()).toEqual({ state: "on", error: "" });
    expect(seen).toEqual(["starting", "on"]);
    expect(calls).toContain("api.start:true");
  });

  it("a second start while one is starting is `already` and spawns nothing more", async () => {
    holdStart();
    const m = fakeManager();
    const first = mod.beginStart(asM(m), { resume: true });
    expect(first.status).toBe("starting");
    expect(mod.managerRunState().state).toBe("starting");
    // The PC, another phone, the same phone again: all see it at once.
    for (let i = 0; i < 3; i++) expect(mod.beginStart(asM(m), { resume: false })).toEqual({ status: "already" });
    expect(await mod.startManager(asM(m), { resume: false })).toEqual({ ok: false, reason: "already" });
    release();
    if (first.status === "starting") await first.done;
    expect(calls.filter((c) => c.startsWith("api.start"))).toEqual(["api.start:true"]);
    expect(calls.filter((c) => c === "spawn")).toHaveLength(1);
    expect(m.panes).toHaveLength(1);
    // And once it runs, a start still never restarts it.
    expect(mod.beginStart(asM(m), { resume: false })).toEqual({ status: "already" });
  });

  it("without agent tracking nothing starts and the state stays off", async () => {
    const m = fakeManager({ tracking: false });
    expect(mod.beginStart(asM(m), { resume: true })).toEqual({ status: "need-tracking" });
    expect(await mod.startManager(asM(m), { resume: true })).toEqual({ ok: false, reason: "need-tracking" });
    expect(mod.managerRunState()).toEqual({ state: "off", error: "" });
    expect(calls).toEqual([]);
  });

  it("a failed start reports a fixed word, and the next start or stop clears it", async () => {
    const m = fakeManager();
    startFails = { kind: "agent_missing" };
    const r = await mod.startManager(asM(m), { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "failed", kind: "agent_missing" });
    expect(mod.managerRunState()).toEqual({ state: "failed", error: "agent_missing" });
    // A failed start leaves no server and no pane.
    expect(m.panes).toEqual([]);
    // The next start clears it (here: it fails the same way, but via `starting`).
    const seen: string[] = [];
    mod.onManagerRunChange(() => seen.push(mod.managerRunState().state));
    startFails = null;
    expect(await mod.startManager(asM(m), { resume: true })).toMatchObject({ ok: true });
    expect(seen).toEqual(["starting", "on"]);
    // A stop clears a failure too.
    await mod.stopManager(asM(m));
    startFails = { kind: "C:\\Users\\me\\secret" };
    await mod.startManager(asM(m), { resume: true });
    expect(mod.managerRunState()).toEqual({ state: "failed", error: "other" });
    expect(await mod.stopManager(asM(m))).toBe(false);
    expect(mod.managerRunState()).toEqual({ state: "off", error: "" });
  });

  it("a spawn that fails stops the server it started and reports other", async () => {
    const m = fakeManager();
    spawnFails = true;
    await mod.startManager(asM(m), { resume: true });
    expect(mod.managerRunState()).toEqual({ state: "failed", error: "other" });
    expect(calls).toContain("api.stop");
    expect(m.managerPane).toBeNull();
  });

  it("the workspace limit is its own word", async () => {
    const m = fakeManager({ createWorkspaceNamed: async () => null });
    await mod.startManager(asM(m), { resume: true });
    expect(mod.managerRunState()).toEqual({ state: "failed", error: "workspace_limit" });
  });
});

describe("work folder", () => {
  it("without a saved work folder nothing starts (the PC's refusal, for a phone too)", async () => {
    savedRoot = "";
    const m = fakeManager();
    const b = mod.beginStart(asM(m), { resume: true });
    expect(b.status).toBe("starting");
    if (b.status !== "starting") throw new Error("expected starting");
    expect(await b.ready).toBe("no_root");
    expect(await b.done).toEqual({ ok: false, reason: "no-root" });
    expect(mod.managerRunState()).toEqual({ state: "off", error: "" });
    expect(calls).not.toContain("api.start:true");
    expect(calls).not.toContain("spawn");
    savedRoot = "   ";
    expect(await mod.startManager(asM(m), { resume: false })).toEqual({ ok: false, reason: "no-root" });
  });

  it("with a work folder the check passes and the start goes on", async () => {
    const m = fakeManager();
    const b = mod.beginStart(asM(m), { resume: true });
    if (b.status === "starting") {
      expect(await b.ready).toBe("ok");
      expect(await b.done).toMatchObject({ ok: true });
    }
  });

  it("tracking and already are answered before the folder is looked at", async () => {
    savedRoot = "";
    expect(mod.beginStart(asM(fakeManager({ tracking: false })), { resume: true })).toEqual({ status: "need-tracking" });
  });
});

describe("a stop that cannot end the agent", () => {
  it("stays on and says so; the server is stopped; a later stop finishes it", async () => {
    const m = fakeManager();
    await mod.startManager(asM(m), { resume: true });
    m.stuck = true;
    const s = mod.beginStop(asM(m));
    expect(await s.done).toBe(false);
    expect(mod.managerRunState().state).toBe("on");
    expect(calls).toContain("api.stop");
    expect(m.panes).toHaveLength(1);
    expect(m.managerPane).toBe(m.panes[0]);
    m.stuck = false;
    const again = mod.beginStop(asM(m));
    expect(again.had).toBe(true);
    expect(await again.done).toBe(true);
    expect(mod.managerRunState().state).toBe("off");
    expect(m.panes).toEqual([]);
  });

  it("a start that cannot take its pane back reports on, not failed", async () => {
    const m = fakeManager({ stuck: true });
    spawnFails = true;
    const r = await mod.startManager(asM(m), { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "failed", kind: "spawn" });
    expect(mod.managerRunState().state).toBe("on");
    expect(calls).toContain("api.stop");
  });
});

describe("the pane must still be open when the run goes on", () => {
  it("a pane closed while the start finishes undoes the run and fails with spawn", async () => {
    const m = fakeManager();
    const real = m.spawnPanelIn as (w: number, s: { id: string }) => Promise<string | null>;
    // The pane is closed by the user right after it came up.
    m.spawnPanelIn = async (w: number, s: { id: string }) => {
      const id = await real(w, s);
      m.panes = m.panes.filter((p) => p !== id);
      return id;
    };
    const r = await mod.startManager(asM(m), { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "failed", kind: "spawn" });
    expect(mod.managerRunState()).toEqual({ state: "failed", error: "other" });
    expect(calls).toContain("api.stop");
    expect(m.managerPane).toBeNull();
  });

  it("a shell that did not come up leaves nothing running and no live server", async () => {
    spawnFails = true;
    const m = fakeManager();
    const r = await mod.startManager(asM(m), { resume: true });
    expect(r).toMatchObject({ ok: false, reason: "failed", kind: "spawn" });
    expect(m.panes).toEqual([]);
    expect(calls).toContain("api.stop");
    expect(mod.managerRunState().state).toBe("failed");
  });
});

describe("stop", () => {
  it("stops a running manager: the server and the pane", async () => {
    const m = fakeManager();
    await mod.startManager(asM(m), { resume: true });
    calls.length = 0;
    expect(await mod.stopManager(asM(m))).toBe(true);
    expect(mod.managerRunState().state).toBe("off");
    expect(calls).toEqual(["api.stop", "close:manager"]);
    expect(m.panes).toEqual([]);
    expect(m.managerPane).toBeNull();
    expect(await mod.stopManager(asM(m))).toBe(false);
  });

  it("a stop while the backend start runs ends with no server, pane or manager", async () => {
    holdStart();
    const m = fakeManager();
    const begun = mod.beginStart(asM(m), { resume: true });
    await tick();
    const stopped = mod.beginStop(asM(m));
    // Off at once; the start has not finished.
    expect(stopped.had).toBe(true);
    expect(mod.managerRunState().state).toBe("off");
    release();
    if (begun.status === "starting") expect(await begun.done).toEqual({ ok: false, reason: "cancelled" });
    await stopped.done;
    expect(mod.managerRunState()).toEqual({ state: "off", error: "" });
    expect(calls).not.toContain("spawn");
    expect(calls.filter((c) => c === "api.stop").length).toBeGreaterThanOrEqual(1);
    expect(m.panes).toEqual([]);
    expect(m.managerPane).toBeNull();
  });

  it("a stop while the pane spawns closes the pane it made", async () => {
    holdSpawn();
    const m = fakeManager();
    const begun = mod.beginStart(asM(m), { resume: true });
    await tick();
    await tick();
    expect(calls).toContain("spawn");
    const stopped = mod.beginStop(asM(m));
    release();
    if (begun.status === "starting") expect(await begun.done).toEqual({ ok: false, reason: "cancelled" });
    await stopped.done;
    expect(mod.managerRunState().state).toBe("off");
    expect(m.panes).toEqual([]);
    expect(m.managerPane).toBeNull();
    expect(calls.filter((c) => c === "api.stop").length).toBeGreaterThanOrEqual(1);
  });

  it("a stop then an immediate start ends with exactly one manager", async () => {
    holdStart();
    const m = fakeManager();
    const first = mod.beginStart(asM(m), { resume: true });
    await tick();
    const stopped = mod.beginStop(asM(m));
    // Off now, so a new start is allowed straight away; it waits its turn.
    const second = mod.beginStart(asM(m), { resume: false });
    expect(second.status).toBe("starting");
    release();
    if (first.status === "starting") expect(await first.done).toEqual({ ok: false, reason: "cancelled" });
    await stopped.done;
    if (second.status === "starting") expect(await second.done).toMatchObject({ ok: true });
    expect(mod.managerRunState().state).toBe("on");
    expect(m.panes).toHaveLength(1);
    expect(m.managerPane).toBe(m.panes[0]);
    // The cancelled start's cleanup ran before the second one began.
    const stops = calls.map((c, i) => (c === "api.stop" ? i : -1)).filter((i) => i >= 0);
    const starts = calls.map((c, i) => (c.startsWith("api.start") ? i : -1)).filter((i) => i >= 0);
    expect(starts).toHaveLength(2);
    expect(Math.max(...stops)).toBeLessThan(starts[1]);
  });
});
