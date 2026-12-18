// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A controllable OS preference. Installed before the module's first use, so a
// fresh module instance per test (vi.resetModules) sees it.
function installMatchMedia(light: boolean) {
  const handlers = new Set<() => void>();
  const mql = {
    matches: light,
    addEventListener: vi.fn((_: string, cb: () => void) => handlers.add(cb)),
    removeEventListener: vi.fn((_: string, cb: () => void) => handlers.delete(cb)),
  };
  window.matchMedia = vi.fn(() => mql) as unknown as typeof window.matchMedia;
  return {
    mql,
    handlers,
    setOs(next: boolean) {
      mql.matches = next;
      for (const h of [...handlers]) h();
    },
  };
}

describe("OS preference listener", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.restoreAllMocks());

  it("is added on system, removed on leaving it, and notifies on change", async () => {
    const os = installMatchMedia(false);
    const m = await import("./appearance");
    const seen: string[] = [];
    m.onAppearanceChange((r) => seen.push(r));

    m.applyAppearance("dark");
    expect(os.handlers.size).toBe(0);

    m.applyAppearance("system");
    expect(os.handlers.size).toBe(1);
    expect(m.resolvedAppearance()).toBe("dark");

    os.setOs(true);
    expect(m.resolvedAppearance()).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(seen).toEqual(["light"]);

    m.applyAppearance("system");
    expect(os.handlers.size).toBe(1); // re-applying never stacks listeners

    m.applyAppearance("light");
    expect(os.handlers.size).toBe(0);
    os.setOs(false);
    expect(m.resolvedAppearance()).toBe("light"); // an explicit choice ignores the OS
  });
});

describe("window theme", () => {
  it("forces dark/light and hands system back to the OS", async () => {
    const { windowThemeFor } = await import("./windowTheme");
    expect(windowThemeFor("dark")).toBe("dark");
    expect(windowThemeFor("light")).toBe("light");
    expect(windowThemeFor("system")).toBeNull();
  });
});
