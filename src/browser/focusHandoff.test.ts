import { describe, it, expect } from "vitest";
import { needsHandBack, shouldRefocus } from "./focusHandoff";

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

describe("shouldRefocus", () => {
  const a = { id: "a" } as unknown as Element;
  const b = { id: "b" } as unknown as Element;
  const body = { id: "body" } as unknown as Element;
  it("refocuses when focus did not move or nothing real holds it", () => {
    expect(shouldRefocus(a, a, body)).toBe(true);
    expect(shouldRefocus(a, null, body)).toBe(true);
    expect(shouldRefocus(a, body, body)).toBe(true);
  });
  it("never overrides a focus the page set meanwhile", () => {
    expect(shouldRefocus(a, b, body)).toBe(false);
    expect(shouldRefocus(body, b, body)).toBe(false);
  });
});
