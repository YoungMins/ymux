// The message box: auto-growing text, attachments, queued messages, send and
// stop. Built once and never re-rendered; the draft is kept per panel.

import { CommandHint } from "./commandHint";
import { HotkeyMenu } from "./hotkeyMenu";
import { HOTKEY_NOTE } from "../library/hotkeys";
import type { ChatHost, SendOutcome } from "./host";
import { baseName, button, h, icon, iconButton, setLabel, tr } from "./dom";

interface Draft {
  text: string;
  attachments: string[];
}

const drafts = new Map<string, Draft>();

export function clearDrafts(): void {
  drafts.clear();
}

const NOTE: Partial<Record<SendOutcome, string>> = {
  typed: "chat.send.typed",
  blocked: "chat.send.blocked",
  "no-agent": "chat.send.noAgent",
  failed: "chat.send.failed",
};

export interface ComposerOptions {
  paneId: string;
  host: ChatHost;
  send: (text: string, attachments: readonly string[]) => Promise<SendOutcome>;
  /// The last message sent or said, for the up arrow.
  lastMessage: () => string;
  resized: () => void;
  /// The Stop button.
  stop: () => void;
  /// The model control, in the row under the text.
  footer: HTMLElement;
  /// The view's root, where the command list is mounted.
  root: HTMLElement;
  /// Opens the model popover; false when there is none.
  openModels: () => boolean;
  /// Opens a command's card; false when it cannot show.
  openCard: (which: "resume" | "autocompact") => boolean;
  /// A dialog waits for an answer: no card may cover it.
  dialogPending: () => boolean;
}

export class Composer {
  readonly element = h("div", "chat-composer");
  readonly input = h("textarea", "chat-composer__input");
  /// Slash command suggestions; `commands.popup` is mounted by the view.
  readonly commands: CommandHint;
  /// The hotkey list; `hotkeys.element` is mounted by the view.
  readonly hotkeys: HotkeyMenu;
  private queueList = h("div", "chat-chips chat-chips--queue");
  private files = h("div", "chat-chips chat-chips--files");
  private note = h("div", "chat-composer__note");
  private noteText = h("span");
  private noteTerminal = button("", "chat-btn chat-btn--quiet");
  private attachButton: HTMLButtonElement;
  private stopButton: HTMLButtonElement;
  private sendButton: HTMLButtonElement;
  private draft: Draft;
  private sending = false;
  /// A hotkey was refused during a send: its note outlasts that send.
  private refused = false;
  private enabled = true;
  private agent = "";
  private queueKey = "";

  constructor(private opts: ComposerOptions) {
    this.draft = drafts.get(opts.paneId) ?? { text: "", attachments: [] };
    drafts.set(opts.paneId, this.draft);

    this.input.rows = 1;
    this.input.dir = "auto";
    this.input.value = this.draft.text;
    this.input.addEventListener("input", () => {
      this.draft.text = this.input.value;
      this.grow();
      this.paintSend();
    });
    this.input.addEventListener("keydown", (e) => this.key(e));
    this.input.addEventListener("paste", (e) => this.paste(e));

    this.attachButton = iconButton("clip", "", "chat-iconbtn chat-composer__attach");
    this.attachButton.addEventListener("click", () => {
      void this.opts.host.pickFiles().then((p) => this.attach(p), () => undefined);
    });
    this.stopButton = iconButton("stop", "", "chat-iconbtn chat-composer__stop");
    this.stopButton.hidden = true;
    this.stopButton.addEventListener("click", () => this.opts.stop());
    this.sendButton = iconButton("send", "", "chat-iconbtn chat-composer__send");
    this.sendButton.addEventListener("click", () => void this.submit());

    this.noteTerminal.append(icon("terminal"), h("span"));
    this.noteTerminal.addEventListener("click", () => this.opts.host.showTerminal());
    this.note.setAttribute("role", "status");
    this.note.append(this.noteText, this.noteTerminal);
    this.note.hidden = true;

    this.hotkeys = new HotkeyMenu({
      host: opts.host,
      root: opts.root,
      send: (text) => {
        this.focus();
        void this.command(text, false, true);
      },
    });

    const row = h("div", "chat-composer__row");
    row.append(this.attachButton, this.hotkeys.button, opts.footer, h("span", "chat-composer__space"), this.stopButton, this.sendButton);
    const box = h("div", "chat-composer__box");
    box.append(this.files, this.input, row);
    this.commands = new CommandHint({
      input: this.input,
      anchor: box,
      root: opts.root,
      commands: () => opts.host.commands(),
      agent: () => opts.host.agent(),
      openModels: opts.openModels,
    });
    this.element.append(this.queueList, this.note, this.commands.hint, box);
    this.relabel();
    this.paintFiles();
  }

  relabel(): void {
    const placeholder = tr("chat.placeholder", { agent: this.agent || "agent" });
    this.input.placeholder = placeholder;
    this.input.setAttribute("aria-label", placeholder);
    setLabel(this.attachButton, tr("chat.attach"));
    this.hotkeys.relabel();
    setLabel(this.stopButton, tr("chat.stop"));
    setLabel(this.sendButton, tr("chat.send"));
    this.commands.relabel();
    this.noteTerminal.lastElementChild!.textContent = tr("chat.openTerminal");
  }

  /// A send is on its way.
  get busy(): boolean {
    return this.sending;
  }

  setState(agent: string, enabled: boolean, working: boolean): void {
    if (agent !== this.agent) {
      this.agent = agent;
      this.relabel();
    }
    this.enabled = enabled;
    this.stopButton.hidden = !working;
    this.paintSend();
    this.paintQueue();
  }

  focus(): void {
    this.input.focus({ preventScroll: true });
  }

  attach(paths: readonly string[]): void {
    for (const p of paths) if (p && !this.draft.attachments.includes(p)) this.draft.attachments.push(p);
    this.paintFiles();
  }

  grow(): void {
    this.input.style.height = "auto";
    // 0 while hidden: leave it to the CSS minimum.
    if (this.input.scrollHeight > 0) this.input.style.height = `${this.input.scrollHeight}px`;
    this.opts.resized();
  }

  private paintSend(): void {
    this.sendButton.disabled =
      !this.enabled || this.sending || (this.input.value.trim() === "" && this.draft.attachments.length === 0);
  }

  private chip(label: string, title: string, removeLabel: string, remove: () => void): HTMLElement {
    const chip = h("span", "chat-chip");
    const text = h("span", "chat-chip__text", label);
    text.title = title;
    const x = iconButton("close", removeLabel, "chat-iconbtn chat-chip__x");
    x.addEventListener("click", remove);
    chip.append(text, x);
    return chip;
  }

  private paintFiles(): void {
    this.files.replaceChildren(
      ...this.draft.attachments.map((path) =>
        this.chip(baseName(path), path, tr("chat.removeAttachment", { name: baseName(path) }), () => {
          this.draft.attachments = this.draft.attachments.filter((p) => p !== path);
          this.paintFiles();
          this.focus();
        }),
      ),
    );
    this.files.hidden = this.draft.attachments.length === 0;
    this.paintSend();
  }

  private paintQueue(): void {
    const queue = this.opts.host.queue();
    const key = JSON.stringify(queue);
    if (key === this.queueKey) return;
    this.queueKey = key;
    const chips = queue.map((text, i) => {
      const chip = this.chip(text, text, tr("chat.unqueue"), () => {
        // The queue may have moved since these chips were drawn.
        if (this.opts.host.queue()[i] === text) {
          this.opts.host.unqueue(i);
        }
        this.queueKey = "";
        this.paintQueue();
      });
      chip.prepend(h("span", "chat-chip__tag", tr("chat.queued")));
      return chip;
    });
    this.queueList.replaceChildren(...chips);
    this.queueList.hidden = chips.length === 0;
  }

  private key(e: KeyboardEvent): void {
    // An IME's Enter commits the composition, it does not send.
    if (e.isComposing || e.keyCode === 229) return;
    if (this.commands.keydown(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      void this.submit();
    } else if (e.key === "ArrowUp" && this.input.value === "" && !e.shiftKey) {
      const last = this.opts.lastMessage();
      if (!last) return;
      e.preventDefault();
      this.setText(last);
      this.input.setSelectionRange(last.length, last.length);
      // A recalled command is not being typed.
      this.commands.hold();
    }
  }

  /// Puts a text that was not sent into the empty box, caret at its end;
  /// false when something else is written there.
  restore(text: string): boolean {
    // A cancelled send's text is still there, perhaps with more typed after it.
    if (this.input.value.trim() === text.trim()) return true;
    if (this.sending && this.input.value.trim().startsWith(text.trim())) return true;
    if (this.input.value !== "") return false;
    this.setText(text);
    this.input.setSelectionRange(text.length, text.length);
    this.commands.hold();
    return true;
  }

  private setText(text: string): void {
    this.input.value = text;
    this.draft.text = text;
    this.grow();
    this.paintSend();
  }

  private paste(e: ClipboardEvent): void {
    const data = e.clipboardData;
    if (!data) return;
    const hasImage = [...data.items].some((i) => i.type.startsWith("image/"));
    // Text wins: office apps put a picture of the text beside it.
    if (!hasImage || data.getData("text/plain")) return;
    e.preventDefault();
    void this.opts.host.pasteImage().then((path) => path && this.attach([path]), () => undefined);
  }

  private showNote(outcome: SendOutcome, hotkey = false): void {
    const key = (hotkey ? HOTKEY_NOTE : NOTE)[outcome];
    this.note.hidden = !key;
    this.noteText.textContent = key ? tr(key) : "";
    this.noteTerminal.hidden = outcome !== "typed" && outcome !== "blocked";
    this.opts.resized();
  }

  async submit(): Promise<void> {
    const sent = this.input.value;
    const text = sent.trim();
    const attachments = [...this.draft.attachments];
    if (this.sending || !this.enabled || (text === "" && attachments.length === 0)) return;
    let route = this.commands.route(text);
    if (route === "resume" || route === "autocompact") {
      if (this.opts.dialogPending()) {
        this.showNote("blocked");
        return;
      }
      this.setText("");
      this.commands.update();
      if (this.opts.openCard(route)) return;
      this.setText(sent);
      route = "screen";
    }
    if (route === "models") {
      this.setText("");
      this.commands.update();
      return;
    }
    this.commands.hold();
    const outcome = await this.deliver(text, attachments);
    if (outcome === "sent" || outcome === "queued" || outcome === "typed") {
      // Keep what was typed while it was on its way.
      const now = this.input.value;
      this.setText(now === sent ? "" : now.startsWith(sent) ? now.slice(sent.length).trimStart() : now);
      this.draft.attachments = this.draft.attachments.filter((p) => !attachments.includes(p));
      this.paintFiles();
      this.commands.update();
    }
    this.sentAs(outcome, route === "screen");
  }

  /// A command chosen on a card: the draft and its attachments stay. One that
  /// did not go out is put into the empty box. `screen`: then the terminal.
  async command(text: string, screen = false, hotkey = false): Promise<void> {
    if (this.sending || !this.enabled) {
      // No room for it in the box (a hotkey: at all): say that it did not go out.
      if (!this.restore(text) || hotkey) this.showNote(this.sending ? "blocked" : "no-agent", hotkey);
      this.refused = hotkey && this.sending;
      return;
    }
    const outcome = await this.deliver(text, []);
    if (outcome !== "sent" && outcome !== "queued" && outcome !== "typed" && outcome !== "stopped") this.restore(text);
    this.sentAs(outcome, screen, hotkey);
  }

  private async deliver(text: string, attachments: readonly string[]): Promise<SendOutcome> {
    this.sending = true;
    this.refused = false;
    this.note.hidden = true;
    this.paintSend();
    let outcome: SendOutcome;
    try {
      outcome = await this.opts.send(text, attachments);
    } catch {
      outcome = "failed";
    }
    this.sending = false;
    return outcome;
  }

  private sentAs(outcome: SendOutcome, screen: boolean, hotkey = false): void {
    // Only the terminal shows what the command prints; a queued one runs there.
    if (screen && (outcome === "sent" || outcome === "queued")) this.opts.host.showTerminal();
    if (!this.refused || NOTE[outcome]) this.showNote(outcome, hotkey);
    this.paintSend();
    this.paintQueue();
  }
}
