import { describe, expect, test } from "vitest";
import { formatBytes, idsToDelete, overAlert, selectedBytes, visibleEntries, type StorageEntry } from "./storageModel";

const entry = (id: string, over: Partial<StorageEntry> = {}): StorageEntry => ({
  id,
  parent: null,
  tool: "claude",
  kind: "claude_temp",
  size: 10,
  files: 1,
  newest_ms: 0,
  label: "",
  from: "",
  title: "",
  session: "",
  workspaces: [],
  protected: null,
  has_work: false,
  ...over,
});

describe("storage model", () => {
  test("only free entries are sent, and a conversation covers its parts", () => {
    const entries = [
      entry("conv", { size: 100 }),
      entry("sub", { parent: "conv", size: 40 }),
      entry("live", { protected: "live" }),
      entry("work", { has_work: true }),
    ];
    const all = new Set(entries.map((e) => e.id));
    expect(idsToDelete(entries, all)).toEqual(["conv"]);
    expect(selectedBytes(entries, all)).toBe(100);
    expect(idsToDelete(entries, new Set(["sub"]))).toEqual(["sub"]);
  });

  test("filters by kind and unused days, largest first", () => {
    const day = 24 * 60 * 60 * 1000;
    const entries = [entry("new", { newest_ms: 99 * day, size: 5 }), entry("old", { newest_ms: day, size: 1 }), entry("big", { newest_ms: day, size: 9, kind: "claude_subagents" })];
    expect(visibleEntries(entries, "", 0, 100 * day).map((e) => e.id)).toEqual(["big", "new", "old"]);
    expect(visibleEntries(entries, "claude_temp", 7, 100 * day).map((e) => e.id)).toEqual(["old"]);
  });

  test("sizes and the warning threshold", () => {
    expect(formatBytes(1536, "en")).toBe("1.5 KB");
    expect(overAlert(2 * 1024 ** 3, 1)).toBe(true);
    expect(overAlert(2 * 1024 ** 3, 0)).toBe(false);
    expect(overAlert(1024 ** 3, 1)).toBe(false);
  });
});
