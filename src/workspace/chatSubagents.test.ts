import { describe, expect, it } from "vitest";
import type { ChatSubagent } from "../chat/host";
import { mergeSubagents } from "./chatSubagents";

const sub = (id: string, status: ChatSubagent["status"], started = 0, ended = 0): ChatSubagent => ({
  id,
  name: id,
  task: "t",
  model: "",
  status,
  started_ms: started,
  ended_ms: ended,
});
const brief = (list: ChatSubagent[]) => list.map((s) => [s.id, s.status, s.ended_ms]);

describe("mergeSubagents", () => {
  it("lets the hook snapshot decide where it knows the agent, and adds what is not listed yet", () => {
    const listed = [sub("old", "done", 1, 5), sub("ran", "working", 2), sub("resumed", "done", 3, 9), sub("bg", "working", 4)];
    const live = [
      { id: "ran", agent_type: "Explore", status: "done" as const },
      { id: "resumed", agent_type: "executor", status: "working" as const },
      { id: "new", agent_type: "Plan", status: "working" as const },
    ];
    // Just after `resumed` ended: its file is not rewritten yet.
    expect(brief(mergeSubagents(listed, "claude", live, false, 10))).toEqual([
      ["resumed", "working", 0],
      // Cleared from the snapshot by a new prompt, still writing.
      ["bg", "working", 0],
      ["new", "working", 0],
      ["old", "done", 5],
      ["ran", "done", 0],
    ]);
  });

  it("does not believe the snapshot's working after Escape", () => {
    const live = [
      { id: "cut", agent_type: "Explore", status: "working" as const },
      { id: "gone", agent_type: "Plan", status: "working" as const },
    ];
    expect(brief(mergeSubagents([sub("cut", "done", 1, 5)], "claude", live, true))).toEqual([["cut", "done", 5]]);
  });

  it("lets a long finished transcript beat a stale working", () => {
    const live = [
      { id: "killed", agent_type: "Explore", status: "working" as const },
      { id: "resumed", agent_type: "Plan", status: "working" as const },
    ];
    const listed = [sub("killed", "done", 1, 10_000), sub("resumed", "done", 2, 990_000)];
    expect(brief(mergeSubagents(listed, "claude", live, false, 1_005_000))).toEqual([
      ["resumed", "working", 0],
      ["killed", "done", 10_000],
    ]);
  });

  it("takes another agent's list as it is, and the snapshot alone when reading failed", () => {
    const listed = [sub("a", "done", 1, 2), sub("b", "done", 1, 8), sub("c", "working", 7), sub("d", "working", 3)];
    expect(mergeSubagents(listed, "codex", []).map((s) => s.id)).toEqual(["d", "c", "b", "a"]);
    expect(mergeSubagents(null, "claude", [{ id: "x", agent_type: "Explore", status: "idle" }])).toEqual([
      { id: "x", name: "Explore", task: "", model: "", status: "done", started_ms: 0, ended_ms: 0 },
    ]);
  });
});
