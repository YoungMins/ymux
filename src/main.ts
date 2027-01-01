// App entry point. Bootstraps the frontend by pulling the initial config +
// detected shells from the Rust backend, then mounts the workspace bar and
// workspace host and wires keyboard shortcuts.

// MUST be the first import: refuses to boot inside a frame (security).
import "./bootGuard";
import { startIpcFallbackWatch } from "./ipc/ipcFallback";
import "./style.css";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { forwardedKeyInit } from "./browser/forwardedKeys";
import { noteMainFocused } from "./browser/focusHandoff";
import { api, onAgentsChanged, onAgentsScanned, onCodexTailEnded, onCodexTurnEnded, onPaneLabels } from "./ipc/bridge";
import { WorkspaceManager, MAX_WORKSPACES } from "./workspace/WorkspaceManager";
import { mountWorkspaceBar } from "./workspace/WorkspaceBar";
import { mountWorkspacePanel, refreshWorkspacePanel } from "./workspace/WorkspacePanel";
import { mountBannerStack } from "./ui/bannerStack";
import { mountUpdateBanner } from "./update/UpdateBanner";
import { mountFeedbackBanner } from "./feedback/FeedbackBanner";
import { mountStatusBar } from "./statusbar/StatusBar";
import { getLang, initLang, onLangChange, t } from "./i18n/i18n";
import { mountCommandPalette, toggle as togglePalette } from "./palette/CommandPalette";
import { mountEmptyStates } from "./onboarding/EmptyState";
import { mountFirstRunCard } from "./onboarding/FirstRunCard";
import { builtinCommands } from "./palette/commands";
import { listenAutoAnswers } from "./autocontinue/control";
import { startManagerWiring } from "./manager/managerWiring";
import { startRemote } from "./remote/remoteWiring";
import { isDiffReviewOpen, mountDiffReview } from "./diff/DiffReview";
import { isFanoutCompareOpen, mountFanoutCompare } from "./fanout/FanoutCompare";
import { askText } from "./ui/Dialog";
import { hasMod, isWorkspaceSwitch } from "./platform";
import { isModalOverlayOpen } from "./ui/modalOpen";
import { flushMemos, mountSidePanel, toggleFileDock } from "./sidepanel/SidePanel";
import { startLibrary } from "./library/store";
import { bounded, runQuitGuard } from "./tray/quitGuard";
import { flushAllScrollback } from "./terminal/scrollbackRegistry";
import { applyAppearance } from "./appearance/appearance";
import { startSettingsSync } from "./settings/syncSettings";

startIpcFallbackWatch();

async function main(): Promise<void> {
  initLang();

  const app = document.getElementById("app");
  if (!app) throw new Error("#app mount point missing");

  const bootstrap = await api.loadBootstrap();
  // Before any pane is built: terminals pick their palette from it.
  applyAppearance(bootstrap.config.appearance);
  if (bootstrap.shells.length === 0) {
    const warn = document.createElement("div");
    warn.textContent = t("app.noShells");
    warn.style.padding = "20px";
    app.appendChild(warn);
    return;
  }

  // Left workspace panel (full height) + main column (top bar, panes, status).
  const panelEl = document.createElement("div");
  panelEl.className = "workspace-panel-host";
  const appMain = document.createElement("div");
  appMain.className = "app-main";
  app.appendChild(panelEl);
  app.appendChild(appMain);

  // Row under the top bar: the workspace area plus the right-side file dock.
  const body = document.createElement("div");
  body.className = "app-body";
  appMain.appendChild(body);

  // The central area: the banner stack (first, in flow) above the workspace host.
  const stage = document.createElement("div");
  stage.className = "workspace-stage";
  body.appendChild(stage);
  const host = document.createElement("div");
  host.className = "workspace-host";
  stage.appendChild(host);
  const bannerStack = mountBannerStack(stage);

  // Shared hotkeys and memos, before the panels are built so a bar is at its
  // height when a terminal is first measured. A slow load does not hold boot.
  await bounded(startLibrary().catch((e) => console.warn("library load failed:", e)), 1000);

  const manager = new WorkspaceManager(host, bootstrap.config, bootstrap.shells);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => manager.setBannerHeight(bannerStack.offsetHeight)).observe(bannerStack);
  }
  mountWorkspaceBar(appMain, manager, bootstrap.shells);
  // The bar was appended after the body row; move it to the top of the
  // column. (`host` is no longer a child of appMain, so anchor on `body`.)
  const bar = appMain.querySelector(".workspace-bar");
  if (bar) appMain.insertBefore(bar, body);

  mountWorkspacePanel(panelEl, manager);

  await manager.start();
  startSettingsSync(manager);
  mountEmptyStates(manager);
  mountFirstRunCard(manager);
  mountSidePanel(body, manager);
  // Agent tree: subscribe first, then seed, so no change slips between.
  void onAgentsChanged((s) => manager.applyAgents(s))
    .catch((e) => console.warn("agents:changed listen failed:", e))
    .then(() => api.getAgents())
    .then((s) => manager.applyAgents(s))
    .catch((e) => console.warn("get_agents failed:", e));
  // Scan heartbeat: tells the fan-out ready gate the lead list is current.
  void onAgentsScanned((ms) => manager.noteAgentScan(ms)).catch((e) =>
    console.warn("agents:scanned listen failed:", e),
  );
  void onCodexTurnEnded((e) => manager.noteCodexTurnEnded(e)).catch((e) =>
    console.warn("codex-turn-ended listen failed:", e),
  );
  void onCodexTailEnded((id) => manager.noteCodexTailEnded(id)).catch((e) =>
    console.warn("codex-tail-ended listen failed:", e),
  );

  // Auto-continue answers feed the AUTO badge's tooltip log.
  // Remote server: commands from a paired phone and pairing requests are
  // handled here, not in Settings, so they work with Settings closed.
  startRemote(manager);
  startManagerWiring(manager);

  void listenAutoAnswers().catch((e) => console.warn("auto-continue listen failed:", e));

  // Tab labels: subscribe first, then seed, so no change slips between.
  void onPaneLabels((labels) => manager.applyPaneLabels(labels))
    .catch((e) => console.warn("panes:labels listen failed:", e))
    .then(() => api.getPaneLabels())
    .then((labels) => manager.applyPaneLabels(labels))
    .catch((e) => console.warn("get_pane_labels failed:", e));

  // Listen for update-available events from the Rust poller. Non-fatal if the
  // listen fails (e.g. capability denied in some harness); app keeps running.
  void mountUpdateBanner(bannerStack).catch((e) =>
    console.warn("mountUpdateBanner failed:", e),
  );

  // Rate / star invitation: the backend decides when and records it.
  mountFeedbackBanner(bannerStack);

  // System monitor status bar — sits at the bottom of #app.
  void mountStatusBar(appMain, manager).catch((e) =>
    console.warn("mountStatusBar failed:", e),
  );

  // Command palette (Ctrl+Shift+P)
  mountCommandPalette(document.body, () => builtinCommands(manager));

  // Diff review overlay (palette "Review changes", Git pane button)
  mountDiffReview(document.body, manager);
  mountFanoutCompare(document.body, manager);

  // Replay shortcuts that were captured inside a child browser webview
  // (its `initialization_script` forwards them via the `forward_keystroke`
  // command, which re-emits this event). Synthesize a KeyboardEvent so the
  // existing window keydown handler below catches it as if the user had
  // pressed the key inside the main webview.
  //
  // The payload originates from a website, so only the fixed shortcut table
  // in `forwardedKeys.ts` is replayed, keyed by `code` with a derived `key`.
  void listen<unknown>("ymux:forwarded-key", (ev) => {
    const init = forwardedKeyInit(ev.payload);
    if (!init) return;
    // forward_keystroke already moved focus to the main webview.
    noteMainFocused();
    window.dispatchEvent(new KeyboardEvent("keydown", init));
  }).catch((e) => console.warn("forwarded-key listen failed:", e));

  // Global keybindings. Tauri's global-shortcut plugin is overkill for
  // window-local bindings — plain DOM events are sufficient inside WebView2.
  window.addEventListener("keydown", (ev) => {
    // The diff review covers the window: the shortcuts below act on the
    // panes behind it (close, split, new tab, workspace switch), so they
    // stand down while it is open. Its own keys are handled inside it.
    if (isDiffReviewOpen() || isFanoutCompareOpen()) return;
    const key = ev.key;
    // Primary modifier: Cmd on macOS, Ctrl elsewhere. See src/platform.ts.
    const mod = hasMod(ev);

    // Settings and the palette are modal too: typing there must not split or
    // close a pane behind it. Only the shortcut that toggles the palette
    // stays live (Escape is handled by each overlay itself).
    if (isModalOverlayOpen()) {
      const togglesPalette = mod && ev.shiftKey && (key === "P" || key === "p");
      if (!togglesPalette) return;
    }

    // Switch workspaces: Ctrl+Alt+1..9 on Windows (Ctrl+Shift+digit is
    // intercepted at the OS level by some apps), plain Cmd+1..9 on macOS.
    // Either way the digit comes from `ev.code`, which is layout-independent
    // ("Digit1"…"Digit9"), so Korean / AZERTY / etc. users who produce a
    // different character on the number row still get the right workspace.
    if (isWorkspaceSwitch(ev)) {
      // The digit is a display POSITION (the number the panel shows), not an id.
      const pos = Number.parseInt(ev.code.slice(-1), 10);
      if (pos >= 1 && pos <= MAX_WORKSPACES) {
        ev.preventDefault();
        void manager.activateByPosition(pos).then(() => refreshWorkspacePanel(app));
      }
      return;
    }

    // Ctrl+Alt+N (Cmd+Opt+N on macOS) adds a new memo to the active
    // workspace's canvas. Layout-independent via ev.code so non-QWERTY users
    // still hit the same physical key.
    if (mod && ev.altKey && !ev.shiftKey && ev.code === "KeyN") {
      ev.preventDefault();
      void manager.addMemo();
      return;
    }

    // Ctrl+Shift+H horizontal split.
    if (mod && ev.shiftKey && (key === "H" || key === "h")) {
      ev.preventDefault();
      void manager.splitFocused("horizontal");
      return;
    }

    // Ctrl+Shift+V vertical split.
    if (mod && ev.shiftKey && (key === "V" || key === "v")) {
      ev.preventDefault();
      void manager.splitFocused("vertical");
      return;
    }

    // Ctrl+Shift+W close focused pane.
    if (mod && ev.shiftKey && (key === "W" || key === "w")) {
      ev.preventDefault();
      void manager.closeFocused();
      return;
    }

    // Ctrl+Shift+Y reopens the most recently closed pane.
    if (mod && ev.shiftKey && !ev.altKey && (key === "Y" || key === "y")) {
      ev.preventDefault();
      void manager.reopenClosedPane();
      return;
    }

    // Ctrl+Shift+T new panel at the viewport centre.
    if (mod && ev.shiftKey && (key === "T" || key === "t")) {
      ev.preventDefault();
      void manager.newPanel();
      return;
    }

    // Ctrl+Tab cycle. Deliberately Ctrl on macOS too: Cmd+Tab is the OS
    // application switcher and never reaches the webview.
    if (ev.ctrlKey && !ev.shiftKey && key === "Tab") {
      ev.preventDefault();
      manager.cycleFocus(1);
      return;
    }
    if (ev.ctrlKey && ev.shiftKey && key === "Tab") {
      ev.preventDefault();
      manager.cycleFocus(-1);
      return;
    }

    // Ctrl+Shift+Left / Right swap the focused pane with the previous / next
    // pane in depth-first order (wrapping). Arrow keys are layout-independent
    // and unused elsewhere.
    if (mod && ev.shiftKey && !ev.altKey && key === "ArrowLeft") {
      ev.preventDefault();
      manager.swapFocused(-1);
      return;
    }
    if (mod && ev.shiftKey && !ev.altKey && key === "ArrowRight") {
      ev.preventDefault();
      manager.swapFocused(1);
      return;
    }

    // Ctrl+Shift+Z fullscreen / restore the focused panel.
    if (mod && ev.shiftKey && (key === "Z" || key === "z")) {
      ev.preventDefault();
      manager.toggleFullscreenFocused();
      return;
    }

    // Ctrl+Shift+K queues a prompt for the focused pane's agent.
    if (mod && ev.shiftKey && !ev.altKey && (key === "K" || key === "k")) {
      ev.preventDefault();
      manager.queuePromptFocused();
      return;
    }

    // Ctrl+Shift+B toggles broadcast input for the active workspace.
    if (mod && ev.shiftKey && !ev.altKey && (key === "B" || key === "b")) {
      ev.preventDefault();
      manager.toggleBroadcast();
      return;
    }

    // Ctrl+Shift+U jumps to the next pane waiting on the user.
    if (mod && ev.shiftKey && !ev.altKey && (key === "U" || key === "u")) {
      ev.preventDefault();
      manager.focusNextAttention();
      return;
    }

    // Ctrl+F scrollback search on the focused terminal pane.
    if (mod && !ev.shiftKey && !ev.altKey && (key === "F" || key === "f")) {
      ev.preventDefault();
      manager.toggleSearchOnFocused();
      return;
    }

    // Ctrl/Cmd + `+` / `-` / `0` resize the terminal font, the near-universal
    // terminal zoom binding. `ev.code` is layout-independent, and both the
    // main row and the numpad are accepted; Shift is allowed because `+` on
    // most layouts *is* Shift+Equal.
    if (mod && !ev.altKey) {
      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        ev.preventDefault();
        manager.bumpFontSize(1);
        return;
      }
      if (ev.code === "Minus" || ev.code === "NumpadSubtract") {
        ev.preventDefault();
        manager.bumpFontSize(-1);
        return;
      }
      if (!ev.shiftKey && (ev.code === "Digit0" || ev.code === "Numpad0")) {
        ev.preventDefault();
        manager.resetZoomOrFont();
        return;
      }
    }

    // Ctrl+Shift+E toggle the file dock.
    if (mod && ev.shiftKey && !ev.altKey && (key === "E" || key === "e")) {
      ev.preventDefault();
      toggleFileDock();
      return;
    }

    // Ctrl+Shift+P command palette.
    if (mod && ev.shiftKey && (key === "P" || key === "p")) {
      ev.preventDefault();
      togglePalette();
      return;
    }

    // Ctrl+Shift+R rename focused pane (prompt). Keeping it under Ctrl+Shift
    // so a stray lowercase `r` in a shell still reaches the PTY.
    if (mod && ev.shiftKey && (key === "R" || key === "r")) {
      ev.preventDefault();
      const current = manager.getFocusedTitle() ?? "";
      void askText(t("app.paneTitle"), current).then((next) => {
        if (next !== null) manager.renameFocused(next);
      });
      return;
    }
  });

  // Suppress the webview's own context menu app-wide — it offers browser
  // actions (Reload, Inspect, Back) that mean nothing in a terminal
  // multiplexer. Terminal panes put their own menu up in its place; text
  // inputs keep the native one, where cut/copy/paste on a field is exactly
  // what the user is reaching for — and so does the editor pane's text
  // (CodeMirror's `.cm-content`), for the same reason.
  document.addEventListener("contextmenu", (ev) => {
    if ((ev.target as HTMLElement | null)?.closest("input, textarea:not(.xterm-helper-textarea), .cm-content")) return;
    ev.preventDefault();
  });

  // Dropping files onto a terminal types their quoted paths, so an in-pane
  // CLI can act on them (same idea as the Ctrl+V image paste). Tauri owns the
  // OS drop — HTML5 drag events never fire for files — and hands us real
  // filesystem paths plus a PHYSICAL-pixel position, which we convert to CSS
  // pixels to hit-test the pane under the cursor. No Enter is sent.
  void getCurrentWebview()
    .onDragDropEvent((event) => {
      if (event.payload.type !== "drop") return;
      // Quoted for the target pane's shell (shellQuote.ts), so a `$` or
      // backtick in a file name is never expanded.
      const dpr = window.devicePixelRatio || 1;
      manager.dropPathsAt(
        event.payload.position.x / dpr,
        event.payload.position.y / dpr,
        event.payload.paths ?? [],
      );
    })
    .catch((e) => console.warn("drag-drop listener failed:", e));

  window.addEventListener("resize", () => manager.refitActive());
  // Coming back from another app is the moment the user is most likely to
  // reach for the wheel first. Refitting also re-syncs each pane's scrollbar
  // with its buffer, so that first notch can't jump to the top of the
  // scrollback (see terminal/viewportSync.ts).
  window.addEventListener("focus", () => manager.refitActive());
  // Close-to-tray (src-tauri/src/tray.rs): the window's close button,
  // Alt+F4, the taskbar's "Close window" only HIDE the window — the backend
  // handles those without asking us, and PTYs keep running. A real quit
  // (tray Quit, macOS Cmd+Q) arrives as `ymux://quit-requested`; the
  // unsaved-changes guard (spec §3.5) runs here and the answer goes back via
  // `answer_quit`, which exits through `final_flush` on a go-ahead.
  //
  // `quit_guard_ready` is sent only once the listener is live: until then
  // the backend quits without asking, so ymux can always be quit.
  let windowClosing = false;
  let quitAsked = false;
  void listen("ymux://quit-requested", async () => {
    // Ack before any prompt: tells the backend this page is alive, so a
    // second Quit while the prompt is up is swallowed, not taken for a
    // hung page (which would exit without asking).
    void api.ackQuit().catch((e) => console.warn("ack_quit failed:", e));
    if (quitAsked) return;
    quitAsked = true;
    let ok = true;
    try {
      ok = await runQuitGuard({
        hasUnsavedEditors: () => manager.hasUnsavedEditors(),
        showWindow: () => api.showMainWindow(),
        confirmCloseAll: () => manager.confirmCloseAll(),
        flushDrafts: () => manager.flushDrafts(),
        flushLayout: () => {
          manager.flushNotes();
          return Promise.all([flushMemos(), manager.flush()]).then(() => {});
        },
        flushScrollback: () => flushAllScrollback(),
      });
      if (ok) windowClosing = true;
    } finally {
      quitAsked = false;
      // On an accepted go-ahead the page is torn down under this call; if
      // the backend did not take it (cancelled, stale), keep guarding
      // reloads with the `beforeunload` prompt below.
      void api
        .answerQuit(ok)
        .then((exiting) => {
          if (!exiting) windowClosing = false;
        })
        .catch((e) => {
          windowClosing = false;
          console.warn("answer_quit failed:", e);
        });
    }
  })
    .then(() => api.quitGuardReady())
    .catch((e) => console.warn("quit-requested listener failed:", e));

  // Hidden to the tray: nothing is on screen (agent `done` vs `attention`).
  void listen("ymux://main-hidden", () => manager.noteWindowHidden()).catch((e) =>
    console.warn("main-hidden listen failed:", e),
  );
  // Shown again: panes may have resized while hidden, and un-hiding resets
  // the viewport's scrollTop behind xterm's back (rule 14) — refit even if
  // focus never lands in the webview.
  // `main-shown` follows the backend's `set_focus`, which in WebView2 often
  // raises no DOM `focus` — so mark the window seen here, not only there.
  void listen("ymux://main-shown", () => {
    manager.noteWindowShown(true);
    manager.refitActive();
  }).catch((e) => console.warn("main-shown listen failed:", e));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    manager.noteWindowShown(document.hasFocus());
    manager.refitActive();
  });

  // The tray's menu labels and tooltip are built in English by the backend;
  // push the translations now and on every language change (rule 7).
  const pushTrayLabels = () =>
    void api
      .setTrayLabels(t("tray.open"), t("tray.quit"), t("tray.tooltip"))
      .catch((e) => console.warn("set_tray_labels failed:", e));
  pushTrayLabels();
  onLangChange(pushTrayLabels);
  // The backend's rule-based summaries follow the app language.
  const pushActivityLang = () => manager.setActivityLanguage(getLang());
  pushActivityLang();
  onLangChange(pushActivityLang);

  window.addEventListener("beforeunload", (ev) => {
    // A reload with unsaved editors: let the webview ask. Not on the real
    // quit, which the guard above has already settled.
    if (!windowClosing && manager.hasUnsavedEditors()) {
      ev.preventDefault();
      ev.returnValue = "";
    }
    // Drafts still in their 2 s debounce go to disk now (fire and forget:
    // an unload cannot wait), so a reload or teardown loses no edit.
    manager.flushNotes();
    void flushMemos();
    void manager.flushDrafts().catch(() => {});
    void manager.flush();
  });
}

main().catch((e) => {
  console.error(e);
  const el = document.getElementById("app");
  if (el) {
    el.textContent = `ymux failed to start: ${(e as Error).message}`;
    el.style.padding = "20px";
  }
});
