import { describe, it, expect } from "vitest";
import { isPreviewUrl } from "./previewUrl";

describe("isPreviewUrl", () => {
  it("accepts the server's shape only", () => {
    expect(isPreviewUrl("http://127.0.0.1:4242/abc/index.html")).toBe(true);
    expect(isPreviewUrl("http://127.0.0.1/abc")).toBe(false);
    expect(isPreviewUrl("https://127.0.0.1:4242/abc")).toBe(false);
    expect(isPreviewUrl("http://localhost:4242/abc")).toBe(false);
    expect(isPreviewUrl("https://example.com/")).toBe(false);
    expect(isPreviewUrl("not a url")).toBe(false);
    expect(isPreviewUrl(null)).toBe(false);
    expect(isPreviewUrl("")).toBe(false);
  });
});
