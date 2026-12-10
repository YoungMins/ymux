import { describe, expect, it } from "vitest";
import { fanoutCell, fanoutPanels } from "./layout";
import { newPane } from "../layout/LayoutTree";
import { gridRects, overlaps } from "../canvas/geometry";
import type { CanvasPanel } from "../types";

const specs = (n: number) => Array.from({ length: n }, () => newPane("pwsh", "C:/x"));
const cell = { w: 100, h: 50 };
const bboxCentre = (p: CanvasPanel[]) => {
  const x0 = Math.min(...p.map((q) => q.x));
  const y0 = Math.min(...p.map((q) => q.y));
  const x1 = Math.max(...p.map((q) => q.x + q.w));
  const y1 = Math.max(...p.map((q) => q.y + q.h));
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
};

describe("fanoutPanels", () => {
  it("throws on empty", () => {
    expect(() => fanoutPanels([], { x: 0, y: 0 }, cell)).toThrow();
  });

  it("n panels in spec order, no two overlapping, centred on `center`, z 1..n", () => {
    for (const n of [1, 2, 3, 4, 5, 7]) {
      const s = specs(n);
      const p = fanoutPanels(s, { x: 0, y: 0 }, cell);
      expect(p.map((x) => x.spec.id)).toEqual(s.map((x) => x.id));
      expect(p.map((x) => x.z)).toEqual(s.map((_, i) => i + 1));
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) expect(overlaps(p[i], p[j])).toBe(false);
      expect(bboxCentre(p)).toEqual({ x: 0, y: 0 });
    }
  });

  it("2 lanes sit side by side, 4 in a 2x2", () => {
    const two = fanoutPanels(specs(2), { x: 0, y: 0 }, cell);
    expect(two[0].y).toBe(two[1].y);
    expect(two[0].x).not.toBe(two[1].x);
    const four = fanoutPanels(specs(4), { x: 0, y: 0 }, cell);
    expect(new Set(four.map((q) => q.x)).size).toBe(2);
    expect(new Set(four.map((q) => q.y)).size).toBe(2);
  });

  it("keeps the lane spec", () => {
    const s = specs(1);
    s[0].startup_cmd = "claude";
    expect(fanoutPanels(s, { x: 0, y: 0 }, cell)[0].spec).toMatchObject({ startup_cmd: "claude", cwd: "C:/x" });
  });
});

describe("fanoutCell", () => {
  it("fills the area and respects the minimum", () => {
    expect(fanoutCell(4, { w: 1600, h: 900 })).toEqual({ w: 792, h: 442 });
    expect(fanoutCell(9, { w: 300, h: 200 })).toEqual({ w: 240, h: 120 });
  });

  it("agrees with gridRects: the grid it lays out fills the area, for 1..9 lanes", () => {
    const area = { w: 2000, h: 1200 };
    for (let n = 1; n <= 9; n++) {
      const rects = gridRects(n, { x: 0, y: 0 }, fanoutCell(n, area));
      const cols = new Set(rects.map((r) => r.x)).size;
      const rows = new Set(rects.map((r) => r.y)).size;
      const left = Math.min(...rects.map((r) => r.x));
      const right = Math.max(...rects.map((r) => r.x + r.w));
      const top = Math.min(...rects.map((r) => r.y));
      const bottom = Math.max(...rects.map((r) => r.y + r.h));
      // floor() loses less than one pixel per column / row.
      expect(area.w - (right - left)).toBeGreaterThanOrEqual(0);
      expect(area.w - (right - left)).toBeLessThan(cols);
      expect(area.h - (bottom - top)).toBeGreaterThanOrEqual(0);
      expect(area.h - (bottom - top)).toBeLessThan(rows);
    }
  });
});
