// Settings -> Chat view: the four chat colours, under a small preview made of
// the chat's own classes so it follows the design.

import "../chat/chat.css";
import { onAppearanceChange } from "../appearance/appearance";
import { CHAT_COLOR_SLOTS, shownChatColor, type ChatColorKey, type ChatColors } from "../chat/chatColors";
import { toolLabel } from "../chat/toolLabel";
import { t } from "../i18n/i18n";

const LABELS: Record<ChatColorKey, string> = {
  chat_color_user: "settings.chat.color.user",
  chat_color_agent: "settings.chat.color.agent",
  chat_color_command: "settings.chat.color.command",
  chat_color_code: "settings.chat.color.code",
};

function el(tag: string, className: string, ...children: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  e.className = className;
  e.append(...children);
  return e;
}

function preview(): HTMLElement {
  const reply = el("p", "", t("settings.chat.color.sampleReply"), " ", el("code", "", "greet()"));
  const tool = el("div", "chat-tool", el("div", "chat-tool__top", el("div", "chat-tool__head", ...toolLabel("shell", "Bash", "npm test"))));
  tool.dataset.kind = "shell";
  const box = el(
    "div",
    "chat settings-chat__preview",
    el(
      "div",
      "chat-list",
      el("div", "chat-msg chat-msg--user", el("div", "chat-bubble", t("settings.chat.color.sampleUser"))),
      el("div", "chat-msg chat-msg--assistant", el("div", "chat-body chat-md", reply)),
      el("div", "chat-tools", tool),
    ),
  );
  box.setAttribute("aria-hidden", "true");
  box.style.padding = "0.75em";
  return box;
}

export function renderChatColors(
  host: HTMLElement,
  get: () => ChatColors,
  set: (patch: ChatColors) => void,
  enabled: boolean,
): (on: boolean) => void {
  host.appendChild(preview());
  const paints: (() => void)[] = [];
  const all = document.createElement("button");
  // The button class sets `display`, which beats the `hidden` attribute.
  const show = (b: HTMLButtonElement, on: boolean): void => {
    b.style.display = on ? "" : "none";
  };
  let on = enabled;
  const paint = (): void => {
    for (const p of paints) p();
    show(all, CHAT_COLOR_SLOTS.some((s) => !!get()[s.key]));
    for (const c of host.querySelectorAll<HTMLInputElement | HTMLButtonElement>(".settings-canvas-colour > *")) c.disabled = !on;
    all.disabled = !on;
  };
  const button = (b: HTMLButtonElement, text: string, onClick: () => void): HTMLButtonElement => {
    b.type = "button";
    b.className = "hotkey-modal__btn";
    b.textContent = text;
    b.addEventListener("click", () => {
      onClick();
      paint();
    });
    return b;
  };
  for (const slot of CHAT_COLOR_SLOTS) {
    const label = t(LABELS[slot.key]);
    const picker = document.createElement("input");
    picker.type = "color";
    picker.className = "account-card__color";
    picker.setAttribute("aria-label", label);
    picker.addEventListener("input", () => {
      set({ [slot.key]: picker.value });
      paint();
    });
    const reset = button(document.createElement("button"), t("settings.canvas.reset"), () => set({ [slot.key]: "" }));
    paints.push(() => {
      picker.value = shownChatColor(get(), slot);
      show(reset, !!get()[slot.key]);
    });
    host.appendChild(el("div", "settings-row", el("div", "settings-row__label", label), el("div", "settings-canvas-colour", picker, reset)));
  }
  button(all, t("settings.chat.color.resetAll"), () =>
    set({ chat_color_user: "", chat_color_agent: "", chat_color_command: "", chat_color_code: "" }),
  );
  host.appendChild(all);
  paint();
  // The panel is rebuilt on every visit: stop listening once this one is gone.
  const off = onAppearanceChange(() => (host.isConnected ? paint() : off()));
  return (next) => {
    on = next;
    paint();
  };
}
