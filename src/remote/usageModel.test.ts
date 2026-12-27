import { describe, expect, it } from "vitest";
import type { ProviderUsage } from "../tokenmonitor/model";
import { buildUsage } from "./usageModel";

const AT = 2_000_000_000_000;
const SEC = AT / 1000;
const zero = { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 };
const quota = (over: Partial<ProviderUsage["quotas"][number]> = {}) => ({
  window_minutes: 300,
  used_percent: 25.5,
  resets_at: SEC + 60,
  observed_at: SEC - 10,
  ...over,
});
const card = (id: string, account: string, over: Partial<ProviderUsage> = {}): ProviderUsage => ({
  id,
  account,
  also: [],
  auth_status: "credentials_present",
  five_hour: zero,
  seven_day: zero,
  all_time: zero,
  quotas: [],
  files: 3,
  skipped: 0,
  warnings: [],
  ...over,
});
const profiles = [
  { id: "w", name: "Work", color: "#e5873b" },
  { id: "p", name: "Play", color: "" },
];

describe("buildUsage", () => {
  it("groups by account and sends names, limits and nothing else", () => {
    const out = buildUsage(
      [
        card("claude", "", { also: ["w", "none", ""], quotas: [quota()] }),
        card("agy", "none", { quotas: [quota({ group: "Gemini", resets_at: null })] }),
        card("codex", "w"),
      ],
      profiles,
      AT,
    );
    expect(out).toEqual({
      ready: true,
      at_ms: AT,
      accounts: [
        {
          kind: "default",
          name: "",
          color: "",
          also: ["Work"],
          clis: [{ id: "claude", stale: false, limits: [{ group: "", minutes: 300, used: 25.5, resets_ms: AT + 60_000 }] }],
        },
        {
          kind: "home",
          name: "",
          color: "",
          also: [],
          clis: [{ id: "agy", stale: false, limits: [{ group: "Gemini", minutes: 300, used: 25.5, resets_ms: 0 }] }],
        },
        { kind: "account", name: "Work", color: "#e5873b", also: [], clis: [{ id: "codex", stale: false, limits: [] }] },
      ],
    });
  });

  it("marks stale by warning or age at the read time, or all of them when asked", () => {
    const stale = (p: ProviderUsage, all = false, now = AT) => buildUsage([p], profiles, AT, all, now).accounts[0]?.clis[0]?.stale;
    const some = { quotas: [quota()] };
    expect(stale(card("claude", "", { ...some, warnings: ["quota_stale"] }))).toBe(true);
    expect(stale(card("claude", "", { ...some, warnings: ["partial"] }))).toBe(false);
    expect(stale(card("claude", "", { quotas: [quota({ observed_at: SEC - 121 })] }))).toBe(true);
    expect(stale(card("agy", "", { quotas: [quota({ observed_at: SEC - 121 })] }))).toBe(false);
    expect(stale(card("agy", "", { quotas: [quota({ observed_at: SEC - 661 })] }))).toBe(true);
    expect(stale(card("claude", "", some), true)).toBe(true);
    // Nothing was ever read: not stale, whatever else says so.
    expect(stale(card("claude", "", { warnings: ["quota_unavailable"] }))).toBe(false);
    expect(stale(card("claude", ""), true)).toBe(false);
    // The age can be measured later than the read.
    expect(stale(card("claude", "", some), false, AT + 100_000)).toBe(false);
    expect(stale(card("claude", "", some), false, AT + 111_000)).toBe(true);
  });

  it("does not send a signed-out CLI, nor an account left with none", () => {
    const used = { all_time: { ...zero, total: 5 }, auth_status: "not_detected" as const };
    const out = buildUsage([card("claude", "", used), card("codex", ""), card("claude", "w", used)], profiles, AT);
    expect(out.accounts.map((a) => [a.kind, a.clis.map((c) => c.id)])).toEqual([["default", ["codex"]]]);
  });

  it("drops what is not finite, signed out, unknown or without a profile", () => {
    const out = buildUsage(
      [
        card("claude", "", {
          quotas: [quota({ used_percent: NaN }), quota({ window_minutes: Infinity }), quota({ resets_at: NaN })],
        }),
        card("codex", "", { auth_status: "not_detected" }),
        card("gemini", ""),
        card("claude", "deleted-profile-id"),
      ],
      profiles,
      AT,
    );
    expect(out.accounts).toEqual([{ kind: "default", name: "", color: "", also: [], clis: [{ id: "claude", stale: false, limits: [] }] }]);
  });
});
