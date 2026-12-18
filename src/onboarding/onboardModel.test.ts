import { describe, expect, it } from "vitest";
import type { DetectedAgent } from "../types";
import { newPanelItems } from "../workspace/newPanelModel";
import { emptyActions, emptyStateVisible, firstRunDue, firstRunSteps } from "./onboardModel";

const agent = (id: string): DetectedAgent => ({
  id,
  name: id,
  program: id,
  path: null,
  bypass_args: [],
  note: null,
  powershell_only: false,
});

describe("firstRunDue", () => {
  it("is offered to a new profile", () => {
    expect(firstRunDue({ dismissed: false, workspaceCount: 1, panelCount: 1 })).toBe(true);
    expect(firstRunDue({ dismissed: false, workspaceCount: 1, panelCount: 0 })).toBe(true);
  });

  it("is never offered once dismissed", () => {
    expect(firstRunDue({ dismissed: true, workspaceCount: 1, panelCount: 1 })).toBe(false);
  });

  it("is never offered to a profile with saved work, whatever the flag says", () => {
    expect(firstRunDue({ dismissed: false, workspaceCount: 2, panelCount: 1 })).toBe(false);
    expect(firstRunDue({ dismissed: false, workspaceCount: 1, panelCount: 3 })).toBe(false);
  });
});

describe("firstRunSteps", () => {
  it("ticks each step from its own state", () => {
    expect(firstRunSteps({ agentRunning: false, trackingOn: false, linkCount: 0 })).toEqual([
      { id: "agent", done: false },
      { id: "tracking", done: false },
      { id: "link", done: false },
    ]);
    expect(firstRunSteps({ agentRunning: true, trackingOn: false, linkCount: 2 }).map((s) => s.done)).toEqual([
      true,
      false,
      true,
    ]);
  });
});

describe("emptyStateVisible", () => {
  it("shows only for a workspace with no panels, never in the Manager workspace", () => {
    expect(emptyStateVisible({ panelCount: 0, isManager: false })).toBe(true);
    expect(emptyStateVisible({ panelCount: 1, isManager: false })).toBe(false);
    expect(emptyStateVisible({ panelCount: 0, isManager: true })).toBe(false);
  });
});

describe("emptyActions", () => {
  const all = (agents: DetectedAgent[]) => newPanelItems(agents, "powershell", ["cmd", "pwsh"], "pwsh");

  it("offers two agents, the default terminal and Files, in that order", () => {
    const got = emptyActions(all([agent("claude"), agent("codex"), agent("gemini")]));
    expect(got.map((i) => i.id)).toEqual(["new.agent.claude", "new.agent.codex", "new.terminal.pwsh", "new.files"]);
  });

  it("falls back to a plain terminal when no agent is installed", () => {
    const got = emptyActions(all([]));
    expect(got.map((i) => i.id)).toEqual(["new.terminal.pwsh", "new.files"]);
  });

  it("never offers more than four", () => {
    expect(emptyActions(all([agent("a"), agent("b"), agent("c")])).length).toBeLessThanOrEqual(4);
  });
});
