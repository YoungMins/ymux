import { describe, expect, it } from "vitest";
import type { AgentSnapshot } from "../types";
import { screenInterrupted, screenRunning, settleInterrupted } from "./interrupted";

const box = ["──────────────", "❯ ", "──────────────", "  ⏵⏵ auto mode on (shift+tab to cycle)"];
const mark = "  ⎿  Interrupted · What should Claude do instead?";

describe("screenInterrupted", () => {
  it("reads the mark right above the input box", () => {
    expect(screenInterrupted(["● Bash(ping)", mark, "", ...box])).toBe(true);
    expect(screenInterrupted(["  ⎿  Interrupted · What should", "     Claude do instead?", "", ...box])).toBe(true);
  });
  it("is over once anything follows the mark", () => {
    expect(screenInterrupted([mark, "", "❯ go on", "", "✻ Working… (esc to interrupt)", "", ...box])).toBe(false);
    expect(screenInterrupted([mark, "", "● Done", "", ...box])).toBe(false);
    expect(screenInterrupted([mark, "", "     ✻ Working…", ...box])).toBe(false);
    expect(screenInterrupted([mark])).toBe(false);
    expect(screenInterrupted(["Interrupted", ...box])).toBe(false);
  });
});

describe("screenRunning", () => {
  it("is a spinner or its hint, not the mark being gone or a finished turn", () => {
    expect(screenRunning(["✻ Working… (3s)", ...box])).toBe(true);
    expect(screenRunning(["• Thinking (2s • esc to interrupt)", ...box])).toBe(true);
    expect(screenRunning([mark, "❯ /model", "  ⎿  Set model to Opus", ...box])).toBe(false);
    expect(screenRunning(["✻ Churned for 17s", ...box])).toBe(false);
  });
});

describe("settleInterrupted", () => {
  const snap = (kind: string, source: string, status: string): AgentSnapshot =>
    ({ p: { lead: { kind, source, status, tool: "Bash" }, subagents: [] } }) as unknown as AgentSnapshot;
  it("rests only a working hook-fed Claude, without touching the original", () => {
    const raw = snap("claude", "hook", "working");
    expect(settleInterrupted(raw, new Set(["p"])).p.lead).toMatchObject({ status: "idle", tool: null });
    expect(raw.p.lead?.status).toBe("working");
    for (const other of [snap("claude", "hook", "waiting"), snap("codex", "process", "working")]) {
      expect(settleInterrupted(other, new Set(["p"]))).toBe(other);
    }
    expect(settleInterrupted(raw, new Set())).toBe(raw);
  });
});
