import { describe, expect, it } from "vitest";
import {
  buildFromRects, dragRatio, insertLeaf, layoutSplit, leaves, longerSide, parseSplit, reconcile,
  removeLeaf, resolveLayoutMode, serializeSplit, setRatio, splitLeaf, swapLeaves, GUTTER, MIN_H, MIN_W,
  type SplitNode,
} from "./splitTree";

const leaf = (pane: string): SplitNode => ({ pane });
const h = (a: SplitNode, b: SplitNode, ratio = 0.5): SplitNode => ({ dir: "h", ratio, a, b });
const v = (a: SplitNode, b: SplitNode, ratio = 0.5): SplitNode => ({ dir: "v", ratio, a, b });

describe("parse / serialize", () => {
  it("round-trips", () => {
    const t = h(leaf("a"), v(leaf("b"), leaf("c"), 0.3), 0.6);
    expect(parseSplit(serializeSplit(t))).toEqual(t);
  });
  it("rejects bad input", () => {
    for (const s of ["", "nope", "null", "[]", "{}", '{"pane":""}', '{"pane":3}', '{"dir":"x","ratio":0.5,"a":{"pane":"a"},"b":{"pane":"b"}}',
      '{"dir":"h","ratio":0.5,"a":{"pane":"a"}}', '{"dir":"h","ratio":0.5,"a":{"pane":"a"},"b":{"pane":"a"}}']) {
      expect(parseSplit(s), s).toBeNull();
    }
  });
  it("clamps ratios and tolerates non-finite", () => {
    const t = parseSplit('{"dir":"h","ratio":5,"a":{"pane":"a"},"b":{"pane":"b"}}') as { ratio: number };
    expect(t.ratio).toBe(0.9);
    const u = parseSplit('{"dir":"v","ratio":"x","a":{"pane":"a"},"b":{"pane":"b"}}') as { ratio: number };
    expect(u.ratio).toBe(0.5);
  });
  it("refuses absurd depth", () => {
    let t: SplitNode = leaf("x0");
    for (let i = 1; i < 200; i++) t = h(t, leaf(`x${i}`));
    expect(parseSplit(JSON.stringify(t))).toBeNull();
  });
});

describe("leaves / split / remove", () => {
  it("lists leaves a-first", () => {
    expect(leaves(h(leaf("a"), v(leaf("b"), leaf("c"))))).toEqual(["a", "b", "c"]);
  });
  it("splits a leaf, new one second by default", () => {
    expect(splitLeaf(leaf("a"), "a", "b", "h")).toEqual(h(leaf("a"), leaf("b")));
    expect(splitLeaf(h(leaf("a"), leaf("b")), "b", "c", "v")).toEqual(h(leaf("a"), v(leaf("b"), leaf("c"))));
  });
  it("splits the last leaf when the target is unknown", () => {
    expect(splitLeaf(h(leaf("a"), leaf("b")), "zzz", "c", "h")).toEqual(h(leaf("a"), h(leaf("b"), leaf("c"))));
    expect(splitLeaf(h(leaf("a"), leaf("b")), null, "c", "v")).toEqual(h(leaf("a"), v(leaf("b"), leaf("c"))));
  });
  it("insertLeaf on null makes a single leaf", () => {
    expect(insertLeaf(null, null, "a", "h")).toEqual(leaf("a"));
  });
  it("removes a leaf: the sibling takes the space", () => {
    expect(removeLeaf(h(leaf("a"), v(leaf("b"), leaf("c"))), "a")).toEqual(v(leaf("b"), leaf("c")));
    expect(removeLeaf(h(leaf("a"), v(leaf("b"), leaf("c"))), "c")).toEqual(h(leaf("a"), leaf("b")));
    expect(removeLeaf(leaf("a"), "a")).toBeNull();
    const t = h(leaf("a"), leaf("b"));
    expect(removeLeaf(t, "nope")).toBe(t);
  });
  it("does not mutate its input", () => {
    const t = h(leaf("a"), leaf("b"));
    const copy = structuredClone(t);
    splitLeaf(t, "a", "c", "v");
    removeLeaf(t, "a");
    setRatio(t, [], 0.2);
    expect(t).toEqual(copy);
  });
});

describe("setRatio", () => {
  it("sets by path and clamps", () => {
    const t = h(leaf("a"), v(leaf("b"), leaf("c")));
    expect(setRatio(t, [], 0.3)).toEqual(h(leaf("a"), v(leaf("b"), leaf("c")), 0.3));
    expect(setRatio(t, ["b"], 0.7)).toEqual(h(leaf("a"), v(leaf("b"), leaf("c"), 0.7)));
    expect((setRatio(t, [], 0) as { ratio: number }).ratio).toBe(0.1);
    expect((setRatio(t, [], 2) as { ratio: number }).ratio).toBe(0.9);
  });
  it("ignores a path that leads nowhere", () => {
    const t = h(leaf("a"), leaf("b"));
    expect(setRatio(t, ["a"], 0.2)).toEqual(t);
    expect(setRatio(t, ["a", "b", "a"], 0.2)).toEqual(t);
  });
});

describe("reconcile", () => {
  it("returns null for no panels", () => {
    expect(reconcile(h(leaf("a"), leaf("b")), [], null)).toBeNull();
  });
  it("drops gone ids", () => {
    expect(reconcile(h(leaf("a"), v(leaf("b"), leaf("c"))), ["a", "c"], null)).toEqual(h(leaf("a"), leaf("c")));
  });
  it("adds new ids next to the focused tile, else the last", () => {
    expect(reconcile(h(leaf("a"), leaf("b")), ["a", "b", "c"], "a")).toEqual(h(h(leaf("a"), leaf("c")), leaf("b")));
    expect(reconcile(h(leaf("a"), leaf("b")), ["a", "b", "c"], null)).toEqual(h(leaf("a"), h(leaf("b"), leaf("c"))));
  });
  it("several new ids at once share the focused tile evenly", () => {
    const t = reconcile(h(leaf("a"), leaf("b")), ["a", "b", "c", "d", "e"], "a", "v")!;
    const { tiles } = layoutSplit(t, { x: 0, y: 0, w: 1004, h: 1200 });
    // a's half is cut into 4 equal-ish rows (a, c, d, e), b untouched
    expect(tiles.get("b")!.w).toBe(500);
    const hs = ["a", "c", "d", "e"].map((id) => tiles.get(id)!.h);
    expect(Math.max(...hs) - Math.min(...hs)).toBeLessThanOrEqual(GUTTER * 3 + 1);
    expect(leaves(t)).toEqual(["a", "c", "d", "e", "b"]);
  });
  it("builds a chain from nothing", () => {
    const t = reconcile(null, ["a", "b", "c"], null)!;
    expect(leaves(t).sort()).toEqual(["a", "b", "c"]);
  });
  it("is the identity when nothing changed", () => {
    const t = h(leaf("a"), leaf("b"), 0.3);
    expect(reconcile(t, ["b", "a"], "a")).toEqual(t);
  });
});

describe("layoutSplit", () => {
  const area = { x: 0, y: 0, w: 1004, h: 600 };
  it("a single leaf fills the area", () => {
    const { tiles, dividers } = layoutSplit(leaf("a"), area);
    expect(tiles.get("a")).toEqual(area);
    expect(dividers).toEqual([]);
  });
  it("splits horizontally with a gutter and no gaps", () => {
    const { tiles, dividers } = layoutSplit(h(leaf("a"), leaf("b")), area);
    const a = tiles.get("a")!;
    const b = tiles.get("b")!;
    expect(a).toEqual({ x: 0, y: 0, w: 500, h: 600 });
    expect(b).toEqual({ x: 500 + GUTTER, y: 0, w: 500, h: 600 });
    expect(dividers).toHaveLength(1);
    expect(dividers[0].rect).toEqual({ x: 500, y: 0, w: GUTTER, h: 600 });
    expect(dividers[0].dir).toBe("h");
    expect(dividers[0].path).toEqual([]);
    expect(dividers[0].parent).toEqual(area);
  });
  it("vertical split and nested paths", () => {
    const { tiles, dividers } = layoutSplit(h(leaf("a"), v(leaf("b"), leaf("c"))), { x: 0, y: 0, w: 1004, h: 604 });
    expect(tiles.get("b")).toEqual({ x: 504, y: 0, w: 500, h: 300 });
    expect(tiles.get("c")).toEqual({ x: 504, y: 304, w: 500, h: 300 });
    expect(dividers.map((d) => d.path)).toEqual([[], ["b"]]);
  });
  it("tiles never overlap and cover the area", () => {
    const t = h(v(leaf("a"), leaf("b"), 0.3), v(leaf("c"), h(leaf("d"), leaf("e"), 0.7), 0.4), 0.45);
    const { tiles, dividers } = layoutSplit(t, { x: 10, y: 20, w: 1200, h: 800 });
    let covered = 0;
    for (const r of tiles.values()) covered += r.w * r.h;
    for (const d of dividers) covered += d.rect.w * d.rect.h;
    expect(Math.round(covered)).toBe(1200 * 800);
  });
  it("keeps the minimum tile size when the area allows", () => {
    const { tiles } = layoutSplit(h(leaf("a"), leaf("b"), 0.9), area);
    expect(tiles.get("b")!.w).toBeGreaterThanOrEqual(MIN_W);
    const r = layoutSplit(v(leaf("a"), leaf("b"), 0.1), area).tiles;
    expect(r.get("a")!.h).toBeGreaterThanOrEqual(MIN_H);
  });
  it("a nested subtree also keeps its minimum", () => {
    const t = h(leaf("a"), h(leaf("b"), leaf("c")), 0.1);
    const { tiles } = layoutSplit(t, { x: 0, y: 0, w: 1000, h: 600 });
    for (const id of ["a", "b", "c"]) expect(tiles.get(id)!.w).toBeGreaterThanOrEqual(MIN_W);
  });
  it("squeezes proportionally when even the minimum does not fit", () => {
    const { tiles } = layoutSplit(h(leaf("a"), leaf("b")), { x: 0, y: 0, w: 100, h: 50 });
    expect(tiles.get("a")!.w + tiles.get("b")!.w + GUTTER).toBe(100);
    expect(tiles.get("a")!.w).toBeGreaterThan(0);
  });
});

describe("dragRatio", () => {
  it("maps a pointer to a ratio of the parent", () => {
    const parent = { x: 100, y: 0, w: 1004, h: 600 };
    expect(dragRatio(parent, "h", 100 + 500 + GUTTER / 2)).toBeCloseTo(0.5, 2);
    expect(dragRatio(parent, "h", -50)).toBe(0.1);
    expect(dragRatio(parent, "h", 9999)).toBe(0.9);
    expect(dragRatio({ x: 0, y: 50, w: 800, h: 404 }, "v", 50 + 100 + GUTTER / 2)).toBeCloseTo(0.25, 2);
  });
});

describe("buildFromRects", () => {
  const r = (id: string, x: number, y: number, w = 400, hh = 300) => ({ id, x, y, w, h: hh });
  it("empty gives null, one gives a leaf", () => {
    expect(buildFromRects([])).toBeNull();
    expect(buildFromRects([r("a", 0, 0)])).toEqual(leaf("a"));
  });
  it("two side by side become a horizontal split", () => {
    expect(buildFromRects([r("b", 500, 0), r("a", 0, 0)])).toEqual(h(leaf("a"), leaf("b")));
  });
  it("two stacked become a vertical split", () => {
    expect(buildFromRects([r("a", 0, 0), r("b", 0, 400)])).toEqual(v(leaf("a"), leaf("b")));
  });
  it("rows first, columns inside a row", () => {
    const t = buildFromRects([r("a", 0, 0), r("b", 500, 0), r("c", 0, 400), r("d", 500, 400)])!;
    expect(t).toEqual(v(h(leaf("a"), leaf("b")), h(leaf("c"), leaf("d"))));
    // a slightly offset neighbour still joins the row
    expect(leaves(buildFromRects([r("a", 0, 0), r("b", 500, 20), r("c", 0, 400)])!)).toEqual(["a", "b", "c"]);
  });
  it("ratios follow the sizes", () => {
    const t = buildFromRects([r("a", 0, 0, 300, 300), r("b", 400, 0, 900, 300)]) as { ratio: number };
    expect(t.ratio).toBeCloseTo(0.25, 2);
  });
  it("keeps every panel exactly once", () => {
    const items = Array.from({ length: 9 }, (_, i) => r(`p${i}`, (i % 3) * 450, Math.floor(i / 3) * 350 + (i % 2) * 10));
    expect(leaves(buildFromRects(items)!).sort()).toEqual(items.map((i) => i.id).sort());
  });
  it("overlapping cascade still yields every panel once", () => {
    const items = [r("a", 0, 0), r("b", 30, 30), r("c", 60, 60)];
    expect(leaves(buildFromRects(items)!).sort()).toEqual(["a", "b", "c"]);
  });
});

describe("helpers", () => {
  it("longerSide picks the longer axis", () => {
    expect(longerSide({ x: 0, y: 0, w: 800, h: 300 })).toBe("h");
    expect(longerSide({ x: 0, y: 0, w: 300, h: 800 })).toBe("v");
  });
  it("resolveLayoutMode: workspace wins, else default, else canvas", () => {
    expect(resolveLayoutMode("split", "canvas")).toBe("split");
    expect(resolveLayoutMode("canvas", "split")).toBe("canvas");
    expect(resolveLayoutMode("", "split")).toBe("split");
    expect(resolveLayoutMode(undefined, undefined)).toBe("canvas");
    expect(resolveLayoutMode("weird", "weird")).toBe("canvas");
  });
});

describe("swapLeaves", () => {
  it("swaps two leaves in place, ratios kept", () => {
    const t = h(leaf("a"), v(leaf("b"), leaf("c"), 0.3), 0.6);
    expect(swapLeaves(t, "a", "c")).toEqual(h(leaf("c"), v(leaf("b"), leaf("a"), 0.3), 0.6));
  });
  it("unknown ids change nothing", () => {
    const t = h(leaf("a"), leaf("b"));
    expect(swapLeaves(t, "a", "zzz")).toEqual(t);
  });
});
