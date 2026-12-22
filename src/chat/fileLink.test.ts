import { describe, expect, it } from "vitest";
import { codePath, fileLink } from "./fileLink";

describe("file references", () => {
  it("opens local paths without their suffix", () => {
    const cases: [string, string][] = [
      ["src/a.ts", "src/a.ts"],
      ["src/a.ts:12", "src/a.ts"],
      ["a.rs:12:5", "a.rs"],
      ["../a.py#L12", "../a.py"],
      ["a.ts#L3-L9", "a.ts"],
      ["docs/a.md#setup", "docs/a.md"],
      ["/etc/hosts", "/etc/hosts"],
      ["C:\\repo\\a.ts:4", "C:\\repo\\a.ts"],
      ["./C:/repo/a%20b.ts", "C:/repo/a b.ts"],
      ["C:%5Crepo%5Ca.ts", "C:\\repo\\a.ts"],
      ["LICENSE", "LICENSE"],
    ];
    for (const [href, path] of cases) expect(fileLink(href), href).toBe(path);
  });

  it("refuses UNC, schemes, controls and non-files", () => {
    for (const href of [
      "\\\\server\\share\\a.ts",
      "//server/a.ts",
      "%5C%5Cserver%5Ca.ts",
      "%2F%2Fserver/a.ts",
      "file:///etc/passwd",
      "file:a.txt",
      "http://x.test/a.ts",
      "javascript:alert(1)",
      "mailto:a@b.co",
      "vscode://x",
      "tel:123",
      "localhost:3000",
      "a.ts%00",
      "a%0Ab.ts",
      "C:a.ts",
      "C:/a.ts:stream",
      "#top",
      "",
      "/",
      "%zz",
    ]) {
      expect(fileLink(href), href).toBeNull();
    }
  });

  it("links inline code only when it is one path", () => {
    expect(codePath("src/chat/ChatView.ts:12")).toBe("src/chat/ChatView.ts");
    expect(codePath("main.rs(4,2)")).toBe("main.rs");
    expect(codePath("app/(group)/page.tsx")).toBe("app/(group)/page.tsx");
    expect(codePath('"my dir/a.ts"')).toBe("my dir/a.ts");
    expect(codePath("D:\\x\\y")).toBe("D:\\x\\y");
    expect(codePath("./bin/run")).toBe("./bin/run");
    expect(codePath("src/chat/")).toBe("src/chat/");
    for (const code of ["npm test", "console.log", "process.env", "a.map()", "foo", "v1.2", "--out=dist/x", "src/*.ts", "//server/x", "https://x.test/a.ts", "a || b", "origin/main", "text/html", "and/or", "@types/node"]) {
      expect(codePath(code), code).toBeNull();
    }
  });
});
