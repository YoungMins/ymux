// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  applyAppearance,
  normalizeAppearance,
  onAppearanceChange,
  resolveAppearance,
  resolvedAppearance,
  APPEARANCE_STORAGE_KEY,
  THEME_ATTRIBUTE,
} from "./appearance";
import { DARK_TERMINAL, LIGHT_SYNTAX, LIGHT_TERMINAL, defaultTerminalBg, syntaxFor, terminalMinContrast, terminalTheme } from "./palette";
import { DEFAULT_SYNTAX } from "../editor/theme";

describe("appearance choice", () => {
  it("reads anything unknown as dark and only light/system otherwise", () => {
    for (const v of ["", "dark", "x", undefined, null, 3]) expect(normalizeAppearance(v)).toBe("dark");
    expect(normalizeAppearance("light")).toBe("light");
    expect(normalizeAppearance("system")).toBe("system");
  });

  it("resolves system by the OS preference", () => {
    expect(resolveAppearance("dark", true)).toBe("dark");
    expect(resolveAppearance("light", false)).toBe("light");
    expect(resolveAppearance("system", true)).toBe("light");
    expect(resolveAppearance("system", false)).toBe("dark");
  });

  it("applies live: attribute, storage and a change notification", () => {
    const seen: string[] = [];
    const off = onAppearanceChange((r) => seen.push(r));
    applyAppearance("light");
    expect(document.documentElement.getAttribute(THEME_ATTRIBUTE)).toBe("light");
    expect(localStorage.getItem(APPEARANCE_STORAGE_KEY)).toBe("light");
    expect(resolvedAppearance()).toBe("light");
    applyAppearance("light");
    applyAppearance("");
    expect(document.documentElement.getAttribute(THEME_ATTRIBUTE)).toBe("dark");
    expect(seen).toEqual(["light", "dark"]);
    off();
  });

});

describe("terminal palette", () => {
  it("dark is exactly the palette ymux always used", () => {
    expect(terminalTheme("", "dark")).toEqual({ background: "#0b0f14", ...DARK_TERMINAL });
    expect(terminalTheme(null, "dark").foreground).toBe("#d6deeb");
  });

  it("light preset only on the untouched default background", () => {
    expect(terminalTheme("", "light")).toEqual({ background: defaultTerminalBg("light"), ...LIGHT_TERMINAL });
    const custom = terminalTheme("#102030", "light");
    expect(custom).toEqual({ background: "#102030", ...DARK_TERMINAL });
  });
});

describe("syntax palette", () => {
  it("dark is passed through untouched", () => {
    expect(syntaxFor(null, DEFAULT_SYNTAX, "dark")).toBeNull();
    const mine = { ...DEFAULT_SYNTAX, keyword: "#ff0000" };
    expect(syntaxFor(mine, DEFAULT_SYNTAX, "dark")).toBe(mine);
  });

  it("light replaces only fields left at the default", () => {
    expect(syntaxFor(null, DEFAULT_SYNTAX, "light")).toEqual(LIGHT_SYNTAX);
    expect(syntaxFor({ ...DEFAULT_SYNTAX }, DEFAULT_SYNTAX, "light")).toEqual(LIGHT_SYNTAX);
    const mixed = syntaxFor({ ...DEFAULT_SYNTAX, keyword: "#FF0000", string: "#C792EA" }, DEFAULT_SYNTAX, "light")!;
    expect(mixed.keyword).toBe("#FF0000");
    expect(mixed.string).toBe("#C792EA");
    expect(mixed.comment).toBe(LIGHT_SYNTAX.comment);
  });
});
describe("terminal minimum contrast", () => {
  it("is 4.5 only on the light preset; 1 for dark and for a pane with its own colour", () => {
    expect(terminalMinContrast("", "light")).toBe(4.5);
    expect(terminalMinContrast(null, "light")).toBe(4.5);
    expect(terminalMinContrast("#102030", "light")).toBe(1);
    expect(terminalMinContrast("", "dark")).toBe(1);
  });
});
