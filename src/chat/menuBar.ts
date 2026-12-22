// The agent's question, answered from the chat: the menu the host's peek read
// off the screen. Nothing is offered that the host would not accept, and no
// key is ever sent without a parsed menu and its id. The nodes are rebuilt
// only for another question, so a half-typed answer survives new ids.

import type { ChatHost, ChatPeek } from "./host";
import { button, h, icon, tr } from "./dom";

const CHECK_BOX = /^\[([ ✔✓√×xX])\]\s+(\S.*)$/;
const FILL_MAX = 500;

type Option = ChatPeek["menu"][number];

export class MenuBar {
  readonly element = h("div", "chat-menu");
  private signature = "";
  private menuId = "";
  /// The id an answer was typed for: nothing more until it changes.
  private answered = "";
  private busy = false;
  private options: { el: HTMLButtonElement; option: Option }[] = [];
  private back: HTMLButtonElement | null = null;
  private next: HTMLButtonElement | null = null;
  private fillRow: HTMLElement | null = null;
  private fillInput: HTMLInputElement | null = null;
  private fillSend: HTMLButtonElement | null = null;
  private form: ChatPeek["form"];
  private note = h("div", "chat-menu__note");

  constructor(
    private host: ChatHost,
    private refresh: () => void,
  ) {
    this.element.hidden = true;
    this.element.setAttribute("role", "group");
    this.note.setAttribute("role", "status");
  }

  update(peek: ChatPeek): void {
    if (peek.menu.length === 0) {
      this.element.hidden = true;
      this.signature = "";
      this.answered = "";
      this.note.textContent = "";
      return;
    }
    const signature = JSON.stringify([peek.question, peek.menu.map((o) => [o.n, o.label.replace(CHECK_BOX, "$2")])]);
    if (signature !== this.signature) this.build(peek, signature);
    if (peek.menu_id !== this.menuId) this.answered = "";
    this.menuId = peek.menu_id;
    this.form = peek.form;
    peek.menu.forEach((o, i) => {
      const entry = this.options[i];
      if (!entry) return;
      entry.option = o;
      this.paint(entry.el, o);
      // The answer field below stands for the "type something" row.
      entry.el.hidden = o.input && peek.fill === true;
    });
    if (this.fillRow) this.fillRow.hidden = !peek.fill;
    this.element.hidden = false;
    this.lock();
  }

  private build(peek: ChatPeek, signature: string): void {
    this.signature = signature;
    this.answered = "";
    this.element.setAttribute("aria-label", tr("chat.menu.label"));
    const question = h("div", "chat-menu__question", peek.question.join("\n") || tr("chat.menu.label"));
    question.dir = "auto";
    const list = h("div", "chat-menu__options");
    this.options = peek.menu.map((option) => {
      const el = h("button", "chat-option");
      el.type = "button";
      const entry = { el, option };
      el.addEventListener("click", () => this.choose(entry.option));
      list.appendChild(el);
      return entry;
    });

    const row = h("div", "chat-menu__fill");
    const input = h("input", "chat-menu__input");
    input.type = "text";
    input.maxLength = FILL_MAX;
    input.placeholder = tr("chat.menu.answer");
    input.setAttribute("aria-label", tr("chat.menu.answer"));
    input.addEventListener("input", () => (this.note.textContent = ""));
    const send = button(tr("chat.menu.submit"), "chat-btn chat-btn--primary");
    send.addEventListener("click", () => void this.fill());
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      void this.fill();
    });
    row.append(input, send);
    this.fillRow = row;
    this.fillInput = input;
    this.fillSend = send;

    const foot = h("div", "chat-menu__foot");
    this.back = button(tr("chat.menu.back"));
    this.back.addEventListener("click", () => this.step("back"));
    this.next = button(tr("chat.menu.next"));
    this.next.addEventListener("click", () => this.step("next"));
    const term = button("", "chat-btn chat-btn--quiet");
    term.dataset.action = "terminal";
    term.append(icon("terminal"), h("span", undefined, tr("chat.openTerminal")));
    term.addEventListener("click", () => this.host.showTerminal());
    foot.append(this.back, this.next, term);
    this.element.replaceChildren(question, list, row, this.note, foot);
  }

  private paint(el: HTMLButtonElement, option: Option): void {
    const box = CHECK_BOX.exec(option.label);
    const checked = box !== null && box[1] !== " ";
    const key = `${option.n}|${option.label}|${option.selected}|${option.input}|${option.detail ?? ""}`;
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    el.classList.toggle("chat-option--selected", option.selected);
    if (option.selected) el.setAttribute("aria-current", "true");
    else el.removeAttribute("aria-current");
    if (box) el.setAttribute("aria-pressed", String(checked));
    const mark = h("span", box ? "chat-option__box" : "chat-option__n", box ? "" : String(option.n));
    if (box && checked) mark.appendChild(icon("check"));
    const text = h("span", "chat-option__text");
    text.appendChild(h("span", "chat-option__label", box ? box[2] : option.label));
    if (option.detail) text.appendChild(h("span", "chat-option__detail", option.detail));
    el.replaceChildren(mark, text);
  }

  private lock(): void {
    const held = this.busy || this.menuId === "" || this.answered === this.menuId;
    // Above 9 and text-field options are refused by `answer`.
    for (const { el, option } of this.options) el.disabled = held || option.n > 9 || option.input;
    if (this.back) {
      this.back.hidden = !this.form?.back;
      this.back.disabled = held;
    }
    if (this.next) {
      this.next.hidden = !this.form?.next;
      this.next.disabled = held;
    }
    if (this.fillSend) this.fillSend.disabled = held;
  }

  private choose(option: Option): void {
    const id = this.menuId;
    this.settle(id, this.host.answer(option.n, option.label, id));
  }

  private step(action: "next" | "back"): void {
    const id = this.menuId;
    this.settle(id, this.host.formStep(action, id));
  }

  private async fill(): Promise<void> {
    const input = this.fillInput;
    if (!input || !this.fillSend || this.fillSend.disabled) return;
    const text = input.value.trim();
    if (text === "") return;
    if (/^[0-9]/.test(text)) {
      this.note.textContent = tr("chat.menu.noDigit");
      return;
    }
    const id = this.menuId;
    this.busy = true;
    this.lock();
    let result: Awaited<ReturnType<ChatHost["fill"]>>;
    try {
      result = await this.host.fill(text, id);
    } catch {
      result = "failed";
    }
    this.busy = false;
    if (result === "typed") {
      input.value = "";
      this.answered = id;
      this.note.textContent = tr("chat.send.typed");
      this.lock();
      this.refresh();
      return;
    }
    if (result === "sent") input.value = "";
    this.settle(id, result === "gone" ? "gone" : result);
  }

  private settle(id: string, result: "sent" | "stale" | "gone" | "failed"): void {
    if (result === "sent") {
      this.answered = id;
      this.note.textContent = "";
    } else {
      this.note.textContent = tr(result === "stale" ? "chat.menu.stale" : "chat.menu.failed");
    }
    this.lock();
    this.refresh();
  }
}
