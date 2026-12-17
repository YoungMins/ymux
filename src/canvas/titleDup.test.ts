import { describe, expect, it } from "vitest";
import { isDuplicateTitle } from "./titleDup";

describe("isDuplicateTitle", () => {
  it("is true only while the two titles are identical", () => {
    expect(isDuplicateTitle("repo", "repo")).toBe(true);
    // The pane's title changed after it was hidden: it must show again.
    expect(isDuplicateTitle("repo-2", "repo")).toBe(false);
    expect(isDuplicateTitle("file ●", "file")).toBe(false);
  });
  it("never hides an empty or missing title", () => {
    expect(isDuplicateTitle("", "")).toBe(false);
    expect(isDuplicateTitle(null, "x")).toBe(false);
  });
});
