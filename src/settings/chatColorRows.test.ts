// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { ChatColors } from "../chat/chatColors";
import { renderChatColors } from "./chatColorRows";

describe("chat colour rows", () => {
  it("offers a reset only for a changed colour, and reset all", () => {
    const stored: ChatColors = {};
    const host = document.createElement("div");
    document.body.appendChild(host);
    const enable = renderChatColors(host, () => stored, (p) => Object.assign(stored, p), false);
    const pickers = [...host.querySelectorAll<HTMLInputElement>('input[type="color"]')];
    const buttons = [...host.querySelectorAll("button")];
    expect(pickers).toHaveLength(4);
    expect(pickers.every((p) => p.disabled)).toBe(true);
    const hidden = () => buttons.map((b) => b.style.display === "none");
    expect(hidden()).toEqual([true, true, true, true, true]);
    expect(buttons.every((b) => b.disabled)).toBe(true);
    enable(true);
    pickers[1].value = "#ff8800";
    pickers[1].dispatchEvent(new Event("input"));
    expect(stored).toEqual({ chat_color_agent: "#ff8800" });
    expect(hidden()).toEqual([true, false, true, true, false]);
    buttons[4].click();
    expect(Object.values(stored)).toEqual(["", "", "", ""]);
  });
});
