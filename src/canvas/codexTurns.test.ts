import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneStatus } from "../terminal/paneStatus";
import { CodexTurnGate, FALLBACK_DELAY_MS, SEEN_TURNS_MAX } from "./codexTurns";

describe("CodexTurnGate", () => {
  let status: PaneStatus | undefined;
  let ended: string[];
  const make = () =>
    new CodexTurnGate({ statusOf: () => status, delayedEnd: (id) => ended.push(id) });

  beforeEach(() => {
    vi.useFakeTimers();
    status = "done";
    ended = [];
  });
  afterEach(() => vi.useRealTimers());

  it("one_event_per_turn", () => {
    const g = make();
    expect(g.exact("p", "s", "t1")).toBe(true);
    expect(g.exact("p", "s", "t1")).toBe(false);
    expect(g.exact("p", "s", "t2")).toBe(true);
  });
  it("empty_turn_id_never_swallows_later_turns", () => {
    const g = make();
    expect(g.exact("p", "s", "")).toBe(true);
    expect(g.exact("p", "s", "")).toBe(true);
  });
  it("fallback_is_immediate_before_any_exact", () => {
    const g = make();
    expect(g.fallback("p")).toBe(true);
    vi.advanceTimersByTime(FALLBACK_DELAY_MS * 2);
    expect(ended).toEqual([]);
  });
  it("exact_after_an_early_fallback_is_emitted", () => {
    const g = make();
    expect(g.fallback("p")).toBe(true);
    expect(g.exact("p", "s", "t1")).toBe(true);
  });
  it("after_exact_seen_a_fallback_with_no_exact_emits_after_the_delay", () => {
    const g = make();
    g.exact("p", "s", "t1");
    g.working("p");
    expect(g.fallback("p")).toBe(false);
    vi.advanceTimersByTime(FALLBACK_DELAY_MS - 1);
    expect(ended).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(ended).toEqual(["p"]);
  });
  it("exact_then_fallback_in_the_same_turn_emits_nothing_more", () => {
    const g = make();
    expect(g.exact("p", "s", "t1")).toBe(true);
    expect(g.fallback("p")).toBe(false);
    vi.advanceTimersByTime(FALLBACK_DELAY_MS * 2);
    expect(ended).toEqual([]);
  });
  it("a_turn_without_exact_after_a_working_transition_emits_after_the_delay", () => {
    const g = make();
    g.exact("p", "s", "t1");
    g.fallback("p");
    g.working("p");
    g.fallback("p");
    vi.advanceTimersByTime(FALLBACK_DELAY_MS);
    expect(ended).toEqual(["p"]);
  });
  it("fallback_then_exact_within_the_delay_emits_only_the_exact", () => {
    const g = make();
    g.exact("p", "s", "t1");
    g.working("p");
    g.fallback("p");
    vi.advanceTimersByTime(5_000);
    expect(g.exact("p", "s", "t2")).toBe(true);
    vi.advanceTimersByTime(FALLBACK_DELAY_MS * 2);
    expect(ended).toEqual([]);
  });
  it("status_not_done_when_the_timer_fires_emits_nothing", () => {
    const g = make();
    g.exact("p", "s", "t1");
    g.working("p");
    g.fallback("p");
    status = "running";
    vi.advanceTimersByTime(FALLBACK_DELAY_MS);
    expect(ended).toEqual([]);
  });
  it("reset_cancels_a_pending_fallback", () => {
    const g = make();
    g.exact("p", "s", "t1");
    g.working("p");
    g.fallback("p");
    g.reset("p");
    vi.advanceTimersByTime(FALLBACK_DELAY_MS * 2);
    expect(ended).toEqual([]);
    expect(g.fallback("p")).toBe(true);
  });
  it("reset_then_fallback_behaves_like_a_fresh_pane", () => {
    const g = make();
    g.exact("p", "s", "t1");
    g.reset("p");
    expect(g.fallback("p")).toBe(true);
  });
  it("a_new_session_starts_a_new_turn_space", () => {
    const g = make();
    g.exact("p", "s1", "t1");
    expect(g.exact("p", "s2", "t1")).toBe(true);
  });
  it("panes_are_independent", () => {
    const g = make();
    g.exact("a", "s", "t1");
    expect(g.exact("b", "s", "t1")).toBe(true);
    expect(g.fallback("c")).toBe(true);
  });
  it("seen_turns_are_capped_to_the_newest", () => {
    const g = make();
    for (let i = 0; i < SEEN_TURNS_MAX + 1; i++) g.exact("p", "s", `t${i}`);
    expect(g.exact("p", "s", "t0")).toBe(true); // evicted
    expect(g.exact("p", "s", `t${SEEN_TURNS_MAX}`)).toBe(false); // newest kept
  });
});
