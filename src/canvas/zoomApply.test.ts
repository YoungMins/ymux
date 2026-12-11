import { describe, expect, it } from "vitest";
import { zoomAction } from "./zoomApply";

const base = { shown: true, wheeling: false, hasBox: true, appliedZoom: 1, zoom: 1.5 };

describe("zoomAction", () => {
  it("applies a changed zoom", () => expect(zoomAction(base)).toBe("apply"));
  it("keeps an applied zoom", () => expect(zoomAction({ ...base, zoom: 1 })).toBe("keep"));
  it("defers panels that are not shown", () =>
    expect(zoomAction({ ...base, shown: false })).toBe("defer"));
  it("tracks with a transform during a wheel gesture", () =>
    expect(zoomAction({ ...base, wheeling: true })).toBe("track"));
  it("applies during a wheel when nothing was applied yet", () => {
    expect(zoomAction({ ...base, wheeling: true, appliedZoom: NaN })).toBe("apply");
    expect(zoomAction({ ...base, wheeling: true, hasBox: false })).toBe("apply");
  });
  it("applies once a gesture ended", () =>
    expect(zoomAction({ ...base, wheeling: false })).toBe("apply"));
});
