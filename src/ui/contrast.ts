/// WCAG 2.x relative luminance and contrast ratio for `#rrggbb` colours.
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/// `#rrggbb` or `rgb(a)(r, g, b[, a])` as [r, g, b, alpha], or null.
export function parseColour(s: string): [number, number, number, number] | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(s.trim());
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(s.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : null;
}

/// `top` (a colour with alpha) painted over the opaque `under`, as `#rrggbb`.
export function blend(top: string, under: string): string {
  const t = parseColour(top);
  const u = parseColour(under);
  if (!t || !u) throw new Error(`cannot blend ${top} over ${under}`);
  const mix = (i: number): string =>
    Math.round(t[i] * t[3] + u[i] * (1 - t[3]))
      .toString(16)
      .padStart(2, "0");
  return `#${mix(0)}${mix(1)}${mix(2)}`;
}
