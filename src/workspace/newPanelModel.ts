// The one list behind "New panel": the top bar's "+", the canvas context menu
// and the command palette all render `newPanelItems`, so they offer the same
// things in the same order (agents, terminals, then the other panel kinds).
// Pure: no DOM, no IPC.

import type { DetectedAgent } from "../types";
import type { ShellFamily } from "../terminal/shellQuote";
import { launchableAgents } from "./agentLaunch";

export type PanelKind = "files" | "editor" | "git" | "browser" | "memo";

/// The non-terminal panel kinds, in menu order.
export const PANEL_KINDS: readonly { kind: PanelKind; labelKey: string; keybinding?: string }[] = [
  { kind: "files", labelKey: "files.title" },
  { kind: "editor", labelKey: "launcher.editor" },
  { kind: "git", labelKey: "git.title" },
  { kind: "browser", labelKey: "launcher.browser" },
  { kind: "memo", labelKey: "memo.title", keybinding: "Ctrl+Alt+N" },
];

export type NewPanelItem =
  | { type: "agent"; id: string; agent: DetectedAgent; command: string }
  | { type: "terminal"; id: string; shell: string; isDefault: boolean; keybinding?: string }
  | { type: "panel"; id: string; kind: PanelKind; labelKey: string; keybinding?: string };

/// Agents (those launchable from `family`), one terminal per shell with the
/// default first, then every panel kind.
export function newPanelItems(
  agents: readonly DetectedAgent[],
  family: ShellFamily,
  shells: readonly string[],
  defaultShell: string,
): NewPanelItem[] {
  const items: NewPanelItem[] = launchableAgents(agents, family).map(({ agent, command }) => ({
    type: "agent",
    id: `new.agent.${agent.id}`,
    agent,
    command,
  }));
  const ordered = [defaultShell, ...shells.filter((n) => n !== defaultShell)].filter(
    (n, i, all) => n !== "" && all.indexOf(n) === i,
  );
  ordered.forEach((shell, i) =>
    items.push({
      type: "terminal",
      id: `new.terminal.${shell}`,
      shell,
      isDefault: shell === defaultShell,
      keybinding: i === 0 ? "Ctrl+Shift+T" : undefined,
    }),
  );
  for (const p of PANEL_KINDS) items.push({ type: "panel", id: `new.${p.kind}`, ...p });
  return items;
}
