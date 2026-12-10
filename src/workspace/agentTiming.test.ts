import { describe, expect, it } from "vitest";
import { AgentClocks, LONG_TOOL_MS, SILENT_MS, agentBadges, elapsedText, stuckReason, turnTransitions } from "./agentTiming";
import type { AgentSnapshot, AgentStatus } from "../types";

describe("elapsedText", () => {
  it("is compact at every scale", () => {
    expect(elapsedText(0)).toBe("0s");
    expect(elapsedText(45_000)).toBe("45s");
    expect(elapsedText(59_999)).toBe("59s");
    expect(elapsedText(60_000)).toBe("1m");
    expect(elapsedText(12 * 60_000 + 30_000)).toBe("12m");
    expect(elapsedText(59 * 60_000)).toBe("59m");
    expect(elapsedText(63 * 60_000)).toBe("1h03m");
    expect(elapsedText(120 * 60_000)).toBe("2h00m");
  });
  it("clamps a clock that ran backwards", () => {
    expect(elapsedText(-5000)).toBe("0s");
  });
});

describe("agentBadges", () => {
  const now = 10_000_000;
  it("reports unknown start as no elapsed", () => {
    const b = agentBadges("idle", null, { since: null, outputAt: null, toolSince: null }, now);
    expect(b).toEqual({ elapsed: null, tool: null, stuck: null });
  });
  it("uses the stuck thresholds", () => {
    const quiet = { since: now - 1000, outputAt: now - SILENT_MS, toolSince: null };
    expect(agentBadges("working", null, quiet, now).stuck).toBe("silent");
    const longTool = { since: now - 1000, outputAt: now - 1000, toolSince: now - LONG_TOOL_MS };
    expect(agentBadges("working", "Bash", longTool, now).stuck).toBe("tool");
  });
  it("is never stuck unless working", () => {
    const quiet = { since: now - 1000, outputAt: now - SILENT_MS * 2, toolSince: now - LONG_TOOL_MS * 2 };
    expect(agentBadges("waiting", "Bash", quiet, now).stuck).toBeNull();
    expect(agentBadges("done", "Bash", quiet, now).stuck).toBeNull();
  });
});

describe("stuck agents", () => {
  const now = 10_000_000;
  it("notices silence and a long tool call while working", () => {
    expect(stuckReason({ working: true, tool: null, outputAt: now - SILENT_MS, toolSince: null, now })).toBe("silent");
    expect(stuckReason({ working: true, tool: "Bash", outputAt: now - 1000, toolSince: now - LONG_TOOL_MS, now })).toBe("tool");
    expect(stuckReason({ working: true, tool: "Bash", outputAt: now - 1000, toolSince: now - 1000, now })).toBeNull();
    expect(stuckReason({ working: false, tool: null, outputAt: 1, toolSince: null, now })).toBeNull();
    expect(stuckReason({ working: true, tool: null, outputAt: 0, toolSince: null, now })).toBeNull();
  });
});

describe("AgentClocks", () => {
  it("stamps status and tool changes, not repeats", () => {
    let t = 1000;
    const c = new AgentClocks(() => t);
    c.track("p", "working", null);
    expect(c.statusSince("p")).toBe(1000);
    t = 2000; c.track("p", "working", "Bash");
    expect(c.statusSince("p")).toBe(1000);
    expect(c.toolSince("p")).toBe(2000);
    t = 3000; c.track("p", "working", "Bash");
    expect(c.toolSince("p")).toBe(2000);
    t = 4000; c.track("p", "done", null);
    expect(c.statusSince("p")).toBe(4000);
    expect(c.toolSince("p")).toBe(4000);
  });
  it("forgets a pane whose agent is gone", () => {
    const c = new AgentClocks(() => 5);
    c.track("p", "working", "Read");
    c.track("p", null, null);
    expect(c.statusSince("p")).toBeNull();
    expect(c.toolSince("p")).toBeNull();
  });
});

describe("turnTransitions", () => {
  const snap = (m: Record<string, AgentStatus>): AgentSnapshot =>
    Object.fromEntries(
      Object.entries(m).map(([id, status]) => [id, { lead: { status }, subagents: [] }]),
    ) as unknown as AgentSnapshot;
  it("reports only panes whose lead status changed, including appear and vanish", () => {
    const prev = snap({ a: "working", b: "done", c: "working" });
    const next = snap({ a: "done", b: "done", d: "idle" });
    expect(turnTransitions(prev, next)).toEqual(expect.arrayContaining([
      { id: "a", before: "working", after: "done" },
      { id: "c", before: "working", after: undefined },
      { id: "d", before: undefined, after: "idle" },
    ]));
    expect(turnTransitions(prev, next)).toHaveLength(3);
  });
});
