// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ICON_NAMES, iconSvg } from "./icons";

describe("icons", () => {
  it("draws every icon with currentColor, hidden from assistive tech", () => {
    for (const name of ICON_NAMES) {
      const doc = new DOMParser().parseFromString(iconSvg(name, 16), "image/svg+xml");
      expect(doc.querySelector("parsererror")).toBeNull();
      const svg = doc.documentElement;
      expect(svg.getAttribute("stroke")).toBe("currentColor");
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(svg.getAttribute("width")).toBe("16");
      expect(svg.childElementCount).toBeGreaterThan(0);
    }
  });

  it("uses no fixed colours", () => {
    for (const name of ICON_NAMES) expect(iconSvg(name)).not.toMatch(/#[0-9a-f]{3,6}|rgb|fill="(?!none)/i);
  });

  it("has the icons the Settings sidebar and the panel chrome need", () => {
    for (const n of ["gear", "user", "grid", "bell", "phone", "sparkle", "keyboard", "folder", "close", "expand", "arrowLeft", "arrowRight", "refresh", "plus", "undo"])
      expect(ICON_NAMES).toContain(n);
  });
});
