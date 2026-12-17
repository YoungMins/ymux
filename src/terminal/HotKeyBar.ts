// HotKey bar shown above every terminal pane. Renders one button per
// `HotKeyDef`, plus a gear management button that opens the `HotKeyManager`
// modal. A click injects the command's bytes into the PTY via the existing
// `writePane` IPC — no new backend command required.

import { iconSvg } from "../ui/icons";
import type { HotKeyDef, Uuid } from "../types";
import { api } from "../ipc/bridge";
import { openHotKeyManager } from "../hotkey/HotKeyManager";
import { t, onLangChange } from "../i18n/i18n";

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
}

export class HotKeyBar {
  readonly element: HTMLElement;
  private hotkeys: HotKeyDef[];
  private opts: HotKeyBarOptions;
  private _cleanupLang: () => void;

  constructor(opts: HotKeyBarOptions) {
    this.opts = opts;
    this.hotkeys = [...opts.initial];
    this.element = document.createElement("div");
    this.element.className = "hotkey-bar";
    this.render();
    this._cleanupLang = onLangChange(() => this.render());
  }

  dispose(): void {
    this._cleanupLang();
  }

  /// Keep the dialog's copy of the pane's account current when something
  /// other than the dialog changed it (an account was deleted).
  setAccount(account: string): void {
    this.opts.initialAccount = account;
  }

  setHotKeys(next: HotKeyDef[]): void {
    this.hotkeys = [...next];
    this.render();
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
    this.render();
  }

  private render(): void {
    while (this.element.firstChild) this.element.removeChild(this.element.firstChild);
    this.element.classList.toggle("hotkey-bar--empty", this.hotkeys.length === 0);

    for (const def of this.hotkeys) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hotkey-bar__btn";
      btn.textContent = def.label || def.command.slice(0, 16);
      btn.title = def.command;
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        void this.execute(def);
      });
      this.element.appendChild(btn);
    }

    const manage = document.createElement("button");
    manage.type = "button";
    manage.className = "hotkey-bar__btn hotkey-bar__btn--manage";
    manage.innerHTML = iconSvg("gear", 14);
    manage.title = t("hotkey.manage");
    manage.setAttribute("aria-label", t("hotkey.manage"));
    manage.addEventListener("click", (ev) => {
      ev.preventDefault();
      openHotKeyManager(
        this.hotkeys,
        this.opts.initialBgColor,
        (next) => {
          this.hotkeys = [...next];
          this.opts.onChange(this.hotkeys);
          this.render();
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
    });
    this.element.appendChild(manage);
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
