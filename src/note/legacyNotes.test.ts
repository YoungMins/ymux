import { describe, expect, it } from "vitest";
import { importLegacyNotes, legacyMemoRect, removeLegacyKeys, type LegacyStore } from "./legacyNotes";
import { NOTE_MAX_CHARS } from "./noteModel";
import { newPane } from "../layout/LayoutTree";
import type { CanvasPanel, Workspace } from "../types";

function store(init: Record<string, string>): LegacyStore & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    removeItem: (k) => void delete data[k],
  };
}

function ws(id: number, panels: CanvasPanel[]): Workspace {
  return { id, name: `w${id}`, panels, root: { kind: "pane", ...newPane("bash") } } as unknown as Workspace;
}
const term = (x: number, y: number): CanvasPanel => ({ x, y, w: 800, h: 500, z: 1, spec: newPane("bash") });

describe("importLegacyNotes", () => {
  it("adds one memo per workspace with notes, above the top-left of its panels", () => {
    const w1 = ws(1, [term(100, 400), term(-50, 600)]);
    const w2 = ws(2, [term(0, 0)]);
    const s = store({ "ymux-notes-1": "buy milk\nsecond", "ymux-notes-2": "   " });
    const keys = importLegacyNotes([w1, w2], s);
    expect(keys).toEqual(["ymux-notes-1"]);
    expect(w1.panels).toHaveLength(3);
    const memo = w1.panels![2];
    expect(memo.spec.pane_kind).toBe("note");
    expect(memo.spec.note_text).toBe("buy milk\nsecond");
    expect(memo.x).toBe(-50);
    expect(memo.y + memo.h).toBeLessThan(400);
    expect(w2.panels).toHaveLength(1);
  });

  it("is idempotent: a workspace whose memo already carries the text gets no second one", () => {
    const w = ws(1, [term(0, 0)]);
    const s = store({ "ymux-notes-1": "hello" });
    expect(importLegacyNotes([w], s)).toEqual(["ymux-notes-1"]);
    expect(importLegacyNotes([w], s)).toEqual(["ymux-notes-1"]);
    expect(w.panels!.filter((p) => p.spec.pane_kind === "note")).toHaveLength(1);
  });

  it("does nothing without notes, and waits for a workspace that has no panels yet", () => {
    const s = store({ "ymux-notes-3": "later" });
    const empty = ws(3, []);
    expect(importLegacyNotes([ws(1, [term(0, 0)]), empty], s)).toEqual([]);
    expect(empty.panels).toHaveLength(0);
  });

  it("a note too long for a memo is kept whole under an overflow key, so it is not imported again", () => {
    const w = ws(1, [term(0, 0)]);
    const long = "x".repeat(NOTE_MAX_CHARS + 5);
    const s = store({ "ymux-notes-1": long });
    s.setItem = (k, v) => void (s.data[k] = v);
    const keys = importLegacyNotes([w], s);
    expect(keys).toEqual(["ymux-notes-1"]);
    expect(s.data["ymux-notes-overflow-1"]).toBe(long);
    expect(w.panels![1].spec.note_text).toHaveLength(NOTE_MAX_CHARS);
    removeLegacyKeys(s, keys);
    expect(importLegacyNotes([w], s)).toEqual([]);
    expect(w.panels).toHaveLength(2);
  });

  it("keeps the key of a too-long note when the overflow copy cannot be written", () => {
    const w = ws(1, [term(0, 0)]);
    const long = "x".repeat(NOTE_MAX_CHARS + 5);
    expect(importLegacyNotes([w], store({ "ymux-notes-1": long }))).toEqual([]);
    const s = store({ "ymux-notes-1": long });
    s.setItem = () => {
      throw new Error("quota");
    };
    expect(importLegacyNotes([ws(1, [term(0, 0)])], s)).toEqual([]);
  });

  it("a throwing store is skipped", () => {
    const bad: LegacyStore = { getItem: () => { throw new Error("denied"); }, removeItem: () => {} };
    expect(importLegacyNotes([ws(1, [term(0, 0)])], bad)).toEqual([]);
  });
});

describe("removeLegacyKeys / legacyMemoRect", () => {
  it("removes only the listed keys and tolerates a failing store", () => {
    const s = store({ a: "1", b: "2" });
    removeLegacyKeys(s, ["a"]);
    expect(s.data).toEqual({ b: "2" });
    expect(() => removeLegacyKeys({ getItem: () => null, removeItem: () => { throw new Error("x"); } }, ["a"])).not.toThrow();
  });
  it("sits at the origin's top-left when there are no panels", () => {
    expect(legacyMemoRect([]).x).toBe(0);
  });
});
