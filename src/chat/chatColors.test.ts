// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { contrastRatio } from "../ui/contrast";
import { applyChatColors, readableOn } from "./chatColors";

const prop = (name: string) => document.documentElement.style.getPropertyValue(name);

describe("chat colours", () => {
  it("sets only real colours, picks the message text, and removes on reset", () => {
    applyChatColors({ chat_color_user: "#FFEE88", chat_color_command: "#93a4b8", chat_color_code: "red; x" });
    expect(prop("--chat-user-bg")).toBe("#ffee88");
    expect(prop("--chat-user-fg")).toBe("#14171c");
    expect(prop("--chat-cmd-fg")).toBe("#93a4b8");
    expect(prop("--chat-cmd-strong")).toBe("#93a4b8");
    expect(prop("--chat-code-fg")).toBe("");
    applyChatColors({ chat_color_user: "#101830" });
    expect(prop("--chat-user-fg")).toBe("#f5f7fa");
    applyChatColors({});
    for (const t of ["--chat-user-bg", "--chat-user-fg", "--chat-cmd-fg", "--chat-cmd-strong"]) expect(prop(t)).toBe("");
  });

  it("makes an unreadable text colour readable in either direction, for display only", () => {
    for (const [color, ground] of [["#101a60", "#0b0f14"], ["#ffee88", "#faf9f5"]]) {
      const out = readableOn(color, ground);
      expect(out).not.toBe(color);
      expect(contrastRatio(out, ground)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
