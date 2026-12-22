// Manager agent, app side: answers the backend's `manager://request`, and the
// Start / Stop flow of the manager pane. Started once from main.ts.

import { panelSpecs } from "../canvas/panels";
import { errorKind, managerApi, onManagerRequest } from "../ipc/bridge";
import { newPane } from "../layout/LayoutTree";
import { t } from "../i18n/i18n";
import { quotePathForShell, type ShellFamily } from "../terminal/shellQuote";
import type { Uuid } from "../types";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { ManagerCaps, handleManagerRequest } from "./managerOps";


export interface StartState {
  workspaceId: number;
  workspaceExists: boolean;
  /// Terminal panels the Manager workspace holds now.
  existingPanes: Uuid[];
  trackingOn: boolean;
}

export type StartPlan =
  | { action: "need-tracking" }
  | { action: "start"; reuseWorkspace: boolean; closePanes: Uuid[] };

/// What Start does first. Whatever terminals the Manager workspace holds are
/// stale (a manager from an earlier run, or a default shell): they go before a
/// new one is spawned, so exactly one manager pane exists.
export function planStart(s: StartState): StartPlan {
  if (!s.trackingOn) return { action: "need-tracking" };
  if (!s.workspaceExists) return { action: "start", reuseWorkspace: false, closePanes: [] };
  return { action: "start", reuseWorkspace: true, closePanes: [...s.existingPanes] };
}

/// `argv` as one command line for `family`, or null when some argument cannot
/// be given to that shell safely. PowerShell needs `& ` in front of a quoted
/// program. cmd has no way to quote an inner double quote, so such an
/// argument (a codex `-c key="value"`) is refused there.
export function quoteArgv(argv: readonly string[], family: ShellFamily): string | null {
  if (argv.length === 0) return null;
  const out: string[] = [];
  for (const a of argv) {
    if (family === "cmd" && /["%]/.test(a)) return null;
    const q = quotePathForShell(a, family);
    if (q === null) return null;
    out.push(q);
  }
  if (family === "powershell") out[0] = `& ${out[0]}`;
  return out.join(" ");
}

export type StartResult =
  | { ok: true; pane: Uuid; workspace: number }
  /// Agent tracking is off: the caller offers to turn it on.
  | { ok: false; reason: "need-tracking" }
  /// One is running or starting already (a second start never makes another).
  | { ok: false; reason: "already" }
  /// No work folder is set (the same refusal for the PC and a phone).
  | { ok: false; reason: "no-root" }
  /// A Stop came in while this start ran: everything it made was undone.
  | { ok: false; reason: "cancelled" }
  /// `kind` is the backend's error kind (`agent_missing`, ...) or a local one
  /// (`workspace_limit`, `quote`, `spawn`).
  | { ok: false; reason: "failed"; kind: string };

// ---- the one run state --------------------------------------------------
//
// The PC's Manager view and a paired phone start and stop the same manager,
// so the state lives here, once: `off` -> `starting` -> `on` | `failed`.
// `phase` changes synchronously the moment a start or stop is asked for, so
// a second start (the PC and a phone, or two phones) sees `starting` and is
// answered `already` before anything is spawned. The work itself runs one
// operation at a time (`lifecycle`), and a Stop bumps `generation`, which a
// start in flight checks after every await and then undoes what it made.

export type ManagerRunState = "off" | "starting" | "on" | "failed";
/// The remote protocol's fixed words for why a start failed.
export type ManagerRunError = "" | "tracking" | "agent_missing" | "workspace_limit" | "other";

let phase: ManagerRunState = "off";
let failedWith: ManagerRunError = "";
let generation = 0;
let lifecycle: Promise<unknown> = Promise.resolve();
const runListeners = new Set<() => void>();

/// The backend's error kind (or a local one) as the protocol's fixed word.
export function errorWord(kind: string): ManagerRunError {
  switch (kind) {
    case "tracking_off":
    case "need-tracking":
      return "tracking";
    case "agent_missing":
      return "agent_missing";
    case "workspace_limit":
      return "workspace_limit";
    default:
      return "other";
  }
}

export function managerRunState(): { state: ManagerRunState; error: ManagerRunError } {
  return { state: phase, error: phase === "failed" ? failedWith : "" };
}

/// Called after every change of the run state (start asked, finished, failed,
/// stopped, the pane closed). Returns the function that removes it.
export function onManagerRunChange(cb: () => void): () => void {
  runListeners.add(cb);
  return () => void runListeners.delete(cb);
}

function setPhase(next: ManagerRunState, error: ManagerRunError = ""): void {
  if (phase === next && failedWith === error) return;
  phase = next;
  failedWith = error;
  for (const cb of [...runListeners]) {
    try {
      cb();
    } catch (e) {
      console.warn("manager run listener failed:", e);
    }
  }
}

/// Run `fn` after every earlier start or stop has settled.
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const r = lifecycle.then(fn, fn);
  lifecycle = r.catch(() => {});
  return r;
}

/// The manager pane that runs now, for the closed-pane watch and Stop.
let running: Uuid | null = null;

/// What this run's manager has made. A new run starts with an empty set, so a
/// panel or chain of an earlier run neither counts against nor is shown as
/// made by this one.
let caps = new ManagerCaps();

function terminalIds(manager: WorkspaceManager, wsId: number): Uuid[] {
  const ws = manager.workspaces.find((w) => w.id === wsId);
  return ws ? panelSpecs(ws).filter((s) => s.pane_kind === "terminal").map((s) => s.id) : [];
}

export type StartBegin =
  | { status: "already" }
  | { status: "need-tracking" }
  /// Asked: `done` settles when the run is up, failed or cancelled; `ready`
  /// settles once the work folder was checked (`no_root`: nothing started).
  | { status: "starting"; done: Promise<StartResult>; ready: Promise<"ok" | "no_root"> };

/// Ask for a start. The answer to "is one running or starting" is made
/// synchronously, here, so concurrent callers cannot both begin. Nothing
/// switches the owner's view or takes focus, whoever asks.
export function beginStart(manager: WorkspaceManager, opts: { resume: boolean }): StartBegin {
  if (phase === "starting" || phase === "on") return { status: "already" };
  // A start attempt clears an earlier failure.
  if (!manager.agentTrackingOn()) {
    setPhase("off");
    return { status: "need-tracking" };
  }
  const gen = ++generation;
  setPhase("starting");
  let settle: (v: "ok" | "no_root") => void = () => {};
  const ready = new Promise<"ok" | "no_root">((r) => (settle = r));
  const done = enqueue(() => runStart(manager, opts, gen, settle));
  void done.finally(() => settle("ok"));
  return { status: "starting", done, ready };
}

/// Start (or restart) the manager: its own workspace, one pane, the agent CLI
/// typed as the pane's startup command. The owner's view is not
/// switched: the workspace is built hidden (`spawnPanelIn`).
export async function startManager(
  manager: WorkspaceManager,
  opts: { resume: boolean },
): Promise<StartResult> {
  const b = beginStart(manager, opts);
  if (b.status === "already") return { ok: false, reason: "already" };
  if (b.status === "need-tracking") return { ok: false, reason: "need-tracking" };
  return b.done;
}

async function runStart(
  manager: WorkspaceManager,
  opts: { resume: boolean },
  gen: number,
  rootChecked: (v: "ok" | "no_root") => void,
): Promise<StartResult> {
  const cancelled = (): boolean => gen !== generation;
  let backendUp = false;
  let made: Uuid | null = null;
  /// Take back whatever this start made. When its pane cannot be removed
  /// (`stuck`), the run is kept as `running` so a Stop retries it, and the
  /// state stays truthful.
  let stuck = false;
  const undo = async (): Promise<StartResult> => {
    running = null;
    manager.setManagerPane(null);
    if (backendUp) await managerApi.stop().catch((e) => console.warn("manager_stop failed:", e));
    if (made) {
      const gone = await manager.closeManagerPane(made).catch(() => false);
      if (!gone) {
        stuck = true;
        running = made;
        manager.setManagerPane(made);
      }
    }
    return { ok: false, reason: "cancelled" };
  };
  /// Undo, then report `kind` as the failure. A pane that would not go away
  /// is a live agent: the state is `on`, not `failed`.
  const undoThenFail = async (kind: string): Promise<StartResult> => {
    await undo();
    if (stuck && !cancelled()) {
      setPhase("on");
      return { ok: false, reason: "failed", kind };
    }
    return fail(kind);
  };
  const fail = (kind: string): StartResult => {
    // A Stop already ended this run: it is off, not ailed.
    if (cancelled()) return { ok: false, reason: "cancelled" };
    setPhase("failed", errorWord(kind));
    return { ok: false, reason: "failed", kind };
  };

  try {
    if (cancelled()) return await undo();
    // The PC's Start has always refused without a work folder; so does a phone.
    const root = await managerApi.getRoot().catch(() => "");
    if (root.trim() === "") {
      rootChecked("no_root");
      if (!cancelled()) setPhase("off");
      return { ok: false, reason: "no-root" };
    }
    rootChecked("ok");
    if (cancelled()) return await undo();
    const known = manager.managerWorkspaceId();
    const exists = known > 0 && manager.workspaces.some((w) => w.id === known);
    const plan = planStart({
      workspaceId: known,
      workspaceExists: exists,
      existingPanes: exists ? terminalIds(manager, known) : [],
      trackingOn: manager.agentTrackingOn(),
    });
    if (plan.action === "need-tracking") return fail("need-tracking");

    let wsId = known;
    if (!plan.reuseWorkspace) {
      const id = await manager.createWorkspaceNamed(t("manager.title"));
      if (id === null) return fail("workspace_limit");
      wsId = id;
      manager.setManagerWorkspaceId(id);
    }
    if (cancelled()) return await undo();
    // The Manager workspace never resumes agents by itself: Start does it.
    manager.setAutoResume(wsId, false);
    manager.keepLast(wsId);
    running = null;
    caps = new ManagerCaps();
    manager.setManagerPane(null);
    for (const id of plan.closePanes) await manager.closePanelById(id);
    if (cancelled()) return await undo();

    const spec = newPane(manager.defaultShell);
    spec.title = t("manager.title");
    let started: { argv: string[]; cwd: string };
    try {
      // manager_start reads the saved default. Start can beat the debounce.
      if (!(await manager.flush())) return fail("save");
      if (cancelled()) return await undo();
      started = await managerApi.start(spec.id, opts.resume);
      backendUp = true;
    } catch (e) {
      if (cancelled()) return await undo();
      return fail(errorKind(e));
    }
    if (cancelled()) return await undo();
    const line = quoteArgv(started.argv, manager.defaultShellFamily());
    if (line === null) return await undoThenFail("quote");
    spec.cwd = started.cwd;
    spec.startup_cmd = line;
    manager.setManagerPane(spec.id);
    made = spec.id;
    // Strict: a shell that did not come up is a failed start, not a panel.
    const id = await manager.spawnPanelIn(wsId, spec, undefined, true);
    if (id === null) return await undoThenFail("spawn");
    if (cancelled()) return await undo();
    running = id;
    // Typed already: a restored workspace must not run it again.
    manager.forgetStartupCommand(id);
    // Anything else terminal left here is a default shell the workspace made.
    for (const other of terminalIds(manager, wsId)) if (other !== id) await manager.closePanelById(other);
    if (cancelled()) return await undo();
    // The pane may have been closed meanwhile (the watch cleared `running`).
    if (running !== id || !manager.panelIsOpen(id)) return await undoThenFail("spawn");
    setPhase("on");
    return { ok: true, pane: id, workspace: wsId };
  } catch (e) {
    // Never leave a half-made run behind a thrown error.
    console.warn("manager start failed:", e);
    return await undoThenFail("other");
  }
}

/// Ask for a stop. A start still running is cancelled and undoes itself.
/// `done` settles `true` when the server is stopped AND the pane and its PTY
/// are gone (the state is then `off`), `false` when the pane would not go
/// (the state stays `on`: the agent may still run). `had` is whether a
/// manager was running or starting.
export function beginStop(manager: WorkspaceManager): { had: boolean; done: Promise<boolean> } {
  const had = phase === "starting" || phase === "on";
  const gen = ++generation;
  // A start in flight is off at once (it undoes itself); a running manager
  // stays `on` until its pane is really gone.
  if (phase === "starting") setPhase("off");
  const done = enqueue(async () => {
    // The server is stopped either way.
    await managerApi.stop().catch((e) => console.warn("manager_stop failed:", e));
    const pane = running;
    if (pane) {
      const gone = await manager.closeManagerPane(pane).catch(() => false);
      if (!gone) {
        running = pane;
        manager.setManagerPane(pane);
        if (gen === generation) setPhase("on");
        return false;
      }
    }
    running = null;
    manager.setManagerPane(null);
    if (gen === generation) setPhase("off");
    return true;
  });
  return { had, done };
}

/// Stop the manager and close its pane (also cancels a start in flight).
export async function stopManager(manager: WorkspaceManager): Promise<boolean> {
  const s = beginStop(manager);
  await s.done;
  return s.had;
}
/// Listener for the tools and the watch on the manager's pane. Returns the
/// function that removes both.
export function startManagerWiring(manager: WorkspaceManager): () => void {
  const host = manager.managerHost();
  let disposed = false;
  const offs: (() => void)[] = [];

  void onManagerRequest((req) => {
    void (async () => {
      const data = await handleManagerRequest(host, req, caps);
      await managerApi.reply(req.id, data).catch((e) => console.warn("manager_reply failed:", e));
    })();
  })
    .then((off) => (disposed ? off() : offs.push(off)))
    .catch((e) => console.warn("manager://request listen failed:", e));

  // The pane closing ends the run (its server and token with it).
  offs.push(
    manager.onTreeChange(() => {
      const pane = running;
      if (pane === null || host.isOpen(pane)) return;
      running = null;
      manager.setManagerPane(null);
      if (phase === "on") setPhase("off");
      void managerApi.stop().catch((e) => console.warn("manager_stop failed:", e));
    }),
  );

  return () => {
    disposed = true;
    for (const off of offs.splice(0)) off();
  };
}
