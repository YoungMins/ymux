// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { announce, clipForSpeech, DEDUPE_MS, FLUSH_MS, MAX_PER_FLUSH, resetAnnouncer } from "./announcer";
import { statusAnnouncements } from "./statusAnnouncements";
import type { AgentSnapshot } from "../types";

const region = (): string => document.querySelector('[aria-live="polite"]')?.textContent ?? "";

describe("announcer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
    resetAnnouncer();
  });
  afterEach(() => {
    resetAnnouncer();
    vi.useRealTimers();
  });

  it("speaks through one polite status region after the flush delay", () => {
    announce("one", 0);
    expect(region()).toBe("");
    vi.advanceTimersByTime(FLUSH_MS);
    expect(region()).toBe("one");
    expect(document.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
    expect(document.querySelector('[aria-live="polite"]')?.getAttribute("role")).toBe("status");
  });

  it("drops a repeat inside the dedupe window but not after it", () => {
    announce("x", 0);
    announce("x", DEDUPE_MS - 1);
    vi.advanceTimersByTime(FLUSH_MS);
    expect(region()).toBe("x");
    announce("x", DEDUPE_MS + 1);
    vi.advanceTimersByTime(FLUSH_MS);
    expect(region()).toBe("x");
  });

  it("caps a burst at the newest few messages", () => {
    for (let i = 0; i < 6; i++) announce(`m${i}`, 0);
    vi.advanceTimersByTime(FLUSH_MS);
    expect(region().split(". ")).toHaveLength(MAX_PER_FLUSH);
    expect(region().endsWith("m5")).toBe(true);
  });

  it("clips long replies", () => {
    expect(clipForSpeech("a\n\nb")).toBe("a b");
    expect(clipForSpeech("x".repeat(500)).length).toBe(160);
  });
});

describe("statusAnnouncements", () => {
  const snap = (status?: "working" | "waiting" | "done" | "idle"): AgentSnapshot =>
    status ? ({ p1: { lead: { kind: "claude", status, source: "hook", tool: null } } } as unknown as AgentSnapshot) : {};

  it("announces waiting and working-to-done only", () => {
    expect(statusAnnouncements(snap("working"), snap("waiting"))).toEqual([{ paneId: "p1", kind: "waiting" }]);
    expect(statusAnnouncements(snap("working"), snap("done"))).toEqual([{ paneId: "p1", kind: "done" }]);
    expect(statusAnnouncements(snap("idle"), snap("working"))).toEqual([]);
    expect(statusAnnouncements(snap("done"), snap("idle"))).toEqual([]);
    expect(statusAnnouncements(snap(), snap("waiting"))).toEqual([]);
  });
});
