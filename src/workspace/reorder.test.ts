import { describe, it, expect } from "vitest";
import { insertIndexFromMidpoints } from "./reorder";

describe("insertIndexFromMidpoints", () => {
  it("returns 0 above the first row's midpoint", () => {
    expect(insertIndexFromMidpoints([10, 30, 50], 5)).toBe(0);
    expect(insertIndexFromMidpoints([10, 30, 50], 10)).toBe(0);
  });

  it("returns the index of the first row whose midpoint is below y", () => {
    expect(insertIndexFromMidpoints([10, 30, 50], 11)).toBe(1);
    expect(insertIndexFromMidpoints([10, 30, 50], 31)).toBe(2);
  });

  it("returns the list length past the last row", () => {
    expect(insertIndexFromMidpoints([10, 30, 50], 60)).toBe(3);
  });

  it("returns 0 for an empty list", () => {
    expect(insertIndexFromMidpoints([], 42)).toBe(0);
  });
});
