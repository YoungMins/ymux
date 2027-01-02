// What the storage view shows and what it sends back (pure). The backend
// (src-tauri/src/storage/) decides what may be deleted; this only selects.

export type StorageTool = "claude" | "codex" | "agy";

export interface StorageEntry {
  /// Opaque, new with every scan. The page never sends a path.
  id: string;
  /// The conversation entry that holds this one.
  parent: string | null;
  tool: StorageTool;
  kind: string;
  size: number;
  files: number;
  newest_ms: number;
  label: string;
  /// A temp item: the project its session ran in.
  from: string;
  /// A conversation or its parts: its title, "" when none.
  title: string;
  session: string;
  workspaces: string[];
  protected: string | null;
  has_work: boolean;
}

export interface StorageScan {
  scanned_at_ms: number;
  total: number;
  unreadable: number;
  kinds: { tool: StorageTool; kind: string; bytes: number; files: number }[];
  workspaces: { names: string[]; bytes: number }[];
  entries: StorageEntry[];
  /// Only the totals are in yet.
  partial?: boolean;
}

export interface StorageViewData {
  scanning: boolean;
  can_delete: boolean;
  scan: StorageScan | null;
}

export interface StorageReport {
  freed: number;
  deleted: string[];
  failed: { id: string; code: string }[];
}

const GIB = 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export function formatBytes(bytes: number, lang: string): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: digits }).format(value)} ${units[unit]}`;
}

/// Over the warning size (`Config.storage_alert_gb`, 0 = off).
export function overAlert(total: number, alertGb: number): boolean {
  return alertGb > 0 && total > alertGb * GIB;
}

/// The list: largest first, by kind ("" = all) and by "unused for N days" (0 = any).
export function visibleEntries(
  entries: readonly StorageEntry[],
  kind: string,
  unusedDays: number,
  now: number,
): StorageEntry[] {
  return entries
    .filter((e) => (kind === "" || e.kind === kind) && (unusedDays === 0 || now - e.newest_ms >= unusedDays * DAY_MS))
    .sort((a, b) => b.size - a.size);
}

/// May get a checkbox. A folder with unsaved git work is deleted on its own.
export function selectable(entry: StorageEntry): boolean {
  return entry.protected === null && !entry.has_work;
}

/// The ids to send: selected entries that can still be selected and are not
/// already part of a selected conversation.
export function idsToDelete(entries: readonly StorageEntry[], selected: ReadonlySet<string>): string[] {
  return entries
    .filter((e) => selected.has(e.id) && selectable(e) && !(e.parent !== null && selected.has(e.parent)))
    .map((e) => e.id);
}

export function selectedBytes(entries: readonly StorageEntry[], selected: ReadonlySet<string>): number {
  const ids = new Set(idsToDelete(entries, selected));
  return entries.reduce((sum, e) => (ids.has(e.id) ? sum + e.size : sum), 0);
}

/// Failure codes with their count, for the result line.
export function failureCounts(report: StorageReport): [string, number][] {
  const counts = new Map<string, number>();
  for (const { code } of report.failed) counts.set(code, (counts.get(code) ?? 0) + 1);
  return [...counts];
}
