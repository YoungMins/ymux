// The `usage` op: each account's usage limits for a phone, built from the
// cards the Usage view shows. Only names, colours, percentages and reset
// times: no token counts, account ids, auth status or warning text.

import { ACCOUNT_NONE } from "../accounts/accountModel";
import { groupProvidersByAccount, staleAfterSeconds, visibleProviders, type ProviderUsage } from "../tokenmonitor/model";
import type { RemoteUsage, RemoteUsageCli } from "../types";

const CLIS: readonly string[] = ["claude", "codex", "agy"];

export const USAGE_NOT_READY: RemoteUsage = { ready: false, at_ms: 0, accounts: [] };

function cliOf(p: ProviderUsage, nowMs: number, allStale: boolean): RemoteUsageCli {
  const quotas = p.quotas.filter((q) =>
    [q.window_minutes, q.used_percent, q.resets_at ?? 0, q.observed_at].every(Number.isFinite),
  );
  const oldest = nowMs / 1000 - staleAfterSeconds(p.id);
  return {
    id: p.id as RemoteUsageCli["id"],
    // Nothing read is nothing to be out of date.
    stale:
      quotas.length > 0 &&
      (allStale || p.warnings.some((w) => w.startsWith("quota_")) || quotas.some((q) => q.observed_at < oldest)),
    limits: quotas.map((q) => ({
      group: q.group ?? "",
      minutes: q.window_minutes,
      used: q.used_percent,
      resets_ms: (q.resets_at ?? 0) * 1000,
    })),
  };
}

/// `atMs`: when `providers` were read. `allStale`: the newer read failed.
/// `nowMs`: what ages are measured against (later than `atMs` when the newer
/// read is only late). A signed-out CLI is not sent, so empty `limits` always
/// means signed in with no known limit.
export function buildUsage(
  providers: readonly ProviderUsage[],
  profiles: readonly { id: string; name: string; color?: string }[],
  atMs: number,
  allStale = false,
  nowMs = atMs,
): RemoteUsage {
  const profile = (id: string) => profiles.find((a) => a.id === id);
  const shown = visibleProviders(providers).filter((p) => CLIS.includes(p.id) && p.auth_status !== "not_detected");
  const groups = groupProvidersByAccount(shown);
  return {
    ready: true,
    at_ms: atMs,
    accounts: groups.flatMap((g) => {
      const kind = g.account === "" ? "default" : g.account === ACCOUNT_NONE ? "home" : "account";
      const own = kind === "account" ? profile(g.account) : undefined;
      // A removed profile has no name to show, and its id stays here.
      if (kind === "account" && !own) return [];
      return [
        {
          kind,
          name: own?.name ?? "",
          color: own?.color ?? "",
          also: g.also.flatMap((id) => profile(id)?.name ?? []),
          clis: g.providers.map((p) => cliOf(p, nowMs, allStale)),
        },
      ];
    }),
  };
}
