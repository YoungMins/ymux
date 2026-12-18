import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const FILES = ["../style.css", "../manager/manager.css", "../sidepanel/sidepanel.css", "../tokenmonitor/tokenmonitor.css", "../onboarding/onboarding.css"];
const css = read("../style.css");
const rootBlock = css.slice(css.indexOf(":root"), css.indexOf("\n}", css.indexOf(":root")));
const rootVars = new Map([...rootBlock.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
// Everything outside :root, comments removed.
const rules = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/:root\s*\{[^}]*\}/, "");

describe("design tokens", () => {
  it("every z-index is a --z-* layer", () => {
    for (const f of FILES) {
      for (const m of rules(read(f)).matchAll(/z-index:\s*([^;}]+)/g)) {
        expect(m[1].trim(), `${f}: z-index ${m[1]}`).toMatch(/^var\(--z-[\w-]+\)$/);
      }
    }
  });

  it("every token a rule uses is defined in :root", () => {
    for (const f of FILES) {
      for (const m of rules(read(f)).matchAll(/var\((--(?:fs|sp|r|z|shadow)-[\w-]+)/g)) {
        expect(rootVars.has(m[1]), `${f}: ${m[1]}`).toBe(true);
      }
    }
  });

  it("keeps the layers in their old stacking order", () => {
    const order = [
      "below", "base", "lifted", "handle", "flag", "bar", "banner", "modal-backdrop", "modal",
      "compare-toast", "review", "palette-backdrop", "palette", "notice", "menu", "toast", "popover",
      "timeline", "canvas-overlay", "canvas-band", "canvas-minimap", "canvas-chrome",
    ].map((n) => Number(rootVars.get(`--z-${n}`)));
    expect(order.every((v) => Number.isFinite(v))).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("uses no off-scale font sizes (9-15px) outside :root", () => {
    for (const f of FILES) expect(rules(read(f)), f).not.toMatch(/font-size:\s*(?:9|1[0-5])(?:\.\d+)?px/);
  });

  const rgb = (hex: string): string => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ");
  it("derives each wash from the colour it tints", () => {
    const pairs: [string, string][] = [
      ["--accent-soft", "--accent"], ["--accent-soft-strong", "--accent"], ["--accent-edge", "--accent"],
      ["--warn-edge", "--status-warn"], ["--info-soft", "--status-running"],
      ["--status-done-soft", "--status-done"], ["--status-critical-soft", "--status-critical"],
    ];
    for (const [wash, base] of pairs) {
      expect(rootVars.get(wash), wash).toContain(`rgba(${rgb(rootVars.get(base)!)},`);
    }
  });
});
