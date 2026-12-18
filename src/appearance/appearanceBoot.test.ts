import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APPEARANCE_STORAGE_KEY, THEME_ATTRIBUTE } from "./appearance";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("pre-paint appearance script", () => {
  it("agrees with the module on the storage key, attribute and OS query", () => {
    const boot = read("../../public/appearance-boot.js");
    expect(boot).toContain(`"${APPEARANCE_STORAGE_KEY}"`);
    expect(boot).toContain(`"${THEME_ATTRIBUTE}"`);
    expect(boot).toContain("prefers-color-scheme: light");
  });

  it("runs from <head>, before the app module", () => {
    const html = read("../../index.html");
    expect(html.indexOf("/appearance-boot.js")).toBeGreaterThan(-1);
    expect(html.indexOf("/appearance-boot.js")).toBeLessThan(html.indexOf("/src/main.ts"));
  });
});
describe("window theme permission", () => {
  it("is granted to the main window's capability only", () => {
    const cap = JSON.parse(read("../../src-tauri/capabilities/default.json"));
    expect(cap.windows).toEqual(["main"]);
    expect(cap.permissions).toContain("core:window:allow-set-theme");
  });
});
