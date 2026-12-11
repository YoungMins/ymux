import { describe, it, expect } from "vitest";
import { extensionOf, fileOpenTarget, imageBlobType } from "./fileOpenTarget";

describe("fileOpenTarget", () => {
  const table: [string, string][] = [
    ["C:\\pics\\a.png", "image"],
    ["/x/a.JPG", "image"],
    ["/x/a.jpeg", "image"],
    ["/x/a.gif", "image"],
    ["/x/a.webp", "image"],
    ["/x/a.bmp", "image"],
    ["/x/a.ico", "image"],
    ["/x/a.svg", "image"],
    ["/x/a.avif", "image"],
    ["/x/index.html", "html"],
    ["C:\\site\\PAGE.HTM", "html"],
    ["/x/a.txt", "default"],
    ["/x/a.md", "default"],
    ["/x/a.exe", "default"],
    ["/x/archive.png.zip", "default"],
    ["/x/noext", "default"],
    ["/x/.png", "default"],
    ["/x.png/file", "default"],
    ["/x/a.html.bak", "default"],
    ["", "default"],
  ];
  for (const [path, want] of table) {
    it(`${JSON.stringify(path)} -> ${want}`, () => {
      expect(fileOpenTarget(path)).toBe(want);
    });
  }

  it("extensionOf reads the last segment only", () => {
    expect(extensionOf("/a.b/c")).toBe("");
    expect(extensionOf("C:\\a.b\\c.D")).toBe("d");
  });

  it("only svg needs a blob type", () => {
    expect(imageBlobType("/x/a.SVG")).toBe("image/svg+xml");
    expect(imageBlobType("/x/a.png")).toBe("");
  });
});
