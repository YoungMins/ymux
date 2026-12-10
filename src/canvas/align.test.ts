import { describe, expect, it } from "vitest";
import {
  alignBottom, alignCenterX, alignLeft, alignMiddleY, alignRight, alignTop, arrangeGrid, boundsOf,
  distributeH, distributeV, moveGroup, sameHeight, sameWidth,
} from "./align";
import type { Rect } from "./geometry";

const r = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const A = [r(0, 0, 100, 50), r(200, 80, 240, 120), r(40, 400, 160, 80)];

describe("align", () => {
  it("bounds", () => expect(boundsOf(A)).toEqual(r(0, 0, 440, 480)));
  it("left/right", () => {
    expect(alignLeft(A).map((x) => x.x)).toEqual([0, 0, 0]);
    expect(alignRight(A).map((x) => x.x)).toEqual([340, 200, 280]);
  });
  it("centre X: the shared centre is snapped once", () => {
    expect(alignCenterX(A).map((x) => x.x)).toEqual([174, 104, 144]);
  });
  it("odd widths still share the exact right edge and centre", () => {
    const rs = [r(0, 0, 403, 50), r(100, 80, 400, 50)];
    const right = alignRight(rs);
    expect(right[0].x + right[0].w).toBe(right[1].x + right[1].w);
    const mid = alignCenterX(rs);
    expect(mid[0].x + mid[0].w / 2).toBe(mid[1].x + mid[1].w / 2);
    const rv = [r(0, 0, 50, 203), r(80, 100, 50, 200)];
    const bot = alignBottom(rv);
    expect(bot[0].y + bot[0].h).toBe(bot[1].y + bot[1].h);
    const my = alignMiddleY(rv);
    expect(my[0].y + my[0].h / 2).toBe(my[1].y + my[1].h / 2);
  });
  it("top/bottom/middle", () => {
    expect(alignTop(A).map((x) => x.y)).toEqual([0, 0, 0]);
    expect(alignBottom(A).map((x) => x.y)).toEqual([430, 360, 400]);
    expect(alignMiddleY(A).map((x) => x.y)).toEqual([215, 180, 200]);
  });
  it("keeps size and order", () => {
    expect(alignLeft(A).map((x) => x.w)).toEqual([100, 240, 160]);
  });
  it("everything lands on the grid", () => {
    for (const f of [alignLeft, alignTop, distributeH, distributeV, arrangeGrid]) {
      for (const q of f([r(8, 8, 101, 51), r(216, 88, 241, 121), r(48, 408, 163, 83)])) {
        expect(q.x % 8).toBe(0);
        expect(q.y % 8).toBe(0);
      }
    }
  });
});

describe("distribute", () => {
  it("equal gaps, outer panels stay, original order kept", () => {
    const rs = [r(400, 0, 100, 50), r(0, 0, 100, 50), r(120, 0, 100, 50)];
    const o = distributeH(rs);
    expect(o[0].x).toBe(400);
    expect(o[1].x).toBe(0);
    expect(o[2].x).toBe(200);
  });
  it("vertical", () => {
    const o = distributeV([r(0, 0, 10, 100), r(0, 40, 10, 100), r(0, 400, 10, 100)]);
    expect(o.map((x) => x.y)).toEqual([0, 200, 400]);
  });
  it("needs 3+", () => {
    const two = [r(0, 0, 10, 10), r(50, 0, 10, 10)];
    expect(distributeH(two)).toEqual(two);
  });
});

describe("same size", () => {
  it("to the largest", () => {
    expect(sameWidth(A).map((x) => x.w)).toEqual([240, 240, 240]);
    expect(sameHeight(A).map((x) => x.h)).toEqual([120, 120, 120]);
  });
});

describe("arrangeGrid", () => {
  it("reading order, sqrt columns, 16 gap, from the top-left", () => {
    const rs = [r(500, 100, 80, 40), r(100, 100, 80, 40), r(300, 110, 80, 40), r(100, 300, 80, 40)];
    const o = arrangeGrid(rs);
    // sorted: (100,100) (500,100) (300,110) (100,300) -> 2 columns
    expect(o[1]).toEqual(r(104, 104, 80, 40));
    expect(o[0]).toEqual(r(200, 104, 80, 40));
    expect(o[2]).toEqual(r(104, 160, 80, 40));
    expect(o[3]).toEqual(r(200, 160, 80, 40));
  });
  it("the next column clears a width that is off-grid", () => {
    const o = arrangeGrid([r(0, 0, 403, 40), r(500, 0, 80, 40)]);
    expect(o[1].x).toBe(o[0].x + 408 + 16);
  });
  it("empty", () => expect(arrangeGrid([])).toEqual([]));
});

describe("moveGroup", () => {
  it("moves every member by the bounding box's snapped delta", () => {
    const s = [r(0, 0, 80, 40), r(160, 0, 80, 40)];
    const m = moveGroup(s, 301, 5, [], 1);
    expect(m.rects[0].x).toBe(304);
    expect(m.rects[1].x - m.rects[0].x).toBe(160);
  });
  it("snaps the box edge to another panel", () => {
    const m = moveGroup([r(0, 0, 80, 40), r(160, 0, 80, 40)], 262, 0, [r(500, 0, 50, 50)], 1);
    expect(m.rects[1].x + 80).toBe(500);
    expect(m.guides.length).toBeGreaterThan(0);
  });
  it("alt bypasses", () => {
    expect(moveGroup([r(0, 0, 80, 40)], 3, 3, [], 1, true).rects[0]).toEqual(r(3, 3, 80, 40));
  });
});
