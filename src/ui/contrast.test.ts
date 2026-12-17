import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contrastRatio } from "./contrast";

describe("contrastRatio", () => {
  it("matches the WCAG reference values", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 1);
  });
});

describe("default theme contrast (WCAG 1.4.3)", () => {
  const css = readFileSync(fileURLToPath(new URL("../style.css", import.meta.url)), "utf8");
  const root = css.slice(css.indexOf(":root"), css.indexOf("}", css.indexOf(":root")));
  const token = (name: string): string => root.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))![1];

  it("keeps --fg-muted at 4.5:1 on every surface it sits on", () => {
    for (const bg of ["bg", "bg-alt", "bg-hover"]) {
      expect(contrastRatio(token("fg-muted"), token(bg))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps the body text and accent readable", () => {
    expect(contrastRatio(token("fg"), token("bg"))).toBeGreaterThanOrEqual(7);
    expect(contrastRatio(token("accent"), token("bg-hover"))).toBeGreaterThanOrEqual(4.5);
  });
});
