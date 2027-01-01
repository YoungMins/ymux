// The question about a hotkey a phone added or changed: all of the command,
// who it came from, and use / put back / later. Every string of the item is
// set as text.
import type { HotKeyText, Uuid } from "../types";
import { t } from "../i18n/i18n";
import { fill } from "../git/worktreeFlow";
import { open } from "../ui/Dialog";
import { showToast } from "../ui/Toast";
import { describeError } from "../ipc/bridge";
import { acceptItem, rejectItem, sharedHotkeys } from "./store";

const HIDDEN = /[^\S ]|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/// `text` with everything that would not show made visible: line breaks and
/// tabs as marks, other invisible characters as their code points.
export function revealHidden(text: string): string {
  return text.replace(HIDDEN, (c) => {
    if (c === "\n") return "↵\n";
    if (c === "\t") return "→\t";
    return `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`;
  });
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

function version(title: string, of: HotKeyText, cls = ""): HTMLElement[] {
  const head = el("div", "ask-dialog__head", of.label ? `${title}: ${revealHidden(of.label)}` : title);
  const body = el("pre", `ask-dialog__command ${cls}`.trim(), revealHidden(of.text));
  body.tabIndex = 0;
  return of.batch ? [head, body, el("div", "ask-dialog__note", t("hotkeyAsk.lines"))] : [head, body];
}

/// Shows the question for the shared hotkey `id`, if it still has one, and
/// saves the answer.
export async function reviewHotkey(id: Uuid): Promise<void> {
  const item = sharedHotkeys().find((i) => i.id === id);
  if (!item?.ask) return;
  const { from, prev } = item.ask;
  const seen: HotKeyText = { label: item.label, text: item.text, batch: item.batch };
  const choice = await open((card, done) => {
    card.classList.add("ask-dialog");
    card.append(
      el("p", "dialog__message", t(prev ? "hotkeyAsk.changed" : "hotkeyAsk.added")),
      el("div", "ask-dialog__note", fill(t("hotkeyAsk.from"), { name: revealHidden(from) })),
      ...version(t("hotkeyAsk.new"), seen, "ask-dialog__command--new"),
      ...(prev ? version(t("hotkeyAsk.before"), prev) : []),
    );
    const button = (label: string, value: string | null, cls = ""): HTMLButtonElement => {
      const b = el("button", `dialog__btn ${cls}`.trim(), label);
      b.type = "button";
      b.addEventListener("click", () => done(value));
      return b;
    };
    const later = button(t("hotkeyAsk.later"), null);
    const row = el("div", "dialog__buttons");
    row.append(
      later,
      button(t(prev ? "hotkeyAsk.back" : "hotkeyAsk.remove"), "back"),
      button(t("hotkeyAsk.use"), "use", "dialog__btn--primary"),
    );
    card.append(row);
    return later;
  });
  if (choice === null) return;
  try {
    await (choice === "use" ? acceptItem : rejectItem)(id, seen);
    // A newer change arrived meanwhile: nothing was answered.
    if (sharedHotkeys().some((i) => i.id === id && i.ask)) showToast(t("hotkeyAsk.stale"));
  } catch (e) {
    showToast(`${t("hotkeyLib.saveFailed")} ${describeError(e)}`);
  }
}
