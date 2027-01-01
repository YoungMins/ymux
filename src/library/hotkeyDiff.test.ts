import { describe, expect, it } from "vitest";
import type { LibraryItem } from "../types";
import { diffHotkeys, type SharedRow } from "./hotkeyDiff";
import { visibleHotkeys } from "./hotkeys";

const item = (id: string, text = id): LibraryItem => ({ id, kind: "hotkey", label: id, text, batch: false, color: "", updated_ms: 1 });
const row = (id: string, command = id): SharedRow => ({ id, label: id, command, batch: false });
const none = { remove: [], put: [], reorder: null };

describe("diffHotkeys", () => {
  it("does nothing for an untouched list", () => {
    expect(diffHotkeys([item("a"), item("b")], [row("a"), row("b")])).toEqual(none);
  });

  it("only speaks of what the dialog itself changed", () => {
    // "a" and "b" may have been edited or deleted elsewhere: no put for them.
    const ops = diffHotkeys([item("a"), item("b")], [row("a"), row("b", "new")]);
    expect(ops.put.map((p) => [p.id, p.text])).toEqual([["b", "new"]]);
    expect(ops.remove).toEqual([]);
    expect(ops.reorder).toBeNull();
  });

  it("appends without reordering, and reorders only when the order was changed", () => {
    expect(diffHotkeys([item("a")], [row("a"), row("n")]).reorder).toBeNull();
    expect(diffHotkeys([item("a")], [row("n"), row("a")]).reorder).toEqual(["n", "a"]);
    expect(diffHotkeys([item("a"), item("b")], [row("b"), row("a")])).toEqual({ ...none, reorder: ["b", "a"] });
  });

  it("removes a deleted or blanked row and ignores a blank new one", () => {
    expect(diffHotkeys([item("a"), item("b"), item("c")], [row("a", "  "), row("c"), row("n", "")])).toEqual({ ...none, remove: ["a", "b"] });
  });
});

describe("visibleHotkeys", () => {
  it("draws a panel hotkey identical to a shared one once", () => {
    const own = [{ label: "x ", command: "a\r\nb" }];
    const shared = [
      { label: "x", command: "a\nb", batch: false },
      { label: "x", command: "a\nb", batch: true },
    ];
    expect(visibleHotkeys(own, shared)).toEqual({ own: [], shared });
  });
});
