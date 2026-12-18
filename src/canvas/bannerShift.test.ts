import { describe, expect, it } from "vitest";
import { NO_SHIFT, syncBannerShift, unshiftedView } from "./bannerShift";

const v = (pan_y: number) => ({ pan_x: 5, pan_y, zoom: 1.25 });

describe("banner shift", () => {
  it("moves the pan up by the banner height and keeps x and zoom", () => {
    const r = syncBannerShift(v(12.345), NO_SHIFT, 30);
    expect(r.view).toEqual({ pan_x: 5, pan_y: 12.345 - 30, zoom: 1.25 });
    expect(r.state.applied).toBe(30);
  });

  it("show then hide returns to the exact original pan", () => {
    const original = v(0.1 + 0.2);
    const shown = syncBannerShift(original, NO_SHIFT, 31);
    const hidden = syncBannerShift(shown.view, shown.state, 0);
    expect(hidden.view.pan_y).toBe(original.pan_y);
    expect(hidden.state).toEqual(NO_SHIFT);
  });

  it("a banner that grows and shrinks in steps still returns exactly", () => {
    const a = syncBannerShift(v(7.7), NO_SHIFT, 30);
    const b = syncBannerShift(a.view, a.state, 60);
    const c = syncBannerShift(b.view, b.state, 0);
    expect(c.view.pan_y).toBe(7.7);
  });

  it("a pan made while the banner was up is kept, only the banner height goes back", () => {
    const a = syncBannerShift(v(10), NO_SHIFT, 30);
    const panned = { ...a.view, pan_y: a.view.pan_y - 100 };
    const b = syncBannerShift(panned, a.state, 0);
    expect(b.view.pan_y).toBe(10 - 30 - 100 + 30);
  });

  it("a workspace opened while a banner is up is compensated, and gets back to its original when it goes", () => {
    const other = v(-40);
    const onOpen = syncBannerShift(other, NO_SHIFT, 30);
    expect(onOpen.view.pan_y).toBe(-70);
    expect(syncBannerShift(onOpen.view, onOpen.state, 0).view.pan_y).toBe(-40);
  });

  it("the same height changes nothing; bad heights count as none", () => {
    const a = syncBannerShift(v(3), NO_SHIFT, 30);
    expect(syncBannerShift(a.view, a.state, 30).view).toBe(a.view);
    expect(syncBannerShift(v(3), NO_SHIFT, Number.NaN).view.pan_y).toBe(3);
  });

  it("a save while the banner is up stores the original pan", () => {
    const shown = syncBannerShift(v(0.1 + 0.2), NO_SHIFT, 31);
    expect(unshiftedView(shown.view, shown.state).pan_y).toBe(0.1 + 0.2);
    expect(unshiftedView(v(9), NO_SHIFT).pan_y).toBe(9);
  });

  it("pan by 50 while shown, then a save or the hide stores exactly original + 50", () => {
    const shown = syncBannerShift(v(10), NO_SHIFT, 30);
    const panned = { ...shown.view, pan_y: shown.view.pan_y + 50 };
    expect(unshiftedView(panned, shown.state).pan_y).toBe(60);
    expect(syncBannerShift(panned, shown.state, 0).view.pan_y).toBe(60);
  });

  it("a zoom that lands on the same pan_y is not reverted when the banner goes", () => {
    const shown = syncBannerShift(v(10), NO_SHIFT, 30);
    const zoomed = { ...shown.view, zoom: 2 };
    expect(syncBannerShift(zoomed, shown.state, 0).view).toEqual({ pan_x: 5, pan_y: -20 + 30, zoom: 2 });
    expect(unshiftedView(zoomed, shown.state).pan_y).toBe(10);
  });
});