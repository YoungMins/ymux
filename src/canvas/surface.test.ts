// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applyCanvasSurface, canvasDots, canvasSurface } from "./surface";

const lum = (hex: string): number => {
  const n = parseInt(hex.slice(1), 16);
  return (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
};

describe("canvasSurface", () => {
  it("lightens a dark theme by about 8%", () => {
    expect(canvasSurface("#000000")).toBe("#141414");
    expect(lum(canvasSurface("#0b0f14"))).toBeGreaterThan(lum("#0b0f14"));
  });
  it("darkens a light theme by about 6%", () => {
    expect(canvasSurface("#ffffff")).toBe("#f0f0f0");
    expect(lum(canvasSurface("#fdf6e3"))).toBeLessThan(lum("#fdf6e3"));
  });
  it("accepts short hex and falls back on junk", () => {
    expect(canvasSurface("#000")).toBe("#141414");
    expect(canvasSurface("nonsense")).toBe(canvasSurface("#0b0f14"));
  });
  it("dots contrast with the surface on both kinds", () => {
    const d = canvasSurface("#0b0f14");
    expect(lum(canvasDots(d))).toBeGreaterThan(lum(d));
    const l = canvasSurface("#ffffff");
    expect(lum(canvasDots(l))).toBeLessThan(lum(l));
  });
  it("applies both variables", () => {
    const el = document.createElement("div");
    applyCanvasSurface(el, "#000000");
    expect(el.style.getPropertyValue("--canvas-bg")).toBe("#141414");
    expect(el.style.getPropertyValue("--canvas-dots")).not.toBe("");
  });
});
