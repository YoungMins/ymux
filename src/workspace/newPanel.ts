// Rendering of `newPanelItems` for the three places that start a panel: the
// top bar's "+" launcher, the canvas context menu and the command palette.

import type { DetectedAgent, ShellProfile } from "../types";
import type { WorkspaceManager, PanelLaunch } from "./WorkspaceManager";
import type { CommandDef } from "../palette/commands";
import type { Point } from "../canvas/geometry";
import { api } from "../ipc/bridge";
import { t } from "../i18n/i18n";
import { showContextMenu, type ContextMenuEntry } from "../menu/ContextMenu";
import { shellFamilyFromExecutable } from "../terminal/shellQuote";
import { ACCOUNT_NONE, agentUsesAccounts } from "../accounts/accountModel";
import { promptNewAccount } from "../accounts/createAccount";
import { fill } from "../git/worktreeFlow";
import { newPanelItems, type NewPanelItem, type PanelKind } from "./newPanelModel";

/// Installed agents, detected once per session (the launcher's "Rescan"
/// forces a fresh look). Started at mount so the first open isn't waiting.
let agentScan: Promise<DetectedAgent[]> | null = null;
/// The last finished detection, for callers that cannot wait (the palette).
let knownAgents: DetectedAgent[] = [];
/// The last detection failed (its `[]` means "unknown", not "none installed"),
/// so the menu says so instead of claiming no agents are installed.
let agentScanFailed = false;

export function scanAgents(force = false): Promise<DetectedAgent[]> {
  if (force || !agentScan) {
    const scan: Promise<DetectedAgent[]> = api.detectAgents(force).then(
      (agents) => {
        if (agentScan === scan) {
          agentScanFailed = false;
          knownAgents = agents;
        }
        return agents;
      },
      (e) => {
        console.warn("detect_agents failed:", e);
        if (agentScan === scan) {
          agentScanFailed = true;
          agentScan = null;
        }
        return [];
      },
    );
    agentScan = scan;
  }
  return agentScan;
}

export function agentScanDidFail(): boolean {
  return agentScanFailed;
}

function itemsFor(manager: WorkspaceManager, agents: readonly DetectedAgent[]): NewPanelItem[] {
  const shell = manager.defaultShell;
  const shells: ShellProfile[] = manager.allShells;
  const family = shellFamilyFromExecutable(shells.find((s) => s.name === shell)?.executable);
  return newPanelItems(agents, family, shells.map((s) => s.name), shell);
}

function openPanelKind(manager: WorkspaceManager, kind: PanelKind, center?: Point): void {
  switch (kind) {
    case "files":
      return void manager.splitFocusedFiles("horizontal", center);
    case "editor":
      return void manager.splitFocusedEditor("horizontal", center);
    case "git":
      return void manager.splitFocusedGit("horizontal", center);
    case "browser":
      return void manager.splitFocusedBrowser("horizontal", "", center);
    case "memo":
      return void manager.addMemo(manager.activeIdValue, { center });
  }
}

type PickAccount = (agentId: string, agentName: string, launch: PanelLaunch) => void;

/// Start `item`. An agent that has accounts first asks which login to use.
function runItem(
  manager: WorkspaceManager,
  item: NewPanelItem,
  center: Point | undefined,
  pickAccount: PickAccount,
): void {
  const shell = manager.defaultShell;
  switch (item.type) {
    case "agent": {
      const launch: PanelLaunch = { shell, startupCmd: item.command, agent: item.agent.id, center };
      if (agentUsesAccounts(item.agent.id)) pickAccount(item.agent.id, item.agent.name, launch);
      else void manager.newPanel(launch);
      return;
    }
    case "terminal":
      return void manager.newPanel({ shell: item.shell, startupCmd: null, center });
    case "panel":
      return openPanelKind(manager, item.kind, center);
  }
}

function agentLabel(item: Extract<NewPanelItem, { type: "agent" }>): string {
  return item.agent.bypass_args.length > 0
    ? `⚡ ${item.agent.name}`
    : `${item.agent.name} ${t("launcher.noBypass")}`;
}

function terminalLabel(item: Extract<NewPanelItem, { type: "terminal" }>): string {
  return item.isDefault ? `${item.shell} ${t("launcher.defaultShell")}` : item.shell;
}

/// The second step for Claude Code / Codex: which login to start it under,
/// like a website's account chooser. "Default login" is the tool's own folder
/// (`~/.claude`, `~/.codex`); "Add account" asks for a name, creates the
/// account's folders and starts the agent there, where it asks to sign in.
/// An account without a folder for this agent (a hand-made profile with only
/// the other tool's folder) is left out: it would silently run under the
/// default login.
function accountEntries(
  manager: WorkspaceManager,
  agentId: string,
  agentName: string,
  launch: PanelLaunch,
): ContextMenuEntry[] {
  const start = (account: string): void => void manager.newPanel({ ...launch, account });
  const entries: ContextMenuEntry[] = [
    { header: fill(t("launcher.chooseAccount"), { agent: agentName }) },
    {
      label: t("launcher.defaultAccount"),
      title: t("launcher.defaultAccountTip"),
      onSelect: () => start(ACCOUNT_NONE),
    },
  ];
  for (const a of manager.accounts) {
    const dir = agentId === "codex" ? a.codex_home : a.claude_config_dir;
    if (dir.trim() === "") continue;
    entries.push({ label: a.name || a.id, onSelect: () => start(a.id) });
  }
  entries.push("separator", {
    label: t("launcher.addAccount"),
    title: t("launcher.addAccountTip"),
    onSelect: () => {
      void promptNewAccount(manager).then((profile) => {
        if (profile) start(profile.id);
      });
    },
  });
  return entries;
}

export interface NewPanelMenuOptions {
  /// Where the menu was opened (the account chooser opens there).
  x: number;
  y: number;
  /// World point the new panel is centred on (the canvas context menu).
  center?: Point;
  /// Offer "Rescan agents" (the "+" launcher does; the canvas menu does not).
  rescan?: () => void;
}

/// The menu: Agents, Terminal, Panels (+ Rescan). Used verbatim by the "+"
/// launcher and, below the memo-less canvas entries, by the canvas menu.
export function newPanelMenuEntries(
  manager: WorkspaceManager,
  agents: readonly DetectedAgent[],
  detectFailed: boolean,
  opts: NewPanelMenuOptions,
): ContextMenuEntry[] {
  const pickAccount: PickAccount = (agentId, agentName, launch) =>
    // The menu is already closed by its select; the chooser opens in its place.
    showContextMenu(opts.x, opts.y, accountEntries(manager, agentId, agentName, launch));
  const select = (item: NewPanelItem) => (): void => runItem(manager, item, opts.center, pickAccount);
  const items = itemsFor(manager, agents);
  const entries: ContextMenuEntry[] = [{ header: t("launcher.agents") }];
  const agentItems = items.filter((i) => i.type === "agent");
  for (const item of agentItems) {
    if (item.type !== "agent") continue;
    const bypass = item.agent.bypass_args.length > 0;
    const tip = bypass
      ? [t("launcher.bypassTip"), item.agent.note ? t(item.agent.note) : "", item.command]
      : [item.command];
    entries.push({ label: agentLabel(item), title: tip.filter((x) => x).join("\n"), onSelect: select(item) });
  }
  if (agentItems.length === 0) {
    entries.push({
      label: detectFailed ? t("launcher.detectFailed") : t("launcher.noAgents"),
      disabled: true,
      onSelect: () => {},
    });
  }
  entries.push("separator", { header: t("launcher.terminal") });
  for (const item of items) {
    if (item.type === "terminal") entries.push({ label: terminalLabel(item), onSelect: select(item) });
  }
  entries.push("separator", { header: t("launcher.panes") });
  for (const item of items) {
    if (item.type === "panel") entries.push({ label: t(item.labelKey), onSelect: select(item) });
  }
  if (opts.rescan) {
    entries.push("separator", { label: t("launcher.rescan"), onSelect: opts.rescan });
  }
  return entries;
}

/// Open the menu at (x, y) once detection has finished.
export async function openNewPanelMenu(
  manager: WorkspaceManager,
  at: { x: number; y: number; center?: Point; rescan?: boolean },
): Promise<void> {
  const [agents] = await Promise.all([scanAgents(), manager.refreshShells()]);
  const reopen = (): void => void openNewPanelMenu(manager, at);
  showContextMenu(
    at.x,
    at.y,
    newPanelMenuEntries(manager, agents, agentScanFailed, {
      x: at.x,
      y: at.y,
      center: at.center,
      rescan: at.rescan
        ? () => {
            void scanAgents(true);
            reopen();
          }
        : undefined,
    }),
  );
}

/// The list as the empty canvas and the first-run card render it: the same
/// items, labels and starts as the menus, so a new agent or panel kind shows
/// up there without a change.
export function newPanelItemsFor(manager: WorkspaceManager, agents: readonly DetectedAgent[]): NewPanelItem[] {
  return itemsFor(manager, agents);
}

export function newPanelItemLabel(item: NewPanelItem): string {
  return item.type === "agent" ? agentLabel(item) : item.type === "terminal" ? terminalLabel(item) : t(item.labelKey);
}

/// The menu's tooltip for an agent (bypass note + the command); empty otherwise.
export function newPanelItemTitle(item: NewPanelItem): string {
  if (item.type !== "agent") return "";
  const bypass = item.agent.bypass_args.length > 0;
  const tip = bypass
    ? [t("launcher.bypassTip"), item.agent.note ? t(item.agent.note) : "", item.command]
    : [item.command];
  return tip.filter((x) => x).join("\n");
}

/// Start `item` (a click on it). An agent with accounts asks which login at `at`.
export function runNewPanelItem(
  manager: WorkspaceManager,
  item: NewPanelItem,
  at: { x: number; y: number },
  center?: Point,
): void {
  runItem(manager, item, center, (agentId, agentName, launch) =>
    showContextMenu(at.x, at.y, accountEntries(manager, agentId, agentName, launch)),
  );
}
/// The palette's rendering of the same list. The agent part comes from the last
/// finished detection (the palette cannot wait for one).
export function newPanelCommands(manager: WorkspaceManager): CommandDef[] {
  const pickAccount: PickAccount = (agentId, agentName, launch) =>
    showContextMenu(
      Math.round(window.innerWidth / 2 - 100),
      120,
      accountEntries(manager, agentId, agentName, launch),
    );
  return itemsFor(manager, knownAgents).map((item): CommandDef => {
    const name = (): string =>
      item.type === "agent" ? agentLabel(item) : item.type === "terminal" ? terminalLabel(item) : t(item.labelKey);
    return {
      id: item.id,
      label: () => `${t("shortcut.newTab")}: ${name()}`,
      keybinding: item.type === "agent" ? undefined : item.keybinding,
      action: () => runItem(manager, item, undefined, pickAccount),
    };
  });
}
