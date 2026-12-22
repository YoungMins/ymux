// Colours that cannot come from CSS variables: the xterm.js theme and the
// editor's syntax colours. Pure.
//
// The principle: a light appearance only ever replaces colours the user has
// NOT chosen. A pane with its own background colour (`PaneSpec.bg_color`)
// keeps the dark terminal palette and that colour in either appearance; the
// light terminal preset applies only to panes on the untouched default.
// Syntax colours are replaced per field, only where the field still equals
// ytheme's built-in default. theme.toml itself is never read or rewritten here.

import type { SyntaxColors } from "../settings/types";
import type { Resolved } from "./appearance";

export const DARK_TERMINAL_BG = "#0b0f14";
export const LIGHT_TERMINAL_BG = "#faf9f5";

export type TerminalColours = Record<string, string>;

/// The dark terminal palette: exactly what ymux has always used.
export const DARK_TERMINAL: TerminalColours = {
  foreground: "#d6deeb",
  cursor: "#7fdbca",
  black: "#000000",
  red: "#ef6b73",
  green: "#8ae234",
  yellow: "#f3d64e",
  blue: "#7aa6da",
  magenta: "#c397d8",
  cyan: "#70c0ba",
  white: "#eaeaea",
};

/// Light preset, on the light token set's `--bg`. Every colour, brights included (xterm's own brights are tuned
/// for dark and vanish on a light ground), is at least 4.5:1 on `LIGHT_TERMINAL_BG`
/// (contrast.test.ts).
export const LIGHT_TERMINAL: TerminalColours = {
  foreground: "#262521",
  cursor: "#0a6b62",
  cursorAccent: "#faf9f5",
  selectionBackground: "rgba(10, 107, 98, 0.25)",
  black: "#262521",
  red: "#c4202c",
  green: "#15803d",
  yellow: "#7d4e00",
  blue: "#0550ae",
  magenta: "#8250df",
  cyan: "#0e7490",
  white: "#5c594f",
  brightBlack: "#5c594f",
  brightRed: "#a40e26",
  brightGreen: "#116329",
  brightYellow: "#6f4400",
  brightBlue: "#0969da",
  brightMagenta: "#6639ba",
  brightCyan: "#1b7c83",
  brightWhite: "#3f3c34",
};

/// A pane's background when it has no colour of its own.
export function defaultTerminalBg(r: Resolved): string {
  return r === "light" ? LIGHT_TERMINAL_BG : DARK_TERMINAL_BG;
}

/// The background a pane paints: its own colour, else the default for `r`.
export function paneBackground(bgColor: string | null | undefined, r: Resolved): string {
  return bgColor || defaultTerminalBg(r);
}

/// The xterm.js theme for a pane. Only a pane on the default background gets
/// the light preset.
export function terminalTheme(bgColor: string | null | undefined, r: Resolved): TerminalColours {
  const light = r === "light" && !bgColor;
  return { background: paneBackground(bgColor, r), ...(light ? LIGHT_TERMINAL : DARK_TERMINAL) };
}

/// Light counterparts of ytheme's default syntax colours (>= 4.5:1 on the
/// light editor background, contrast.test.ts).
export const LIGHT_SYNTAX: SyntaxColors = {
  keyword: "#7b3fc4",
  string: "#8a4b08",
  comment: "#586868",
  number: "#b03d12",
  function: "#1d4ed8",
  type_name: "#7d4e00",
  variable: "#262521",
  punctuation: "#0a6b62",
};

const same = (a: unknown, b: string): boolean => typeof a === "string" && a.trim().toLowerCase() === b.toLowerCase();

/// The syntax colours to draw with. In light, every field the user left at
/// ytheme's default (or did not set) takes the light counterpart; a field the
/// user changed is theirs and is kept. Dark returns the input untouched.
export function syntaxFor(
  syntax: Partial<SyntaxColors> | null,
  defaults: SyntaxColors,
  r: Resolved,
): Partial<SyntaxColors> | null {
  if (r !== "light") return syntax;
  const out: Partial<SyntaxColors> = { ...(syntax ?? {}) };
  for (const f of Object.keys(defaults) as (keyof SyntaxColors)[]) {
    const v = out[f];
    if (v === undefined || v === null || same(v, defaults[f])) out[f] = LIGHT_SYNTAX[f];
  }
  return out;
}

/// xterm's `minimumContrastRatio`: 4.5 on the light preset, so 256-colour and
/// truecolor output from TUIs that assume a dark background stays readable; 1
/// (off, today's value) for dark and for any pane with its own background.
/// Faint (SGR 2) text is not covered: xterm dims after adjusting (see
/// contrast.test.ts).
export function terminalMinContrast(bgColor: string | null | undefined, r: Resolved): number {
  return r === "light" && !bgColor ? 4.5 : 1;
}
