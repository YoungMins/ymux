import { describe, expect, it } from "vitest";
import { shouldResume } from "./autoResume";

describe("shouldResume", () => {
  it("defaults to true when the field is absent or the workspace unknown", () => {
    expect(shouldResume({})).toBe(true);
    expect(shouldResume(undefined)).toBe(true);
  });
  it("follows an explicit value", () => {
    expect(shouldResume({ auto_resume: true })).toBe(true);
    expect(shouldResume({ auto_resume: false })).toBe(false);
  });
});
