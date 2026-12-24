// Manager agent: carrying out one forwarded tool call. The backend has already
// validated the arguments (shape, ranges, canonical paths) and rebuilds this
// reply field by field (`manager/reply.rs`), so the result codes below are
// exactly the ones it accepts. Never throws: a failure is `{result:"failed"}`.

import type { Rect } from "../canvas/geometry";
import type { LinkConversation } from "../canvas/linkLog";
import { roleSetup } from "../canvas/linkProtocol";
import { menuOptions } from "../terminal/menuDetect";
import type { ManagerRequest, Uuid } from "../types";
import { rolesRects } from "./recipeLayout";

export const MAX_MANAGER_PANELS = 24;
export const MAX_MANAGER_CHAINS = 8;

export interface HostWorkspace {
  id: number;
  name: string;
  active: boolean;
  archived: boolean;
  mode: "canvas" | "split";
  panels: number;
}

export interface HostPanel {
  id: Uuid;
  workspace: number;
  kind: string;
  title: string;
  cwd: string;
  /// The agent leading the pane ("claude", ...), null when none.
  agent: string | null;
  status: string | null;
}

/** The most rounds a link the manager creates may have; 0 (unlimited) is the owner's alone (rule 21). */
const MANAGER_ROUNDS_MAX = 99;

/** Rounds for a manager-made link: 0 or less = the default, never more than 99. */
function managerRounds(n: number): number | undefined {
  return n > 0 ? Math.min(MANAGER_ROUNDS_MAX, n) : undefined;
}

export interface HostLink {
  id: string;
  workspace: number;
  from: Uuid;
  to: Uuid;
  enabled: boolean;
  max_rounds: number;
  instruction: string;
  active: boolean;
}

/// The slice of a TerminalPane the tools use. Every write goes through the
/// pane's own write path (so the input generation moves).
export interface HostTerminal {
  screenText(history?: number): string[];
  screenLogicalText(history?: number): string[];
  pasteText(text: string): boolean;
  pasteFlushed(): Promise<boolean>;
  /// False when nothing was written (the pane is not up).
  typeText(text: string): boolean;
}

export interface SpawnRequest {
  workspace: number;
  kind: "agent" | "shell";
  agent?: string;
  flags?: string;
  cwd: string;
  command?: string;
  title?: string;
  rect?: Rect;
}

export type SendResult = "sent" | "pasted" | "waiting" | "no-paste" | "gone" | "failed";
export type ChainStart = "started" | "none" | "busy" | "gone" | "full" | "empty";

export interface ManagerHost {
  managerPaneId(): Uuid | null;
  managerWorkspaceId(): number;
  workspaces(): HostWorkspace[];
  /// Every panel, or those of one workspace.
  panels(workspace?: number): HostPanel[];
  workspaceOfPanel(id: Uuid): number | null;
  isOpen(id: Uuid): boolean;
  createWorkspace(name: string): Promise<number | null>;
  renameWorkspace(id: number, name: string): boolean;
  switchWorkspace(id: number): Promise<void>;
  archiveWorkspace(id: number): Promise<boolean>;
  spawnPanel(req: SpawnRequest): Promise<{ id: Uuid } | { err: "gone" | "failed" }>;
  /// True when the panel is gone afterwards.
  closePanel(id: Uuid): Promise<boolean>;
  /// Unsaved edits, or a crash-safety draft of an editor not opened yet.
  isDirtyEditor(id: Uuid): boolean | Promise<boolean>;
  movePanel(id: Uuid, r: Rect): "ok" | "gone" | "unsupported";
  /// Where the next block of panels of `workspace` may start.
  layoutOrigin(workspace: number): { x: number; y: number };
  terminal(id: Uuid): HostTerminal | null;
  hasAgent(id: Uuid): boolean;
  sendToAgent(id: Uuid, text: string, submit: boolean, notAfterMs?: number): Promise<SendResult>;
  links(workspace?: number): HostLink[];
  createLink(
    from: Uuid,
    to: Uuid,
    opts: { instruction?: string; max_rounds?: number },
  ): { link: HostLink } | { refusal: "self" | "duplicate" | "not-terminal" };
  deleteLink(id: string): void;
  /// Queue a recipe role's message: it waits until the panel's agent is ready.
  queueRoleSetup(id: Uuid, text: string): boolean;
  /// With `peer`, the chain stays between the two panels.
  startChain(id: Uuid, text: string, peer?: Uuid): ChainStart;
  stopChains(id: Uuid): "stopped" | "none" | "gone";
  chainActive(id: Uuid): boolean;
  /// The latest conversation on a link; null for an unknown link.
  linkLog(id: string): LinkConversation | null;
}

/// What the manager has made and still holds open. A panel closed by anyone
/// frees its slot; a chain frees its slot when it ends.
/// "Stop everything", first half: Escape into the manager's own pane.
export function escapeManagerPane(host: ManagerHost): void {
  const id = host.managerPaneId();
  if (id) host.terminal(id)?.typeText("\x1b");
}

export class ManagerCaps {
  private panels = new Set<Uuid>();
  private chains = new Set<Uuid>();

  constructor(
    private readonly maxPanels = MAX_MANAGER_PANELS,
    private readonly maxChains = MAX_MANAGER_CHAINS,
  ) {}

  /// Open panels the manager created.
  openPanels(isOpen: (id: Uuid) => boolean): number {
    for (const id of [...this.panels]) if (!isOpen(id)) this.panels.delete(id);
    return this.panels.size;
  }

  panelRoom(isOpen: (id: Uuid) => boolean): number {
    return this.maxPanels - this.openPanels(isOpen);
  }

  notePanel(id: Uuid): void {
    this.panels.add(id);
  }

  isManagerPanel(id: Uuid): boolean {
    return this.panels.has(id);
  }

  chainRoom(active: (id: Uuid) => boolean): boolean {
    for (const id of [...this.chains]) if (!active(id)) this.chains.delete(id);
    return this.chains.size < this.maxChains;
  }

  noteChain(id: Uuid): void {
    this.chains.add(id);
  }
}

type Args = Record<string, unknown>;
type Result = Record<string, unknown>;

const str = (a: Args, k: string): string => (typeof a[k] === "string" ? (a[k] as string) : "");
const num = (a: Args, k: string): number | null => (typeof a[k] === "number" && Number.isFinite(a[k]) ? (a[k] as number) : null);

// eslint-disable-next-line no-control-regex
const CONTROL_NOT_NL_TAB = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const FAILED = { result: "failed" };

function linkEntry(l: HostLink): Result {
  return {
    id: l.id,
    from: l.from,
    to: l.to,
    enabled: l.enabled,
    max_rounds: l.max_rounds,
    instruction: l.instruction,
    active: l.active,
  };
}

async function spawn(host: ManagerHost, caps: ManagerCaps, a: Args): Promise<Result> {
  const workspace = num(a, "workspace");
  if (workspace === null || !host.workspaces().some((w) => w.id === workspace)) return { result: "gone" };
  if (caps.panelRoom((id) => host.isOpen(id)) < 1) return { result: "full" };
  const kind = a.kind === "agent" ? "agent" : a.kind === "shell" ? "shell" : null;
  const flags = str(a, "flags");
  const command = str(a, "command");
  if (!kind || ANY_CONTROL.test(flags) || ANY_CONTROL.test(command)) return FAILED;
  if (kind === "agent" && !str(a, "agent")) return FAILED;
  const r = await host.spawnPanel({
    workspace,
    kind,
    agent: str(a, "agent") || undefined,
    flags: flags || undefined,
    cwd: str(a, "cwd"),
    command: command || undefined,
    title: str(a, "title") || undefined,
  });
  if ("err" in r) return { result: r.err };
  caps.notePanel(r.id);
  return { result: "ok", panel: r.id };
}

async function close(host: ManagerHost, id: Uuid): Promise<Result> {
  if (!host.isOpen(id)) return { result: "gone" };
  if (id === host.managerPaneId()) return { result: "refused" };
  if (await host.isDirtyEditor(id)) return { result: "unsaved" };
  return { result: (await host.closePanel(id)) ? "ok" : "refused" };
}

function read(host: ManagerHost, id: Uuid, lines: number): Result {
  if (!host.isOpen(id)) return { result: "gone" };
  const term = host.terminal(id);
  const status = host.panels().find((p) => p.id === id)?.status ?? "";
  if (!term) return { lines: [], status, menu: false };
  return {
    lines: term.screenLogicalText(lines).slice(-lines),
    status,
    menu: menuOptions(term.screenText(40)).length > 0,
  };
}

async function type(host: ManagerHost, id: Uuid, text: string, submit: boolean, notAfterMs?: number): Promise<Result> {
  const term = host.terminal(id);
  if (!term) return { result: "gone" };
  if (host.hasAgent(id)) {
    const r = await host.sendToAgent(id, text, submit, notAfterMs);
    if (r === "no-paste") return FAILED;
    return { result: r };
  }
  // A plain shell: what is pasted must not act as keys of its own.
  if (CONTROL_NOT_NL_TAB.test(text)) return FAILED;
  if (text !== "") {
    if (!term.pasteText(text)) return FAILED;
    if (!(await term.pasteFlushed())) return FAILED;
  }
  if (!submit) return { result: "pasted" };
  // Past the deadline the backend has answered `timeout`: no Enter.
  if (notAfterMs !== undefined && Date.now() >= notAfterMs) return { result: "pasted" };
  if (!term.typeText("\r")) return { result: "gone" };
  return { result: "sent" };
}

function createLink(host: ManagerHost, a: Args): Result {
  const from = str(a, "from");
  const to = str(a, "to");
  const wf = host.workspaceOfPanel(from);
  const wt = host.workspaceOfPanel(to);
  if (wf === null || wt === null) return { result: "gone" };
  if (wf !== wt) return { result: "cross-workspace" };
  const r = host.createLink(from, to, {
    instruction: typeof a.instruction === "string" ? a.instruction : undefined,
    max_rounds: managerRounds(num(a, "max_rounds") ?? 0),
  });
  if ("refusal" in r) return { result: r.refusal };
  return { result: "ok", link: linkEntry(r.link) };
}

function removeLink(host: ManagerHost, id: string): Result {
  const link = host.links().find((l) => l.id === id);
  if (!link) return { result: "gone" };
  const m = host.managerPaneId();
  if (m !== null && (link.from === m || link.to === m)) return { result: "refused" };
  host.deleteLink(id);
  return { result: "ok" };
}

function startChain(host: ManagerHost, caps: ManagerCaps, id: Uuid, text: string, peer?: Uuid): Result {
  if (peer !== undefined) {
    if (!host.isOpen(peer)) return { result: "gone" };
  } else {
    // A chain reaching the manager's own pane would type into it.
    const m = host.managerPaneId();
    if (m !== null && host.links().some((l) => l.from === id && l.to === m)) return { result: "refused" };
  }
  if (!caps.chainRoom((p) => host.chainActive(p))) return { result: "full" };
  const r = host.startChain(id, text, peer);
  if (r === "started") caps.noteChain(id);
  return { result: r };
}

interface RecipeRole {
  id: string;
  agent: string;
  flags: string;
  cwd: string;
  instruction?: string;
}
interface RecipeLink {
  from: string;
  to: string;
  instruction: string;
  max_rounds: number;
}

async function applyRecipe(host: ManagerHost, caps: ManagerCaps, a: Args): Promise<Result> {
  const recipe = a.recipe as { name?: unknown; roles?: unknown; links?: unknown; done?: unknown } | undefined;
  if (!recipe || !Array.isArray(recipe.roles)) return FAILED;
  const roles = recipe.roles as RecipeRole[];
  const links = (Array.isArray(recipe.links) ? recipe.links : []) as RecipeLink[];
  if (roles.length > caps.panelRoom((id) => host.isOpen(id))) return { result: "full" };

  let workspace = num(a, "workspace");
  let created = false;
  if (workspace !== null) {
    if (!host.workspaces().some((w) => w.id === workspace)) return { result: "gone" };
  } else {
    workspace = await host.createWorkspace(typeof recipe.name === "string" && recipe.name ? recipe.name : "Recipe");
    if (workspace === null) return { result: "full" };
    created = true;
  }
  // A new workspace starts with one unused default shell: replaced by the roles.
  const seeds = created ? host.panels(workspace).map((p) => p.id) : [];
  const rects = rolesRects(roles.length, created ? { x: 0, y: 0 } : host.layoutOrigin(workspace));
  const byRole: Record<string, Uuid> = {};
  for (let i = 0; i < roles.length; i++) {
    const role = roles[i];
    const r = await host.spawnPanel({
      workspace,
      kind: "agent",
      agent: role.agent,
      flags: role.flags || undefined,
      cwd: role.cwd,
      title: role.id,
      rect: rects[i],
    });
    if ("err" in r) {
      for (const s of seeds) await host.closePanel(s);
      return { result: r.err, workspace, panels: byRole };
    }
    caps.notePanel(r.id);
    byRole[role.id] = r.id;
  }
  for (const s of seeds) await host.closePanel(s);
  for (const l of links) {
    const from = byRole[l.from];
    const to = byRole[l.to];
    if (!from || !to) continue;
    host.createLink(from, to, {
      instruction: l.instruction || undefined,
      max_rounds: managerRounds(l.max_rounds),
    });
  }
  // Queued before the reply goes out, so ahead of any `link_start` prompt.
  for (const role of roles) {
    const text = roleSetup({
      recipe: str(recipe as Args, "name"),
      role: role.id,
      instruction: role.instruction ?? "",
      done: str(recipe as Args, "done"),
    });
    if (text !== null && !host.queueRoleSetup(byRole[role.id], text)) console.warn("recipe role message not queued:", role.id);
  }
  return { result: "ok", workspace, panels: byRole };
}

async function run(host: ManagerHost, req: ManagerRequest, caps: ManagerCaps): Promise<Result> {
  const a = req.args;
  const ws = num(a, "workspace");
  const exists = (id: number | null): boolean => id !== null && host.workspaces().some((w) => w.id === id);
  const notAfter = req.deadline_ms > 0 ? req.deadline_ms : undefined;
  switch (req.tool) {
    case "workspace_list":
      return { workspaces: host.workspaces() };
    case "workspace_create": {
      const id = await host.createWorkspace(str(a, "name"));
      return id === null ? { result: "full" } : { result: "ok", workspace: id };
    }
    case "workspace_rename":
      if (!exists(ws)) return { result: "gone" };
      return host.renameWorkspace(ws as number, str(a, "name")) ? { result: "ok" } : FAILED;
    case "workspace_switch":
      if (!exists(ws)) return { result: "gone" };
      await host.switchWorkspace(ws as number);
      return { result: "ok" };
    case "workspace_archive":
      if (!exists(ws)) return { result: "gone" };
      if (ws === host.managerWorkspaceId()) return { result: "refused" };
      return { result: (await host.archiveWorkspace(ws as number)) ? "ok" : "refused" };
    case "panel_list": {
      const own = ws !== null ? host.panels(ws) : host.panels();
      return {
        panels: own.map((p) => ({
          id: p.id,
          workspace: p.workspace,
          kind: p.kind,
          title: p.title,
          cwd: p.cwd,
          ...(p.agent ? { agent: p.agent } : {}),
          ...(p.status ? { status: p.status } : {}),
          manager_created: caps.isManagerPanel(p.id),
        })),
      };
    }
    case "panel_spawn":
      return spawn(host, caps, a);
    case "panel_close":
      return close(host, str(a, "panel"));
    case "panel_move": {
      const [x, y, w, h] = ["x", "y", "w", "h"].map((k) => num(a, k));
      if (x === null || y === null || w === null || h === null) return FAILED;
      return { result: host.movePanel(str(a, "panel"), { x, y, w, h }) };
    }
    case "panel_read":
      return read(host, str(a, "panel"), Math.min(200, Math.max(1, num(a, "lines") ?? 80)));
    case "panel_type":
      return type(host, str(a, "panel"), str(a, "text"), a.submit === true, notAfter);
    case "panel_escape": {
      const term = host.terminal(str(a, "panel"));
      if (!term) return { result: "gone" };
      return term.typeText("\x1b") ? { result: "ok" } : { result: "gone" };
    }
    case "link_list":
      return { links: host.links(ws ?? undefined).map(linkEntry) };
    case "link_create":
      return createLink(host, a);
    case "link_remove":
      return removeLink(host, str(a, "link"));
    case "link_start": {
      const id = str(a, "panel");
      if (!host.isOpen(id)) return { result: "gone" };
      return startChain(host, caps, id, str(a, "text"), str(a, "to") || undefined);
    }
    case "link_log":
      return { ...(host.linkLog(str(a, "link")) ?? { result: "gone" }) };
    case "link_stop":
      return { result: host.stopChains(str(a, "panel")) };
    case "recipe_apply":
      return applyRecipe(host, caps, a);
    default:
      return FAILED;
  }
}

/// The reply data for `req`. Never rejects.
export async function handleManagerRequest(
  host: ManagerHost,
  req: ManagerRequest,
  caps: ManagerCaps,
): Promise<unknown> {
  try {
    return await run(host, req, caps);
  } catch (e) {
    console.warn("manager request failed:", req.tool, e);
    return FAILED;
  }
}
