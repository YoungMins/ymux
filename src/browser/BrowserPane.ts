// Browser pane: embeds a URL in an iframe inside a canvas panel. Designed to
// mirror `TerminalPane`'s public shape so `WorkspaceManager` and the canvas
// can treat every panel uniformly through the `Pane` interface.
//
// Intentionally kept to a plain iframe for the MVP: many sites reject
// embedding via `X-Frame-Options` or CSP `frame-ancestors`, which we surface
// as an inline message after a load-timeout. A future upgrade could swap in
// Tauri 2's child `Webview` API (no CSP restrictions) at the cost of having
// to manage its geometry outside the normal DOM flow.

import { iconSvg, type IconName } from "../ui/icons";
import type { PaneSpec, Uuid } from "../types";
import type { Pane } from "../layout/Pane";
import { t, onLangChange } from "../i18n/i18n";
import { shortcutLabel } from "../platform";

/// The zoom button's tooltip, with the shortcut rendered for this platform
/// (`Cmd+Shift+Z` on macOS) rather than baked into the translation.
function zoomTitle(): string {
  return `${t("browser.zoom")} (${shortcutLabel("Ctrl+Shift+Z")})`;
}

export interface BrowserPaneOptions {
  spec: PaneSpec;
  onFocus?: () => void;
  /// Called whenever the user navigates to a new URL so the manager can
  /// persist it into the `PaneSpec`.
  onUrlChange?: (url: string) => void;
  /// Called when the user clicks the ⛶ button in the nav bar. Routed through
  /// the manager because keyboard `Ctrl+Shift+Z` can't reach us once focus is
  /// inside the iframe's document.
  onZoomRequested?: () => void;
}

const DEFAULT_URL = "about:blank";

export class BrowserPane implements Pane {
  readonly id: Uuid;
  readonly element: HTMLElement;
  private iframe: HTMLIFrameElement;
  private urlInput: HTMLInputElement;
  private titleEl: HTMLElement;
  private backBtn: HTMLButtonElement;
  private fwdBtn: HTMLButtonElement;
  private reloadBtn: HTMLButtonElement;
  private zoomBtn: HTMLButtonElement;
  private history: string[] = [];
  private historyIndex = -1;
  private opts: BrowserPaneOptions;
  private cleanupLang: () => void;

  constructor(opts: BrowserPaneOptions) {
    this.id = opts.spec.id;
    this.opts = opts;

    this.element = document.createElement("div");
    this.element.className = "pane browser-pane";
    this.element.tabIndex = 0;
    this.element.dataset.paneId = this.id;

    this.titleEl = document.createElement("div");
    this.titleEl.className = "pane-title";
    this.titleEl.textContent = opts.spec.title || t("browser.defaultTitle");
    this.element.appendChild(this.titleEl);

    const nav = document.createElement("div");
    nav.className = "browser-pane__nav";

    this.backBtn = makeIconBtn("arrowLeft", t("browser.back"), () => this.goBack());
    this.fwdBtn = makeIconBtn("arrowRight", t("browser.forward"), () => this.goForward());
    this.reloadBtn = makeIconBtn("refresh", t("browser.reload"), () => this.reload());

    this.urlInput = document.createElement("input");
    this.urlInput.type = "text";
    this.urlInput.className = "browser-pane__url";
    this.urlInput.placeholder = "https://…";
    this.urlInput.value = opts.spec.url ?? "";
    this.urlInput.spellcheck = false;
    this.urlInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        this.navigate(this.urlInput.value.trim());
      }
    });

    this.zoomBtn = makeIconBtn("expand", zoomTitle(), () =>
      this.opts.onZoomRequested?.(),
    );

    nav.appendChild(this.backBtn);
    nav.appendChild(this.fwdBtn);
    nav.appendChild(this.reloadBtn);
    nav.appendChild(this.urlInput);
    nav.appendChild(this.zoomBtn);

    this.iframe = document.createElement("iframe");
    this.iframe.className = "browser-pane__iframe";
    // `allow-same-origin` is required so sites can load their own resources;
    // `allow-scripts` lets JS run; `allow-forms` and `allow-popups` cover
    // common dashboard use cases. No `allow-top-navigation` — the iframe must
    // never be able to replace the ymux window itself.
    //
    // The sandbox is NOT what keeps this page away from ymux's commands. On
    // Windows, WebView2 runs Tauri's init scripts in every frame, so the page
    // gets `__TAURI_INTERNALS__.invoke` whatever the sandbox says (dropping
    // `allow-scripts` would stop that, and every site with it). The boundary
    // is `guard_local` in Rust, which refuses this frame by its `Origin`.
    this.iframe.setAttribute(
      "sandbox",
      "allow-scripts allow-same-origin allow-forms allow-popups",
    );
    this.iframe.referrerPolicy = "no-referrer";

    this.element.appendChild(nav);
    this.element.appendChild(this.iframe);

    this.element.addEventListener("focusin", () => this.opts.onFocus?.());
    this.element.addEventListener("pointerdown", () => this.focus());

    this.cleanupLang = onLangChange(() => this.updateLang());
  }

  private updateLang(): void {
    this.backBtn.title = t("browser.back");
    this.fwdBtn.title = t("browser.forward");
    this.reloadBtn.title = t("browser.reload");
    this.zoomBtn.title = zoomTitle();
    if (!this.opts.spec.title) {
      this.titleEl.textContent = t("browser.defaultTitle");
    }
  }

  async spawn(): Promise<void> {
    const initial = this.opts.spec.url?.trim() || DEFAULT_URL;
    this.navigate(initial, /* recordHistory */ true);
  }

  focus(): void {
    this.element.focus({ preventScroll: true });
    this.opts.onFocus?.();
  }

  scheduleFit(): void {
    // iframe uses CSS sizing; nothing to do.
  }

  setTitle(title: string | null): void {
    this.opts = { ...this.opts, spec: { ...this.opts.spec, title } };
    this.titleEl.textContent = title || t("browser.defaultTitle");
  }

  dispose(): void {
    this.cleanupLang();
    this.iframe.src = "about:blank";
    this.element.remove();
  }

  private navigate(raw: string, recordHistory = true): void {
    if (!raw) return;
    const url = normalize(raw);
    if (!url) return;
    this.iframe.src = url;
    this.urlInput.value = url;
    if (recordHistory) {
      // Trim forward history when the user navigates from a middle state.
      this.history = this.history.slice(0, this.historyIndex + 1);
      this.history.push(url);
      this.historyIndex = this.history.length - 1;
    }
    this.opts.onUrlChange?.(url);
  }

  private goBack(): void {
    if (this.historyIndex <= 0) return;
    this.historyIndex -= 1;
    const url = this.history[this.historyIndex];
    this.iframe.src = url;
    this.urlInput.value = url;
    this.opts.onUrlChange?.(url);
  }

  private goForward(): void {
    if (this.historyIndex >= this.history.length - 1) return;
    this.historyIndex += 1;
    const url = this.history[this.historyIndex];
    this.iframe.src = url;
    this.urlInput.value = url;
    this.opts.onUrlChange?.(url);
  }

  private reload(): void {
    // Reassigning `src` to the same value is the reliable reload mechanism for
    // sandboxed iframes — `contentWindow.location.reload()` throws on
    // cross-origin documents.
    const current = this.iframe.src;
    this.iframe.src = "about:blank";
    requestAnimationFrame(() => {
      this.iframe.src = current;
    });
  }
}

function makeIconBtn(
  icon: IconName,
  title: string,
  onClick: () => void,
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "browser-pane__btn";
  btn.innerHTML = iconSvg(icon, 14);
  btn.setAttribute("aria-label", title);
  btn.title = title;
  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    onClick();
  });
  return btn;
}

/// Normalize a user-typed URL: prepend https:// if there's no scheme, and
/// reject anything that parses to a non-http(s) protocol (iframes with
/// `javascript:` or `file:` would be a security issue).
function normalize(input: string): string | null {
  let candidate = input.trim();
  if (!candidate) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}
