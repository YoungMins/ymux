// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../ipc/bridge";
import type { TokenUsage } from "../tokenmonitor/model";
import { WorkspaceManager } from "./WorkspaceManager";

const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 };
const snapshot = (used: number): TokenUsage => ({
  collected_at: 0,
  rows: [],
  hourly: [],
  warnings: [],
  providers: [
    {
      id: "claude",
      account: "",
      also: [],
      auth_status: "credentials_present",
      five_hour: zero,
      seven_day: zero,
      all_time: zero,
      quotas: [{ window_minutes: 300, used_percent: used, resets_at: null, observed_at: Date.now() / 1000 }],
      files: 0,
      skipped: 0,
      warnings: [],
    },
  ],
});

/// No agents at all: the quota timer is off.
function rig() {
  const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
  Object.assign(mgr, {
    _agents: {},
    config: { accounts: [] },
    remoteHostMemo: null,
    remoteMenus: null,
    quotaProviders: [],
    quotaData: null,
    quotaReading: null,
    quotaReadAt: -Infinity,
    quotaAlerts: new Map(),
    quotaWarner: { check: () => [] },
    findPaneById: () => null,
    scheduleInboxChange: () => {},
    refreshAccountTitles: () => {},
  });
  return { mgr, usage: () => mgr.remoteHost().usage() };
}

describe("the phone's usage read", () => {
  beforeEach(() => vi.useFakeTimers({ now: 2_000_000_000_000 }));
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("reads once for two phones, serves it for under 60 s, then reads again", async () => {
    const read = vi.spyOn(api, "getTokenUsage").mockImplementation(async () => snapshot(10));
    const { usage } = rig();
    const [a, b] = await Promise.all([usage(), usage()]);
    expect(a).toEqual(b);
    expect(a.ready).toBe(true);
    await vi.advanceTimersByTimeAsync(59_000);
    expect((await usage()).at_ms).toBe(a.at_ms);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await usage()).at_ms).toBe(a.at_ms + 60_000);
    expect(read.mock.calls).toEqual([[], []]);
  });

  it("shares the poll's read in flight and leaves the poll's schedule alone", async () => {
    let done: (u: TokenUsage) => void = () => {};
    const read = vi.spyOn(api, "getTokenUsage").mockImplementation(() => new Promise((r) => (done = r)));
    const { mgr, usage } = rig();
    Object.assign(mgr, { liveAgentKinds: () => ["claude"] });
    const poll = (mgr as unknown as { pollQuota(): Promise<void> }).pollQuota();
    const asked = usage();
    done(snapshot(10));
    await Promise.all([poll, asked]);
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(61_000);
    const before = (mgr as unknown as { quotaReadAt: number }).quotaReadAt;
    const again = usage();
    done(snapshot(10));
    await again;
    expect((mgr as unknown as { quotaReadAt: number }).quotaReadAt).toBe(before);
  });

  it("answers after 3 s with not ready, or the last known data with its age", async () => {
    let done: (u: TokenUsage) => void = () => {};
    const read = vi.spyOn(api, "getTokenUsage").mockImplementation(() => new Promise((r) => (done = r)));
    const { usage } = rig();
    const first = usage();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await first).toEqual({ ready: false, at_ms: 0, accounts: [] });
    done(snapshot(10));
    await vi.advanceTimersByTimeAsync(0);
    const late = await usage();
    expect(late.accounts[0]?.clis[0]?.stale).toBe(false);

    // Late, not failed: stale only once the data itself is old.
    await vi.advanceTimersByTimeAsync(70_000);
    const slow = usage();
    await vi.advanceTimersByTimeAsync(3_000);
    const recent = await slow;
    expect(recent.at_ms).toBe(late.at_ms);
    expect(recent.accounts[0]?.clis[0]).toMatchObject({ stale: false, limits: [{ used: 10 }] });
    await vi.advanceTimersByTimeAsync(50_000);
    const slower = usage();
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await slower).accounts[0]?.clis[0]?.stale).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("marks everything stale when the read failed", async () => {
    const read = vi.spyOn(api, "getTokenUsage").mockImplementation(async () => snapshot(10));
    const { usage } = rig();
    await usage();
    await vi.advanceTimersByTimeAsync(60_000);
    read.mockRejectedValue(new Error("no"));
    expect((await usage()).accounts[0]?.clis[0]?.stale).toBe(true);
  });

  it("gives up sharing a read after 60 s and ignores it if it comes back late", async () => {
    const done: ((u: TokenUsage) => void)[] = [];
    const read = vi.spyOn(api, "getTokenUsage").mockImplementation(() => new Promise((r) => done.push(r)));
    const { mgr, usage } = rig();
    const warn = vi.fn(() => []);
    Object.assign(mgr, { liveAgentKinds: () => ["claude"], quotaWarner: { check: warn } });
    const poll = () => (mgr as unknown as { pollQuota(): Promise<void> }).pollQuota();
    void poll();
    await vi.advanceTimersByTimeAsync(59_000);
    void poll();
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    const next = poll();
    expect(read).toHaveBeenCalledTimes(2);
    done[1]?.(snapshot(20));
    await next;
    expect(warn).toHaveBeenCalledTimes(1);
    done[0]?.(snapshot(10));
    await vi.advanceTimersByTimeAsync(0);
    expect((await usage()).accounts[0]?.clis[0]?.limits[0]?.used).toBe(20);
  });

  it("does not take a failed read for a fresh one", async () => {
    const read = vi.spyOn(api, "getTokenUsage").mockRejectedValueOnce(new Error("no")).mockImplementation(async () => snapshot(10));
    const { usage } = rig();
    expect((await usage()).ready).toBe(false);
    expect((await usage()).ready).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
