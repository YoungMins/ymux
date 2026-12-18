// Chrome appearance: Dark (default), Light, or Match system. The choice lives
// in `Config::appearance` (backend, merge_layouts_from); the resolved result
// is the `data-theme` attribute on <html>, which style.css's light token set
// selects. localStorage mirrors the choice so `public/appearance-boot.js` can
// set the attribute before the first paint (appearance.test.ts keeps the two
// in step). Terminals, editors and canvases subscribe with `onAppearanceChange`.

import { setWindowTheme, windowThemeFor } from "./windowTheme";

export type Appearance = "dark" | "light" | "system";
export type Resolved = "dark" | "light";

export const APPEARANCE_STORAGE_KEY = "ymux.appearance";
export const THEME_ATTRIBUTE = "data-theme";
const LIGHT_QUERY = "(prefers-color-scheme: light)";

/// Anything unknown (also "" from a config that never chose) is dark.
export function normalizeAppearance(value: unknown): Appearance {
  return value === "light" || value === "system" ? value : "dark";
}

export function resolveAppearance(pref: Appearance, systemIsLight: boolean): Resolved {
  return pref === "light" || (pref === "system" && systemIsLight) ? "light" : "dark";
}

let pref: Appearance = "dark";
let resolved: Resolved = "dark";
let query: MediaQueryList | null = null;
let windowGen = 0;
const listeners = new Set<(r: Resolved) => void>();

function systemIsLight(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(LIGHT_QUERY).matches
    : false;
}

function onSystemChange(): void {
  settle();
}

function settle(): void {
  const next = resolveAppearance(pref, systemIsLight());
  document.documentElement.setAttribute(THEME_ATTRIBUTE, next);
  if (next === resolved) return;
  resolved = next;
  for (const cb of listeners) cb(next);
}

/// Apply the saved choice (a config value). Live: also follows the OS while
/// the choice is "system".
export function applyAppearance(value: unknown): void {
  pref = normalizeAppearance(value);
  try {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, pref);
  } catch {
    /* localStorage unavailable: the next start paints dark first */
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    if (!query) query = window.matchMedia(LIGHT_QUERY);
    query.removeEventListener("change", onSystemChange);
    if (pref === "system") query.addEventListener("change", onSystemChange);
  }
  settle();
  // While the window theme is forced, the OS media query may follow it; handing
  // the theme back to the OS (null) and reading again finds the real setting.
  const mine = ++windowGen;
  void setWindowTheme(windowThemeFor(pref)).then(() => {
    if (mine === windowGen && pref === "system") settle();
  });
}

export function currentAppearance(): Appearance {
  return pref;
}

/// What is on screen right now: "dark" or "light".
export function resolvedAppearance(): Resolved {
  return resolved;
}

/// Called when the resolved appearance changes (a choice or an OS change).
export function onAppearanceChange(cb: (r: Resolved) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
