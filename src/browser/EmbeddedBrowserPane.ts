// Embedded browser pane: uses Tauri 2's Window::add_child to embed a webview
// as a true child of the main window. Compared with an iframe, this:
//   - Bypasses X-Frame-Options / CSP (no iframe restrictions)
//   - Is placed at the placeholder's real screen rect, so on a zoomed canvas it
//     stays live and its page zoom follows the canvas zoom (setCanvasLive)
//   - Preserves correct z-order, focus, and virtual-desktop behaviour

import { iconSvg, type IconName } from "../ui/icons";
import type { PaneSpec, Uuid } from "../types";
import type { Pane } from "../layout/Pane";
import { api, fsApi } from "../ipc/bridge";
import { t, onLangChange } from "../i18n/i18n";
import { isPopupOpen, registerBlurListener } from "./popupBlur";
import { afterHandBack, hideAfterHandBack } from "./focusHandoff";
import { previewUnavailableText } from "../preview/previewUrl";
import { describeFsError } from "../files/FilesPane";

export interface EmbeddedBrowserPaneOptions {
  spec: PaneSpec;
  onFocus?: () => void;
  onUrlChange?: (url: string) => void;
}

export class EmbeddedBrowserPane implements Pane {
  readonly id: Uuid;
  readonly element: HTMLElement;
  private url: string;
  private placeholder: HTMLDivElement;
  private urlInput: HTMLInputElement;
  private backBtn: HTMLButtonElement;
  private fwdBtn: HTMLButtonElement;
  private reloadBtn: HTMLButtonElement;
  private resizeObserver: ResizeObserver;
  private fitRaf: number | null = null;
  private spawned = false;
  /// The HTML file this panel previews until it has a URL for it (rule 20).
  private previewPath: string;
  /// The preview could not be started: a note stands where the page would be.
  private previewFailed = false;
  private opts: EmbeddedBrowserPaneOptions;
  private cleanupLang: () => void;
  private history: string[] = [];
  private historyIndex = -1;
  private hiddenForPopup = false;
  private hiddenForCanvas = false;
  /// Page zoom the canvas wants (1 = none), and the one last sent.
  private zoom = 1;
  private lastZoom = 1;
  private unregisterBlur: (() => void) | null = null;
  /// Last bounds sent, as "x,y,w,h", so the position check below only
  /// talks to the backend when something moved.
  private lastBounds = "";
  private positionTimer: ReturnType<typeof setInterval> | null = null;
  private readonly onWindowResize = (): void => this.scheduleFit();

  constructor(opts: EmbeddedBrowserPaneOptions) {
    this.id = opts.spec.id;
    this.opts = opts;
    this.url = opts.spec.url?.trim() || "";
    this.previewPath = opts.spec.preview_path ?? "";

    this.element = document.createElement("div");
    this.element.className = "pane browser-pane";
    this.element.tabIndex = 0;
    this.element.dataset.paneId = this.id;

    const titleEl = document.createElement("div");
    titleEl.className = "pane-title";
    titleEl.textContent = opts.spec.title || t("browser.defaultTitle");
    this.element.appendChild(titleEl);

    // Nav bar
    const nav = document.createElement("div");
    nav.className = "browser-pane__nav";

    this.backBtn = iconBtn("arrowLeft", t("browser.back"), () => this.goBack());
    this.fwdBtn = iconBtn("arrowRight", t("browser.forward"), () => this.goForward());
    this.reloadBtn = iconBtn("refresh", t("browser.reload"), () => this.doReload());

    this.urlInput = document.createElement("input");
    this.urlInput.type = "text";
    this.urlInput.className = "browser-pane__url";
    this.urlInput.placeholder = "https://…";
    this.urlInput.value = this.url;
    this.urlInput.spellcheck = false;
    this.urlInput.disabled = true;
    this.urlInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        const raw = this.urlInput.value.trim();
        if (raw) this.navigate(raw);
      }
    });

    nav.appendChild(this.backBtn);
    nav.appendChild(this.fwdBtn);
    nav.appendChild(this.reloadBtn);
    nav.appendChild(this.urlInput);
    this.element.appendChild(nav);

    // Placeholder — the child webview is positioned over this area
    this.placeholder = document.createElement("div");
    this.placeholder.className = "embedded-browser-pane__placeholder";
    this.placeholder.style.flex = "1 1 auto";
    this.placeholder.style.minHeight = "0";
    this.placeholder.style.minWidth = "0";
    this.placeholder.style.background = "var(--bg-hover)";
    this.placeholder.style.position = "relative";
    // Let pointer events pass through to the embedded browser webview below.
    // Without this the main WebView2 HTML intercepts all clicks in this area
    // and the embedded child webview never receives them.
    this.placeholder.style.pointerEvents = "none";
    this.element.appendChild(this.placeholder);

    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
    this.resizeObserver.observe(this.placeholder);

    this.element.addEventListener("focusin", () => this.opts.onFocus?.());
    this.element.addEventListener("pointerdown", () => this.focus());

    this.cleanupLang = onLangChange(() => {
      this.backBtn.title = t("browser.back");
      this.fwdBtn.title = t("browser.forward");
      this.reloadBtn.title = t("browser.reload");
    });
  }

  async spawn(): Promise<void> {
    if (this.spawned) return;

    // A preview panel (rule 20) asks for a fresh URL: the stored one holds a
    // token from an earlier run.
    const preview = await this.freshPreviewUrl();
    if (this.spawned) return;
    if (preview && "error" in preview) {
      // Not the start page: say what is wrong where the page would be.
      this.previewFailed = true;
      this.placeholder.textContent = previewUnavailableText(preview.error);
      this.placeholder.style.padding = "12px";
      this.placeholder.style.color = "var(--fg-muted)";
      this.placeholder.style.fontSize = "12px";
      return;
    }
    const previewUrl = preview?.url ?? null;
    const initial = previewUrl ?? (this.url
      ? normalizeUrl(this.url) ?? "https://www.bing.com"
      : "https://www.bing.com");
    this.url = initial;

    // Wait for the placeholder to have non-zero dimensions before spawning.
    if (this.placeholder.getBoundingClientRect().width <= 1) {
      await new Promise<void>((resolve) => {
        const ro = new ResizeObserver(() => {
          if (this.placeholder.getBoundingClientRect().width > 1) {
            ro.disconnect();
            resolve();
          }
        });
        ro.observe(this.placeholder);
        setTimeout(() => { ro.disconnect(); resolve(); }, 2000);
      });
    }

    const bounds = this.getPhysicalBounds();

    this.spawned = true;
    this.urlInput.value = initial;
    this.urlInput.disabled = false;
    this.pushHistory(initial);

    // Fire and forget — the IPC reply may be delayed on Windows but the
    // webview is still created on the main thread.
    void api
      .createEmbeddedBrowser(this.id, initial, bounds.x, bounds.y, bounds.width, bounds.height)
      .catch((e) => console.error("[EmbeddedBrowserPane] create failed", e));

    this.unregisterBlur = registerBlurListener((blurred) => this.onPopupBlur(blurred));
    if (isPopupOpen()) {
      this.onPopupBlur(true);
    }
    // The canvas may have hidden this pane before it existed: applyVisibility
    // returned early then, and the webview was just created visible.
    if (this.hiddenForCanvas) this.applyVisibility();

    // The webview is created asynchronously on the main thread, so bounds
    // sent before it exists are dropped, and the layout may have shifted in
    // the meantime (fonts, a tab strip, the side panel). Re-send a few times
    // once it is likely up.
    for (const ms of [50, 250, 1000]) {
      setTimeout(() => {
        // An early hide may have been dropped too: repeat it while hidden.
        if (this.hiddenForPopup || this.hiddenForCanvas) this.applyVisibility();
        else {
          this.syncBounds(true);
          this.syncZoom(true);
        }
      }, ms);
    }
    // ResizeObserver only reports size changes; a pane that moves without
    // resizing (a row above it grows, a strip appears) would leave the
    // webview behind, over this pane's address bar. A cheap position check
    // catches that.
    // A banner above the workspace host moves this pane without resizing
    // its placeholder: the host shrinking is the signal.
    this.observeHost();
    this.positionTimer = setInterval(() => this.syncBounds(false), 400);
    window.addEventListener("resize", this.onWindowResize);
  }

  /// The preview server's URL for this panel's `preview_path`, or null when
  /// it has none or the server refuses (the file moved, its folder is too broad).
  private async freshPreviewUrl(): Promise<{ url: string } | { error: string } | null> {
    const path = this.previewPath;
    if (!path) return null;
    try {
      return { url: await fsApi.htmlPreviewOpen(path) };
    } catch (e) {
      console.warn("[EmbeddedBrowserPane] preview unavailable", e);
      return { error: describeFsError(e) };
    }
  }

  /// Show `raw` (an http(s) URL) now, as if typed in the address bar.
  navigateTo(raw: string): void {
    if (this.previewFailed) {
      // The note stands in for a webview that was never made: start it now.
      this.previewFailed = false;
      this.previewPath = "";
      this.placeholder.textContent = "";
      this.url = raw;
      void this.spawn();
      return;
    }
    this.navigate(raw);
  }

  /// Reload the current page (preview live reload).
  reload(): void {
    this.doReload();
  }

  /// Send the placeholder's current bounds to the webview: always when
  /// `force`, otherwise only if they changed since the last send.
  private syncBounds(force: boolean): void {
    if (!this.spawned || this.hiddenForPopup || this.hiddenForCanvas) return;
    const b = this.getPhysicalBounds();
    const key = `${b.x},${b.y},${b.width},${b.height}`;
    if (!force && key === this.lastBounds) return;
    this.lastBounds = key;
    void api.setEmbeddedBrowserBounds(this.id, b.x, b.y, b.width, b.height).catch(() => {});
  }

  /// Send the page zoom: always when `force`, otherwise only if it changed.
  private syncZoom(force: boolean): void {
    if (!this.spawned || this.hiddenForPopup || this.hiddenForCanvas) return;
    if (!force && this.zoom === this.lastZoom) return;
    this.lastZoom = this.zoom;
    void api.setEmbeddedBrowserZoom(this.id, this.zoom).catch(() => {});
  }

  /// Canvas: false hides the OS child window, true shows it again at page
  /// zoom `zoom`. Hidden while either the popup blur or the canvas says so.
  setCanvasLive(live: boolean, zoom = 1): void {
    this.hiddenForCanvas = !live;
    this.zoom = zoom;
    this.applyVisibility();
  }

  private onPopupBlur(blurred: boolean): void {
    this.hiddenForPopup = blurred;
    this.applyVisibility();
  }

  private applyVisibility(): void {
    if (!this.spawned) return;
    if (this.hiddenForPopup || this.hiddenForCanvas) {
      // A child that holds keyboard focus hands it back before it hides.
      // The handoff is async: the pane may have been shown again meanwhile.
      hideAfterHandBack(
        this.id,
        () => this.spawned && (this.hiddenForPopup || this.hiddenForCanvas),
        () => {
          void api.setEmbeddedBrowserVisible(this.id, false).catch(() => {});
        },
      );
    } else {
      // Restore the real bounds — Rust's set_embedded_browser_visible(true) is
      // a no-op; the frontend must re-emit them.
      void api.setEmbeddedBrowserVisible(this.id, true).catch(() => {});
      this.syncBounds(true);
      this.syncZoom(false);
    }
  }

  focus(): void {
    this.element.focus({ preventScroll: true });
    this.opts.onFocus?.();
  }

  /// Watch the workspace host once the placeholder sits under it (it may be
  /// mounted after spawn()); observing the same element twice is a no-op.
  private observeHost(): void {
    const stageHost = this.placeholder.closest(".workspace-host");
    if (stageHost) this.resizeObserver.observe(stageHost);
  }

  scheduleFit(): void {
    this.observeHost();
    if (this.fitRaf !== null) return;
    this.fitRaf = requestAnimationFrame(() => {
      this.fitRaf = null;
      this.syncBounds(true);
    });
  }

  setTitle(title: string | null): void {
    const el = this.element.querySelector(".pane-title");
    if (el) el.textContent = title || t("browser.defaultTitle");
  }

  dispose(): void {
    this.cleanupLang();
    this.resizeObserver.disconnect();
    if (this.positionTimer !== null) {
      clearInterval(this.positionTimer);
      this.positionTimer = null;
    }
    window.removeEventListener("resize", this.onWindowResize);
    if (this.unregisterBlur) {
      this.unregisterBlur();
      this.unregisterBlur = null;
    }
    if (this.fitRaf !== null) {
      cancelAnimationFrame(this.fitRaf);
      this.fitRaf = null;
    }
    if (this.spawned) {
      this.spawned = false;
      const id = this.id;
      afterHandBack(id, () => {
        void api.destroyEmbeddedBrowser(id).catch(() => {});
      });
    }
    this.element.remove();
  }

  // ── Navigation ────────────────────────────────────────────────────────

  private navigate(raw: string): void {
    const url = normalizeUrl(raw);
    if (!url) return;
    this.url = url;
    this.urlInput.value = url;
    this.pushHistory(url);
    if (this.spawned) {
      void api.navigateEmbeddedBrowser(this.id, url).catch((e) =>
        console.error("[EmbeddedBrowserPane] navigate failed", e),
      );
    }
    this.opts.onUrlChange?.(url);
  }

  private goBack(): void {
    if (this.historyIndex <= 0) return;
    this.historyIndex -= 1;
    const url = this.history[this.historyIndex];
    this.url = url;
    this.urlInput.value = url;
    if (this.spawned) void api.navigateEmbeddedBrowser(this.id, url).catch(() => {});
    this.opts.onUrlChange?.(url);
  }

  private goForward(): void {
    if (this.historyIndex >= this.history.length - 1) return;
    this.historyIndex += 1;
    const url = this.history[this.historyIndex];
    this.url = url;
    this.urlInput.value = url;
    if (this.spawned) void api.navigateEmbeddedBrowser(this.id, url).catch(() => {});
    this.opts.onUrlChange?.(url);
  }

  private doReload(): void {
    if (this.spawned && this.url) {
      void api.navigateEmbeddedBrowser(this.id, this.url).catch(() => {});
    }
  }

  private pushHistory(url: string): void {
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push(url);
    this.historyIndex = this.history.length - 1;
  }

  // ── Bounds ────────────────────────────────────────────────────────────

  /// Return the placeholder rect in physical pixels relative to the main
  /// window's content area. Child webviews use window-relative coordinates,
  /// so no win.innerPosition() offset is needed.
  private getPhysicalBounds(): { x: number; y: number; width: number; height: number } {
    const scale = window.devicePixelRatio || 1;
    const r = this.placeholder.getBoundingClientRect();
    return {
      x: Math.round(r.left * scale),
      y: Math.round(r.top * scale),
      width: Math.max(1, Math.round(r.width * scale)),
      height: Math.max(1, Math.round(r.height * scale)),
    };
  }
}

function iconBtn(icon: IconName, title: string, onClick: () => void): HTMLButtonElement {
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

function normalizeUrl(input: string): string | null {
  let candidate = input.trim();
  if (!candidate) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}
