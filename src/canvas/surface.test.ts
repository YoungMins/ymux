// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applyCanvasSurface, canvasDots, canvasSurface, parseColourInput, resolveCanvasLook, validColour } from "./surface";

describe("parseColourInput", () => {
  it("expands #rgb, adds a missing #, and rejects what is not a colour", () => {
    expect(parseColourInput("#FFF")).toBe("#ffffff");
    expect(parseColourInput("f80")).toBe("#ff8800");
    expect(parseColourInput(" AABBCC ")).toBe("#aabbcc");
    expect(parseColourInput("  ")).toBe("");
    for (const bad of ["red", "#12345g", "#1234", "#1234567"]) expect(parseColourInput(bad)).toBeNull();
  });
});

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

describe("canvas settings", () => {
  it("validates #rrggbb only", () => {
    expect(validColour("#AABBCC")).toBe("#aabbcc");
    expect(validColour(" #112233 ")).toBe("#112233");
    for (const bad of ["", "#fff", "red", "#12345g", "112233", "#1234567", undefined]) expect(validColour(bad)).toBe("");
  });
  it("defaults to the theme-derived look", () => {
    expect(resolveCanvasLook("#000000")).toEqual({ bg: "#141414", dots: canvasDots("#141414"), shadow: true });
  });
  it("uses a custom background and derives the dots from it", () => {
    const l = resolveCanvasLook("#000000", { canvas_bg: "#ffffff" });
    expect(l.bg).toBe("#ffffff");
    expect(l.dots).toBe(canvasDots("#ffffff"));
  });
  it("an invalid colour means auto", () => {
    expect(resolveCanvasLook("#000000", { canvas_bg: "blue", canvas_grid_color: "x" })).toEqual(resolveCanvasLook("#000000"));
  });
  it("custom dot colour, grid off and shadow off", () => {
    expect(resolveCanvasLook("#000000", { canvas_grid_color: "#ff0000" }).dots).toBe("#ff0000");
    expect(resolveCanvasLook("#000000", { canvas_grid: false, canvas_grid_color: "#ff0000" }).dots).toBeNull();
    expect(resolveCanvasLook("#000000", { canvas_shadow: false }).shadow).toBe(false);
  });
  it("applies grid-off and shadow-off variables, and clears them again", () => {
    const el = document.createElement("div");
    applyCanvasSurface(el, "#000000", { canvas_grid: false, canvas_shadow: false });
    expect(el.style.getPropertyValue("--canvas-dots")).toBe("transparent");
    expect(el.style.getPropertyValue("--canvas-shadow")).toBe("none");
    applyCanvasSurface(el, "#000000", {});
    expect(el.style.getPropertyValue("--canvas-dots")).not.toBe("transparent");
    expect(el.style.getPropertyValue("--canvas-shadow")).toBe("");
  });
});
