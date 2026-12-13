// Manager agent, app side: answers the backend's `manager://request`, and the
// Start / Stop flow of the manager pane. Started once from main.ts.

import { panelSpecs } from "../canvas/panels";
import { errorKind, managerApi, onManagerRequest } from "../ipc/bridge";
import { newPane } from "../layout/LayoutTree";
import { quotePathForShell, type ShellFamily } from "../terminal/shellQuote";
import type { Uuid } from "../types";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { ManagerCaps, handleManagerRequest } from "./managerOps";

export const MANAGER_WORKSPACE_NAME = "Manager";
export const MANAGER_PANE_TITLE = "Manager";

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
  /// `kind` is the backend's error kind (`agent_missing`, ...) or a local one
  /// (`workspace_limit`, `quote`, `spawn`).
  | { ok: false; reason: "failed"; kind: string };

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

/// Start (or restart) the manager: its own workspace, one pane, the agent CLI
/// typed as the pane's startup command. The owner's view is not
/// switched: the workspace is built hidden (`spawnPanelIn`).
export async function startManager(
  manager: WorkspaceManager,
  opts: { resume: boolean },
): Promise<StartResult> {
  const known = manager.managerWorkspaceId();
  const exists = known > 0 && manager.workspaces.some((w) => w.id === known);
  const plan = planStart({
    workspaceId: known,
    workspaceExists: exists,
    existingPanes: exists ? terminalIds(manager, known) : [],
    trackingOn: manager.agentTrackingOn(),
  });
  if (plan.action === "need-tracking") return { ok: false, reason: "need-tracking" };

  let wsId = known;
  if (!plan.reuseWorkspace) {
    const id = await manager.createWorkspaceNamed(MANAGER_WORKSPACE_NAME);
    if (id === null) return { ok: false, reason: "failed", kind: "workspace_limit" };
    wsId = id;
    manager.setManagerWorkspaceId(id);
  }
  // The Manager workspace never resumes agents by itself: Start does it.
  manager.setAutoResume(wsId, false);
  manager.keepLast(wsId);
  running = null;
  caps = new ManagerCaps();
  manager.setManagerPane(null);
  for (const id of plan.closePanes) await manager.closePanelById(id);

  const spec = newPane(manager.defaultShell);
  spec.title = MANAGER_PANE_TITLE;
  let started: { argv: string[]; cwd: string };
  try {
    started = await managerApi.start(spec.id, opts.resume);
  } catch (e) {
    return { ok: false, reason: "failed", kind: errorKind(e) };
  }
  const line = quoteArgv(started.argv, manager.defaultShellFamily());
  if (line === null) {
    await managerApi.stop().catch(() => {});
    return { ok: false, reason: "failed", kind: "quote" };
  }
  spec.cwd = started.cwd;
  spec.startup_cmd = line;
  manager.setManagerPane(spec.id);
  const id = await manager.spawnPanelIn(wsId, spec);
  if (id === null) {
    manager.setManagerPane(null);
    await managerApi.stop().catch(() => {});
    return { ok: false, reason: "failed", kind: "spawn" };
  }
  running = id;
  // Typed already: a restored workspace must not run it again.
  manager.forgetStartupCommand(id);
  // Anything else terminal left here is a default shell the workspace made.
  for (const other of terminalIds(manager, wsId)) if (other !== id) await manager.closePanelById(other);
  return { ok: true, pane: id, workspace: wsId };
}

/// Stop the manager and close its pane.
export async function stopManager(manager: WorkspaceManager): Promise<void> {
  const pane = running;
  running = null;
  manager.setManagerPane(null);
  await managerApi.stop().catch((e) => console.warn("manager_stop failed:", e));
  if (pane) await manager.closePanelById(pane).catch((e) => console.warn("manager pane close failed:", e));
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
      void managerApi.stop().catch((e) => console.warn("manager_stop failed:", e));
    }),
  );

  return () => {
    disposed = true;
    for (const off of offs.splice(0)) off();
  };
}
