import { describe, expect, it } from "vitest";
import { rolesRects } from "./recipeLayout";

describe("rolesRects", () => {
  it("lays 4 roles out as a 2x2 grid of 720x460 panels, 24 px apart", () => {
    const r = rolesRects(4, { x: 100, y: 50 });
    expect(r).toEqual([
      { x: 100, y: 50, w: 720, h: 460 },
      { x: 844, y: 50, w: 720, h: 460 },
      { x: 100, y: 534, w: 720, h: 460 },
      { x: 844, y: 534, w: 720, h: 460 },
    ]);
  });

  it("never overlaps, for any count", () => {
    for (let n = 0; n <= 12; n++) {
      const r = rolesRects(n, { x: 0, y: 0 });
      expect(r).toHaveLength(n);
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const a = r[i];
          const b = r[j];
          const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
          expect(apart).toBe(true);
        }
      }
    }
  });
});
