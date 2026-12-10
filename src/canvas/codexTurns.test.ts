import { describe, expect, it } from "vitest";
import { CodexTurnGate, SEEN_TURNS_MAX } from "./codexTurns";

describe("CodexTurnGate", () => {
  it("one_event_per_turn", () => {
    const g = new CodexTurnGate();
    expect(g.exact("p", "s", "t1", 0)).toBe(true);
    expect(g.exact("p", "s", "t1", 1)).toBe(false);
    expect(g.exact("p", "s", "t2", 2)).toBe(true);
  });
  it("empty_turn_id_never_swallows_later_turns", () => {
    const g = new CodexTurnGate();
    expect(g.exact("p", "s", "", 0)).toBe(true);
    expect(g.exact("p", "s", "", 50_000)).toBe(true);
  });
  it("exact_seen_suppresses_the_fallback_until_reset", () => {
    const g = new CodexTurnGate();
    expect(g.fallback("p", 0)).toBe(true);
    g.exact("p", "s", "t1", 60_000);
    expect(g.fallback("p", 61_000)).toBe(false);
    g.reset("p");
    expect(g.fallback("p", 62_000)).toBe(true);
  });
  it("exact_within_10s_after_a_fallback_is_dropped_but_marks_exact_seen", () => {
    const g = new CodexTurnGate();
    expect(g.fallback("p", 1_000)).toBe(true);
    expect(g.exact("p", "s", "t1", 11_000)).toBe(false);
    expect(g.fallback("p", 20_000)).toBe(false);
    expect(g.exact("p", "s", "t2", 30_000)).toBe(true);
  });
  it("exact_after_the_shadow_passes", () => {
    const g = new CodexTurnGate();
    g.fallback("p", 0);
    expect(g.exact("p", "s", "t1", 10_001)).toBe(true);
  });
  it("a_new_session_starts_a_new_turn_space", () => {
    const g = new CodexTurnGate();
    g.exact("p", "s1", "t1", 0);
    expect(g.exact("p", "s2", "t1", 1)).toBe(true);
  });
  it("panes_are_independent", () => {
    const g = new CodexTurnGate();
    g.exact("a", "s", "t1", 0);
    expect(g.exact("b", "s", "t1", 0)).toBe(true);
    expect(g.fallback("b", 0)).toBe(false);
    expect(g.fallback("c", 0)).toBe(true);
  });
  it("seen_turns_are_capped_to_the_newest", () => {
    const g = new CodexTurnGate();
    for (let i = 0; i < SEEN_TURNS_MAX + 1; i++) g.exact("p", "s", `t${i}`, 0);
    expect(g.exact("p", "s", "t0", 0)).toBe(true); // evicted
    expect(g.exact("p", "s", `t${SEEN_TURNS_MAX}`, 0)).toBe(false); // newest kept
  });
});
