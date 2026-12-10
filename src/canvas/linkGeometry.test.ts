import { describe, expect, it } from "vitest";
import { badgePoint, badgeText, linkAnchors, linkPath } from "./linkGeometry";

describe("link geometry", () => {
  it("anchors_right_middle_to_left_middle", () => {
    expect(linkAnchors({ x: 0, y: 0, w: 100, h: 50 }, { x: 300, y: 100, w: 80, h: 40 })).toEqual({
      a: { x: 100, y: 25 },
      b: { x: 300, y: 120 },
    });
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

  it("badge_marks_an_instruction", () => {
    expect(badgeText({ rounds: 3, state: "idle" }, 10)).toBe("3/10");
    expect(badgeText({ rounds: 3, state: "idle" }, 10, true)).toBe("3/10 ✎");
  });
});
