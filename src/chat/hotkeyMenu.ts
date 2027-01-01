// The composer's hotkey list: the shared ones, then the panel's own. A click
// sends that one as a message; the draft stays.

import type { ChatHost } from "./host";
import { asMessage, visibleHotkeys, type SharedHotKey } from "../library/hotkeys";
import { reviewHotkey } from "../library/askDialog";
import type { HotKeyDef } from "../types";
import { layoutScale, Popover } from "./popover";
import { button, h, iconButton, setLabel, tr } from "./dom";

export interface HotkeyMenuOptions {
  host: ChatHost;
  /// The view's root, where `element` is mounted (the dock would clip it).
  root: HTMLElement;
  send: (text: string) => void;
}

export class HotkeyMenu {
  readonly button = iconButton("hotkeys", "", "chat-iconbtn chat-composer__hotkeys");
  readonly element = h("div", "chat-hotkeys");
  private pop: Popover;

  constructor(private opts: HotkeyMenuOptions) {
    this.pop = new Popover(this.button, this.button, this.element);
    this.button.addEventListener("click", () => (this.pop.isOpen ? this.close() : this.open()));
    this.element.addEventListener("keydown", (e) => this.arrows(e));
  }

  relabel(): void {
    setLabel(this.button, tr("hotkeyLib.menu"));
    this.element.setAttribute("aria-label", tr("hotkeyLib.menu"));
  }

  close(): void {
    this.pop.close();
  }

  private open(): void {
    // Rows are built once per opening, so none moves under the pointer.
    const all = this.opts.host.hotkeys();
    const { own, shared } = visibleHotkeys(all.own, all.shared);
    const rows = (list: (HotKeyDef | SharedHotKey)[]): HTMLElement[] =>
      list.map((def) => {
        if ("ask" in def && def.ask !== undefined) {
          const id = def.ask;
          const row = button(def.label, "chat-hotkeys__row chat-hotkeys__row--ask");
          row.title = tr("hotkeyAsk.waiting");
          row.addEventListener("click", () => {
            this.close();
            this.button.focus({ preventScroll: true });
            void reviewHotkey(id);
          });
          return row;
        }
        const row = button(def.label || def.command.slice(0, 16), "chat-hotkeys__row");
        row.title = def.command;
        row.addEventListener("click", () => {
          this.close();
          this.opts.send(asMessage(def));
        });
        return row;
      });
    const manage = button(tr("hotkeyLib.manage"), "chat-hotkeys__row chat-hotkeys__manage");
    manage.addEventListener("click", () => {
      this.close();
      // The dialog gives focus back to what had it: the button.
      this.button.focus({ preventScroll: true });
      this.opts.host.manageHotkeys();
    });
    const groups = [rows(shared), rows(own), [manage]].filter((g) => g.length > 0);
    this.element.replaceChildren(...groups.flatMap((g, i) => (i ? [h("div", "chat-hotkeys__rule"), ...g] : g)));
    this.pop.open();
    this.position();
    this.element.querySelector("button")?.focus({ preventScroll: true });
  }

  private arrows(e: KeyboardEvent): void {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...this.element.querySelectorAll("button")];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const to = e.key === "ArrowDown" ? at + 1 : at - 1;
    e.preventDefault();
    rows[(to + rows.length) % rows.length]?.focus();
  }

  /// Above the button, inside the view.
  position(): void {
    if (!this.pop.isOpen) return;
    const root = this.opts.root.getBoundingClientRect();
    if (root.height === 0) return;
    const at = this.button.getBoundingClientRect();
    // The canvas may be scaling the panel for the moment.
    const scale = layoutScale(this.opts.root, root);
    this.element.style.bottom = `${(root.bottom - at.top) / scale + 4}px`;
    this.element.style.maxHeight = `${Math.max(0, (at.top - root.top) / scale - 8)}px`;
    const own = this.element.offsetWidth;
    const rtl = getComputedStyle(this.opts.root).direction === "rtl";
    const left = ((rtl ? at.right : at.left) - root.left) / scale - (rtl ? own : 0);
    this.element.style.left = `${Math.max(4, Math.min(left, root.width / scale - own - 4))}px`;
  }
}
