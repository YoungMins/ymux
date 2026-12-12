import { describe, it, expect } from "vitest";
import { needsHandBack } from "./focusHandoff";

describe("needsHandBack", () => {
  it("is true only for the child that holds focus", () => {
    expect(needsHandBack({ child: "a" }, "a")).toBe(true);
    expect(needsHandBack({ child: "a" }, "b")).toBe(false);
  });
  it("is false when main or nobody holds focus", () => {
    expect(needsHandBack("main", "a")).toBe(false);
    expect(needsHandBack(null, "a")).toBe(false);
  });
});
