import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COLUMN_EM } from "../chat/subagentPanel";
import { CHAT_COLUMN_EM, CHAT_PANEL_H, CHAT_SIDES_PX, chatPanelSize, DEFAULT_PANEL } from "./geometry";

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
const rule = (css: string, selector: string): string => {
  const at = css.indexOf(`\n${selector} {`);
  return css.slice(at, css.indexOf("}", at));
};
const px = (text: string, re: RegExp): number => Number(re.exec(text)?.[1]);

describe("chatPanelSize", () => {
  it("matches the column and the frame the stylesheets draw", () => {
    const column = rule(read("../chat/chat.css"), ".chat-col");
    expect(column).toContain("box-sizing: border-box"); // the padding is inside the 52em
    expect(px(column, /max-width: min\((\d+)em/)).toBe(CHAT_COLUMN_EM);
    expect(COLUMN_EM).toBe(CHAT_COLUMN_EM);
    const css = read("../style.css");
    const bar = px(rule(css, "::-webkit-scrollbar"), /width: (\d+)px/);
    const pad = px(css, /--sp-1: (\d+)px/);
    const border = px(rule(css, ".canvas-panel"), /border: (\d+)px/);
    expect(rule(css, ".pane")).toContain("padding: var(--sp-1)");
    expect(bar + 2 * pad + 2 * border).toBe(CHAT_SIDES_PX);
  });

  it("follows the font and is cut to the area", () => {
    expect(chatPanelSize(13, { w: 1600, h: 900 })).toEqual({ w: 696, h: CHAT_PANEL_H });
    expect(chatPanelSize(20, { w: 1600, h: 900 }).w).toBe(1060);
    expect(chatPanelSize(13, { w: 600, h: 500 })).toEqual({ w: 552, h: 452 });
    expect(DEFAULT_PANEL).toEqual({ w: 800, h: 500 });
  });
});
