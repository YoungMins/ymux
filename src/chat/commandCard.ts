// The chat's own cards for bare `/resume` and `/autocompact`, above the message
// box. A choice is the CLI's own command, sent the normal way. Titles are other
// people's text: textContent only.

import type { ChatHost, ChatSession } from "./host";
import { getLang } from "../i18n/i18n";
import { layoutScale, Popover, Steady } from "./popover";
import { button, h, icon, tr } from "./dom";

export type CardKind = "resume" | "autocompact";

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31_536_000],
  ["month", 2_592_000],
  ["day", 86_400],
  ["hour", 3600],
  ["minute", 60],
];

/// "5 minutes ago" in the app's language; "" when the time is not known.
export function ago(at: number, now = Date.now()): string {
  if (!(at > 0)) return "";
  const s = Math.max(0, (now - at) / 1000);
  const [unit, size] = UNITS.find(([, size]) => s >= size) ?? ["second", Infinity];
  return new Intl.RelativeTimeFormat(getLang(), { numeric: "auto" }).format(-Math.floor(s / size), unit);
}

export interface CommandCardOptions {
  host: ChatHost;
  /// The view's root, where `element` is mounted (the dock would clip it).
  root: HTMLElement;
  /// The composer: the card sits above it, as wide.
  anchor: HTMLElement;
  /// `screen`: the terminal afterwards.
  send: (text: string, screen?: boolean) => void;
  focus: () => void;
}

export class CommandCard {
  readonly element = h("div", "chat-card");
  private head = h("div", "chat-card__head");
  private body = h("div", "chat-card__body");
  private pop: Popover;
  private kind: CardKind = "resume";
  /// Null while loading.
  private list: ChatSession[] | "failed" | null = null;
  private rows: HTMLButtonElement[] = [];
  private steady = new Steady(() => this.rows, this.body);
  /// Moves on each open and close: an older list is dropped.
  private seq = 0;
  private agent: string | null = null;
  private conv = "";

  constructor(private opts: CommandCardOptions) {
    // A stand-in trigger: the message box's ARIA belongs to the command list.
    const trigger = h("span");
    // Where Escape puts the focus back.
    trigger.focus = () => this.opts.focus();
    this.pop = new Popover(trigger, trigger, this.element, () => this.closed());
    this.element.append(this.head, this.body);
  }

  get isOpen(): boolean {
    return this.pop.isOpen;
  }

  open(kind: CardKind): void {
    this.close();
    this.kind = kind;
    this.list = null;
    this.agent = this.opts.host.agent();
    this.conv = "";
    const seq = ++this.seq;
    this.pop.open();
    this.paint();
    this.focusFirst();
    if (kind !== "resume") return;
    void this.opts.host.sessions().then(
      (list) => this.arrived(seq, list.filter((s) => SESSION_ID.test(s.id))),
      () => this.arrived(seq, "failed"),
    );
  }

  /// The message box gets the focus the card had. Focus that leaves by itself
  /// (Tab, a press outside) closes through the popover and is not pulled back.
  close(): void {
    const had = this.element.contains(document.activeElement);
    this.pop.close();
    if (had) this.opts.focus();
  }

  /// The pane's agent and conversation now: another one ends the card.
  context(agent: string | null, conv: string): void {
    if (!this.isOpen) return;
    if ((agent !== null && agent !== this.agent) || (conv !== "" && this.conv !== "" && conv !== this.conv)) this.close();
    else if (conv !== "") this.conv = conv;
  }

  /// Painted again in the new language: what was typed, the selection, the
  /// list's place and the focus stay.
  relabel(): void {
    if (!this.isOpen) return;
    const controls = (): HTMLElement[] => [...this.element.querySelectorAll<HTMLElement>("button, input")];
    const at = document.activeElement as HTMLElement | null;
    const held = at !== null && this.element.contains(at);
    const index = held ? controls().indexOf(at) : -1;
    const field = this.body.querySelector("input");
    const stop = this.rows.findIndex((r) => r.tabIndex === 0);
    const scroll = this.body.querySelector(".chat-card__list")?.scrollTop ?? 0;
    // Removing what has the focus would drop it on the page.
    if (held) this.element.focus({ preventScroll: true });
    this.paint();
    const next = this.body.querySelector("input");
    if (field && next) {
      next.value = field.value;
      next.dispatchEvent(new Event("input"));
    }
    if (stop >= 0) this.rows.forEach((r, i) => (r.tabIndex = i === stop ? 0 : -1));
    const list = this.body.querySelector(".chat-card__list");
    if (list) list.scrollTop = scroll;
    if (!held) return;
    controls()[index]?.focus({ preventScroll: true });
    if (field && next) next.setSelectionRange(field.selectionStart, field.selectionEnd);
  }

  position(): void {
    if (!this.isOpen) return;
    const { root, anchor } = this.opts;
    const outer = root.getBoundingClientRect();
    if (outer.height === 0) return;
    const box = anchor.getBoundingClientRect();
    const scale = layoutScale(root, outer);
    this.element.style.bottom = `${(outer.bottom - box.top) / scale + 4}px`;
    this.element.style.left = `${(box.left - outer.left) / scale + 6}px`;
    this.element.style.width = `${box.width / scale - 12}px`;
    this.element.style.maxHeight = `${Math.max(0, (box.top - outer.top) / scale - 8)}px`;
    this.steady.note();
  }

  dispose(): void {
    this.close();
    this.element.remove();
  }

  private closed(): void {
    this.seq++;
    this.rows = [];
    this.steady.reset();
  }

  private arrived(seq: number, list: ChatSession[] | "failed"): void {
    if (seq !== this.seq || !this.isOpen) return;
    const held = this.element.contains(document.activeElement);
    this.list = list;
    this.paint();
    if (held) this.focusFirst();
  }

  private focusFirst(): void {
    const first = this.kind === "resume" ? this.rows.find((r) => r.tabIndex === 0) : this.body.querySelector("button");
    (first ?? this.element).focus({ preventScroll: true });
  }

  private choose(text: string, screen = false): void {
    this.close();
    this.opts.send(text, screen);
  }

  private paint(): void {
    const title = tr(this.kind === "resume" ? "chat.resume.title" : "chat.compact.title");
    this.element.setAttribute("aria-label", title);
    const x = button("", "chat-iconbtn");
    x.setAttribute("aria-label", tr("chat.close"));
    x.title = tr("chat.close");
    x.appendChild(icon("close"));
    x.addEventListener("click", () => this.close());
    this.head.replaceChildren(h("span", "chat-card__name", title), x);
    this.rows = [];
    this.body.className = `chat-card__body chat-card__body--${this.kind}`;
    if (this.kind === "resume") this.paintSessions();
    else this.paintCompact();
    this.position();
  }

  private paintSessions(): void {
    const { list } = this;
    const terminal = button("", "chat-btn chat-btn--quiet chat-card__terminal");
    terminal.append(icon("terminal"), h("span", undefined, tr("chat.resume.terminal")));
    terminal.addEventListener("click", () => this.choose("/resume", true));
    // Codex's older conversations cannot be read, so the list is not all.
    const partial = this.agent === "codex";
    const note = partial ? [h("div", "chat-card__note", tr("chat.resume.recent"))] : [];
    if (list === null || list === "failed" || list.length === 0) {
      const key = list === null ? "loading" : list === "failed" ? "failed" : partial ? "emptyRecent" : "empty";
      const state = h("div", "chat-card__state", tr(`chat.resume.${key}`));
      state.setAttribute("role", "status");
      this.body.replaceChildren(state, ...(list?.length === 0 ? note : []), terminal);
      return;
    }
    const box = h("div", "chat-card__list");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", tr("chat.resume.title"));
    this.rows = list.map((s) => {
      const row = button("", "chat-card__row");
      const name = h("span", "chat-card__title", s.title);
      name.dir = "auto";
      name.title = s.title;
      const meta = h("span", "chat-card__meta");
      if (s.current) meta.append(h("span", "chat-card__tag", tr("chat.resume.current")));
      meta.append(h("span", undefined, ago(s.at_ms)));
      row.append(name, meta);
      row.tabIndex = -1;
      if (s.current) {
        row.setAttribute("aria-current", "true");
        row.setAttribute("aria-disabled", "true");
      } else {
        row.addEventListener("click", (e) => {
          if (this.steady.ok(e, row)) this.choose(`/resume ${s.id}`);
        });
      }
      return row;
    });
    const first = this.rows.find((r) => !r.hasAttribute("aria-current"));
    if (first) first.tabIndex = 0;
    box.append(...this.rows);
    box.addEventListener("keydown", (e) => this.arrows(e));
    box.addEventListener("scroll", () => this.steady.note(false));
    this.body.replaceChildren(box, ...note, terminal);
  }

  /// Arrows only move; the present conversation is passed over.
  private arrows(e: KeyboardEvent): void {
    const rows = this.rows.filter((r) => !r.hasAttribute("aria-current"));
    const n = rows.length;
    const at = rows.indexOf(e.target as HTMLButtonElement);
    const to: Record<string, number> = {
      ArrowDown: (at + 1) % n,
      ArrowUp: at < 0 ? n - 1 : (at + n - 1) % n,
      Home: 0,
      End: n - 1,
    };
    const next = rows[to[e.key]];
    if (!next) return;
    e.preventDefault();
    for (const r of rows) r.tabIndex = r === next ? 0 : -1;
    next.focus();
    next.scrollIntoView?.({ block: "nearest" });
  }

  private paintCompact(): void {
    const auto = button(tr("chat.compact.auto"), "chat-btn chat-card__auto");
    auto.addEventListener("click", () => this.choose("/autocompact auto"));
    const label = h("label", "chat-card__custom");
    const field = h("input", "chat-card__number");
    field.type = "text";
    field.inputMode = "numeric";
    field.maxLength = 9;
    field.dir = "ltr";
    const set = button(tr("chat.compact.set"), "chat-btn chat-card__set");
    set.disabled = true;
    const value = (): string => (/^[1-9]\d*$/.test(field.value) ? field.value : "");
    const go = (): void => {
      if (value()) this.choose(`/autocompact ${value()}`);
    };
    field.addEventListener("input", () => {
      const digits = field.value.replace(/\D/g, "");
      if (digits !== field.value) field.value = digits;
      set.disabled = !value();
    });
    field.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      go();
    });
    set.addEventListener("click", go);
    label.append(h("span", undefined, tr("chat.compact.custom")), field, h("span", "chat-card__unit", tr("chat.compact.tokens")));
    const row = h("div", "chat-card__form");
    row.append(label, set);
    // Up and down between the two choices.
    this.body.onkeydown = (e) => {
      if (this.kind !== "autocompact" || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
      e.preventDefault();
      (e.target === auto ? field : auto).focus();
    };
    this.body.replaceChildren(auto, row);
  }
}
