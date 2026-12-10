import { describe, expect, it } from "vitest";
import { screenToWorld } from "./geometry";
import {
  fromMinimap, minimapBounds, minimapLayout, toMinimap, viewCenteredOn, viewportWorld,
} from "./minimapModel";

const box = { w: 180, h: 120 };

describe("minimapModel", () => {
  it("viewport_world_inverts_the_view", () => {
    expect(viewportWorld({ pan_x: 100, pan_y: 50, zoom: 2 }, { w: 800, h: 600 }))
      .toEqual({ x: -50, y: -25, w: 400, h: 300 });
  });

  it("bounds_cover_panels_and_viewport", () => {
    const vp = { x: 0, y: 0, w: 800, h: 600 };
    const panels = [
      { x: 0, y: 0, w: 100, h: 100 },
      { x: 5000, y: 0, w: 100, h: 100 },
      { x: NaN, y: 0, w: 100, h: 100 },
    ];
    const b = minimapBounds(panels, vp);
    expect(b.x).toBeLessThanOrEqual(0);
    expect(b.x + b.w).toBeGreaterThanOrEqual(5100);
    expect(b.y + b.h).toBeGreaterThanOrEqual(600);
    expect(Number.isFinite(b.w) && Number.isFinite(b.h)).toBe(true);
  });

  it("layout_fits_box_and_centres", () => {
    const l = minimapLayout({ x: 0, y: 0, w: 1000, h: 500 }, box);
    expect(l.scale).toBe(0.18);
    expect(1000 * l.scale).toBeCloseTo(180, 9);
    expect(l.ox).toBeCloseTo(0, 9);
    expect(l.oy).toBeCloseTo((120 - 500 * 0.18) / 2, 9);
  });

  it("to_and_from_minimap_roundtrip", () => {
    const b = { x: -300, y: 40, w: 1000, h: 500 };
    const l = minimapLayout(b, box);
    const r = { x: 123, y: 77, w: 50, h: 20 };
    const m = toMinimap(l, b, r);
    const p = fromMinimap(l, b, { x: m.x, y: m.y });
    expect(p.x).toBeCloseTo(r.x, 9);
    expect(p.y).toBeCloseTo(r.y, 9);
  });

  it("empty_panels_do_not_divide_by_zero", () => {
    const vp = { x: 10, y: 20, w: 800, h: 600 };
    const b = minimapBounds([], vp);
    expect(b.x).toBeCloseTo(10 - 40, 9);
    expect(b.y).toBeCloseTo(20 - 30, 9);
    expect(b.w).toBeCloseTo(880, 9);
    expect(b.h).toBeCloseTo(660, 9);
    const l = minimapLayout({ x: 0, y: 0, w: 0, h: 0 }, box);
    expect(Number.isFinite(l.scale)).toBe(true);
    expect(l.scale).toBeGreaterThan(0);
    expect(Number.isFinite(l.ox) && Number.isFinite(l.oy)).toBe(true);
  });

  it("view_centered_on_keeps_zoom_and_centres", () => {
    const area = { w: 800, h: 600 };
    const v = viewCenteredOn({ pan_x: 0, pan_y: 0, zoom: 2 }, area, { x: 1000, y: 500 });
    expect(v.zoom).toBe(2);
    const c = screenToWorld(v, { x: 400, y: 300 });
    expect(c.x).toBeCloseTo(1000, 9);
    expect(c.y).toBeCloseTo(500, 9);
  });

  it("click_far_outside_is_finite", () => {
    const area = { w: 800, h: 600 };
    const b = { x: 0, y: 0, w: 1000, h: 500 };
    const l = minimapLayout(b, box);
    const v = viewCenteredOn({ pan_x: 0, pan_y: 0, zoom: 1 }, area, fromMinimap(l, b, { x: -9999, y: 9999 }));
    expect(Number.isFinite(v.pan_x) && Number.isFinite(v.pan_y)).toBe(true);
  });
});
