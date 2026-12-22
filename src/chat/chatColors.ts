// The user's own chat colours (experimental): four custom properties set
// inline on <html>, over the design's tokens. "" = the design's colour.

import type { Config } from "../types";
import { resolvedAppearance, type Resolved } from "../appearance/appearance";
import { contrastRatio, parseColour } from "../ui/contrast";

export type ChatColorKey = "chat_color_user" | "chat_color_agent" | "chat_color_command" | "chat_color_code";
export type ChatColors = Partial<Pick<Config, ChatColorKey>>;

interface Slot {
  key: ChatColorKey;
  token: string;
  /// A text colour, kept readable on the chat's ground.
  text: boolean;
  /// The design's colour, for when the stylesheet has no token.
  design: Record<Resolved, string>;
}

export const CHAT_COLOR_SLOTS: readonly Slot[] = [
  { key: "chat_color_user", token: "--chat-user-bg", text: false, design: { dark: "#1f2d49", light: "#ebe7da" } },
  { key: "chat_color_agent", token: "--chat-agent-fg", text: true, design: { dark: "#e4eaf3", light: "#262521" } },
  { key: "chat_color_command", token: "--chat-cmd-fg", text: true, design: { dark: "#93a4b8", light: "#625f55" } },
  { key: "chat_color_code", token: "--chat-code-fg", text: true, design: { dark: "#e6c08f", light: "#8a4b12" } },
];

const GROUND: Record<Resolved, string> = { dark: "#0b0f14", light: "#faf9f5" };
const NEAR_WHITE = "#f5f7fa";
const NEAR_BLACK = "#14171c";

/// `#rrggbb` in lower case, or "" for anything else.
export function chatColor(value: unknown): string {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : "";
}

const better = (ground: string, a: string, b: string): string =>
  contrastRatio(a, ground) >= contrastRatio(b, ground) ? a : b;

/// `color` moved toward white or black (hue kept) until it reaches 4.5:1 on
/// `ground`; unchanged when it already does.
export function readableOn(color: string, ground: string): string {
  if (contrastRatio(color, ground) >= 4.5) return color;
  const to = better(ground, "#ffffff", "#000000") === "#ffffff" ? 255 : 0;
  const [r, g, b] = parseColour(color)!;
  // Mixing with white or black keeps the hue.
  for (let k = 1; k < 100; k++) {
    const mixed = `#${[r, g, b].map((v) => Math.round(v + ((to - v) * k) / 100).toString(16).padStart(2, "0")).join("")}`;
    if (contrastRatio(mixed, ground) >= 4.5) return mixed;
  }
  return to === 255 ? "#ffffff" : "#000000";
}

export function applyChatColors(config: ChatColors): void {
  const root = document.documentElement;
  const bg = chatColor(getComputedStyle(root).getPropertyValue("--bg").trim()) || GROUND[resolvedAppearance()];
  for (const slot of CHAT_COLOR_SLOTS) {
    const own = chatColor(config[slot.key]);
    if (own) root.style.setProperty(slot.token, slot.text ? readableOn(own, bg) : own);
    else root.style.removeProperty(slot.token);
    // The program word of a command: the user's colour covers it too.
    if (slot.key === "chat_color_command") {
      if (own) root.style.setProperty("--chat-cmd-strong", readableOn(own, bg));
      else root.style.removeProperty("--chat-cmd-strong");
    }
    if (slot.text) continue;
    if (own) root.style.setProperty("--chat-user-fg", better(own, NEAR_WHITE, NEAR_BLACK));
    else root.style.removeProperty("--chat-user-fg");
  }
}

/// The colour a slot shows now.
export function shownChatColor(config: ChatColors, slot: Slot): string {
  const own = chatColor(config[slot.key]);
  if (own) return own;
  const design = getComputedStyle(document.documentElement).getPropertyValue(slot.token).trim();
  return chatColor(design) || slot.design[resolvedAppearance()];
}
