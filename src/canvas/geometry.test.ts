import { describe, expect, it } from "vitest";
import {
  ensureVisible, gridRects, isCard, isPanelShown, normalizeView, placeAtCenter, placeBeside,
  resizeRect, screenToWorld, worldToScreen, zoomAt, overlaps, sanitizeRect, panBy,
  rectToScreen, viewportCenterWorld, intersectsArea, insideArea, insideAreaAvoiding, snapMove, snapResize,
  isFullZoom, bringIntoView, shrinkToArea, browserLive, browserPageZoom,
  layerOffset, rectToLayer, layerRectToScreen, gridOffset,
} from "./geometry";

const v0 = { pan_x: 0, pan_y: 0, zoom: 1 };
const p = { x: 200, y: 100 };
const area = { w: 1600, h: 900 };

describe("geometry", () => {
  it("worldToScreen/screenToWorld are inverse", () => {
    const v = { pan_x: 30, pan_y: -10, zoom: 0.5 };
    expect(screenToWorld(v, worldToScreen(v, { x: 100, y: 40 }))).toEqual({ x: 100, y: 40 });
    expect(worldToScreen(v, { x: 100, y: 40 })).toEqual({ x: 80, y: 10 });
  });
  it("zoomAt keeps the world point under the anchor", () => {
    const v1 = zoomAt(v0, p, 2);
    expect(screenToWorld(v1, p)).toEqual(screenToWorld(v0, p));
  });
  it("zoomAt clamps to 0.25..2", () => {
    expect(zoomAt(v0, p, 9).zoom).toBe(2);
    expect(zoomAt(v0, p, 0.01).zoom).toBe(0.25);
  });
  it("normalizeView replaces non-finite and clamps", () => {
    expect(normalizeView({ pan_x: NaN, pan_y: Infinity, zoom: 0 })).toEqual({ pan_x: 0, pan_y: 0, zoom: 0.25 });
    expect(normalizeView(undefined)).toEqual({ pan_x: 0, pan_y: 0, zoom: 1 });
  });
  it("panBy and rectToScreen", () => {
    expect(panBy(v0, 5, -3)).toEqual({ pan_x: 5, pan_y: -3, zoom: 1 });
    expect(rectToScreen({ pan_x: 10, pan_y: 0, zoom: 2 }, { x: 1, y: 2, w: 3, h: 4 })).toEqual({ x: 12, y: 4, w: 6, h: 8 });
  });
  it("sanitizeRect falls back per non-finite field", () => {
    expect(sanitizeRect({ x: NaN, y: 1, w: Infinity, h: 3 }, { x: 9, y: 9, w: 9, h: 9 })).toEqual({ x: 9, y: 1, w: 9, h: 3 });
  });
  it("resizeRect enforces 240x120 and keeps the opposite edge", () => {
    expect(resizeRect({ x: 0, y: 0, w: 300, h: 200 }, "w", 200, 0)).toEqual({ x: 60, y: 0, w: 240, h: 200 });
    expect(resizeRect({ x: 0, y: 0, w: 300, h: 200 }, "se", -500, -500)).toEqual({ x: 0, y: 0, w: 240, h: 120 });
    expect(resizeRect({ x: 0, y: 0, w: 300, h: 200 }, "nw", 500, 500)).toEqual({ x: 60, y: 80, w: 240, h: 120 });
  });
  it("overlaps treats touching as apart", () => {
    expect(overlaps({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBe(false);
    expect(overlaps({ x: 0, y: 0, w: 10, h: 10 }, { x: 9, y: 0, w: 10, h: 10 })).toBe(true);
  });
  it("placeBeside right of anchor, past an overlapping panel", () => {
    const a = { x: 0, y: 0, w: 400, h: 300 };
    expect(placeBeside(a, "right", [a])).toEqual({ x: 416, y: 0, w: 400, h: 300 });
    expect(placeBeside(a, "right", [a, { x: 500, y: 0, w: 200, h: 200 }])).toEqual({ x: 716, y: 0, w: 400, h: 300 });
    expect(placeBeside(a, "below", [a]).y).toBe(316);
  });
  it("placeAtCenter centres, then cascades past overlaps", () => {
    expect(placeAtCenter({ x: 500, y: 400 }, { w: 200, h: 100 }, [])).toEqual({ x: 400, y: 350, w: 200, h: 100 });
    expect(placeAtCenter({ x: 500, y: 400 }, { w: 200, h: 100 }, [{ x: 400, y: 350, w: 200, h: 100 }])).not.toEqual({ x: 400, y: 350, w: 200, h: 100 });
  });
  it("isCard below 6px effective font", () => {
    expect(isCard(14, 0.42)).toBe(true);
    expect(isCard(14, 0.43)).toBe(false);
  });
  it("isPanelShown: off-screen, carded and non-fullscreen panels are not shown", () => {
    const r = { x: 100, y: 100, w: 400, h: 300 };
    const base = { v: v0, r, area, baseFontPx: 14, fullscreenId: null, id: "a" };
    expect(isPanelShown(base)).toBe(true);
    expect(isPanelShown({ ...base, v: { pan_x: -5000, pan_y: 0, zoom: 1 } })).toBe(false);
    expect(isPanelShown({ ...base, v: { pan_x: 0, pan_y: 0, zoom: 0.25 } })).toBe(false);
    expect(isPanelShown({ ...base, fullscreenId: "b" })).toBe(false);
    expect(isPanelShown({ ...base, fullscreenId: "a", v: { pan_x: -5000, pan_y: 0, zoom: 1 } })).toBe(true);
  });
  it("intersectsArea vs insideArea", () => {
    const r = { x: 1500, y: 0, w: 400, h: 300 };
    expect(intersectsArea(v0, r, area)).toBe(true);
    expect(insideArea(v0, r, area)).toBe(false);
    expect(insideArea(v0, { x: 0, y: 0, w: 1600, h: 900 }, area)).toBe(true);
  });
  it("insideAreaAvoiding: a panel under the toolbar or minimap is not live", () => {
    const r = { x: 100, y: 100, w: 400, h: 300 };
    expect(insideAreaAvoiding(v0, r, area, [])).toBe(true);
    expect(insideAreaAvoiding(v0, r, area, [{ x: 0, y: 0, w: 0, h: 0 }])).toBe(true);
    expect(insideAreaAvoiding(v0, r, area, [{ x: 450, y: 350, w: 100, h: 100 }])).toBe(false);
    expect(insideAreaAvoiding(v0, r, area, [{ x: 500, y: 100, w: 100, h: 100 }])).toBe(true);
    expect(insideAreaAvoiding(v0, { x: 1500, y: 0, w: 400, h: 300 }, area, [])).toBe(false);
  });
  it("viewportCenterWorld", () => {
    expect(viewportCenterWorld({ pan_x: 100, pan_y: 0, zoom: 2 }, area)).toEqual({ x: 350, y: 225 });
  });
  it("ensureVisible pans the minimum to show a rect right of the area", () => {
    const v = ensureVisible(v0, { x: 1616, y: 0, w: 800, h: 500 }, area);
    expect(v.pan_x).toBe(-816);
    expect(v.pan_y).toBe(0);
  });
  it("ensureVisible: top-left wins when larger, no-op when inside", () => {
    expect(ensureVisible(v0, { x: 10, y: 10, w: 100, h: 100 }, area)).toEqual(v0);
    const v = ensureVisible({ pan_x: 0, pan_y: 0, zoom: 1 }, { x: 100, y: 50, w: 3000, h: 100 }, area);
    expect(v.pan_x).toBe(-100);
  });
  it("gridRects: 4 -> 2x2 centred", () => {
    const r = gridRects(4, { x: 0, y: 0 }, { w: 100, h: 50 });
    expect(r[0]).toEqual({ x: -108, y: -58, w: 100, h: 50 });
    expect(r[3]).toEqual({ x: 8, y: 8, w: 100, h: 50 });
  });
  it("gridRects: 2 -> one row, 3 -> 2 cols", () => {
    expect(gridRects(2, { x: 0, y: 0 }, { w: 100, h: 50 }).map((r) => r.y)).toEqual([-25, -25]);
    expect(gridRects(3, { x: 0, y: 0 }, { w: 100, h: 50 })).toHaveLength(3);
    expect(gridRects(0, { x: 0, y: 0 }, { w: 100, h: 50 })).toEqual([]);
  });
});

describe("snapping", () => {
  const other = { x: 500, y: 0, w: 300, h: 200 };
  it("snaps_move_right_edge_to_other_left", () => {
    const r = snapMove({ x: 196, y: 10, w: 300, h: 200 }, [other], 1);
    expect(r.rect).toEqual({ x: 200, y: 8, w: 300, h: 200 });
    expect(r.guides).toEqual([{ axis: "x", at: 500, from: 0, to: 208 }]);
  });
  it("threshold_scales_with_zoom", () => {
    expect(snapMove({ x: 196, y: 10, w: 300, h: 200 }, [other], 0.5).rect.y).toBe(0);
    expect(snapMove({ x: 195, y: 10, w: 300, h: 200 }, [other], 2).rect.x).toBe(192);
  });
  it("snaps_to_centre_line", () => {
    const r = snapMove({ x: 597, y: 0, w: 100, h: 100 }, [other], 1);
    expect(r.rect.x).toBe(600);
    expect(r.guides.some((g) => g.axis === "x" && g.at === 650)).toBe(true);
  });
  it("grid_when_no_others", () => {
    const r = snapMove({ x: 13, y: -5, w: 300, h: 200 }, [], 1);
    expect(r.rect).toEqual({ x: 16, y: -8, w: 300, h: 200 });
    expect(r.guides).toEqual([]);
  });
  it("ignores_non_finite_others", () => {
    const raw = { x: 13, y: -5, w: 300, h: 200 };
    const r = snapMove(raw, [{ x: NaN, y: 0, w: 1, h: 1 }], 1);
    expect(r).toEqual(snapMove(raw, [], 1));
    expect(Object.values(r.rect).every(Number.isFinite)).toBe(true);
  });
  it("resize_east_edge_snaps", () => {
    const r = snapResize({ x: 0, y: 0, w: 497, h: 203 }, "e", [other], 1);
    expect(r.rect).toEqual({ x: 0, y: 0, w: 500, h: 203 });
    expect(r.guides.map((g) => g.at)).toEqual([500]);
  });
  it("resize_west_edge_keeps_right_edge_fixed", () => {
    const r = snapResize({ x: 100, y: 0, w: 400, h: 200 }, "w", [{ x: 0, y: 300, w: 103, h: 50 }], 1);
    expect(r.rect).toEqual({ x: 103, y: 0, w: 397, h: 200 });
  });
  it("resize_never_below_min", () => {
    const r = snapResize({ x: 0, y: 0, w: 242, h: 200 }, "e", [{ x: 0, y: 300, w: 238, h: 50 }], 1);
    expect(r.rect.w).toBe(242);
  });
  it("resize_se_snaps_both_axes_independently", () => {
    const r = snapResize({ x: 0, y: 0, w: 497, h: 398 }, "se", [{ x: 500, y: 400, w: 100, h: 100 }], 1);
    expect(r.rect).toEqual({ x: 0, y: 0, w: 500, h: 400 });
    expect(r.guides).toHaveLength(2);
  });
});

describe("browser bring-into-view", () => {
  it("isFullZoom tolerates float noise only", () => {
    expect(isFullZoom(1)).toBe(true);
    expect(isFullZoom(0.99999)).toBe(true);
    expect(isFullZoom(1.0005)).toBe(true);
    expect(isFullZoom(0.99)).toBe(false);
  });
  it("bringIntoView centres the panel at zoom 1, fully inside", () => {
    const r = { x: 3000, y: -500, w: 800, h: 600 };
    const v = bringIntoView(r, area)!;
    expect(v.zoom).toBe(1);
    expect(insideArea(v, r, area)).toBe(true);
    expect(rectToScreen(v, r)).toEqual({ x: 400, y: 150, w: 800, h: 600 });
  });
  it("bringIntoView is null when the panel is larger than the area", () => {
    expect(bringIntoView({ x: 0, y: 0, w: 1700, h: 100 }, area)).toBeNull();
    expect(bringIntoView({ x: 0, y: 0, w: 100, h: 901 }, area)).toBeNull();
    expect(bringIntoView({ x: 0, y: 0, w: 1600, h: 900 }, area)).not.toBeNull();
  });
  it("shrinkToArea keeps the centre and leaves a margin", () => {
    const r = shrinkToArea({ x: 0, y: 0, w: 2000, h: 500 }, area, 20);
    expect(r).toEqual({ x: 220, y: 0, w: 1560, h: 500 });
    expect(shrinkToArea({ x: 5, y: 5, w: 100, h: 100 }, area, 20)).toEqual({ x: 5, y: 5, w: 100, h: 100 });
  });
});

describe("browserLive", () => {
  const base = { measured: true, busy: false, card: false, isFullscreen: false, anyFullscreen: false, inView: true };
  it("is live in view, at any zoom", () => expect(browserLive(base)).toBe(true));
  it("is not live while unmeasured, busy, a card or out of view", () => {
    expect(browserLive({ ...base, measured: false })).toBe(false);
    expect(browserLive({ ...base, busy: true })).toBe(false);
    expect(browserLive({ ...base, card: true })).toBe(false);
    expect(browserLive({ ...base, inView: false })).toBe(false);
  });
  it("fullscreen: only the fullscreen panel", () => {
    expect(browserLive({ ...base, anyFullscreen: true })).toBe(false);
    expect(browserLive({ ...base, anyFullscreen: true, isFullscreen: true, inView: false })).toBe(true);
  });
  it("page zoom is clamped to 0.25..5", () => {
    expect([browserPageZoom(0.1), browserPageZoom(1), browserPageZoom(9)]).toEqual([0.25, 1, 5]);
  });
});

describe("world layer", () => {
  it("the offset is the pan rounded to whole pixels", () => {
    expect(layerOffset({ pan_x: 10.4, pan_y: -3.6, zoom: 2 })).toEqual({ x: 10, y: -4 });
  });
  it("a rect in the layer has no pan; screen = layer + offset equals rectToScreen up to the rounding", () => {
    const v = { pan_x: 33.3, pan_y: -12.2, zoom: 0.5 };
    const r = { x: 100, y: 40, w: 300, h: 200 };
    const l = rectToLayer(v.zoom, r);
    expect(l).toEqual({ x: 50, y: 20, w: 150, h: 100 });
    const s = layerRectToScreen(l, layerOffset(v));
    const t = rectToScreen(v, r);
    expect(Math.abs(s.x - t.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(s.y - t.y)).toBeLessThanOrEqual(0.5);
    expect([s.w, s.h]).toEqual([t.w, t.h]);
  });
  it("zooming at an anchor keeps the point under it (layer * zoom + offset)", () => {
    const v = { pan_x: 40, pan_y: 20, zoom: 1 };
    const next = zoomAt(v, { x: 300, y: 200 }, 0.5);
    const o = layerOffset(next);
    const w = screenToWorld(v, { x: 300, y: 200 });
    expect(Math.abs(w.x * next.zoom + o.x - 300)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(w.y * next.zoom + o.y - 200)).toBeLessThanOrEqual(0.5);
  });
  it("the grid layer moves by the offset modulo one cell, never negative", () => {
    expect(gridOffset({ x: 31, y: -8 }, 24)).toEqual({ x: 7, y: 16 });
    expect(gridOffset({ x: -24, y: 48 }, 24)).toEqual({ x: 0, y: 0 });
    expect(gridOffset({ x: 5, y: 5 }, 0)).toEqual({ x: 0, y: 0 });
  });
});
