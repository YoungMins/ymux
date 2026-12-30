// Slash command suggestions above the message box, as code hints in an editor.
// Focus stays in the box: the composer hands its keys to `keydown` first, asks
// `route` before sending, and calls `update` when it sets the text itself.

import "./commandHint.css";
import type { ChatCommand } from "./host";
import { COMMANDS, type CommandAgent, type CommandTable } from "./commandTable";
import {
  choicesOf,
  commandList,
  complete,
  find,
  rank,
  route,
  typing,
  type Route,
  type Command,
  type Match,
  type Typing,
} from "./commandMatch";
import { commandText } from "../i18n/chatCommandStrings";
import { layoutScale, Popover, Steady } from "./popover";
import { h } from "./dom";

/// How long the user's own commands are kept.
export const COMMANDS_TTL_MS = 10_000;
/// Rows drawn at a time; more as the list is scrolled or walked.
export const ROWS_AT_ONCE = 40;

export interface CommandHintOptions {
  input: HTMLTextAreaElement;
  /// The composer's box: the list sits above it, as wide.
  anchor: HTMLElement;
  /// The view's root, where `popup` is mounted (the dock would clip it).
  root: HTMLElement;
  commands: () => Promise<ChatCommand[]>;
  agent: () => string | null;
  /// Opens the model popover; false when there is none to open.
  openModels: () => boolean;
  table?: CommandTable;
}

/// One row: a command, or a fixed value of the typed command's argument.
interface Row {
  key: string;
  /// What accepting puts in the box.
  insert: string;
  /// The typed word already is this one.
  exact: boolean;
  /// An argument follows.
  more: boolean;
  match: Match;
}

let ids = 0;
const NONE: ChatCommand[] = [];

export class CommandHint {
  readonly popup = h("div", "chat-cmd");
  /// The arguments of the command being written; the composer places it
  /// above its box.
  readonly hint = h("div", "chat-cmd-hint");
  private popover: Popover;
  private steady = new Steady(() => this.popup.children as HTMLCollectionOf<HTMLElement>, this.popup);
  private rows: Row[] = [];
  private selected = 0;
  /// The reader chose a row of this word's list.
  private moved = false;
  private at: Typing | null = null;
  /// Closed by Escape or by accepting, until this word changes.
  private dismissed: string | null = null;
  private own: ChatCommand[] = [];
  private ownAgent = "";
  private asked = -Infinity;
  private disposed = false;
  private painted = "";
  private readonly id = `chat-cmd-${++ids}`;
  private listed: { own: ChatCommand[]; agent: CommandAgent; commands: Command[] } | null = null;
  private readonly seen = (): void => this.update();

  constructor(private opts: CommandHintOptions) {
    const { input } = opts;
    this.popup.id = this.id;
    this.popover = new Popover(input, opts.anchor, this.popup, () => this.closed());
    this.popup.setAttribute("role", "listbox");
    input.setAttribute("aria-haspopup", "listbox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", this.id);
    // Focus never leaves the box.
    this.popup.addEventListener("mousedown", (e) => e.preventDefault());
    this.popup.addEventListener("scroll", () => {
      const { scrollTop, clientHeight, scrollHeight } = this.popup;
      if (scrollTop + clientHeight >= scrollHeight - clientHeight) this.draw(this.popup.children.length + ROWS_AT_ONCE);
    });
    this.hint.hidden = true;
    for (const type of ["input", "click", "keyup"]) input.addEventListener(type, this.seen);
    this.relabel();
  }

  get isOpen(): boolean {
    return this.popover.isOpen;
  }

  relabel(): void {
    this.popup.setAttribute("aria-label", commandText("chat.cmd.list"));
    this.painted = "";
    this.update();
  }

  /// The text or the caret moved.
  update(): void {
    if (this.disposed) return;
    const { input } = this.opts;
    const agent = this.agent();
    const at = agent ? typing(input.value, input.selectionStart, agent === "codex" ? "/$" : "/") : null;
    this.at = at;
    if (!at || at.word !== this.dismissed) this.dismissed = null;
    this.paintHint(agent);
    // A draft put back into a box nobody is in stays quiet.
    if (!agent || !at || this.dismissed !== null || document.activeElement !== input) return this.popover.close();
    this.fetch(agent);
    const rows = this.find(agent, at);
    if (rows.length === 0) return this.popover.close();
    const signature = JSON.stringify([at.kind, at.word, rows.map((r) => [r.key, r.match.command.args, r.match.command.desc])]);
    if (signature !== this.painted) {
      // The same word: the chosen row stays chosen as the list grows.
      const same = this.painted.startsWith(JSON.stringify([at.kind, at.word]).slice(0, -1));
      if (!same) this.moved = false;
      // Unless the word turns out to be a command and nothing was chosen.
      const kept = same && (this.moved || !rows[0].exact) ? rows.findIndex((r) => r.key === this.rows[this.selected]?.key) : -1;
      this.rows = rows;
      // No value begun, or only letters found here and there ("/tmp"): nothing
      // is chosen, so Enter sends what is written.
      const guess = rows[0].match.tier > 1 || (at.kind === "value" && at.word === "");
      this.selected = kept >= 0 ? kept : guess ? -1 : 0;
      this.painted = signature;
      this.paint();
    }
    if (!this.popover.isOpen) {
      this.popover.open();
      this.select(this.selected);
    }
    this.position();
  }

  /// Keeps the current word without a list (a recalled message).
  hold(): void {
    const agent = this.agent();
    const at = agent ? typing(this.opts.input.value, this.opts.input.selectionStart, "/$") : null;
    this.dismissed = at?.word ?? null;
    this.update();
  }

  /// True when the key was the list's.
  keydown(e: KeyboardEvent): boolean {
    if (!this.isOpen || e.isComposing || e.keyCode === 229) return false;
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return false;
    const n = this.rows.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      this.moved = true;
      const from = this.selected < 0 && e.key === "ArrowUp" ? n : this.selected;
      this.select((from + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Escape") this.dismiss();
    else if (e.key === "Tab") this.accept(Math.max(0, this.selected));
    else if (e.key === "Enter") {
      // Written out already, or nothing chosen: Enter sends.
      if (this.rows[this.selected]?.exact !== false) return false;
      this.accept(this.selected);
    } else return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  }

  /// What sending `text` does; `models` has opened our popover, send nothing.
  route(text: string): Route {
    const agent = this.agent();
    if (!agent) return "send";
    const how = route(this.commands(agent), text);
    if (how === "resume" || how === "autocompact") this.popover.close();
    if (how !== "models") return how;
    this.popover.close();
    return this.opts.openModels() ? "models" : "screen";
  }

  position(): void {
    if (!this.isOpen) return;
    const { root, anchor } = this.opts;
    const outer = root.getBoundingClientRect();
    if (outer.height === 0) return;
    const box = anchor.getBoundingClientRect();
    const scale = layoutScale(root, outer);
    // Above the argument line when it shows.
    const top = this.hint.hidden ? box.top : this.hint.getBoundingClientRect().top;
    this.popup.style.bottom = `${(outer.bottom - top) / scale + 4}px`;
    this.popup.style.left = `${(box.left - outer.left) / scale}px`;
    this.popup.style.width = `${box.width / scale}px`;
    this.popup.style.setProperty("--chat-cmd-room", `${Math.max(0, (top - outer.top) / scale - 8)}px`);
    this.steady.note();
  }

  close(): void {
    this.popover.close();
  }

  dispose(): void {
    if (this.disposed) return;
    this.close();
    this.disposed = true;
    for (const type of ["input", "click", "keyup"]) this.opts.input.removeEventListener(type, this.seen);
    this.popup.remove();
    this.hint.remove();
  }

  // ── What is offered ──────────────────────────────────────────────

  private agent(): CommandAgent | null {
    const agent = this.opts.agent();
    return agent === "claude" || agent === "codex" || agent === "agy" ? agent : null;
  }

  private commands(agent: CommandAgent): Command[] {
    const own = this.ownAgent === agent ? this.own : NONE;
    if (this.listed?.own !== own || this.listed.agent !== agent) {
      this.listed = { own, agent, commands: commandList((this.opts.table ?? COMMANDS)[agent], own) };
    }
    return this.listed.commands;
  }

  private fetch(agent: CommandAgent): void {
    const now = Date.now();
    if (agent === this.ownAgent && now - this.asked < COMMANDS_TTL_MS) return;
    if (agent !== this.ownAgent) this.own = [];
    this.ownAgent = agent;
    this.asked = now;
    void this.opts.commands().then(
      (own) => {
        if (this.disposed || agent !== this.ownAgent) return;
        this.own = own;
        this.update();
      },
      () => undefined,
    );
  }

  private find(agent: CommandAgent, at: Typing): Row[] {
    const commands = this.commands(agent);
    if (at.kind === "word") {
      return rank(commands, at.word).map((match) => ({
        key: `${match.command.source} ${match.command.name}`,
        insert: match.command.name,
        exact: match.exact,
        more: match.command.args !== "",
        match,
      }));
    }
    const owner = find(commands, at.command);
    if (!owner) return [];
    const values = choicesOf(owner.args).map((name): Command => ({ ...owner, name: `/${name}`, aliases: [], args: "", descKey: "", desc: "" }));
    return rank(values, `/${at.word}`).map((match) => {
      const value = match.command.name.slice(1);
      return {
        key: value,
        insert: value,
        exact: match.exact,
        more: false,
        match: { ...match, command: { ...match.command, name: value }, marks: match.marks.map((n) => n - 1) },
      };
    });
  }

  // ── Choosing ─────────────────────────────────────────────────────

  private dismiss(): void {
    this.dismissed = this.at?.word ?? null;
    this.popover.close();
  }

  private accept(index: number): void {
    const { input } = this.opts;
    const row = this.rows[index];
    if (!row || !this.at) return;
    const next = complete(input.value, this.at, row.insert, row.more);
    // Nothing to offer for the word just put there.
    if (!row.more) this.dismissed = row.insert;
    this.popover.close();
    input.value = next.text;
    input.setSelectionRange(next.caret, next.caret);
    input.focus({ preventScroll: true });
    input.dispatchEvent(new Event("input"));
  }

  private closed(): void {
    this.steady.reset();
    this.painted = "";
    this.opts.input.removeAttribute("aria-activedescendant");
  }

  private select(index: number): void {
    this.selected = index;
    this.draw(index + 1);
    const rows = this.popup.children;
    for (let i = 0; i < rows.length; i++) rows[i].setAttribute("aria-selected", String(i === index));
    const row = rows[index] as HTMLElement | undefined;
    if (!row) return this.opts.input.removeAttribute("aria-activedescendant");
    this.opts.input.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView?.({ block: "nearest" });
  }

  // ── Painting ─────────────────────────────────────────────────────

  private paint(): void {
    this.popup.replaceChildren();
    this.popup.scrollTop = 0;
    this.draw(ROWS_AT_ONCE);
    this.select(this.selected);
  }

  /// Draws the rows up to `count` that are not there yet.
  private draw(count: number): void {
    const from = this.popup.children.length;
    this.popup.append(
      ...this.rows.slice(from, count).map((row, n) => {
        const i = from + n;
        const { command, marks } = row.match;
        const el = h("div", `chat-cmd__row chat-cmd__row--${command.source}`);
        el.id = `${this.id}-${i}`;
        el.setAttribute("role", "option");
        const name = h("span", "chat-cmd__name");
        name.dir = "ltr";
        for (let c = 0; c < command.name.length; ) {
          const marked = marks.includes(c);
          let end = c + 1;
          while (end < command.name.length && marks.includes(end) === marked) end++;
          const part = command.name.slice(c, end);
          name.append(marked ? h("mark", "chat-cmd__mark", part) : part);
          c = end;
        }
        const desc = h("span", "chat-cmd__desc", command.descKey ? commandText(command.descKey) : command.desc);
        desc.dir = "auto";
        desc.title = desc.textContent ?? "";
        el.append(name, h("span", "chat-cmd__args", command.args), desc);
        const tags = h("span", "chat-cmd__tags");
        if (this.at?.kind === "word") {
          if (command.source !== "builtin") tags.append(h("span", "chat-cmd__tag", commandText(`chat.cmd.source.${command.source}`)));
          if (command.screen === true) tags.append(h("span", "chat-cmd__tag chat-cmd__tag--screen", commandText("chat.cmd.screen")));
        }
        el.append(tags);
        el.addEventListener("mousemove", () => {
          if (this.selected === i) return;
          this.moved = true;
          this.select(i);
        });
        el.addEventListener("click", (e) => {
          if (this.steady.ok(e, el)) this.accept(i);
        });
        el.setAttribute("aria-selected", String(i === this.selected));
        el.setAttribute("aria-setsize", String(this.rows.length));
        el.setAttribute("aria-posinset", String(i + 1));
        return el;
      }),
    );
  }

  private paintHint(agent: CommandAgent | null): void {
    const text = this.opts.input.value;
    const head = agent ? /^([/$]\S*)[ \t]/.exec(text) : null;
    const command = head && find(this.commands(agent!), head[1]);
    const shown = !!command && command.args !== "" && !text.includes("\n");
    this.hint.hidden = !shown;
    if (!shown) return;
    const line = `${command.name} ${command.args}`;
    if (this.hint.textContent !== line) this.hint.textContent = this.hint.title = line;
  }
}
