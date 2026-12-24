import { describe, expect, it } from "vitest";
import { handoffNote, quotaAlert, quotaPollDue, quotaPollWanted, QuotaWarner, quotaLevel, rankSwitchTargets, switchCandidates, usedPercent } from "./quotaModel";
import type { ProviderUsage } from "../tokenmonitor/model";

const NOW = 1_000_000;
const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 };
const card = (
  id: string,
  account: string,
  windows: [number, number, number?][],
  also: string[] = [],
): ProviderUsage => ({
  id,
  account,
  also,
  auth_status: "credentials_present",
  five_hour: zero,
  seven_day: zero,
  all_time: zero,
  quotas: windows.map(([window_minutes, used_percent, resets_at]) => ({
    window_minutes,
    used_percent,
    resets_at: resets_at === undefined ? NOW + 3600 : resets_at,
    observed_at: NOW,
  })),
  files: 0,
  skipped: 0,
  warnings: [],
});

describe("quotaLevel", () => {
  it("is near from 90 and at limit from 100", () => {
    expect([null, 0, 89.9, 90, 99.9, 100, 140].map(quotaLevel)).toEqual(["ok", "ok", "ok", "near", "near", "limit", "limit"]);
    expect(quotaLevel(Number.NaN)).toBe("ok");
  });
});

describe("an agent without account folders", () => {
  it("is never offered a switch or warned about, and does not mark other agents' panes", () => {
    const ps = [card("agy", "", [[300, 100]]), card("agy", "a", [[300, 10]]), card("claude", "", [[300, 10]]), card("claude", "a", [[300, 10]])];
    expect(quotaAlert(ps, ["a", "none"], "", "agy", NOW)).toBeNull();
    expect(quotaAlert(ps, ["a"], "", "claude", NOW)).toBeNull();
    expect(new QuotaWarner().check(ps, [{ account: "", agent: "agy" }], NOW)).toEqual([]);
    expect(quotaPollWanted(["agy"])).toBe(false);
  });
});

describe("usedPercent", () => {
  it("takes the tightest live window of that CLI and account", () => {
    const ps = [card("claude", "a", [[300, 40], [10080, 95]]), card("codex", "a", [[300, 100]])];
    expect(usedPercent(ps, "a", "claude", NOW)).toBe(95);
    expect(usedPercent(ps, "a", "codex", NOW)).toBe(100);
    expect(usedPercent(ps, "b", "claude", NOW)).toBeNull();
  });
  it("ignores a window that has already reset", () => {
    const ps = [card("claude", "a", [[300, 100, NOW - 1], [10080, 20]])];
    expect(usedPercent(ps, "a", "claude", NOW)).toBe(20);
  });
  it("finds an account that shares the owner's folder", () => {
    const ps = [card("claude", "", [[300, 50]], ["none"])];
    expect(usedPercent(ps, "none", "claude", NOW)).toBe(50);
  });
});

describe("rankSwitchTargets", () => {
  const ps = [
    card("claude", "a", [[300, 95]]),
    card("claude", "b", [[300, 30]]),
    card("claude", "c", [[300, 70], [10080, 10]]),
    card("claude", "", [[300, 5]], ["none"]),
  ];
  it("lists best headroom first, unknown last, never the current or a folder-mate", () => {
    const r = rankSwitchTargets(ps, ["none", "a", "b", "c", "d"], "a", "claude", NOW);
    expect(r.map((o) => o.account)).toEqual(["none", "b", "c", "d"]);
    expect(r[0]).toMatchObject({ used: 5, headroom: 95, level: "ok" });
    expect(r[3]).toMatchObject({ used: null, headroom: null });
  });
  it("drops the account that shares the current one's quota", () => {
    expect(rankSwitchTargets(ps, ["none", "b"], "", "claude", NOW).map((o) => o.account)).toEqual(["b"]);
  });
});

describe("quotaAlert", () => {
  const cands = ["none", "a", "b"];
  it("is silent while the account has room", () => {
    expect(quotaAlert([card("claude", "a", [[300, 50]]), card("claude", "b", [[300, 10]])], cands, "a", "claude", NOW)).toBeNull();
  });
  it("warns near and at limit when another account has headroom", () => {
    const base = card("claude", "b", [[300, 10]]);
    expect(quotaAlert([card("claude", "a", [[300, 92]]), base], cands, "a", "claude", NOW)).toMatchObject({ level: "near", used: 92 });
    expect(quotaAlert([card("claude", "a", [[300, 100]]), base], cands, "a", "claude", NOW)?.level).toBe("limit");
  });
  it("is silent with no other account, or none with headroom", () => {
    expect(quotaAlert([card("claude", "a", [[300, 99]])], ["a"], "a", "claude", NOW)).toBeNull();
    expect(quotaAlert([card("claude", "a", [[300, 99]]), card("claude", "b", [[300, 95]])], cands, "a", "claude", NOW)).toBeNull();
    // An unknown quota is not headroom.
    expect(quotaAlert([card("claude", "a", [[300, 99]])], cands, "a", "claude", NOW)).toBeNull();
  });
  it("looks at the pane's own CLI only", () => {
    const ps = [card("claude", "a", [[300, 99]]), card("claude", "b", [[300, 5]]), card("codex", "a", [[300, 1]]), card("codex", "b", [[300, 99]])];
    expect(quotaAlert(ps, cands, "a", "codex", NOW)).toBeNull();
    expect(quotaAlert(ps, cands, "a", "claude", NOW)?.options[0].account).toBe("b");
  });
});

describe("switchCandidates / handoffNote", () => {
  it("offers the default login and every profile once", () => {
    expect(switchCandidates(["a", "", "none", "b"])).toEqual(["none", "a", "b"]);
  });
  it("builds a short note with what is known", () => {
    const full = handoffNote({ cwd: "D:\\Git\\x", branch: "feat/y" });
    expect(full).toContain("Working directory: D:\\Git\\x");
    expect(full).toContain("Branch: feat/y");
    expect(full).toContain("git status");
    expect(full).toContain("git diff");
    const bare = handoffNote({ cwd: null, branch: null });
    expect(bare).not.toContain("Working directory");
    expect(bare).not.toContain("Branch");
  });
});

describe("quotaPollWanted", () => {
  it("is true whenever a live lead uses accounts, profiles or not", () => {
    expect(quotaPollWanted([])).toBe(false);
    expect(quotaPollWanted(["opencode", "agy"])).toBe(false);
    expect(quotaPollWanted(["claude"])).toBe(true);
    expect(quotaPollWanted(["codex", "opencode"])).toBe(true);
  });
});

describe("quotaPollDue", () => {
  it("is every tick when visible and at most every 5 minutes when hidden", () => {
    expect(quotaPollDue(false, 0)).toBe(true);
    expect(quotaPollDue(true, 60_000)).toBe(false);
    expect(quotaPollDue(true, 240_000)).toBe(false);
    // Five 60 s ticks may add up to a hair under 300 s.
    expect(quotaPollDue(true, 299_990)).toBe(true);
    expect(quotaPollDue(true, Number.POSITIVE_INFINITY)).toBe(true);
  });
});

describe("QuotaWarner", () => {
  const run = [{ account: "", agent: "claude" }];
  const at = (used: number) => [card("claude", "", [[300, used]])];

  it("warns from 80, not at 79.9", () => {
    const w = new QuotaWarner();
    expect(w.check(at(79.9), run, NOW)).toEqual([]);
    expect(w.check(at(80), run, NOW)).toEqual([
      { agent: "claude", account: "", window: 300, used: 80, resetsAt: NOW + 3600 },
    ]);
  });

  it("warns once, and again only after a known value below 80", () => {
    const w = new QuotaWarner();
    expect(w.check(at(85), run, NOW)).toHaveLength(1);
    expect(w.check(at(95), run, NOW)).toEqual([]);
    expect(w.check(at(10), run, NOW)).toEqual([]);
    expect(w.check(at(81), run, NOW)).toHaveLength(1);
  });

  it("does not re-arm on a missing or already reset quota", () => {
    const w = new QuotaWarner();
    expect(w.check(at(85), run, NOW)).toHaveLength(1);
    expect(w.check([], run, NOW)).toEqual([]);
    expect(w.check([card("claude", "", [])], run, NOW)).toEqual([]);
    expect(w.check([card("claude", "", [[300, 10, NOW - 1]])], run, NOW)).toEqual([]);
    expect(w.check(at(85), run, NOW)).toEqual([]);
  });

  it("does not re-arm on a snapshot older than the warning", () => {
    const w = new QuotaWarner();
    expect(w.check(at(85), run, NOW)).toHaveLength(1);
    const old = at(70).map((c) => ({ ...c, quotas: c.quotas.map((q) => ({ ...q, observed_at: NOW - 600 })) }));
    expect(w.check(old, run, NOW)).toEqual([]);
    expect(w.check(at(86), run, NOW)).toEqual([]);
  });

  it("tracks the two windows independently and skips other windows", () => {
    const w = new QuotaWarner();
    const first = w.check([card("claude", "", [[300, 90], [10080, 20], [60, 99]])], run, NOW);
    expect(first.map((x) => x.window)).toEqual([300]);
    const second = w.check([card("claude", "", [[300, 91], [10080, 82]])], run, NOW);
    expect(second.map((x) => x.window)).toEqual([10080]);
  });

  it("gives one warning for accounts sharing a folder, and keeps agents apart", () => {
    const w = new QuotaWarner();
    const providers = [card("claude", "a", [[300, 90]], ["b"]), card("codex", "a", [[300, 90]])];
    const got = w.check(
      providers,
      [
        { account: "a", agent: "claude" },
        { account: "b", agent: "claude" },
        { account: "a", agent: "codex" },
      ],
      NOW,
    );
    expect(got.map((x) => [x.agent, x.account])).toEqual([["claude", "a"], ["codex", "a"]]);
  });

  it("ignores agents without accounts", () => {
    const w = new QuotaWarner();
    expect(w.check([card("agy", "", [[300, 99]])], [{ account: "", agent: "agy" }], NOW)).toEqual([]);
  });
});
