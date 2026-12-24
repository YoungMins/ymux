export interface TokenTotals {
  readonly input: number;
  readonly output: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly total: number;
}
export type UsageWindow = "five_hour" | "seven_day" | "all_time";
export function remainingQuota(quota: ProviderUsage["quotas"][number] | undefined, now: number): number | null {
  if (!quota || !Number.isFinite(quota.used_percent) || (quota.resets_at !== null && quota.resets_at <= now)) return null;
  return 100 - Math.min(100, Math.max(0, quota.used_percent));
}
export interface UsageRow {
  /** "" = default account, "none" = home folders, otherwise an account profile id. */
  readonly account: string;
  readonly provider: string;
  readonly model: string;
  readonly project: string;
  readonly five_hour: TokenTotals;
  readonly seven_day: TokenTotals;
  readonly all_time: TokenTotals;
}
export interface ProviderUsage {
  readonly id: string;
  /** Owning account: "" = default, "none" = home folders, otherwise a profile id. */
  readonly account: string;
  /** Other accounts that use the same folder (scanned once, under `account`). */
  readonly also: readonly string[];
  readonly auth_status: "credentials_present" | "not_detected" | "unknown";
  readonly five_hour: TokenTotals;
  readonly seven_day: TokenTotals;
  readonly all_time: TokenTotals;
  /** `group` names the model family a window counts for (Antigravity only). */
  readonly quotas: readonly { readonly window_minutes: number; readonly used_percent: number; readonly resets_at: number | null; readonly observed_at: number; readonly group?: string }[];
  readonly files: number;
  readonly skipped: number;
  /** Per-card notices: partial, file_limit, quota_unavailable, quota_stale. */
  readonly warnings: readonly string[];
}
export interface TokenUsage {
  readonly collected_at: number;
  readonly providers: readonly ProviderUsage[];
  readonly rows: readonly UsageRow[];
  readonly hourly: readonly HourBucket[];
  /** Global notices only (collector_unavailable). */
  readonly warnings: readonly string[];
  /** True while some transcript bytes are not indexed yet: the figures cover what is. */
  readonly indexing?: boolean;
  readonly indexed_bytes?: number;
  readonly total_bytes?: number;
  readonly unreadable_files?: number;
  readonly skipped_entries?: number;
  readonly file_limit_hit?: boolean;
  readonly listing_incomplete?: boolean;
  readonly retired_unavailable?: boolean;
  readonly retired_unavailable_reason?: string;
}

export interface UsageNotices {
  /** Saved history unusable: totals cover current files only. */
  readonly historyUnreadable: boolean;
  /** Backend's reason, for the tooltip ("" when none). */
  readonly historyReason: string;
  /** Some session logs were not read: totals may be incomplete. */
  readonly logsIncomplete: boolean;
}

/** Which unobtrusive warning lines the usage view shows for a snapshot. */
export function usageNotices(usage: TokenUsage | null): UsageNotices {
  return {
    historyUnreadable: usage?.retired_unavailable === true,
    historyReason: usage?.retired_unavailable_reason ?? "",
    logsIncomplete: (usage?.unreadable_files ?? 0) > 0 || usage?.file_limit_hit === true || usage?.listing_incomplete === true,
  };
}

/** Whole-number share (0-99) of transcript bytes indexed while `usage.indexing`, else null. */
export function indexingPercent(usage: Pick<TokenUsage, "indexing" | "indexed_bytes" | "total_bytes"> | null): number | null {
  if (!usage?.indexing) return null;
  const total = usage.total_bytes ?? 0;
  if (!(total > 0)) return 0;
  const done = Math.min(total, Math.max(0, usage.indexed_bytes ?? 0));
  return Math.min(99, Math.floor((done / total) * 100));
}

/** Poll interval (ms) of the usage view: fast while history is being indexed. */
export function pollIntervalMs(indexing: boolean): number { return indexing ? 2_000 : 10_000; }
const PROVIDER_LABELS: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };
export function providerLabel(id: string): string { return PROVIDER_LABELS[id] ?? id; }
/** The cards worth showing: only CLIs that are signed in, per account. Rows, heatmap and totals are not filtered. */
export function visibleProviders(providers: readonly ProviderUsage[]): ProviderUsage[] {
  return providers.filter((p) => {
    const used = p.all_time.total > 0;
    if (p.auth_status === "not_detected") return p.account === "" && used;
    if (p.auth_status === "unknown" && p.id === "agy") return used || p.quotas.length > 0;
    return true;
  });
}
/** Age (s) past which a quota snapshot is stale; Antigravity's is only re-read every 5 minutes. */
export function staleAfterSeconds(id: string): number { return id === "agy" ? 660 : 120; }
/**
 * The window with the least left across the groups. Each group counts with its
 * window of `minutes`; a group without one (it does not apply while another
 * limit is used up) counts with whichever window does apply.
 */
export function tightestQuota(quotas: ProviderUsage["quotas"], minutes: number, now: number): ProviderUsage["quotas"][number] | undefined {
  const live = quotas.filter((q) => remainingQuota(q, now) !== null);
  const has = new Set(live.filter((q) => q.window_minutes === minutes).map((q) => q.group));
  return live.filter((q) => q.window_minutes === minutes || !has.has(q.group)).sort((a, b) => b.used_percent - a.used_percent)[0];
}
export interface AccountGroup {
  readonly account: string;
  /** Every other account that shares a folder with one of this group's cards. */
  readonly also: readonly string[];
  readonly providers: readonly ProviderUsage[];
}
/** Cards grouped by owning account, in order of first appearance (default first). */
export function groupProvidersByAccount(providers: readonly ProviderUsage[]): AccountGroup[] {
  const groups = new Map<string, { also: string[]; providers: ProviderUsage[] }>();
  for (const provider of providers) {
    const group = groups.get(provider.account) ?? { also: [], providers: [] };
    group.providers.push(provider);
    // Every account shares agy's one folder; that says nothing about the others' Claude or Codex folders.
    if (provider.id !== "agy") for (const other of provider.also) if (other !== provider.account && !group.also.includes(other)) group.also.push(other);
    groups.set(provider.account, group);
  }
  return [...groups].map(([account, group]) => ({ account, ...group }));
}
const ZERO: TokenTotals = { input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0 };
function addTotals(a: TokenTotals, b: TokenTotals): TokenTotals {
  return { input: a.input + b.input, output: a.output + b.output, cache_read: a.cache_read + b.cache_read, cache_write: a.cache_write + b.cache_write, total: a.total + b.total };
}
/** Sum of every row's tokens: the total line under the period's table. */
export function sumTotals(items: readonly { readonly tokens: TokenTotals }[]): TokenTotals {
  return items.reduce((acc, item) => addTotals(acc, item.tokens), ZERO);
}
/** What the usage table groups its rows by. */
export type UsageGroup = "provider" | "model" | "project" | "account";
export function aggregateUsage(rows: readonly UsageRow[], group: UsageGroup, window: UsageWindow): readonly { readonly label: string; readonly tokens: TokenTotals }[] {
  const result = new Map<string, TokenTotals>();
  for (const row of rows) {
    const label = group === "model" ? `${row.provider} / ${row.model}` : row[group];
    result.set(label, addTotals(result.get(label) ?? ZERO, row[window]));
  }
  return [...result].map(([label, tokens]) => ({ label, tokens })).sort((a, b) => b.tokens.total - a.tokens.total);
}
export interface HourBucket {
  readonly hour: number;
  readonly account: string;
  readonly provider: string;
  readonly total: number;
}
export interface HeatmapCell {
  readonly date: string;
  readonly total: number;
  readonly level: 0 | 1 | 2 | 3 | 4;
}
const pad2 = (value: number): string => String(value).padStart(2, "0");
/** Local calendar key, "YYYY-MM-DD". */
export function dateKey(date: Date): string { return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`; }
/** Groups UTC hour buckets into local calendar days (DST and zone safe). */
export function dailyTotals(hourly: readonly HourBucket[], provider: string | null): Map<string, number> {
  const days = new Map<string, number>();
  for (const bucket of hourly) {
    if (provider !== null && bucket.provider !== provider) continue;
    const key = dateKey(new Date(bucket.hour * 3600_000));
    days.set(key, (days.get(key) ?? 0) + bucket.total);
  }
  return days;
}
/**
 * Columns of up to 7 days (Sunday first), oldest week first, ending with the
 * week containing `today`; days after `today` are omitted. Levels 1-4 are the
 * quartiles of the non-zero days shown, 0 is no usage.
 */
export function heatmapGrid(daily: ReadonlyMap<string, number>, today: Date, weeks: number): HeatmapCell[][] {
  const count = Math.max(1, Math.floor(weeks));
  const y = today.getFullYear(), m = today.getMonth(), d = today.getDate();
  const first = d - today.getDay() - (count - 1) * 7;
  const columns: { date: string; total: number }[][] = [];
  const nonzero: number[] = [];
  for (let week = 0; week < count; week++) {
    const column: { date: string; total: number }[] = [];
    for (let day = 0; day < 7; day++) {
      const date = new Date(y, m, first + week * 7 + day);
      if (date.getTime() > today.getTime() && dateKey(date) !== dateKey(today)) break;
      const key = dateKey(date); const total = daily.get(key) ?? 0;
      if (total > 0) nonzero.push(total);
      column.push({ date: key, total });
    }
    columns.push(column);
  }
  nonzero.sort((a, b) => a - b);
  const cut = (quarter: number): number => nonzero[Math.max(0, Math.ceil(nonzero.length * quarter / 4) - 1)] ?? 0;
  const [q1, q2, q3] = [cut(1), cut(2), cut(3)];
  const level = (total: number): HeatmapCell["level"] => total <= 0 ? 0 : total <= q1 ? 1 : total <= q2 ? 2 : total <= q3 ? 3 : 4;
  return columns.map(column => column.map(cell => ({ ...cell, level: level(cell.total) })));
}
