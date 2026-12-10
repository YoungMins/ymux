// Pure colours for the canvas surface, derived from the theme background so
// panels (which use the theme background) stand out against it.

const FALLBACK = "#0b0f14";
const DARK_LIGHTEN = 0.08;
const LIGHT_DARKEN = 0.06;
const DOT_SHIFT = 0.22;

type Rgb = [number, number, number];

function parseHex(s: string): Rgb | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb;
}

const toHex = (c: Rgb): string =>
  "#" + c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, "0")).join("");

const mix = (c: Rgb, target: number, amount: number): Rgb =>
  c.map((v) => v + (target - v) * amount) as Rgb;

/** Perceived brightness, 0..1. */
function luma(c: Rgb): number {
  return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
}

/** Surface colour: lighter by ~8% on a dark theme, darker by ~6% on a light one. */
export function canvasSurface(themeBg: string): string {
  const c = parseHex(themeBg) ?? parseHex(FALLBACK)!;
  return toHex(luma(c) < 0.5 ? mix(c, 255, DARK_LIGHTEN) : mix(c, 0, LIGHT_DARKEN));
}

/** Dot-grid colour with visible contrast against `surface`. */
export function canvasDots(surface: string): string {
  const c = parseHex(surface) ?? parseHex(FALLBACK)!;
  return toHex(luma(c) < 0.5 ? mix(c, 255, DOT_SHIFT) : mix(c, 0, DOT_SHIFT));
}

/** Sets --canvas-bg / --canvas-dots on `target` from the theme's `--bg`. */
export function applyCanvasSurface(target: HTMLElement, themeBg?: string): void {
  const bg =
    themeBg ?? (getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || FALLBACK);
  const surface = canvasSurface(bg);
  target.style.setProperty("--canvas-bg", surface);
  target.style.setProperty("--canvas-dots", canvasDots(surface));
}
