import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DARK_TERMINAL, DARK_TERMINAL_BG, LIGHT_SYNTAX, LIGHT_TERMINAL, LIGHT_TERMINAL_BG } from "../appearance/palette";
import { canvasSurface } from "../canvas/surface";
import { blend, contrastRatio, parseColour } from "./contrast";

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

  it("text on the status row tints and the selected-row wash is 4.5:1", () => {
    // The fills the rows really draw: the workspace row tints are 18/16% of the
    // status colour (running/done) and the attention token; the pane row 14%.
    const over = (c: string, a: number, under: string): string => blend(`rgba(${parseColour(c)!.slice(0, 3).join(",")},${a})`, under);
    for (const under of ["bg", "bg-alt"]) {
      const u = v(under);
      const fills = [
        over(v("status-running"), 0.18, u),
        over(v("status-done"), 0.16, u),
        blend(v("status-attention-bg"), u),
        over(v("status-attention"), 0.14, u),
        blend(v("accent-soft"), u),
        blend(v("accent-soft-strong"), u),
      ];
      for (const fill of fills) {
        expect(contrastRatio(v("fg"), fill), `fg on ${fill}`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(v("fg-muted-tint"), fill), `fg-muted-tint on ${fill}`).toBeGreaterThanOrEqual(4.5);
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

  it("status words, diff counts and tool kinds are 4.5:1 where the light set prints them as text", () => {
    if (theme !== "light") return;
    for (const c of ["status-done", "status-attention", "git-add", ...[0, 1, 2, 3, 4, 5].map((i) => `lane-${i}`)]) {
      for (const bg of surfaces) expect(contrastRatio(v(c), v(bg)), `${c} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("chat text is 4.5:1 on every chat surface", () => {
    expect(contrastRatio(v("chat-user-fg"), v("chat-user-bg"))).toBeGreaterThanOrEqual(7);
    const grounds = ["bg", "chat-code-bg", "chat-list-bg", "chat-row-alt", "chat-list-head"];
    for (const fg of ["chat-agent-fg", "chat-cmd-fg", "chat-cmd-strong", "chat-code-fg", "git-add", "accent"]) {
      for (const bg of grounds) expect(contrastRatio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    // Tool names in their kind colour, the failure word and the removed count: never on a header row.
    for (const fg of ["lane-0", "lane-1", "lane-2", "lane-3", "lane-4", "status-attention", "status-critical"]) {
      for (const bg of grounds.slice(0, 4)) expect(contrastRatio(v(fg), v(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("diff text on the added and removed row tints is 4.5:1 in the agent colour", () => {
    // The status red itself is not (dark list surface): only the sign and the tint are coloured.
    for (const bg of ["chat-list-bg", "chat-code-bg"]) {
      for (const tint of ["status-done-soft", "status-critical-soft"]) {
        const row = blend(v(tint), v(bg));
        expect(contrastRatio(v("chat-agent-fg"), row), `${tint} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        const sign = tint === "status-done-soft" ? "git-add" : "status-critical";
        expect(contrastRatio(v(sign), row), `${sign} sign on ${bg}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("the chat's neutral focus edge and the table header line are 3:1", () => {
    // The edge also outlines the selected chat panel, against the canvas and its title bar.
    for (const bg of [...["bg", "bg-alt", "bg-hover", "chat-code-bg", "chat-list-bg"].map(v), canvas]) {
      expect(contrastRatio(v("chat-edge-focus"), bg), `chat-edge-focus on ${bg}`).toBeGreaterThanOrEqual(3);
    }
    expect(contrastRatio(v("lane-4"), v("chat-list-head"))).toBeGreaterThanOrEqual(3);
  });

  it("lists stand off the ground, and their header rows off the list", () => {
    const [list, head] = theme === "dark" ? [1.2, 1.15] : [1.1, 1.15];
    expect(contrastRatio(v("chat-list-bg"), v("bg"))).toBeGreaterThanOrEqual(list);
    expect(contrastRatio(v("chat-list-head"), v("chat-list-bg"))).toBeGreaterThanOrEqual(head);
  });
});

describe("terminal and syntax palettes", () => {
  it("each terminal background is its appearance's --bg", () => {
    const css = readFileSync(fileURLToPath(new URL("../style.css", import.meta.url)), "utf8");
    expect(tokensOf(css, "light").get("--bg")).toBe(LIGHT_TERMINAL_BG);
    expect(tokensOf(css, "dark").get("--bg")).toBe(DARK_TERMINAL_BG);
  });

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

  it("faint (SGR 2) text on the light preset stays 3:1 (minimumContrastRatio does not cover it)", () => {
    // xterm applies the faint alpha after its contrast adjustment, so the
    // foreground drawn at half opacity is the floor: recorded, not fixed.
    const faint = blend(`rgba(${parseColour(LIGHT_TERMINAL.foreground)!.slice(0, 3).join(",")},0.5)`, LIGHT_TERMINAL_BG);
    expect(contrastRatio(faint, LIGHT_TERMINAL_BG)).toBeGreaterThanOrEqual(3);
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