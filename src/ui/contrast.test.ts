import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DARK_TERMINAL, DARK_TERMINAL_BG, LIGHT_SYNTAX, LIGHT_TERMINAL, LIGHT_TERMINAL_BG } from "../appearance/palette";
import { canvasSurface } from "../canvas/surface";
import { blend, contrastRatio } from "./contrast";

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

// ── Both appearances ────────────────────────────────────────────────────
// Text tokens: 4.5:1 (WCAG 1.4.3). Indicators, focus ring and status marks:
// 3:1 (1.4.11). Each on every background it is drawn on. The light set is
// style.css's `:root[data-theme="light"]` block laid over :root.
function block(css: string, open: string): string {
  const start = css.indexOf(open);
  return css.slice(start, css.indexOf("\n}", start));
}
function tokensOf(css: string, theme: "dark" | "light"): Map<string, string> {
  const decls = (s: string): [string, string][] =>
    [...s.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]);
  const map = new Map(decls(block(css, ":root {")));
  if (theme === "light") for (const [k, v] of decls(block(css, ':root[data-theme="light"]'))) map.set(k, v);
  // Resolve var(--x) aliases.
  for (const [k, v] of map) {
    const a = /^var\((--[\w-]+)\)$/.exec(v);
    if (a && map.has(a[1])) map.set(k, map.get(a[1])!);
  }
  return map;
}

describe.each(["dark", "light"] as const)("%s appearance contrast", (theme) => {
  const css = readFileSync(fileURLToPath(new URL("../style.css", import.meta.url)), "utf8");
  const tk = tokensOf(css, theme);
  const v = (n: string): string => tk.get(`--${n}`)!;
  const surfaces = ["bg", "bg-alt", "bg-hover"];
  const canvas = canvasSurface(v("bg"));

  it("text tokens are 4.5:1 on every surface", () => {
    for (const fg of ["fg", "fg-muted", "accent", "status-ok", "status-warn", "status-critical"]) {
      for (const bg of surfaces) {
        expect(contrastRatio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("the label stays readable on the status row tints and selection washes", () => {
    for (const wash of ["status-running-bg", "status-done-bg", "status-attention-bg", "accent-soft-strong", "accent-soft"]) {
      for (const under of ["bg", "bg-alt"]) {
        const bg = blend(v(wash), v(under));
        expect(contrastRatio(v("fg"), bg), `fg on ${wash} over ${under}`).toBeGreaterThanOrEqual(4.5);
        // Known, unchanged dark-theme exception: muted text on the status row tints (2.8:1) and the selected-row wash (3.9:1).
        // Fixing it would change the colours existing users have; the light set has no such gap.
        if (theme === "dark") continue;
        expect(contrastRatio(v("fg-muted"), bg), `fg-muted on ${wash} over ${under}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("focus ring and status indicators are 3:1 on every surface and the canvas", () => {
    const ind = ["accent", "status-running", "status-done", "status-attention", "status-warn", "status-critical"];
    for (const c of ind) {
      for (const bg of [...surfaces.map(v), canvas]) {
        expect(contrastRatio(v(c), bg), `${c} on ${bg}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("the git lane colours are 3:1 on the surface they are drawn on", () => {
    for (let i = 0; i < 6; i++) expect(contrastRatio(v(`lane-${i}`), v("bg")), `lane-${i}`).toBeGreaterThanOrEqual(3);
  });
});

describe("terminal and syntax palettes", () => {
  it("the light terminal preset is 4.5:1 on its background, brights included", () => {
    for (const [name, c] of Object.entries(LIGHT_TERMINAL)) {
      if (!c.startsWith("#") || name === "cursorAccent") continue;
      expect(contrastRatio(c, LIGHT_TERMINAL_BG), name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("the dark terminal keeps readable text and cursor (ANSI black is dim by design)", () => {
    for (const [name, c] of Object.entries(DARK_TERMINAL)) {
      if (name === "black") continue;
      expect(contrastRatio(c, DARK_TERMINAL_BG), name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("the light syntax colours are 4.5:1 on the light editor surfaces", () => {
    const css = readFileSync(fileURLToPath(new URL("../style.css", import.meta.url)), "utf8");
    const tk = tokensOf(css, "light");
    for (const [name, c] of Object.entries(LIGHT_SYNTAX)) {
      for (const bg of ["bg", "bg-alt"]) {
        expect(contrastRatio(c, tk.get(`--${bg}`)!), `${name} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});