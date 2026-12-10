import { describe, expect, it } from "vitest";
import type { AgentSource, AgentStatus, PaneAgents } from "../types";
import { agyTurnEnded, claudeTurnEnds, codexTurnEnded } from "./turnEnd";

function lead(kind: string, status: AgentStatus, source: AgentSource): PaneAgents {
  return { lead: { kind, status, source, tool: null }, subagents: [] };
}

describe("turn end", () => {
  it("claude_working_to_done_or_idle", () => {
    const prev = { a: lead("claude", "working", "hook"), b: lead("claude", "working", "hook"), c: lead("claude", "done", "hook") };
    const next = { a: lead("claude", "done", "hook"), b: lead("claude", "idle", "hook"), c: lead("claude", "idle", "hook") };
    expect(claudeTurnEnds(prev, next).map((x) => x.paneId).sort()).toEqual(["a", "b"]);
  });
  it("claude_ignores_waiting_process_leads_and_vanished_panes", () => {
    expect(claudeTurnEnds({ a: lead("claude", "working", "hook") }, { a: lead("claude", "waiting", "hook") })).toEqual([]);
    expect(claudeTurnEnds({ a: lead("codex", "working", "process") }, { a: lead("codex", "done", "process") })).toEqual([]);
    expect(claudeTurnEnds({ a: lead("claude", "working", "hook") }, {})).toEqual([]);
  });
  it("codex_turn_end_from_pane_status", () => {
    const cx = { kind: "codex", status: "idle", source: "process", tool: null } as const;
    expect(codexTurnEnded("running", "done", cx, false)).toBe(true);
    expect(codexTurnEnded("running", "attention", cx, false)).toBe(true);
    expect(codexTurnEnded("running", "done", cx, true)).toBe(false);
    expect(codexTurnEnded("done", "attention", cx, false)).toBe(false);
    expect(codexTurnEnded("running", "done", { ...cx, kind: "gemini" }, false)).toBe(false);
    expect(codexTurnEnded("running", "done", null, false)).toBe(false);
    expect(codexTurnEnded("running", "done", { ...cx, kind: "agy" }, false)).toBe(false);
  });
  it("agy_turn_end_from_pane_status", () => {
    const ag = { kind: "agy", status: "idle", source: "process", tool: null } as const;
    expect(agyTurnEnded("running", "done", ag, false)).toBe(true);
    expect(agyTurnEnded("running", "attention", ag, false)).toBe(true);
    expect(agyTurnEnded("running", "done", ag, true)).toBe(false);
    expect(agyTurnEnded("done", "attention", ag, false)).toBe(false);
    expect(agyTurnEnded("running", "done", { ...ag, kind: "gemini" }, false)).toBe(false);
    expect(agyTurnEnded("running", "done", { ...ag, source: "hook" }, false)).toBe(false);
    expect(agyTurnEnded("running", "done", null, false)).toBe(false);
  });
});
