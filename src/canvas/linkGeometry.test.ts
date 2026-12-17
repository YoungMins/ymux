import { describe, expect, it } from "vitest";
import { badgePoint, badgeText, badgeWidth, linkAnchors, linkPath } from "./linkGeometry";

describe("link geometry", () => {
  const R = { x: 0, y: 0, w: 100, h: 50 };
  it("anchors_right_middle_to_left_middle", () => {
    expect(linkAnchors(R, { x: 300, y: 100, w: 80, h: 40 })).toEqual({
      a: { x: 100, y: 25 }, b: { x: 300, y: 120 }, sa: "right", sb: "left",
    });
  });
  it("anchors_target_left", () => {
    expect(linkAnchors(R, { x: -300, y: 10, w: 100, h: 50 })).toEqual({
      a: { x: 0, y: 25 }, b: { x: -200, y: 35 }, sa: "left", sb: "right",
    });
  });
  it("anchors_target_below", () => {
    expect(linkAnchors(R, { x: 20, y: 200, w: 100, h: 50 })).toEqual({
      a: { x: 50, y: 50 }, b: { x: 70, y: 200 }, sa: "bottom", sb: "top",
    });
  });
  it("anchors_target_above", () => {
    expect(linkAnchors(R, { x: 20, y: -200, w: 100, h: 50 })).toEqual({
      a: { x: 50, y: 0 }, b: { x: 70, y: -150 }, sa: "top", sb: "bottom",
    });
  });
  it("anchors_overlap_keeps_right_to_left", () => {
    const r = linkAnchors(R, { x: 50, y: 20, w: 100, h: 50 });
    expect([r.sa, r.sb]).toEqual(["right", "left"]);
  });
  it("vertical_path_has_vertical_tangents", () => {
    expect(linkPath({ x: 0, y: 0 }, { x: 50, y: 200 }, "bottom", "top")).toBe("M 0 0 C 0 100 50 100 50 200");
    expect(linkPath({ x: 0, y: 0 }, { x: 50, y: -200 }, "top", "bottom")).toBe("M 0 0 C 0 -100 50 -100 50 -200");
  });
  it("badge_point_is_on_the_curve", () => {
    expect(badgePoint({ x: 0, y: 0 }, { x: 50, y: 200 }, "bottom", "top")).toEqual({ x: 25, y: 100 });
    // asymmetric: right -> top; B(.5) = (a + 3c1 + 3c2 + b) / 8
    const p = badgePoint({ x: 0, y: 0 }, { x: 200, y: 100 }, "right", "top");
    expect(p).toEqual({ x: 137.5, y: 12.5 }); // c1 (100,0), c2 (200,0)
  });
  it("path_uses_a_minimum_bend", () => {
    expect(linkPath({ x: 0, y: 0 }, { x: 10, y: 0 })).toBe("M 0 0 C 40 0 -30 0 10 0");
    expect(linkPath({ x: 0, y: 0 }, { x: 200, y: 50 })).toBe("M 0 0 C 100 0 100 50 200 50");
  });
  it("path_rounds_to_a_tenth", () => {
    expect(linkPath({ x: 0.04, y: 0.06 }, { x: 200.26, y: 50.04 })).toBe("M 0 0.1 C 100.2 0.1 100.1 50 200.3 50");
  });
  it("badge_point_and_text", () => {
    expect(badgePoint({ x: 0, y: 0 }, { x: 200, y: 50 })).toEqual({ x: 100, y: 25 });
    expect(badgeText({ rounds: 3, state: "idle" }, 10)).toBe("3/10");
  });

  it("badge_shows_infinity_for_unlimited_rounds", () => {
    expect(badgeText({ rounds: 3, state: "idle" }, 0)).toBe("3/∞");
    expect(badgeText({ rounds: 3, state: "idle" }, 0, true)).toBe("3/∞ ✎");
  });

  it("badge_marks_an_instruction", () => {
    expect(badgeText({ rounds: 3, state: "idle" }, 10)).toBe("3/10");
    expect(badgeText({ rounds: 3, state: "idle" }, 10, true)).toBe("3/10 ✎");
  });
});

describe("badgeWidth", () => {
  it("grows with the label and has a floor", () => {
    expect(badgeWidth("1")).toBe(26);
    expect(badgeWidth("3/10 ✎")).toBeGreaterThan(badgeWidth("3/10"));
  });
});
