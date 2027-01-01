// Small DOM and string helpers shared by the chat view's parts.

import { t } from "../i18n/i18n";
import { iconSvg } from "../ui/icons";

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function tr(key: string, vars: Record<string, string | number> = {}): string {
  return t(key).replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
}

// Glyphs the chrome set (ui/icons.ts) lacks; same 24px outline style. Markup
// only comes from this table, never from input.
const PATHS = {
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  pencil: '<path d="M17 3a2.8 2.8 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
  filePlus: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  dot: '<circle cx="12" cy="12" r="4"/>',
  chevron: '<polyline points="9 6 15 12 9 18"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  clip: '<path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>',
} as const;

type Own = keyof typeof PATHS;
export type ChatIcon = Own | "agent" | "check" | "close" | "up" | "down" | "send" | "question" | "hotkeys";

/// A span holding the SVG; CSS sizes it in em so it follows the font size.
export function icon(name: ChatIcon): HTMLSpanElement {
  const s = h("span", "chat-icon");
  s.setAttribute("aria-hidden", "true");
  if (name in PATHS) {
    s.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      `stroke-linecap="round" stroke-linejoin="round" focusable="false">${PATHS[name as Own]}</svg>`;
  } else {
    const shared = { agent: "sparkle", check: "check", close: "close", up: "arrowUp", down: "arrowDown", send: "arrowUp", question: "info", hotkeys: "keyboard" } as const;
    s.innerHTML = iconSvg(shared[name as keyof typeof shared]);
  }
  return s;
}

/// A button named for assistive tech (and as a tooltip) by `label`.
export function iconButton(name: ChatIcon, label: string, cls = "chat-iconbtn"): HTMLButtonElement {
  const b = h("button", cls);
  b.type = "button";
  setLabel(b, label);
  b.appendChild(icon(name));
  return b;
}

export function setLabel(el: HTMLElement, label: string): void {
  el.setAttribute("aria-label", label);
  el.title = label;
}

export function button(text: string, cls = "chat-btn"): HTMLButtonElement {
  const b = h("button", cls, text);
  b.type = "button";
  return b;
}

export function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}

/// Korean text breaks between words (chat.css), other scripts as they always do.
export function markLang(el: HTMLElement, text: string): void {
  if (/[\uac00-\ud7a3]/.test(text)) el.lang = "ko";
  else el.removeAttribute("lang");
}
