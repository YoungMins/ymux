// What the first-run card and the empty-canvas actions decide, as pure
// functions (no DOM, no IPC): who is offered the card, which steps are done,
// which of the shared New panel items the empty canvas shows.

import type { NewPanelItem } from "../workspace/newPanelModel";

/// A profile still at its starting point: nothing but (at most) the seeded
/// first panel, in one workspace (the Manager workspace not counted). The
/// backend already says "dismissed" for every profile that had a config
/// file, so this is only the second lock on the door: an existing user whose
/// flag was somehow reset, with real work saved, never sees the card.
export interface FirstRunFacts {
  dismissed: boolean;
  /// Workspaces other than the Manager's.
  workspaceCount: number;
  /// Panels across those workspaces.
  panelCount: number;
}

export function firstRunDue(f: FirstRunFacts): boolean {
  return !f.dismissed && f.workspaceCount <= 1 && f.panelCount <= 1;
}

export type FirstRunStepId = "agent" | "tracking" | "link";

export interface FirstRunStep {
  id: FirstRunStepId;
  done: boolean;
}

/// Real state only: an agent process is running in some panel, the tracking
/// setting is on, and some workspace has a link.
export function firstRunSteps(s: { agentRunning: boolean; trackingOn: boolean; linkCount: number }): FirstRunStep[] {
  return [
    { id: "agent", done: s.agentRunning },
    { id: "tracking", done: s.trackingOn },
    { id: "link", done: s.linkCount > 0 },
  ];
}

/// The empty-canvas overlay shows for a workspace with no panels, except the
/// Manager's (it is driven from the chat view).
export function emptyStateVisible(s: { panelCount: number; isManager: boolean }): boolean {
  return s.panelCount === 0 && !s.isManager;
}

/// How many of the shared list's items the empty canvas offers directly
/// ("More…" opens the rest).
export const EMPTY_ACTIONS_MAX = 4;

/// The most useful few: up to two detected agents, the default terminal, then
/// the Files panel, in that order and at most `EMPTY_ACTIONS_MAX`.
export function emptyActions(items: readonly NewPanelItem[]): NewPanelItem[] {
  const agents = items.filter((i) => i.type === "agent").slice(0, 2);
  const terminal = items.find((i) => i.type === "terminal" && i.isDefault) ?? items.find((i) => i.type === "terminal");
  const files = items.find((i) => i.type === "panel" && i.kind === "files");
  return [...agents, ...(terminal ? [terminal] : []), ...(files ? [files] : [])].slice(0, EMPTY_ACTIONS_MAX);
}
