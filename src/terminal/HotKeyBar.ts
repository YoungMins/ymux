// HotKey bar shown above every terminal pane. Renders one button per
// `HotKeyDef`, plus a gear management button that opens the `HotKeyManager`
// modal. A click injects the command's bytes into the PTY via the existing
// `writePane` IPC — no new backend command required.

import { iconSvg } from "../ui/icons";
import type { HotKeyDef, Uuid } from "../types";
import { api } from "../ipc/bridge";
import { openHotKeyManager } from "../hotkey/HotKeyManager";
import { t, onLangChange } from "../i18n/i18n";
import type { SendOutcome } from "../chat/host";
import { HOTKEY_NOTE, asMessage, sharedAsDef, visibleHotkeys, type SharedHotKey } from "../library/hotkeys";
import { reviewHotkey } from "../library/askDialog";
import { onLibraryChange, sharedHotkeys } from "../library/store";
import { showToast } from "../ui/Toast";

const ENCODER = new TextEncoder();

export interface HotKeyBarOptions {
  paneId: Uuid;
  initial: HotKeyDef[];
  initialBgColor: string | null;
  /// This pane's `PaneSpec.account` ("" = inherit the workspace's).
  initialAccount?: string;
  onChange: (next: HotKeyDef[]) => void;
  onBgColorChange: (color: string | null) => void;
  /// Fired when the pane's account is changed in the settings dialog.
  onAccountChange?: (account: string) => void;
  /// Fired when a hotkey submits a command to the PTY. These writes go
  /// straight to `writePane` and never pass through xterm's `onData`, so
  /// without this the pane's status machine would never see the submission
  /// and a hotkey-launched command would stay `idle`.
  onSubmit?: () => void;
  /// Sends `text` to the pane's agent as a message; null when no agent runs.
  sendPrompt?: (text: string) => Promise<SendOutcome> | null;
  /// Wraps every redraw after the first: the bar's height may change.
  around?: (render: () => void) => void;
}

export class HotKeyBar {
  readonly element: HTMLElement;
  private hotkeys: HotKeyDef[];
  private opts: HotKeyBarOptions;
  private _cleanupLang: () => void;
  private _cleanupLibrary: () => void;
  /// The shared hotkey's command on its way to the agent.
  private sending: string | null = null;

  constructor(opts: HotKeyBarOptions) {
    this.opts = opts;
    this.hotkeys = [...opts.initial];
    this.element = document.createElement("div");
    this.element.className = "hotkey-bar";
    this.render();
    this._cleanupLang = onLangChange(() => this.redraw());
    // Memos change the library too, and often: only the hotkeys matter here.
    const shared = (): string => JSON.stringify(sharedHotkeys().map(sharedAsDef));
    let shown = shared();
    this._cleanupLibrary = onLibraryChange(() => {
      const next = shared();
      if (next === shown) return;
      shown = next;
      this.redraw();
    });
  }

  dispose(): void {
    this._cleanupLang();
    this._cleanupLibrary();
  }

  /// Keep the dialog's copy of the pane's account current when something
  /// other than the dialog changed it (an account was deleted).
  setAccount(account: string): void {
    this.opts.initialAccount = account;
  }

  setHotKeys(next: HotKeyDef[]): void {
    this.hotkeys = [...next];
    this.redraw();
  }

  /// Re-point the bar at another pane. Points the bar at the pane whose
  /// `PaneSpec` and PTY it reads and writes. `opts.paneId` and
  /// `opts.initialBgColor` / `opts.initialAccount` are the only copies (the ⚙
  /// manager already mutates them in place), so nothing else can go stale.
  bind(paneId: Uuid, hotkeys: HotKeyDef[], bgColor: string | null, account = ""): void {
    this.opts.paneId = paneId;
    this.opts.initialBgColor = bgColor;
    this.opts.initialAccount = account;
    this.hotkeys = [...hotkeys];
    this.redraw();
  }

  private redraw(): void {
    if (this.opts.around) this.opts.around(() => this.render());
    else this.render();
  }

  private render(): void {
    while (this.element.firstChild) this.element.removeChild(this.element.firstChild);
    const { own, shared } = visibleHotkeys(this.hotkeys, sharedHotkeys().map(sharedAsDef));
    this.element.classList.toggle("hotkey-bar--empty", own.length + shared.length === 0);

    for (const def of own) this.element.appendChild(this.button(def, false));
    if (own.length > 0 && shared.length > 0) {
      const divider = document.createElement("span");
      divider.className = "hotkey-bar__divider";
      divider.setAttribute("aria-hidden", "true");
      this.element.appendChild(divider);
    }
    for (const def of shared) this.element.appendChild(this.sharedButton(def));

    const manage = document.createElement("button");
    manage.type = "button";
    manage.className = "hotkey-bar__btn hotkey-bar__btn--manage";
    manage.innerHTML = iconSvg("gear", 14);
    manage.title = t("hotkey.manage");
    manage.setAttribute("aria-label", t("hotkey.manage"));
    manage.addEventListener("click", (ev) => {
      ev.preventDefault();
      this.openManager();
    });
    this.element.appendChild(manage);
  }

  openManager(): void {
    openHotKeyManager(
      this.hotkeys,
      this.opts.initialBgColor,
      (next) => {
        this.hotkeys = [...next];
        this.opts.onChange(this.hotkeys);
        this.redraw();
      },
      (color) => {
        this.opts.initialBgColor = color;
        this.opts.onBgColorChange(color);
      },
      {
        current: this.opts.initialAccount ?? "",
        onChange: (account) => {
          this.opts.initialAccount = account;
          this.opts.onAccountChange?.(account);
        },
      },
      this.opts.paneId,
    );
  }

  /// One a phone wrote looks different and only opens the question.
  private sharedButton(def: SharedHotKey): HTMLButtonElement {
    if (def.ask === undefined) return this.button(def, true);
    const id = def.ask;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "hotkey-bar__btn hotkey-bar__btn--shared hotkey-bar__btn--ask";
    btn.textContent = def.label;
    btn.title = t("hotkeyAsk.waiting");
    btn.setAttribute("aria-label", `${def.label}: ${t("hotkeyAsk.waiting")}`);
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      void reviewHotkey(id);
    });
    return btn;
  }

  private button(def: HotKeyDef, shared: boolean): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = shared ? "hotkey-bar__btn hotkey-bar__btn--shared" : "hotkey-bar__btn";
    btn.textContent = def.label || def.command.slice(0, 16);
    btn.title = def.command;
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      void (shared ? this.executeShared(def) : this.execute(def));
    });
    return btn;
  }

  /// With an agent in the pane a shared hotkey is a message, so a multi-line
  /// one arrives whole. Never typed raw once the agent path was taken.
  private async executeShared(def: HotKeyDef): Promise<void> {
    // Never the agent path, so nothing to wait for.
    if (def.batch) return this.execute(def);
    // A second click must not send the prompt again; another one is refused aloud.
    if (this.sending !== null) {
      if (this.sending !== def.command) showToast(t("hotkeyLib.blocked"));
      return;
    }
    const sending = this.opts.sendPrompt?.(asMessage(def)) ?? null;
    if (sending === null) return this.execute(def);
    this.sending = def.command;
    const outcome = await sending.catch((): SendOutcome => "failed");
    this.sending = null;
    const note = HOTKEY_NOTE[outcome];
    if (note) showToast(t(note));
  }

  private async execute(def: HotKeyDef): Promise<void> {
    this.opts.onSubmit?.();
    if (def.batch) {
      const lines = def.command.split(/\r?\n/).map((l) => l.trimEnd());
      for (const line of lines) {
        if (!line) continue;
        await api.writePane(this.opts.paneId, ENCODER.encode(`${line}\r`));
      }
    } else {
      // Non-batch: send the entire command (newlines included as `\r`) in one
      // shot, followed by a final `\r` so multi-line blocks are committed.
      const normalized = def.command.replace(/\r?\n/g, "\r");
      const terminated = normalized.endsWith("\r") ? normalized : `${normalized}\r`;
      await api.writePane(this.opts.paneId, ENCODER.encode(terminated));
    }
  }
}
