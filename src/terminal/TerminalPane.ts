// Wraps a single xterm.js Terminal + its addons and bridges stdin/stdout with
// the Rust PTY session via `api.spawnPane`, `api.writePane`, `onPaneData`.

import { Terminal, type IMarker } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { CanvasAddon } from "@xterm/addon-canvas";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";

import type { UnlistenFn } from "@tauri-apps/api/event";

import type { Agent, HotKeyDef, PaneSpec, Uuid } from "../types";
import { ReadyGate, deliveryCheck, enterDecision, plainWriteAllowed, shellReady } from "../fanout/readyGate";
import { detectBlockingScreen, type BlockKind } from "../fanout/blockingScreen";
import type { Pane } from "../layout/Pane";
import { api, describeError, onPaneCwd, onPaneData, onPaneExit } from "../ipc/bridge";
import { registerResubscriber, reportWriteFailure } from "../ipc/ipcFallback";
import { HotKeyBar } from "./HotKeyBar";
import { arrowKeyBytes } from "./arrowKey";
import { forgetDraft, hasDraft, noSubmitSinceReport, noteShellPrompt, resetInput } from "./inputDraft";
import { menuIsPending } from "../remote/dialogState";
import { t, onLangChange } from "../i18n/i18n";
import { onAppearanceChange, resolvedAppearance } from "../appearance/appearance";
import { terminalMinContrast, terminalTheme } from "../appearance/palette";
import { PaneStatusMachine, type PaneStatus } from "./paneStatus";
import {
  dropSavedModes,
  restoreScrollGuard,
  restoreGuardTail,
  restoreRevealLines,
  shouldDeferRestoreReveal,
} from "./restoreGuard";
import { fitPlan, guardClampScroll, hostBoxChanged, resyncNudge, scrollRangeShort, SETTLE_MAX_RETRIES, settleAction } from "./viewportSync";
import { anchorTransform, bufferAnchorOffset } from "./bottomAnchor";
import { shouldSaveScrollback, isUserActivity, scrollbackSaveDelay } from "./scrollbackPersist";
import { registerScrollbackFlusher } from "./scrollbackRegistry";
import { spawnAction, describeAge, type ResumePlan } from "./resumePlan";
import { hasMod, isWorkspaceSwitch, IS_MAC, IS_WINDOWS } from "../platform";
import { ImeBridge, isCompositionKey } from "./ime";
import { claimPasteEvent, pasteKeyOwner, preparePaste, runPaste } from "./paste";
import { formatDroppedPathsChecked } from "./dropPaths";
import { MONO_FONT_STACK } from "../ui/fonts";
import { isWslExecutable, shellFamilyFromExecutable, type ShellFamily } from "./shellQuote";
import { PathLinks } from "./pathLinks";
import { pathOpenTarget } from "./pathOpen";
import { logicalLines, POINTER_RULE, type ScreenRow } from "./logicalLines";
import { DEFAULT_FONT_SIZE } from "../workspace/fontSize";
import { pinnedHostSize, type CellMetrics } from "./pinnedGrid";
import { mirrorableInput } from "../workspace/broadcast";
import { launchPlan } from "../workspace/autoResume";
import { paintPaneTitle } from "../accounts/badge";
import { iconSvg } from "../ui/icons";
import { showToast } from "../ui/Toast";
import type { ChatViewHandle, SendOutcome } from "../chat/host";
import type { ResolvedPath } from "../types";
import { isAccountPending, type AccountBadge } from "../accounts/accountModel";

export interface TerminalPaneOptions {
  spec: PaneSpec;
  /// Terminal font size in CSS pixels. Global, not per-pane — the owner reads
  /// it from config and passes the same value to every pane it builds.
  fontSize?: number;
  /// Called when the child exits so the shell can be annotated in the UI.
  onExit?: (code: number) => void;
  /** A fresh shell replaces this pane's old one (after an exit, or an account switch). */
  onRestart?: () => void;
  /// Called when the user focuses this pane (via pointerdown or key).
  onFocus?: () => void;
  /// Called when the user mutates the HotKey list (add / edit / delete /
  /// reorder) so the owner can persist the new list into the PaneSpec.
  onHotKeysChange?: (hotkeys: HotKeyDef[]) => void;
  /// A shared hotkey for the pane's agent; null when no agent runs.
  sendHotKeyPrompt?: (text: string) => Promise<SendOutcome> | null;
  /// The hotkey bar took or gave back height.
  onBarResized?: () => void;
  onBgColorChange?: (color: string | null) => void;
  /// The account this pane is configured to run under (pane choice, else the
  /// workspace default), or null. Read live: at spawn (to remember what the
  /// PTY was started with) and whenever the title is painted.
  accountBadge?: () => AccountBadge | null;
  /// The raw account ids sent to the backend at spawn, where they resolve to
  /// `CLAUDE_CONFIG_DIR` / `CODEX_HOME`.
  spawnAccounts?: () => { account: string; workspaceAccount: string };
  /// False: skip the agent-session lookup, so the pane opens a plain shell
  /// (the workspace's `auto_resume` is off). Default true.
  autoResume?: () => boolean;
  /// True while the pane's workspace is being built hidden for the manager:
  /// no session lookup and no saved startup command (`launchPlan`).
  hiddenHydrate?: () => boolean;
  /// Awaited just before the backend spawn, so a debounced config save (which
  /// carries the account profiles the backend resolves ids against) lands first.
  beforeSpawn?: () => Promise<void>;
  /// Fired when the user picks another account in the pane's settings dialog.
  onAccountChange?: (account: string) => void;
  /// Fired when the terminal emits a bell (BEL) or an OSC 9 notification —
  /// the signal a long-running CLI (claude/codex/gemini) uses to say it
  /// finished or needs attention. `message` is the OSC 9 text if present,
  /// else null.
  onAttention?: (message: string | null) => void;
  /// Whether this pane is on screen right now — the app window is focused and
  /// this pane's workspace is the visible one. Only the owner knows both, so
  /// it supplies the answer; the pane's own `isFocused` flag can't stand in,
  /// because nothing lowers it when the user switches workspaces or alt-tabs
  /// away, and because split panes are all visible at once whether or not
  /// they hold the keyboard focus.
  isVisible?: () => boolean;
  /// Right-click inside this pane. The default webview menu is already
  /// suppressed; the owner supplies the replacement because the useful
  /// entries (split, launch a tool) need workspace-level context.
  onContextMenu?: (ev: MouseEvent) => void;
  /// Fired whenever this pane's derived status (idle/running/done/attention)
  /// changes, so the owner can render a per-pane status indicator.
  onStatusChange?: (status: PaneStatus) => void;
  /// The user acknowledged an `attention`/`done` (focus or answer); fires
  /// before `onStatusChange` for the resulting transition.
  onAcknowledged?: () => void;
  /// Returns whether scrollback persistence is currently enabled (read live
  /// from WorkspaceManager's toggle rather than snapshotted at pane-creation
  /// time, so flipping the setting takes effect immediately).
  persistScrollback?: () => boolean;
  /// Whether the bottom-anchored prompt is enabled (read live, like
  /// `persistScrollback`). Absent means off, so a standalone pane renders
  /// exactly like plain xterm.
  bottomAnchor?: () => boolean;
  /// Executable of this pane's shell profile. Decides how a dropped file's
  /// or pasted image's path is quoted when typed (`shellQuote.ts`).
  shellExecutable?: string;
  /// Open an existing Markdown file clicked in this pane's output in ymux's
  /// viewer, in this pane's group. Absent means every path goes to the OS
  /// opener (`pathOpen.ts` decides which paths qualify).
  openInViewer?: (path: string) => Promise<void>;
  /// Build the chat view of this pane (experimental; loaded on first use).
  createChatView?: () => Promise<ChatViewHandle>;
  /// Something the user typed (or an IME committed) in this pane, as sent to
  /// the PTY. Not fired for terminal auto-replies or for programmatic writes
  /// (sendToPane, fan-out, queued prompts). Broadcast input
  /// mirrors it.
  onUserInput?: (data: string) => void;
  /// Text the user pasted into this pane (Ctrl+V, the menu's Paste).
  onUserPaste?: (text: string) => void;
  /// A human action that writes to the PTY without passing xterm's onData and
  /// is not mirrored by broadcast: a hot-key press, dropped paths, a menu key
  /// typed from the phone.
  onUserAction?: () => void;
}

/// Encodes a JS string into UTF-8 bytes for the PTY write pipe. ConPTY expects
/// the shell's native encoding; for PowerShell/pwsh/cmd/Git Bash that's UTF-8
/// as long as the shell's input codepage is configured accordingly, which is
/// the default on modern Windows Terminal.
const ENCODER = new TextEncoder();

/// Progress of a fan-out prompt delivery (`TerminalPane.setPendingPrompt`).
export type PendingPromptState =
  | "waiting"
  | "blocked"
  | "sent"
  | "pasted"
  | "unsent"
  | "confirmed"
  | "check"
  | "timeout"
  | "failed";

/// Scrollback is saved once the output has been quiet this long.
const SCROLLBACK_QUIET_MS = 2000;
/// ...but never later than this after output first arrived since the last
/// save, so a pane with endless output still persists.
const SCROLLBACK_MAX_WAIT_MS = 30000;
/// Lines of history serialised per save (the viewport is always included).
/// The backend keeps only the last 256 KB (`scrollback.rs`), roughly 2000
/// styled lines of ~130 bytes, so serialising the full 10,000-line buffer
/// only costs a main-thread freeze for text that is cut off anyway.
const SCROLLBACK_SAVE_LINES = 2000;
/// Most rows a shell prompt takes below its report (a blank line and a few
/// prompt lines). Every agent's UI is taller.
const PROMPT_ROWS = 4;

/// How long a startup command waits for the shell's first prompt before it is
/// typed anyway (`waitForFirstPrompt`'s cap).
const STARTUP_PROMPT_CAP_MS = 5000;

export class TerminalPane implements Pane {
  readonly id: Uuid;
  readonly element: HTMLElement;
  private termHost: HTMLElement;
  /// Chat view (experimental): an overlay over the terminal, which stays
  /// laid out underneath (no refit, no PTY resize, the buffer stays live).
  private chatMode = false;
  private chatEl: HTMLElement | null = null;
  private chatView: ChatViewHandle | null = null;
  /// Files dropped while the view was still loading.
  private chatDrops: string[] = [];
  private chatLoading = false;
  /// The view could not be loaded: the pane stays a terminal.
  private chatFailed = false;
  private chatOnScreen = true;
  private chatObserver: IntersectionObserver | null = null;
  /// Canvas zoom: the font the user chose, and the factor applied on top.
  private baseFontSize = DEFAULT_FONT_SIZE;
  private canvasZoom = 1;
  /// Set by `scheduleFit({pinGrid})`; a plain `scheduleFit` in the same frame clears it.
  private pinNextFit = false;
  private hotkeyBar: HotKeyBar | null = null;
  private titleEl: HTMLElement | null = null;
  /// Effective account id the PTY was spawned with ("" = none); null before
  /// the spawn. Lets the title badge flag a later change as pending.
  private ranAccountId: string | null = null;
  private term: Terminal;
  private fit: FitAddon;
  private search: SearchAddon;
  private serializeAddon = new SerializeAddon();
  private searchBar: HTMLElement | null = null;
  private searchInput: HTMLInputElement | null = null;
  private unlisteners: UnlistenFn[] = [];
  /// The current output-channel unsubscribe (replaced by a re-subscribe).
  private dataUnlisten: UnlistenFn | null = null;

  /// PTY output: into xterm. The write callback fires once xterm has parsed
  /// this chunk, so a reveal scheduled here happens strictly after the
  /// shell's opening burst (with its `\x1b[2J` clear) has been applied —
  /// scrolling any earlier would be undone by that clear.
  private readonly onData = (bytes: Uint8Array): void => {
    this.term.write(bytes, () => this.revealRestored());
    this.statusMachine.onOutput(Date.now());
    this.lastOutputAt = Date.now();
    this.scheduleScrollbackSave();
  };

  private spawned = false;
  /// A PTY has started for this pane at least once. Until then a failed start
  /// retries the first-spawn path (scrollback restore, agent resume) and no
  /// scrollback is saved, so the saved blob cannot be overwritten by a pane
  /// that never ran.
  private everSpawned = false;
  /// A command typed once after the next spawn (`respawn`), instead of the
  /// spec's startup command.
  private oneShotStartup: string | null = null;
  /// The folder the shell was in when `respawn` replaced it: the one spawn
  /// that follows starts there (else `spec.cwd`, where the pane began).
  private respawnCwd: string | null = null;
  /// When the user last typed into this pane (epoch ms; null = never).
  userInputAt: number | null = null;
  /// The in-flight `spawn()`, so a second caller (a split during workspace
  /// hydration, say) shares it instead of starting a second shell on this id.
  private spawnInFlight: Promise<void> | null = null;
  /// The shell exited and the pane is waiting for Enter to restart it.
  private exited = false;
  /// `dispose()` ran. `spawn()` awaits several round trips before the PTY
  /// exists, and the pane can be closed during any of them; it re-checks
  /// this after each await so a closed pane neither orphans a PTY nor
  /// writes into a disposed terminal.
  private disposed = false;
  /// Last time PTY output arrived (ms), for the fan-out ready gate.
  private lastOutputAt = 0;
  /// Count of OSC 7 cwd reports (a fresh shell's first one means its prompt is up).
  private cwdEvents = 0;
  /// Counts spawns, so a startup command still waiting for an earlier shell's
  /// prompt is never typed into the one that replaced it.
  private spawnGen = 0;
  /// When the last OSC 7 cwd report arrived / the last command was submitted
  /// (ms). The prompt is back when a report is newer than the submit.
  private lastCwdAt = 0;
  private lastSubmitAt = 0;
  /// Pending `waitForFirstPrompt` polls; dispose() stops them.
  private promptWaiters = new Set<() => void>();
  /// Stops the runtime-only fan-out prompt delivery (never saved).
  private stopPending: (() => void) | null = null;
  /// Tail of the `pasteText` write chain, so a later Enter lands after it.
  private pasteTail: Promise<void> = Promise.resolve();
  /// A `pasteText` chunk write rejected; the Enter that would have followed
  /// it is skipped.
  private pasteFailed = false;
  /// The plan this pane came up with, once `spawn()` has asked for one.
  /// Non-null means the agent is being resumed, so the pane did not replay
  /// its saved scrollback. Whether it *saves* scrollback is the backend's
  /// call (`save_scrollback`), which knows whether the resume took.
  private resumePlan: ResumePlan | null = null;
  /// Set when a recent session could not be resumed because its transcript is
  /// gone: the pane starts normally but says so first (spec §4.3).
  private missingAgent: string | null = null;
  private spec: PaneSpec;
  private opts: TerminalPaneOptions;
  private pendingResizeRaf = 0;
  /// xterm's scrollable viewport `<div>`, resolved lazily after `term.open()`
  /// created it. Cached because `resyncViewportScroll` runs per animation
  /// frame while a panel is being resized.
  private viewportEl: HTMLElement | null = null;
  /// xterm's `.xterm-screen`, the element the bottom anchor translates.
  /// Resolved once after `term.open()`. It holds the canvases, the helper
  /// textarea / IME preview and the decoration layer, but not the
  /// `.xterm-viewport` scroll element, which must stay put so the scrollbar
  /// and wheel keep working. See `bottomAnchor.ts`.
  private screenEl: HTMLElement | null = null;
  /// rAF coalescing the non-render triggers of `applyBottomAnchor`.
  private pendingAnchorRaf = 0;
  /// Last `transform` written to `screenEl`, so an unchanged offset costs no
  /// style write on every rendered frame.
  private appliedAnchor = "";
  /// Lines to scroll up once the shell has painted its first output, to bring
  /// restored scrollback back into view. 0 = nothing to reveal.
  private pendingRestoreReveal = 0;
  /// Set when a restore landed in a pane with no layout box (a tab spawned
  /// while hidden): the reveal amount depends on the row count, which is
  /// still xterm's 80×24 default at that point, so it is recomputed and
  /// applied at the first fit that can measure the pane. See
  /// `shouldDeferRestoreReveal`.
  private restoreRevealDeferred = false;
  /// Whether the user has typed in this pane during this app run. Gates
  /// scrollback persistence so an idle, restored-but-untouched pane never
  /// re-saves and can't compound its own history across restarts.
  private hadUserActivity = false;
  private cleanupLang: () => void = () => {};
  private cleanupAppearance: () => void = () => {};
  private statusMachine = new PaneStatusMachine(
    (s) => this.opts.onStatusChange?.(s),
    undefined,
    undefined,
    () => this.opts.onAcknowledged?.(),
  );
  private isFocused = false;
  private statusTimer: number | undefined;
  private scrollbackSaveTimer: number | undefined;
  private lastOutputSaveAt = 0;
  /// When output first arrived since the last save.
  private scrollbackBurstStartedAt = 0;
  /// Tail of the save chain: saves run one at a time, each serializing when
  /// its turn comes, so an older blob can never land after a newer one.
  private scrollbackSaveTail: Promise<void> = Promise.resolve();
  private unregisterScrollbackFlusher: (() => void) | null = null;
  /// Owns IME input instead of xterm, which drops the in-place syllable
  /// revisions a Hangul IME is built out of. Created in `open()`, once the
  /// helper textarea exists. See `ime.ts`.
  private ime: ImeBridge | undefined;
  /// Linkifies filesystem paths in the output, next to the URL links the
  /// `WebLinksAddon` above provides. See `pathLinks.ts`.
  private pathLinks: PathLinks | undefined;
  /// This pane's working directory as the shell last reported it (OSC 7).
  /// The path linkifier resolves relative candidates against it, so it is
  /// tracked here rather than asked for per hover. Seeded from the spec,
  /// corrected once the PTY is up, then kept live by `pty:cwd:{id}`.
  private liveCwd: string | null = null;
  private flushScrollbackOnUnload = (): void => {
    if (
      shouldSaveScrollback({
        persistEnabled: this.everSpawned && (this.opts.persistScrollback?.() ?? false),
        hadUserActivity: this.hadUserActivity,
      })
    ) {
      void this.saveScrollbackNow();
    }
  };

  constructor(opts: TerminalPaneOptions) {
    this.id = opts.spec.id;
    this.spec = opts.spec;
    this.opts = opts;
    this.liveCwd = opts.spec.cwd || null;

    this.element = document.createElement("div");
    this.element.className = "pane";
    this.element.tabIndex = 0;
    if (opts.spec.bg_color) {
      this.element.style.background = opts.spec.bg_color;
    }
    // Tag the element so a host-level focusin handler can find it via
    // `event.target.closest('.pane')` and update the focused pane id without
    // having to thread an `onFocus` callback through every render.
    this.element.dataset.paneId = this.id;

    // Right-click opens ymux's own menu. Text inputs living inside the pane
    // (the search bar) keep the native one, where cut/copy/paste on an input
    // is what the user expects.
    this.element.addEventListener("contextmenu", (ev) => {
      if ((ev.target as HTMLElement | null)?.closest("input, textarea:not(.xterm-helper-textarea)")) return;
      ev.preventDefault();
      this.opts.onContextMenu?.(ev);
    });

    // xterm mounts into a child element (not `this.element` directly) so the
    // HotKeyBar sibling doesn't get clobbered when xterm rearranges its
    // internal DOM subtree.
    this.termHost = document.createElement("div");
    this.termHost.className = "pane__term";
    this.element.appendChild(this.termHost);

    this.buildChrome();

    this.term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      fontFamily: MONO_FONT_STACK,
      fontSize: opts.fontSize ?? DEFAULT_FONT_SIZE,
      scrollback: 10_000,
      // Squish ambiguous-width glyphs that the OS fallback font draws
      // 2 cells wide back into their declared 1-cell slot, so they
      // don't overflow into the next cell and leave ghost remnants
      // after a redraw. Requires a non-DOM renderer (Canvas below).
      rescaleOverlappingGlyphs: true,
      theme: terminalTheme(opts.spec.bg_color, resolvedAppearance()),
      minimumContrastRatio: terminalMinContrast(opts.spec.bg_color, resolvedAppearance()),
    });

    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.search = new SearchAddon();
    this.term.loadAddon(this.search);
    // Canvas renderer (not the default DOM one). xterm.js's
    // `rescaleOverlappingGlyphs` option is a no-op under DOM; Canvas
    // honors it and also tends to track per-cell repaints more
    // precisely than DOM for fast-redraw patterns (PSReadLine prompts,
    // ratatui paragraph redraws). We pick Canvas over WebGL because
    // WebGL caused a cell-positioning regression in v0.8.14.
    this.term.loadAddon(new CanvasAddon());
    // Unicode 11 widths. xterm ships a Unicode 6 table by default, which
    // predates emoji: it calls them one cell wide, the font draws two, and the
    // overhang smears into the neighbouring cell and survives the redraw. The
    // provider has to be registered before it can be selected, and the version
    // is a string, not a number.
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";

    // Block xterm.js from consuming ymux-level hotkeys. Without this, Ctrl+F
    // etc. get translated into control bytes (Ctrl+F → 0x06) and written to
    // the PTY, never reaching our window keydown listener. Returning `false`
    // tells xterm to skip its own handling; the DOM event still bubbles up.
    this.term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      // Keystrokes the IME owns are handled entirely by `ImeBridge`, off the
      // helper textarea. Returning `false` here keeps xterm's own
      // `CompositionHelper.keydown` out of it; the same call also tells the
      // bridge when a non-IME key ends a run, so it stops diffing against a
      // buffer the shell has moved on from. See `ime.ts`.
      if (this.ime?.handleKeyDown(ev) ?? isCompositionKey(ev)) return false;
      // Everything ymux claims hangs off the primary modifier — Cmd on
      // macOS, Ctrl elsewhere. Keying off `hasMod` rather than `ev.ctrlKey`
      // is what leaves Ctrl+F / Ctrl+V free to reach the shell on macOS,
      // where they mean forward-char and literal-next.
      if (hasMod(ev) && !ev.altKey) {
        const k = ev.key.toLowerCase();
        // Ctrl/Cmd+V → paste instead of letting xterm send the raw 0x16
        // byte. On macOS the key is only kept from xterm: the app menu's
        // Edit ▸ Paste turns it into a `paste` event, which `onPasteEvent`
        // takes — pasting here too was the Cmd+V double paste.
        if (!ev.shiftKey && k === "v") {
          if (pasteKeyOwner(IS_MAC) === "ymux") {
            ev.preventDefault();
            void this.pasteClipboard();
          }
          return false;
        }
        if (!ev.shiftKey && k === "f") return false;
        if (ev.shiftKey && (k === "h" || k === "v" || k === "w" || k === "z" || k === "r" || k === "p" || k === "e" || k === "t" || k === "u" || k === "y" || k === "k" || k === "b")) return false;
        // Ctrl/Cmd+Shift+Left/Right → swap pane position (window level).
        if (ev.shiftKey && (k === "arrowleft" || k === "arrowright")) return false;
        // Font zoom. Matched on `code` for the same layout-independence
        // reason as the window-level handler, and deliberately not under a
        // `!ev.shiftKey` guard because `+` *is* Shift+Equal on most layouts.
        //
        // It has to stay inside this modifier block: at the top level it
        // swallowed a bare `-`, `=`, `0` and `+` in every pane, on every
        // platform.
        if (
          ev.code === "Equal" ||
          ev.code === "Minus" ||
          ev.code === "NumpadAdd" ||
          ev.code === "NumpadSubtract" ||
          ev.code === "Digit0" ||
          ev.code === "Numpad0"
        ) {
          return false;
        }
      }
      // Pane cycling stays on Ctrl+Tab on every platform (Cmd+Tab belongs to
      // the macOS app switcher), so it is checked outside the block above.
      if (ev.ctrlKey && !ev.altKey && ev.key.toLowerCase() === "tab") return false;
      if (isWorkspaceSwitch(ev)) return false;
      return true;
    });
    // Custom link handler: Ctrl+click (Cmd+click on macOS) opens the URL in
    // the system browser via the Rust backend instead of the default
    // WebLinksAddon behaviour (which tries `window.open` — unreliable inside
    // WebView2).
    this.term.loadAddon(
      new WebLinksAddon((ev, uri) => {
        if (hasMod(ev)) {
          ev.preventDefault();
          void api.openUrl(uri).catch((e) =>
            console.warn("openUrl failed:", e),
          );
        }
      }),
    );
    // Path links, registered *after* the URL provider above: xterm queries
    // providers in registration order and drops a link that intersects one
    // from an earlier provider, which is what keeps the path half of
    // `https://host/a/b` from being linkified twice.
    this.pathLinks = new PathLinks(this.term, {
      cwd: () => this.liveCwd,
      probe: (paths, cwd) => api.resolvePaths(paths, cwd),
      open: (resolved) => this.openResolved(resolved),
    });
    this.pathLinks.install();
    this.term.open(this.termHost);
    guardClampScroll(this.term, this.termHost);
    this.observeHostBox();
    // IME input is ours now — see `ime.ts` for why xterm cannot keep a Hangul
    // syllable intact on macOS. Installed here because the helper textarea and
    // the `.composition-view` div only exist after `open()`, and rooted at
    // `this.term.element` because it is their common ancestor, which is what
    // lets a capture-phase listener run ahead of xterm's own.
    const xtermRoot = this.term.element;
    const helperTextarea = this.term.textarea;
    if (xtermRoot && helperTextarea) {
      this.ime = new ImeBridge({
        root: xtermRoot,
        textarea: helperTextarea,
        view: xtermRoot.querySelector<HTMLElement>(".composition-view"),
        font: () => ({
          family: this.term.options.fontFamily ?? "monospace",
          size: this.term.options.fontSize ?? DEFAULT_FONT_SIZE,
        }),
        // Route through xterm rather than straight to `api.writePane`, so IME
        // text takes the exact same path as a typed character: `onData` marks
        // user activity, feeds the status machine and writes the PTY. `true`
        // marks it as user input.
        send: (data) => this.term.input(data, true),
      });
      this.ime.install();
    }
    // Every `paste` event aimed at the terminal is ours, on every platform.
    // Capture phase on `termHost`, a strict ancestor of `.xterm`, so this runs
    // before xterm's listeners on both the textarea and `.xterm` itself.
    this.termHost.addEventListener("paste", this.onPasteEvent, { capture: true });
    // Serialize addon: snapshots the buffer (text + escape sequences) so it
    // can be replayed on next mount when scrollback persistence is enabled.
    this.term.loadAddon(this.serializeAddon);

    // Bottom-anchored prompt. `onRender` fires from inside xterm's own render
    // frame, so applying there lands in the same paint as the new content.
    // Deferring it would show one frame of fresh output below the clip edge.
    // The other triggers share one rAF.
    this.screenEl =
      this.term.element?.querySelector<HTMLElement>(".xterm-screen") ?? null;
    this.term.onRender(() => this.applyBottomAnchor());
    this.term.onResize(() => this.scheduleBottomAnchor());
    this.term.onScroll(() => this.scheduleBottomAnchor());
    this.term.buffer.onBufferChange(() => this.scheduleBottomAnchor());

    // Flush the current buffer to disk on app shutdown (normal window
    // close), *without* deleting it — that's what makes restore-on-mount
    // possible next launch. This is intentionally separate from `dispose()`,
    // which is only invoked from explicit user-close paths (kill pane /
    // delete workspace) and therefore deletes instead.
    window.addEventListener("beforeunload", this.flushScrollbackOnUnload);
    // A real quit (`tray/quitGuard.ts`) awaits this, bounded, before exiting.
    this.unregisterScrollbackFlusher = registerScrollbackFlusher(() =>
      this.flushScrollbackIfNeeded(),
    );

    // Drive the derived idle/running/done/attention status from a 1s
    // ticker so `running` decays back to `idle` after a quiet period even
    // when no new output/input arrives to trigger a recheck.
    // Only running and done can change on a tick, and only done looks at
    // visibility (which walks the layout), so idle panes skip both.
    this.statusTimer = window.setInterval(() => this.tickStatus(), 1000);

    // Bell (BEL 0x07) → attention signal with no message.
    this.term.onBell(() => {
      opts.onAttention?.(null);
      this.statusMachine.onAttention(this.visible(), Date.now());
    });
    // OSC 9 → attention with the payload text as the message. Only the
    // iTerm2-style plain-text form (`OSC 9 ; <message>`) is a completion
    // notification. Windows Terminal / ConEmu reuse OSC 9 for progress
    // (`9;4;…`), cwd (`9;9;…`), etc., whose payload starts with "<digit>;" —
    // swallow those without alerting so long-running tools don't spam beeps.
    // One per prompt, unlike the backend's cwd event, which only reports
    // changes. False: nothing else is affected.
    this.term.parser.registerOscHandler(7, (data) => {
      this.noteShellReport(data);
      return false;
    });

    this.term.onWriteParsed(() => this.watchPrompt());

    this.term.parser.registerOscHandler(9, (data) => {
      if (!/^\d+;/.test(data)) {
        opts.onAttention?.(data || null);
        this.statusMachine.onAttention(this.visible(), Date.now());
      }
      return true;
    });

    this.term.onData((data) => {
      // Real typing (not terminal auto-responses like focus/cursor reports,
      // which also arrive here) marks the pane as worked-in this session. That
      // gates scrollback persistence (see scheduleScrollbackSave) so an idle,
      // untouched terminal never re-saves and can't pile up its own restored
      // history across open/close cycles.
      if (!this.hadUserActivity && isUserActivity(data)) {
        this.hadUserActivity = true;
      }
      // The shell is gone: Enter restarts it, every other key is swallowed
      // rather than sent to a PTY that no longer exists.
      if (this.exited) {
        if (data === "\r") this.restartShell();
        return;
      }
      if (data.includes("\r")) this.markSubmit();
      if (!this.spawned) return;
      const bytes = ENCODER.encode(data);
      const menuDigit = this.menuDigit(data);
      void api.writePane(this.id, bytes).catch((e) => reportWriteFailure(this.id, e));
      if (menuDigit) forgetDraft(this.id);
      if (mirrorableInput(data)) {
        this.userInputAt = Date.now();
        // Enter, Escape, Ctrl+C and Ctrl+U leave no half-typed line behind.
        this.typing = !/[\r\x03\x15]|^\x1b$/.test(data) && (this.typing || !data.startsWith("\x1b"));
        this.opts.onUserInput?.(data);
      }
    });

    this.term.onResize(({ cols, rows }) => {
      if (!this.spawned) return;
      this.resizePty(cols, rows);
    });

    // `focusin` bubbles, unlike `focus`, so we catch the case where xterm.js
    // moves focus into its hidden helper textarea (a descendant of
    // `this.element`). `focus` would only fire if `this.element` itself
    // received focus, which never happens once xterm is inside it.
    this.element.addEventListener("focusin", () => this.opts.onFocus?.());
    this.element.addEventListener("pointerdown", (ev) => {
      // A press in the chat view must not move DOM focus: that would end a
      // text selection. The composer takes it on click instead.
      if (this.chatMode && this.chatEl?.contains(ev.target as Node)) this.markActive();
      else this.focus();
    });

    this.cleanupLang = onLangChange(() => this.updateLang());
    this.cleanupAppearance = onAppearanceChange(() => this.applyPalette());
  }

  private updateLang(): void {
    if (this.titleEl && !this.spec.title && !this.spec.shell) {
      this.paintTitle();
    }
    if (this.searchInput) {
      this.searchInput.placeholder = t("terminal.findPlaceholder");
    }
    if (this.searchBar) {
      const btns = this.searchBar.querySelectorAll<HTMLButtonElement>(".search-bar__btn");
      if (btns[0]) btns[0].title = t("terminal.findPrev");
      if (btns[1]) btns[1].title = t("terminal.findNext");
      if (btns[2]) btns[2].title = t("terminal.findClose");
    }
  }

  /// The shell is running now (a failed spawn leaves the pane showing its
  /// error, not up).
  ptyUp(): boolean {
    return this.spawned && !this.disposed;
  }

  spawn(): Promise<void> {
    if (this.spawned || this.disposed) return Promise.resolve();
    if (this.spawnInFlight) return this.spawnInFlight;
    const p = this.doSpawn(false).finally(() => {
      if (this.spawnInFlight === p) this.spawnInFlight = null;
    });
    this.spawnInFlight = p;
    return p;
  }

  /// Enter after the shell exited: start a fresh shell under the same pane id.
  /// The backend still holds the dead session (and dropped our data route on
  /// kill), so kill first, then run the spawn path again as a restart.
  private restartShell(): void {
    if (!this.exited || this.disposed || this.spawnInFlight) return;
    for (const u of this.unlisteners) u();
    this.unlisteners = [];
    // Never started: this is still the first spawn, so take the normal path.
    // The failed attempt may already have replayed the saved scrollback, so
    // start from a clean screen to avoid showing it twice.
    const restart = this.everSpawned;
    if (!restart) this.term.reset();
    const p: Promise<void> = (async () => {
      await api.killPane(this.id).catch(() => {});
      if (this.disposed) return;
      await this.doSpawn(restart);
    })()
      .catch((e) => console.error("restart failed", e))
      .finally(() => {
        if (this.spawnInFlight === p) this.spawnInFlight = null;
      });
    this.spawnInFlight = p;
  }

  /// Replace the running shell with a fresh one that picks up the pane's
  /// current account, typing `startupCmd` (the agent to start again) once it
  /// prompts. Same path as the restart after an exit, but the shell is still
  /// alive, so it is killed first. Used by "Switch account…".
  /// Resolves true when the new shell is running, false when nothing ran (the
  /// pane is closed or a spawn is already in flight) or the spawn failed.
  respawn(startupCmd: string | null): Promise<boolean> {
    if (this.disposed || this.spawnInFlight) return Promise.resolve(false);
    // Typed once, never stored in the pane's own spec: its saved startup
    // command (and so every later restart) stays as the user set it.
    this.oneShotStartup = startupCmd;
    for (const u of this.unlisteners) u();
    this.unlisteners = [];
    this.spawned = false;
    let ok = false;
    const p: Promise<void> = (async () => {
      // The new shell comes up where this one is now, not where the pane was
      // created. Asked before the kill, while the backend still knows it.
      this.respawnCwd = (await api.getPaneCwd(this.id).catch(() => null)) || this.liveCwd;
      await api.killPane(this.id).catch(() => {});
      if (this.disposed) return;
      await this.doSpawn(true);
      ok = this.spawned && !this.disposed;
    })()
      .catch((e) => console.error("respawn failed", e))
      .finally(() => {
        if (this.spawnInFlight === p) this.spawnInFlight = null;
      });
    this.spawnInFlight = p;
    return p.then(() => ok);
  }

  /// `restart`: a fresh shell after an exit. No agent-session lookup, no
  /// scrollback replay (the old output is still on screen) and no resume of
  /// an agent session (the user exited that process on purpose); the pane's
  /// own startup command does run again.
  private async doSpawn(restart: boolean): Promise<void> {
    if (restart) this.opts.onRestart?.();
    const gen = ++this.spawnGen;
    // What the previous shell printed says nothing about this one's prompt.
    this.lastOutputAt = 0;
    this.cwdEvents = 0;
    resetInput(this.id);
    // Fit *synchronously* before reading dims so the PTY is spawned with the
    // actual rendered size instead of xterm.js's default 80×24. `scheduleFit`
    // (which queues a RAF) would race against `currentDims()` below and
    // produce 80×24, forcing a resize shortly after spawn — harmless for
    // plain cmd, but lethal for TUI apps like Claude Code that use
    // cursor-based in-place redraws: they compute their internal model at
    // 80 cols and xterm then renders at the actual width, and the two go
    // out of sync causing visible text overlap when the menu redraws.
    //
    // The `.pane` element is already attached to the DOM (WorkspaceManager
    // calls `renderWorkspace` before `spawn`), so `fit()` can compute real
    // dimensions from layout. If fit still throws (zero-size parent), fall
    // through to the defaults — the subsequent resize observer will correct
    // it, and plain shells won't care.
    try {
      this.fit.fit();
    } catch {
      // element not yet measurable; ignore
    }
    const { cols, rows } = this.currentDims();

    // Ask the backend whether this pane held an agent mid-conversation. A
    // failure here must never block spawn — the pane then behaves exactly as
    // it always did.
    let outcome = null;
    const launch = launchPlan({
      autoResume: this.opts.autoResume?.() !== false,
      hiddenHydrate: this.opts.hiddenHydrate?.() === true,
    });
    // First, so the account profiles the backend resolves ids against are
    // saved before it decides which config directory this pane will use.
    await this.opts.beforeSpawn?.();
    if (this.disposed) return;
    try {
      if (restart) throw new Error("restart: no agent session lookup");
      if (!launch.lookup) throw new Error("auto_resume off or hidden hydrate: no agent session lookup");
      const accounts = this.opts.spawnAccounts?.();
      outcome =
        (await api.getAgentSession(
          this.id,
          this.spec.startup_cmd ?? undefined,
          this.spec.shell,
          this.spec.env,
          accounts?.account,
          accounts?.workspaceAccount,
        )) ?? null;
    } catch {
      outcome = null;
    }
    if (this.disposed) return;
    const action = spawnAction({
      outcome,
      persistEnabled: !restart && (this.opts.persistScrollback?.() ?? false),
    });
    this.resumePlan = action.kind === "resume" ? action.plan : null;
    this.missingAgent = action.kind === "resume" ? null : action.missingAgent;
    // A resumed pane skips the replay but does not delete its saved blob:
    // the backend drops it once the scan sees the resumed agent running, and
    // keeps it if the resume fails — so a failed resume never costs the pane
    // its scrollback.

    // Restore prior scrollback (if persistence is enabled and a save exists)
    // BEFORE the live PTY listener is registered below, so replayed history
    // always renders above anything the shell writes this session. A load
    // failure must never block spawn, hence the try/catch swallow.
    if (action.kind === "restore") {
      try {
        const prior = await api.loadScrollback(this.id);
        if (this.disposed) return;
        if (prior) {
          this.term.write(dropSavedModes(prior));
          this.term.write(`\r\n\x1b[2m${t("terminal.sessionRestored")}\x1b[0m\r\n`);
          // ConPTY opens every session by emitting `\x1b[2J\x1b[H` (clear
          // screen + home). That erases the viewport rows — and if the
          // restored history is shorter than the viewport, it lives entirely
          // in those rows and gets wiped, so the restore flashes in then
          // vanishes as if `cls` ran. Scroll the restored block up into the
          // scrollback ring (which `\x1b[2J` leaves untouched) first, so the
          // shell clears a blank viewport instead of the restored text.
          this.term.write(restoreScrollGuard(this.term.rows));
          // Without ConPTY (macOS) nothing homes the cursor; do it here so
          // the first prompt lands at the viewport top, as on Windows.
          this.term.write(restoreGuardTail(IS_WINDOWS));
          // The guard keeps the history safe but parks it above the viewport,
          // so the pane opens showing only a bare prompt — indistinguishable
          // from "nothing was restored". Reveal it by scrolling up once the
          // shell has painted (see the data listener below) — or, for a tab
          // spawned while hidden, at the first fit that can measure the pane,
          // since `this.term.rows` is still the 80×24 default here.
          if (shouldDeferRestoreReveal(true, this.measurable())) {
            this.restoreRevealDeferred = true;
          } else {
            this.pendingRestoreReveal = restoreRevealLines(this.term.rows);
          }
        }
      } catch {
        // No prior scrollback (or load failed) — start clean.
      }
    }

    // Register data + exit listeners *before* spawning the PTY. Output for a
    // pane with no data channel subscribed (and `pty:exit`/`pty:cwd` events
    // with no listener) is dropped on the floor. TUI apps
    // like Claude Code / Codex emit their alt-screen entry
    // (`\x1b[?1049h`), mouse-mode setup, and initial cursor positioning
    // immediately on start; missing any of those leaves xterm and the
    // shell in disagreement about screen state and shows up as garbled,
    // overlapping output ("화면이 깨진다") that never recovers until a
    // full redraw.
    // Inside the `try` so a rejected subscription lands in the same failure
    // path as a failed spawn (restart hint, Enter retries). Each unsubscribe
    // is pushed as soon as it exists, so the catch tears down whatever was
    // registered before the failure and a retry never double-subscribes.
    try {
      this.dataUnlisten = await onPaneData(this.id, this.onData);
      this.unlisteners.push(() => this.dataUnlisten?.());
      // Tauri's IPC fell back to postMessage: the output channel may have lost
      // a message and stalls behind it, so subscribe a fresh one.
      this.unlisteners.push(
        registerResubscriber(async () => {
          if (this.disposed || !this.spawned) return;
          const old = this.dataUnlisten;
          const fresh = await onPaneData(this.id, this.onData);
          // Torn down, exited or resubscribed meanwhile: this channel is stale.
          if (this.disposed || !this.spawned || this.dataUnlisten !== old) {
            fresh();
            return;
          }
          this.dataUnlisten = fresh;
          old?.();
        }),
      );
      this.unlisteners.push(
        await onPaneExit(this.id, (code) => {
          this.term.writeln(
            `\r\n\x1b[2m${t("terminal.processExited").replace("{code}", String(code))}\x1b[0m`,
          );
          this.term.writeln(`\x1b[2m${t("terminal.restartHint")}\x1b[0m`);
          // Writes stop here (`spawned` gates every PTY write); Enter restarts.
          this.spawned = false;
          this.exited = true;
          this.opts.onExit?.(code);
        }),
      );
      // Keep the path linkifier's idea of the cwd current. Registered with
      // the other listeners (and before the spawn) so a failed spawn tears it
      // down along with them.
      const noop = (): void => {};
      this.unlisteners.push(
        await onPaneCwd(this.id, (cwd) => {
          this.cwdEvents++;
          this.lastCwdAt = Date.now();
          if (cwd) this.liveCwd = cwd;
        }).catch(() => noop),
      );
      if (this.disposed) {
        // `dispose()` ran while subscribing and missed these.
        for (const u of this.unlisteners) u();
        this.unlisteners = [];
        return;
      }

      await api.spawnPane({
        id: this.id,
        shell: this.spec.shell,
        // A resumed session is spawned in the directory its *transcript*
        // belongs to, not the pane's saved `cwd`. Claude sessions are
        // project-scoped, so resuming one from anywhere else finds nothing,
        // and the saved cwd may have drifted since the session was recorded.
        // `||`, not `??`: an empty cwd is "unknown", not a directory. The
        // backend already refuses to build a plan without one, and this is
        // the belt to that braces.
        cwd: this.resumePlan?.cwd || this.respawnCwd || this.spec.cwd || null,
        rows,
        cols,
        env: this.spec.env,
        ...this.opts.spawnAccounts?.(),
      });
      this.everSpawned = true;
      this.respawnCwd = null;
      if (this.disposed) {
        // Closed while the spawn was in flight: `dispose()` saw no PTY to
        // kill (and already dropped the listeners), so kill it here and
        // start nothing that would outlive the pane.
        void api.killPane(this.id).catch(() => {});
        return;
      }
      this.spawned = true;
      this.exited = false;
      // A refit during the spawn (a bar appearing) found no PTY to tell.
      if (this.term.cols !== cols || this.term.rows !== rows) this.resizePty(this.term.cols, this.term.rows);
      this.ranAccountId = this.opts.accountBadge?.()?.id ?? "";
      this.paintTitle();

      // The shell may already have emitted its OSC 7 before the listener
      // above was attached (or may never emit one, on a shell without the
      // integration), so ask for the backend's last known value once.
      void api
        .getPaneCwd(this.id)
        .then((cwd) => {
          if (cwd) this.liveCwd = cwd;
        })
        .catch(() => {});

      // Re-apply background color after spawn — xterm may reset its
      // internal theme when the terminal size changes during fit().
      if (this.spec.bg_color) {
        this.setBgColor(this.spec.bg_color);
      }

      // Optional startup command: the Rust side intentionally does not run
      // this itself; the frontend knows when the terminal is actually ready
      // to accept input, which avoids races with the shell's own init
      // output.
      // A resumed agent's command replaces the pane's own startup command.
      // The backend has already merged the two, stripping any selector the
      // saved one carried, so `claude -c` and our `--resume <id>` are not
      // two selectors fighting (spec §3).
      // A recent session whose transcript is gone gets said out loud, even
      // though the pane then starts exactly as it always would (spec §4.3).
      if (this.missingAgent) this.writeMissingBanner();
      // A restart re-runs the pane's own startup command but never a resume.
      const once = this.oneShotStartup;
      this.oneShotStartup = null;
      const startup = !restart && !launch.runStartup
        ? null
        : (once ?? (restart ? this.spec.startup_cmd : (this.resumePlan?.command ?? this.spec.startup_cmd)));
      if (startup) {
        if (this.resumePlan) this.writeResumeBanner(this.resumePlan);
        // Typed once the shell shows its first prompt (a slow profile would
        // otherwise lose or duplicate it); the cap is the fallback timeout.
        void this.waitForFirstPrompt(STARTUP_PROMPT_CAP_MS).then(() => {
          if (this.disposed || !this.spawned || gen !== this.spawnGen) return;
          // Same reason as the HotKeyBar's onSubmit: this write bypasses
          // xterm's onData, so tell the status machine a command started or
          // the pane would sit at `idle` while the command runs.
          this.markSubmit();
          void api.writePane(this.id, ENCODER.encode(`${startup}\r`)).catch((e) => reportWriteFailure(this.id, e));
        });
      }
    } catch (e) {
      // Spawn failed — tear down the listeners we registered above so they
      // don't leak (and so a retry with the same pane id doesn't double-fire
      // the data handler).
      for (const u of this.unlisteners) u();
      this.unlisteners = [];
      // Nobody is looking at a closed pane; don't write into its disposed
      // terminal or surface the error.
      if (this.disposed) return;
      // `e` from Tauri can be a string (Rust error serialized as a string),
      // an Error (wrapped by `bridge.ts call()`), an object (capability
      // rejection), or even `undefined` if a permission was denied silently.
      // Render *something* useful in every case.
      const msg = describeError(e);
      this.term.writeln(
        `\x1b[31m${t("terminal.spawnFailed").replace("{error}", msg)}\x1b[0m`,
      );
      this.term.writeln(`\x1b[2m${t("terminal.restartHint")}\x1b[0m`);
      // Same state as an exited shell, so Enter retries; a one-shot startup
      // command must not leak into that retry.
      this.spawned = false;
      this.exited = true;
      this.oneShotStartup = null;
      this.respawnCwd = null;
      throw e;
    }
  }

  focus(): void {
    if (this.chatMode) {
      // Never xterm: typing must not reach the hidden terminal.
      if (this.chatView) this.chatView.focus();
      else this.element.focus({ preventScroll: true });
    } else {
      this.element.focus({ preventScroll: true });
      this.term.focus();
    }
    this.markActive();
  }

  private markActive(): void {
    this.isFocused = true;
    this.statusMachine.onFocus();
    this.opts.onFocus?.();
  }

  /// A path the shell or the agent printed: Markdown into ymux's viewer, the
  /// rest to the OS. A failure is logged rather than written into the buffer,
  /// which belongs to the shell.
  private openResolved(resolved: ResolvedPath): void {
    const openInViewer = this.opts.openInViewer;
    if (pathOpenTarget(resolved, openInViewer !== undefined) === "viewer") {
      void Promise.resolve(openInViewer?.(resolved.absolute)).catch((e) =>
        console.warn("openInViewer failed:", describeError(e)),
      );
      return;
    }
    void api.openPath(resolved.absolute).catch((e) => console.warn("openPath failed:", describeError(e)));
  }

  // ── Chat view (experimental) ──────────────────────────────────────────

  get chatOn(): boolean {
    return this.chatMode;
  }

  /// Show this pane as a chat or as a terminal. The PTY, the grid and the
  /// terminal's box are not touched.
  setChatMode(on: boolean): void {
    if (on === this.chatMode || this.disposed || (on && (this.chatFailed || !this.opts.createChatView))) return;
    this.chatMode = on;
    if (on) this.enterChat();
    else this.leaveChat();
  }

  private enterChat(): void {
    const focused = this.element.contains(document.activeElement);
    if (this.searchBar?.classList.contains("search-bar--visible")) {
      this.searchBar.classList.remove("search-bar--visible");
      (this.search as unknown as { clearDecorations?: () => void }).clearDecorations?.();
    }
    this.term.blur();
    if (focused) this.element.focus({ preventScroll: true });
    this.element.classList.add("pane--chat");
    this.termHost.style.visibility = "hidden";
    if (this.hotkeyBar) this.hotkeyBar.element.style.visibility = "hidden";
    if (!this.chatEl) this.buildChatEl();
    this.chatEl!.style.display = "";
    this.placeChat();
    if (this.chatView) {
      this.chatView.setShown(this.chatOnScreen);
      if (focused) this.chatView.focus();
    } else {
      void this.loadChatView();
    }
  }

  private leaveChat(): void {
    const focused = this.element.contains(document.activeElement);
    this.element.classList.remove("pane--chat");
    this.termHost.style.visibility = "";
    if (this.hotkeyBar) this.hotkeyBar.element.style.visibility = "";
    this.chatView?.setShown(false);
    if (this.chatEl) this.chatEl.style.display = "none";
    // Rule 14: shown again after being hidden.
    this.scheduleFit({ pinGrid: this.canvasZoom !== 1 });
    // Not the terminal: the view can fall away on its own (the agent exits)
    // mid-sentence, and the rest must not be typed into the shell. A user's
    // toggle calls `focus()` itself.
    if (focused) this.element.focus({ preventScroll: true });
  }

  private buildChatEl(): void {
    const el = document.createElement("div");
    el.className = "pane__chat";
    el.addEventListener("click", (ev) => {
      const hit = (ev.target as HTMLElement).closest("button, a, input, textarea, select, summary, label, [role=button]");
      if ((hit && el.contains(hit)) || (window.getSelection()?.toString() ?? "") !== "") return;
      this.chatView?.focus();
    });
    this.element.appendChild(el);
    this.chatEl = el;
    // Off the canvas view, a card, behind a fullscreen panel or in another
    // workspace: no box on screen, so the view stops polling.
    if (typeof IntersectionObserver !== "undefined") {
      this.chatObserver = new IntersectionObserver((entries) => {
        this.chatOnScreen = entries[entries.length - 1].isIntersecting;
        if (this.chatOnScreen) this.placeChat();
        this.chatView?.setShown(this.chatMode && this.chatOnScreen);
      });
      this.chatObserver.observe(el);
    }
  }

  /// The overlay starts at the hotkey bar, so the title row (account, AUTO and
  /// quota badges) stays. A bar without hotkeys floats over that row: then the
  /// overlay starts below the row while it has a badge, and covers it otherwise.
  /// Measured again whenever that may have moved: a pane entering chat in a
  /// hidden workspace has no layout yet.
  private placeChat(): void {
    if (!this.chatMode || !this.chatEl) return;
    const bar = this.hotkeyBar?.element;
    // The first child is the title's text.
    const badges = (this.titleEl?.childElementCount ?? 0) > 1;
    const from = !bar || (badges && bar.classList.contains("hotkey-bar--empty")) ? this.termHost : bar;
    this.chatEl.style.top = `${from.offsetTop}px`;
  }

  private async loadChatView(): Promise<void> {
    if (this.chatLoading) return;
    this.chatLoading = true;
    try {
      const view = await this.opts.createChatView!();
      if (this.disposed) {
        view.dispose();
        return;
      }
      this.chatView = view;
      this.chatEl!.appendChild(view.element);
      if (this.chatDrops.length > 0) view.attach(this.chatDrops.splice(0));
      view.setFontSize(this.baseFontSize * this.canvasZoom);
      view.setShown(this.chatMode && this.chatOnScreen);
      // The pane held the focus while the view was loading.
      if (this.chatMode && document.activeElement === this.element) view.focus();
    } catch (e) {
      console.error("chat view failed to load", e);
      this.chatFailed = true;
      this.setChatMode(false);
    } finally {
      this.chatLoading = false;
    }
  }

  /// The context menu's Paste in chat mode: into the composer.
  private async pasteIntoChat(): Promise<void> {
    try {
      const image = await api.pasteClipboardImage();
      if (!this.chatMode || !this.chatView) return;
      if (image) {
        this.chatView.attach([image]);
        return;
      }
      const text = IS_MAC ? await api.readClipboardText() : await navigator.clipboard.readText();
      // Re-checked after the awaits: `insertText` goes to whatever has focus.
      if (!text || !this.chatMode) return;
      // Not `view.focus()`: it leaves focus alone while text is selected.
      const input = this.chatView.element.querySelector<HTMLTextAreaElement>(".chat-composer__input");
      if (!input) return;
      input.focus();
      // Fires `input` like typing, so the composer grows and keeps its draft.
      document.execCommand("insertText", false, text);
    } catch (e) {
      showToast(t("terminal.pasteImageFailed").replace("{error}", describeError(e)));
    }
  }

  /// Called when this pane loses focus (another pane is focused instead).
  /// There is no DOM blur event we can rely on here — xterm's hidden helper
  /// textarea moves focus around internally — so the owner (WorkspaceManager)
  /// calls this explicitly from its focused-pane tracking.
  blur(): void {
    this.isFocused = false;
  }

  /// The visible screen shows a dialog that needs the user (folder trust,
  /// first run, numbered select menu), or null. Only the viewport is read, not
  /// scrollback, so a menu that scrolled away is not mistaken for a live one.
  /// `echoOf`: text we pasted ourselves; rows echoing its start are ignored
  /// (Codex shows a pasted `1. do x` as `› 1. do x`, which looks like a menu).
  screenBlock(echoOf: string | undefined = this.echoHint(), submitting = false): BlockKind | null {
    if (!this.spawned) return null;
    const buf = this.term.buffer.active;
    const lines: string[] = [];
    const end = Math.min(buf.length, buf.baseY + this.term.rows);
    for (let y = buf.baseY; y < end; y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? "");
    }
    return detectBlockingScreen(lines, echoOf, submitting);
  }

  /// The last text this program put into the pane as a prompt (a paste, or
  /// text typed with its Enter), or null. The agent echoes it back on screen.
  lastSentText: string | null = null;
  /// The user is in the middle of a line in the terminal: nothing may take the
  /// keyboard away from them.
  typing = false;

  /// `lastSentText` as the default echo for `screenBlock`, so a numbered
  /// prompt sent earlier cannot read as a menu and block the next one. Only a
  /// long first line counts: a short one ("1. Yes") could hide a real dialog.
  private echoHint(): string | undefined {
    const first = (this.lastSentText ?? "").split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
    return first.trim().length >= 12 ? (this.lastSentText ?? undefined) : undefined;
  }

  /// The last `rows` rows of the visible screen above its trailing blank rows
  /// (what the remote dialog check reads; nothing above the viewport).
  screenTail(rows: number): string[] {
    if (!this.spawned) return [];
    const buf = this.term.buffer.active;
    const text = (y: number): string => buf.getLine(y)?.translateToString(true) ?? "";
    let end = Math.min(buf.length, buf.baseY + this.term.rows);
    while (end > buf.baseY && text(end - 1).trim() === "") end--;
    const out: string[] = [];
    for (let y = Math.max(buf.baseY, end - rows); y < end; y++) out.push(text(y));
    return out;
  }

  /// The screen as plain text, one string per row, with up to `history`
  /// rows of scrollback above it and no blank rows at the bottom. Colours and
  /// styles are dropped.
  screenText(history = 200): string[] {
    if (!this.spawned) return [];
    const buf = this.term.buffer.active;
    const end = Math.min(buf.length, buf.baseY + this.term.rows);
    const lines: string[] = [];
    for (let y = Math.max(0, end - this.term.rows - history); y < end; y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? "");
    }
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
    return lines;
  }

  /// Like `screenText`, but a row that only continues the one above (a soft
  /// wrap, xterm's `isWrapped`) is joined to it: one string per logical line.
  /// What the remote server sends out. Only soft-wrapped rows are joined; text
  /// an agent's own TUI wraps (real line breaks) stays split.
  screenLogicalText(history = 200): string[] {
    if (!this.spawned) return [];
    const buf = this.term.buffer.active;
    const end = Math.min(buf.length, buf.baseY + this.term.rows);
    const rows: ScreenRow[] = [];
    for (let y = Math.max(0, end - this.term.rows - history); y < end; y++) {
      const line = buf.getLine(y);
      rows.push({ raw: line?.translateToString(false) ?? "", wrapped: line?.isWrapped ?? false });
    }
    return logicalLines(rows);
  }

  /// What the agent's input box holds, its rows joined: "" for only the dimmed
  /// placeholder and the drawn cursor, null when no input row is found.
  inputBoxText(): string | null {
    if (!this.spawned) return null;
    const buf = this.term.buffer.active;
    const last = buf.baseY + this.term.rows - 1;
    const text = (y: number): string => buf.getLine(y)?.translateToString(true) ?? "";
    const POINTER = /^[\s│┃|]*[❯›>]/;
    const RULE = /^[\s│┃|╰╯╭╮└┘┌┐]*[─━═]{3,}/;
    // Rules above and below tell the box from a list or status row under it.
    // The row of the box's lower rule, or -1 for a row in no box.
    const boxEnd = (y: number): number => {
      if (y === 0 || !RULE.test(text(y - 1))) return -1;
      for (let end = y + 1; end <= last; end++) if (RULE.test(text(end))) return end;
      return -1;
    };
    let at = -1;
    let end = -1;
    // The pointer stands on the rule above: the box's text has none.
    let bare = false;
    for (let y = last; y >= buf.baseY; y--) {
      const under = y > 0 && POINTER_RULE.test(text(y - 1));
      // A half-drawn box: an older row must not be read in its place.
      if (under && boxEnd(y) < 0) return null;
      if (!under && !POINTER.test(text(y))) continue;
      if (at < 0) at = y;
      if (boxEnd(y) >= 0) {
        bare = under;
        end = boxEnd(y);
        at = y;
        break;
      }
    }
    if (at < 0) return null;
    let typed = false;
    let out = "";
    for (let y = at; y <= last; y++) {
      // Without rules (Codex) a blank row ends the box; inside them it is text.
      if (y > at && (y === end || (end < 0 && (text(y).trim() === "" || RULE.test(text(y)))))) break;
      const line = buf.getLine(y)!;
      for (let x = y === at && !bare ? POINTER.exec(text(y))![0].length : 0; x < line.length; x++) {
        const cell = line.getCell(x);
        const chars = cell?.getChars() || " ";
        if (!cell || cell.isDim() || /[│┃]/.test(chars)) continue;
        // The drawn cursor is inverse, on a typed character or a placeholder's.
        if (!cell.isInverse() && chars.trim() !== "") typed = true;
        out += chars;
      }
      out += "\n";
    }
    return typed ? out.trim() : "";
  }

  /// Where the shell last reported its prompt.
  private promptMark: IMarker | null = null;
  /// Something took the screen since that report: more rows below it than a
  /// prompt has, or a full-screen program.
  private promptPassed = false;

  /// The shell's OSC 7 report, one per prompt.
  noteShellReport(data: string): void {
    noteShellPrompt(this.id, data);
    this.promptMark?.dispose();
    this.promptMark = this.term.registerMarker(0) ?? null;
    this.promptPassed = false;
  }

  /// Latch, as output is parsed, that the screen went past the last prompt: a
  /// pane that grows is repainted higher up, and can then end at the mark
  /// again with an agent still on it.
  watchPrompt(): void {
    const mark = this.promptMark;
    if (!mark || mark.line < 0 || this.promptPassed) return;
    this.promptPassed = this.altScreen || this.lastRow(mark.line) - mark.line > PROMPT_ROWS;
  }

  /// The last row with text, looking no higher than `from`.
  private lastRow(from: number): number {
    const buf = this.term.buffer.active;
    let y = buf.baseY + this.term.rows - 1;
    while (y > from && (buf.getLine(y)?.translateToString(true) ?? "").trim() === "") y--;
    return y;
  }

  /// The shell sits at its prompt: it reported one, no line was submitted
  /// since, and the screen ends right there. An agent in the foreground fails
  /// the second test, or (typed before the first prompt) the third: it has
  /// drawn its UI below. False for a shell that reports nothing.
  atShellPrompt(): boolean {
    this.watchPrompt();
    const mark = this.promptMark;
    if (!mark || mark.line < 0 || this.promptPassed || !noSubmitSinceReport(this.id)) return false;
    const last = this.term.buffer.active.getLine(this.lastRow(mark.line));
    return (last?.translateToString(true) ?? "").trim() !== "";
  }

  /// A full-screen program (vim, less, htop) holds the terminal.
  get altScreen(): boolean {
    return this.term.buffer.active.type === "alternate";
  }

  /// When output last arrived (epoch ms), or null before any.
  get outputAt(): number | null {
    return this.lastOutputAt > 0 ? this.lastOutputAt : null;
  }

  /** An agent found here may be one the pane resumed or started on opening: nothing was typed. */
  get startedAgentItself(): boolean {
    return this.userInputAt === null && (this.resumePlan !== null || !!this.spec.startup_cmd);
  }

  /// Bracketed paste is on in the foreground app (a shell's line editor or an
  /// agent TUI that takes pastes as one block).
  get bracketedPaste(): boolean {
    return this.spawned && this.term.modes.bracketedPasteMode;
  }

  /// Resolves when a freshly spawned shell has shown its first prompt: it
  /// reported its cwd (OSC 7), or it printed something and stayed quiet for
  /// 500 ms. Gives up after `capMs` (default 10 s); never rejects.
  waitForFirstPrompt(capMs = 10000): Promise<void> {
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const done = () => {
        window.clearInterval(timer);
        this.promptWaiters.delete(done);
        resolve();
      };
      const timer = window.setInterval(() => {
        const d = shellReady({
          now: Date.now(),
          startedAt,
          firstOutputAt: this.lastOutputAt > 0 ? this.lastOutputAt : null,
          lastOutputAt: this.lastOutputAt,
          cwdSeen: this.cwdEvents > 0,
          capMs,
        });
        if (d !== "wait") done();
      }, 100);
      this.promptWaiters.add(done);
    });
  }

  /// One step of the status machine's clock (running -> done after a quiet
  /// spell, a watched done fading). Time-based and idempotent: the 1 s
  /// interval calls it, and so does the backend's scan heartbeat, which still
  /// arrives while a hidden window throttles that interval.
  tickStatus(): void {
    const status = this.statusMachine.status;
    if (status === "running" || status === "done") {
      this.statusMachine.tick(Date.now(), status === "done" && this.visible());
    }
  }

  /// The agent registry reports this pane's agent is waiting on the user.
  markWaiting(): void {
    this.statusMachine.onWaiting();
  }

  /// The dialog that had this pane's agent blocked is gone: take back the
  /// attention `markWaiting` raised (restoring the status it replaced).
  markWaitingCleared(): void {
    this.statusMachine.onWaitingCleared();
  }

  /// A command was submitted to this pane by something that bypasses xterm's
  /// `onData` — the group's shared HotKey bar, which writes straight to
  /// `writePane`. Without it the pane would sit at `idle` while the command
  /// runs, the same gap `startup_cmd` and the per-pane bar already close.
  noteSubmit(): void {
    this.markSubmit();
  }

  /// A digit that answers the numbered menu on screen: no text for the input
  /// box (`inputDraft`). Asked before the digit is written.
  private menuDigit(data: string): boolean {
    return /^[1-9]$/.test(data) && !hasDraft(this.id) && menuIsPending(this.screenText(0), this.lastSentText ?? undefined);
  }

  /// Called before pasting a CLI command (`submitAfterPaste`'s `command`).
  holdStatus(): void {
    this.statusMachine.onCommand();
  }

  private markSubmit(): void {
    this.lastSubmitAt = Date.now();
    this.statusMachine.onSubmit(this.lastSubmitAt);
  }

  /// Write `text` as plain keystrokes (no bracketed frame, no Enter) when the
  /// shell's prompt is provably back (see `plainWriteAllowed`). `false` =
  /// nothing was written.
  async typePlain(text: string, shellExecutable: string | null | undefined): Promise<boolean> {
    if (!this.spawned) return false;
    if (
      !plainWriteAllowed({
        text,
        shellExecutable,
        lastCwdAt: this.lastCwdAt,
        lastSubmitAt: this.lastSubmitAt,
        lastOutputAt: this.lastOutputAt,
      })
    ) {
      return false;
    }
    try {
      await api.writePane(this.id, ENCODER.encode(text));
      return true;
    } catch (e) {
      console.warn("typePlain failed:", e);
      return false;
    }
  }

  /// Paste `text` the way Ctrl+V would (`preparePaste`, chunked, straight to
  /// the PTY). Only when the foreground app has bracketed paste on: without
  /// the frame a multi-line prompt would run line by line. `false` = nothing
  /// was written. The writes finish in order behind this call.
  pasteText(text: string): boolean {
    if (!this.spawned || !this.term.modes.bracketedPasteMode) return false;
    // A trust / first-run / select dialog is up: a paste could answer it.
    if (this.screenBlock() !== null) return false;
    const chunks = preparePaste(text, { bracketed: true });
    if (chunks.length === 0) return false;
    this.lastSentText = text;
    this.pasteFailed = false;
    this.pasteTail = this.pasteTail
      .then(async () => {
        for (const chunk of chunks) await api.writePane(this.id, ENCODER.encode(chunk));
      })
      .catch((e) => {
        this.pasteFailed = true;
        console.warn("pasteText failed:", e);
      });
    return true;
  }

  /// One raw write straight to the PTY, behind every pending paste (a picture
  /// path from a remote prompt, typed like a local image paste). Rejects when
  /// the write fails.
  writeRaw(data: string): Promise<void> {
    if (!this.spawned || this.exited) return Promise.reject(new Error("pane is not running"));
    return this.queueWrite([data]);
  }

  /// Forget an earlier torn paste: `pasteFailed` is otherwise reset only by
  /// `pasteText`, and a send of pictures with no text never calls it.
  clearPasteFailed(): void {
    this.pasteFailed = false;
  }

  /// Resolves once the pending `pasteText` writes are out; `false` when one
  /// of them failed (nothing further should be sent after a torn paste).
  async pasteFlushed(): Promise<boolean> {
    await this.pasteTail;
    return !this.pasteFailed;
  }

  /// Press Enter once the pending `pasteText` writes are out, after a short
  /// gap so the app has taken the pasted frame before the key arrives.
  /// Resolves `true` only when the Enter was actually written; `false` when a
  /// paste write failed, `stillOk` (re-checked at write time) said the target
  /// is no longer fit, or `snapshotAt` was given and no agent snapshot newer
  /// than the paste arrived in time (see `enterDecision`: a lead the process
  /// scan has not yet noticed gone must not receive the Enter).
  submitAfterPaste(
    delayMs = 300,
    stillOk: () => boolean = () => true,
    snapshotAt?: () => number,
    /// A CLI command, not a prompt: nothing is marked submitted
    /// (`holdStatus` before its paste).
    command = false,
    /// Called as the Enter is written: from here it cannot be taken back.
    onEnter?: () => void,
  ): Promise<boolean> {
    let sent = false;
    this.pasteTail = this.pasteTail
      .then(async () => {
        const pastedAt = Date.now();
        await new Promise<void>((r) => setTimeout(r, delayMs));
        for (;;) {
          if (this.pasteFailed) return;
          const fit = stillOk();
          const d = snapshotAt
            ? enterDecision({ now: Date.now(), pastedAt, snapshotAt: snapshotAt(), fit })
            : fit
              ? "send"
              : "abort";
          if (d === "abort") return;
          if (d === "send") break;
          await new Promise<void>((r) => setTimeout(r, 100));
        }
        onEnter?.();
        await api.writePane(this.id, ENCODER.encode("\r"));
        if (!command) this.noteSubmit();
        sent = true;
      })
      .catch((e) => console.warn("submitAfterPaste failed:", e));
    return this.pasteTail.then(() => sent);
  }

  /// Deliver `text` once, when the agent in this pane looks ready (a lead in
  /// a snapshot newer than the last output, bracketed paste on, output quiet
  /// for 2.5 s; see `ReadyGate`), then press Enter unless `submit` is false.
  /// Polled; nothing is persisted. States via `onState`: waiting -> sent ->
  /// confirmed | check (Claude only: its hook never reported the prompt in
  /// time); waiting -> pasted (no Enter wanted); waiting -> unsent (pasted,
  /// but the Enter was withheld because the agent changed under us);
  /// waiting <-> blocked (a dialog needs the user); waiting -> timeout |
  /// failed. On `timeout` the caller offers "Send now" / "Copy". While the
  /// lead waits on a permission prompt nothing is written.
  setPendingPrompt(
    text: string,
    opts: {
      lead: () => Agent | null;
      /// When the last agent snapshot / scan heartbeat arrived (ms).
      snapshotAt: () => number;
      /// Press Enter after the paste (default true).
      submit?: boolean;
      onState: (s: PendingPromptState) => void;
      pollMs?: number;
    },
  ): void {
    this.cancelPendingPrompt();
    const gate = new ReadyGate({ start: Date.now() });
    gate.noteOutput(this.lastOutputAt);
    let phase: "gate" | "flushing" | "confirm" = "gate";
    let submittedAt = 0;
    let blockedShown = false;
    let cancelled = false;
    const finish = () => {
      cancelled = true;
      window.clearInterval(timer);
      if (this.stopPending === finish) this.stopPending = null;
    };
    const deliver = async (kind: string) => {
      if (!(await this.pasteFlushed())) {
        if (!cancelled) opts.onState("failed");
        finish();
        return;
      }
      if (cancelled) return;
      if (opts.submit === false) {
        opts.onState("pasted");
        finish();
        return;
      }
      const entered = await this.submitAfterPaste(
        300,
        () => {
          const l = opts.lead();
          return (
            !cancelled &&
            l !== null &&
            l.kind === kind &&
            l.status !== "waiting" &&
            this.screenBlock(text, true) === null
          );
        },
        opts.snapshotAt,
      );
      if (cancelled) return;
      if (!entered) {
        opts.onState("unsent");
        finish();
        return;
      }
      submittedAt = Date.now();
      opts.onState("sent");
      if (kind === "claude") phase = "confirm";
      else finish();
    };
    const tick = () => {
      const now = Date.now();
      const lead = opts.lead();
      if (phase === "flushing") return;
      if (phase === "confirm") {
        // Only a hook-fed lead flipping to working vouches for the prompt.
        const seen = lead && lead.source === "hook" && lead.status === "working" ? now : null;
        const d = deliveryCheck(submittedAt, seen, now);
        if (d === "pending") return;
        opts.onState(d === "confirmed" ? "confirmed" : "check");
        finish();
        return;
      }
      gate.noteOutput(this.lastOutputAt);
      gate.noteSnapshot(opts.snapshotAt());
      gate.setLead(lead !== null);
      gate.setBracketed(this.bracketedPaste);
      gate.setBlocked(this.screenBlock() !== null);
      const g = gate.poll(now);
      if (g === "blocked") {
        // The user must answer the dialog; nothing is written meanwhile.
        if (!blockedShown) {
          blockedShown = true;
          opts.onState("blocked");
        }
        return;
      }
      if (blockedShown) {
        blockedShown = false;
        opts.onState("waiting");
      }
      if (g === "timeout") {
        opts.onState("timeout");
        finish();
        return;
      }
      if (g !== "ready" || !lead || lead.status === "waiting") return;
      if (!this.pasteText(text)) return;
      phase = "flushing";
      void deliver(lead.kind);
    };
    const timer = window.setInterval(tick, opts.pollMs ?? 250);
    this.stopPending = finish;
    opts.onState("waiting");
  }

  cancelPendingPrompt(): void {
    this.stopPending?.();
    this.stopPending = null;
  }

  get status(): PaneStatus {
    return this.statusMachine.status;
  }

  /// "Am I on screen?" — the owner's answer when it supplies one, otherwise
  /// this pane's own focus flag (standalone/test use).
  private visible(): boolean {
    return this.opts.isVisible?.() ?? this.isFocused;
  }

  /// Whether the terminal currently has selected text, for enabling "Copy".
  hasSelection(): boolean {
    if (this.chatMode) return (this.chatView?.selection() ?? "") !== "";
    return this.term.hasSelection();
  }

  /// The selected text of whichever view is shown.
  selectedText(): string {
    return this.chatMode ? (this.chatView?.selection() ?? "") : this.term.getSelection();
  }

  /// Copy the current selection to the clipboard. No-op without a selection.
  /// `text`: taken earlier, for a menu whose click may drop a DOM selection.
  async copySelection(text = this.selectedText()): Promise<void> {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      console.warn("clipboard write failed:", e);
    }
  }

  /// Paste the clipboard into the PTY — the same pipeline as Ctrl/Cmd+V,
  /// images included. Used by the right-click menu.
  async paste(): Promise<void> {
    if (this.chatMode) await this.pasteIntoChat();
    else await this.pasteClipboard();
  }

  /// Toggle the search bar. Once shown, pressing Enter calls `findNext`,
  /// Shift+Enter calls `findPrevious`, Esc hides it. Multiple panes each get
  /// their own independent bar.
  toggleSearch(): void {
    if (this.chatMode) {
      this.chatView?.openSearch();
      return;
    }
    if (!this.searchBar) this.buildSearchBar();
    const bar = this.searchBar!;
    const visible = bar.classList.toggle("search-bar--visible");
    if (visible) {
      this.searchInput!.focus();
      this.searchInput!.select();
    } else {
      // Restore the selection state so the user sees their highlight clear
      // cleanly. xterm's SearchAddon.clearDecorations exists in recent
      // versions; guard in case.
      (this.search as unknown as { clearDecorations?: () => void })
        .clearDecorations?.();
      this.term.focus();
    }
  }

  private buildSearchBar(): void {
    const bar = document.createElement("div");
    bar.className = "search-bar";

    const input = document.createElement("input");
    input.type = "text";
    input.className = "search-bar__input";
    input.placeholder = t("terminal.findPlaceholder");
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        const opts = { incremental: false };
        if (ev.shiftKey) this.search.findPrevious(input.value, opts);
        else this.search.findNext(input.value, opts);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        this.toggleSearch();
      }
    });

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "search-bar__btn";
    prevBtn.innerHTML = iconSvg("arrowUp", 12);
    prevBtn.title = t("terminal.findPrev");
    prevBtn.setAttribute("aria-label", t("terminal.findPrev"));
    prevBtn.addEventListener("click", () =>
      this.search.findPrevious(input.value, { incremental: false }),
    );

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "search-bar__btn";
    nextBtn.innerHTML = iconSvg("arrowDown", 12);
    nextBtn.title = t("terminal.findNext");
    nextBtn.setAttribute("aria-label", t("terminal.findNext"));
    nextBtn.addEventListener("click", () =>
      this.search.findNext(input.value, { incremental: false }),
    );

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "search-bar__btn";
    closeBtn.innerHTML = iconSvg("close", 12);
    closeBtn.title = t("terminal.findClose");
    closeBtn.setAttribute("aria-label", t("terminal.findClose"));
    closeBtn.addEventListener("click", () => this.toggleSearch());

    bar.appendChild(input);
    bar.appendChild(prevBtn);
    bar.appendChild(nextBtn);
    bar.appendChild(closeBtn);
    this.termHost.appendChild(bar);
    this.searchBar = bar;
    this.searchInput = input;
  }

  /// Set the visible title for this pane. Used by the rename flow; the new
  /// title is also written back into the PaneSpec by WorkspaceManager.
  /// Change the terminal font size and re-fit. Re-fitting is the load-bearing
  /// half: xterm keeps its row/column count when the glyph size changes, so
  /// without it the terminal keeps the old grid and the PTY is told the wrong
  /// size — long lines wrap in the wrong place until the window is resized.
  setFontSize(px: number): void {
    this.baseFontSize = px;
    this.chatView?.setFontSize(px * this.canvasZoom);
    this.term.options.fontSize = px * this.canvasZoom;
    this.scheduleFit();
  }

  /// Canvas zoom: scale the font, never refit, so cols/rows (and the PTY)
  /// stay put. Returns the pane box that shows the current grid, or
  /// "unmeasured" when the cell metrics are not available yet; in that case
  /// the font and zoom are left untouched so nothing can drift.
  setCanvasZoom(zoom: number): { width: number; height: number } | "unmeasured" {
    this.chatView?.setFontSize(this.baseFontSize * zoom);
    if (!this.readCellMetrics()) return "unmeasured";
    this.canvasZoom = zoom;
    // A pending debounced real fit must not land at the new zoom.
    if (this.observerTimer !== undefined) {
      window.clearTimeout(this.observerTimer);
      this.observerTimer = undefined;
    }
    this.term.options.fontSize = this.baseFontSize * zoom;
    // xterm re-measures synchronously on a fontSize change (CharSizeService
    // listens to the option and fires onCharSizeChange, which updates the
    // render dimensions), so the metrics read here are for the new font.
    const m = this.readCellMetrics();
    if (!m) return "unmeasured";
    const host = pinnedHostSize(this.term.cols, this.term.rows, m);
    const el = this.element.getBoundingClientRect();
    const th = this.termHost.getBoundingClientRect();
    return {
      width: host.w + (el.width - th.width),
      height: host.h + (el.height - th.height),
    };
  }

  private scrollbarWidth(core: any): number {
    if (this.term.options.scrollback === 0) return 0;
    const w = core.viewport?.scrollBarWidth;
    if (typeof w !== "number") {
      console.warn("TerminalPane: xterm viewport.scrollBarWidth missing; assuming 0");
      return 0;
    }
    return w;
  }

  /// The same private fields FitAddon reads.
  private readCellMetrics(): CellMetrics | null {
    const core = (this.term as any)._core;
    const cell = core?._renderService?.dimensions?.css?.cell;
    const xel = this.term.element;
    if (!cell || !cell.width || !cell.height || !xel) return null;
    const cs = window.getComputedStyle(xel);
    const px = (k: string) => parseInt(cs.getPropertyValue(k)) || 0;
    return {
      cellW: cell.width,
      cellH: cell.height,
      padH: px("padding-left") + px("padding-right"),
      padV: px("padding-top") + px("padding-bottom"),
      scrollbar: this.scrollbarWidth(core),
    };
  }

  setBgColor(color: string | null): void {
    this.spec = { ...this.spec, bg_color: color ?? "" };
    this.applyPalette();
  }

  /// Paint the terminal for the current appearance. A pane with its own
  /// background colour keeps it (and the dark palette); a default pane takes
  /// the light preset in a light appearance (appearance/palette.ts).
  private applyPalette(): void {
    this.term.options.theme = terminalTheme(this.spec.bg_color, resolvedAppearance());
    this.term.options.minimumContrastRatio = terminalMinContrast(this.spec.bg_color, resolvedAppearance());
    this.element.style.background = this.spec.bg_color || "";
  }

  /// Write a hotkey list edited elsewhere back into this pane's own spec
  /// copy (and its bar). Mirrors `setBgColor`.
  setHotKeys(hotkeys: HotKeyDef[]): void {
    this.spec = { ...this.spec, hotkeys };
    this.hotkeyBar?.bind(this.id, hotkeys, this.spec.bg_color || null, this.spec.account ?? "");
    this.placeChat();
  }

  /// The hotkey manager, as the bar's gear opens it.
  openHotKeys(): void {
    this.hotkeyBar?.openManager();
  }

  /// Redraw the bar. When that changed the terminal's height, move the chat
  /// overlay and let the canvas size its frame again. The refit itself is
  /// `observeHostBox`'s, which waits for the box to settle.
  private redrawBar(render: () => void): void {
    const height = this.termHost.clientHeight;
    render();
    this.placeChat();
    if (this.termHost.clientHeight !== height) this.opts.onBarResized?.();
  }

  setTitle(title: string | null): void {
    this.spec = { ...this.spec, title };
    this.paintTitle();
  }

  /// Draw the title row: the label, plus the account badge when one applies.
  /// Cheap and idempotent, so the owner calls it whenever accounts change.
  paintTitle(): void {
    if (!this.titleEl) return;
    // Pending: the PTY was started under a different account than the one
    // configured now, and a running process keeps its environment.
    paintPaneTitle(
      this.titleEl,
      this.spec.title || this.spec.shell || t("terminal.defaultTitle"),
      this.opts.accountBadge?.() ?? null,
      this.isAccountPending(),
      this.id,
    );
    this.placeChat();
  }

  /// Record a new account choice for this pane's own spec copy (like
  /// `setBgColor`).
  setAccount(account: string): void {
    this.spec = { ...this.spec, account };
    this.hotkeyBar?.setAccount(account);
  }

  /// The account id this pane's running PTY was started under, or null when
  /// no PTY is running (not spawned yet, or the shell exited).
  liveAccountId(): string | null {
    return this.spawned ? this.ranAccountId : null;
  }

  /// The configured account differs from the one this PTY was started under.
  isAccountPending(): boolean {
    return isAccountPending(this.opts.accountBadge?.()?.id ?? null, this.liveAccountId());
  }

  /// Build this pane's own title row and hotkey bar, in front of the terminal
  /// host.
  private buildChrome(): void {
    // Title label shown above the hotkey bar. Falls back to the shell name
    // when no user title has been set (via `Ctrl+Shift+R`).
    this.titleEl = document.createElement("div");
    this.titleEl.className = "pane-title";
    this.element.insertBefore(this.titleEl, this.termHost);
    this.paintTitle();

    // Mount the HotKeyBar above xterm. An empty hotkey list still renders a
    // visible ⚙ button so the user can discover the feature.
    this.hotkeyBar = new HotKeyBar({
      paneId: this.id,
      initial: this.spec.hotkeys ?? [],
      initialBgColor: this.spec.bg_color ?? null,
      initialAccount: this.spec.account ?? "",
      sendPrompt: (text) => this.opts.sendHotKeyPrompt?.(text) ?? null,
      around: (render) => this.redrawBar(render),
      onSubmit: () => {
        this.markSubmit();
        this.opts.onUserAction?.();
      },
      onChange: (next) => {
        this.spec = { ...this.spec, hotkeys: next };
        this.opts.onHotKeysChange?.(next);
      },
      onBgColorChange: (color) => {
        this.setBgColor(color);
        this.opts.onBgColorChange?.(color);
      },
      onAccountChange: (account) => {
        this.setAccount(account);
        this.opts.onAccountChange?.(account);
      },
    });
    this.element.insertBefore(this.hotkeyBar.element, this.termHost);
  }

  /// Write literal text into the PTY as if the user had typed it — no
  /// trailing newline, so nothing is executed until they press Enter.
  /// Used by the file drag-and-drop handler to insert dropped paths.
  /// Returns whether anything was written (false: not spawned, or no text).
  typeText(text: string): boolean {
    if (!this.spawned || !text) return false;
    void api.writePane(this.id, ENCODER.encode(text)).catch((e) => reportWriteFailure(this.id, e));
    this.opts.onUserAction?.();
    // Text with its Enter is a prompt (a remote send); a menu key is not.
    if (text.length > 1 && text.endsWith("\r") && !text.startsWith("\x1b")) this.lastSentText = text.slice(0, -1);
    return true;
  }

  /// Write one Left or Right arrow as xterm would send it in the terminal's
  /// current cursor-keys mode (the remote `form` op). One write, through
  /// `typeText`, so the input generation advances like for any other write.
  typeKey(key: "left" | "right"): boolean {
    return this.typeText(arrowKeyBytes(key, this.term.modes.applicationCursorKeysMode));
  }

  /// `count` Down arrows in ONE write, in the current cursor-keys mode (the
  /// remote `fill` op moving the pointer onto the free-text row).
  typeDowns(count: number): boolean {
    if (!Number.isInteger(count) || count < 1 || count > 9) return false;
    return this.typeText(arrowKeyBytes("down", this.term.modes.applicationCursorKeysMode).repeat(count));
  }

  /// Write what the user typed in another pane (broadcast input). Goes behind
  /// the pending pastes, and never back through `onData`, so it is not
  /// mirrored again.
  mirrorInput(data: string): void {
    if (!this.spawned || this.exited || !data) return;
    if (data.includes("\r")) this.markSubmit();
    void this.queueWrite([data]).catch(() => {});
  }

  /// Paste what the user pasted in another pane (broadcast input), framed for
  /// this pane's own paste mode.
  mirrorPaste(text: string): void {
    if (!this.spawned || this.exited || !text) return;
    const chunks = preparePaste(text, { bracketed: this.term.modes.bracketedPasteMode });
    if (chunks.length > 0) void this.queueWrite(chunks).catch(() => {});
  }

  /// Type `paths`, each quoted for this pane's shell, space-separated and
  /// without a newline — what a file drop onto the pane does.
  typePaths(paths: readonly string[]): void {
    if (this.chatMode) {
      if (this.chatView) this.chatView.attach(paths);
      else this.chatDrops.push(...paths);
      return;
    }
    const { text, refused } = formatDroppedPathsChecked(
      paths,
      this.shellFamily,
      isWslExecutable(this.opts.shellExecutable),
    );
    // Said in the pane (like a refused image paste) instead of dropping the
    // file silently.
    for (const path of refused) {
      this.term.writeln(
        `\x1b[31m${t("terminal.dropPathUnsupported").replace("{path}", path)}\x1b[0m`,
      );
    }
    this.typeText(text);
  }

  /// How paths typed into this pane must be quoted.
  private get shellFamily(): ShellFamily {
    return shellFamilyFromExecutable(this.opts.shellExecutable);
  }

  /// Recompute size based on the container. Debounced to one call per
  /// animation frame.
  scheduleFit(opts?: { pinGrid?: boolean }): void {
    if (!opts?.pinGrid) this.pinNextFit = false;
    else if (!this.pendingResizeRaf) this.pinNextFit = true;
    if (this.pendingResizeRaf) return;
    this.pendingResizeRaf = requestAnimationFrame(() => {
      this.pendingResizeRaf = 0;
      // A real fit requested in the same frame wins over a pinned one.
      const pin = this.pinNextFit;
      this.pinNextFit = false;
      // Shown this frame but not laid out yet (workspace switch, display:none
      // -> flex): FitAddon would silently do nothing and the old rows stay.
      // Look again on a later frame, a bounded number of times.
      if (!this.measurable() && !this.hiddenByAncestor() && this.fitRetries < SETTLE_MAX_RETRIES) {
        this.fitRetries++;
        this.scheduleFit({ pinGrid: pin });
        return;
      }
      this.fitRetries = 0;
      try {
        const plan = fitPlan(pin);
        const rows = this.term.rows;
        if (plan.fit) this.fit.fit();
        if (plan.settle) this.settleScrollRange(rows !== this.term.rows, 0);
        // Every caller of this method runs right after the pane became
        // visible again or was re-parented by a layout rebuild — both of
        // which reset the DOM scrollbar behind xterm's back.
        this.resyncViewportScroll();
        this.settleDeferredRestore();
      } catch {
        // fit throws when the element has zero size; ignore.
      }
    });
  }

  private fitRetries = 0;
  private observerHeld = false;
  private observerTimer: number | undefined;
  private settleRaf = 0;

  holdBoxObserver(on: boolean): void {
    this.observerHeld = on;
    if (on && this.observerTimer !== undefined) {
      window.clearTimeout(this.observerTimer);
      this.observerTimer = undefined;
    }
  }

  /// A hidden ancestor (inactive workspace, card body, fullscreen cover) has
  /// no box to wait for: the show path schedules the fit.
  private hiddenByAncestor(): boolean {
    for (let el: HTMLElement | null = this.element; el; el = el.parentElement) {
      if (el.style.display === "none" || el.style.visibility === "hidden") return true;
    }
    return false;
  }
  private hostObserver: ResizeObserver | null = null;
  private lastHostBox: { w: number; h: number } | null = null;

  /// Nothing else refits when the host box changes without an explicit
  /// `scheduleFit` (hotkey bar wrapping, side panel, title row, late font
  /// load): xterm then keeps more rows than the box shows and the bottom is
  /// clipped. Observe the layout size (unaffected by CSS transforms) and
  /// refit when it differs from the last one seen. At canvas zoom != 1 the
  /// grid is pinned, so only the scroll area is repaired, never the PTY.
  private observeHostBox(): void {
    if (typeof ResizeObserver === "undefined") return;
    const check = (): void => {
      const w = this.termHost.clientWidth;
      const h = this.termHost.clientHeight;
      this.placeChat();
      if (this.observerHeld) return;
      if (!hostBoxChanged(this.lastHostBox, w, h)) return;
      this.lastHostBox = { w, h };
      if (this.canvasZoom !== 1) {
        this.scheduleFit({ pinGrid: true });
        return;
      }
      // A real fit resizes the PTY: wait for the box to settle.
      if (this.observerTimer !== undefined) window.clearTimeout(this.observerTimer);
      this.observerTimer = window.setTimeout(() => {
        this.observerTimer = undefined;
        if (!this.observerHeld) this.scheduleFit({ pinGrid: this.canvasZoom !== 1 });
      }, 200);
    };
    this.hostObserver = new ResizeObserver(check);
    this.hostObserver.observe(this.termHost);
    // xterm measures the cell size once, at open; a web font that lands later
    // changes the box this grid needs.
    void document.fonts?.ready.then(() => {
      if (this.hostObserver) this.scheduleFit({ pinGrid: this.canvasZoom !== 1 });
    });
  }

  /// Does this pane have a layout box right now? A hidden pane
  /// (`display: none`) has none, so `FitAddon` cannot
  /// measure it and xterm stays at its 80×24 default.
  private measurable(): boolean {
    return this.termHost.clientHeight > 0 && this.termHost.clientWidth > 0;
  }

  /// Scroll restored scrollback back into view, once. Called from the PTY
  /// data callback (so it lands after the shell's opening `\x1b[2J`) and from
  /// `settleDeferredRestore`.
  private revealRestored(): void {
    if (this.pendingRestoreReveal <= 0) return;
    this.term.scrollLines(-this.pendingRestoreReveal);
    this.pendingRestoreReveal = 0;
  }

  /// A restore that had to wait for a real layout box: the pane has just been
  /// fitted, so the row count is finally the one the user sees. Compute the
  /// reveal from it and apply it now — the shell's startup burst is long
  /// past by the time a hidden tab is shown, so waiting for more PTY data
  /// would leave the history parked out of sight indefinitely.
  private settleDeferredRestore(): void {
    if (!this.restoreRevealDeferred || !this.measurable()) return;
    this.restoreRevealDeferred = false;
    this.pendingRestoreReveal = restoreRevealLines(this.term.rows);
    this.revealRestored();
  }

  /// xterm 5.5 internals (`_core._renderService._pausedResizeTask`,
  /// `_core.viewport.syncScrollArea`). A fit run while the renderer is paused
  /// (panel off-screen, or `display: none` until this frame) defers the
  /// renderer resize to an idle task, yet `_afterResize` already synced the
  /// viewport with the stale canvas height, so the DOM scroll range ends a
  /// row above the last buffer row until new output. Flush the paused resize
  /// and re-sync when the grid changed or the range came out short.
  private settleScrollRange(rowsChanged: boolean, attempt: number): void {
    const core = (this.term as any)._core;
    this.viewportEl ??=
      this.termHost.querySelector<HTMLElement>(".xterm-viewport");
    const vp = this.viewportEl;
    if (vp && vp.clientHeight === 0) {
      if (settleAction(0, false, rowsChanged, attempt) === "retry") {
        this.settleRaf = requestAnimationFrame(() => {
          this.settleRaf = 0;
          try {
            this.settleScrollRange(rowsChanged, attempt + 1);
          } catch {
            // disposed meanwhile
          }
        });
      }
      return;
    }
    const rowH = core?._renderService?.dimensions?.css?.cell?.height;
    const short =
      !!vp &&
      typeof rowH === "number" &&
      scrollRangeShort(vp.scrollHeight, vp.clientHeight, rowH, this.term.buffer.active.baseY, this.term.rows);
    if (settleAction(vp ? vp.clientHeight : null, short, rowsChanged, attempt) !== "sync") return;
    core?._renderService?._pausedResizeTask?.flush?.();
    core?.viewport?.syncScrollArea?.(true);
  }

  /// Put xterm's DOM scrollbar back in step with the buffer after a layout
  /// rebuild or a `display: none` round trip reset it to 0. Without this the
  /// next wheel notch is measured from the wrong origin and jumps the view to
  /// the top of the scrollback. See `viewportSync.ts` for the full mechanism.
  resyncViewportScroll(): void {
    const buf = this.term.buffer.active;
    this.viewportEl ??=
      this.termHost.querySelector<HTMLElement>(".xterm-viewport");
    const steps = resyncNudge(
      buf.viewportY,
      buf.baseY,
      this.viewportEl?.scrollTop ?? null,
    );
    for (const step of steps) this.term.scrollLines(step);
  }

  /// Recompute and apply the bottom anchor now. The owner calls this when the
  /// setting flips; turning it off clears the transform.
  refreshBottomAnchor(): void {
    this.applyBottomAnchor();
  }

  private scheduleBottomAnchor(): void {
    if (this.pendingAnchorRaf) return;
    this.pendingAnchorRaf = requestAnimationFrame(() => {
      this.pendingAnchorRaf = 0;
      this.applyBottomAnchor();
    });
  }

  /// Translate `.xterm-screen` down so short content sits on the pane's last
  /// row. Purely visual: pointer mapping follows because xterm measures
  /// `screenElement.getBoundingClientRect()`, which includes the transform.
  private applyBottomAnchor(): void {
    if (this.pendingAnchorRaf) {
      cancelAnimationFrame(this.pendingAnchorRaf);
      this.pendingAnchorRaf = 0;
    }
    const screen = this.screenEl;
    if (!screen) return;
    const rows = this.term.rows;
    const offset = this.opts.bottomAnchor?.()
      ? bufferAnchorOffset(this.term.buffer.active, rows)
      : 0;
    const transform = anchorTransform(offset, parseFloat(screen.style.height), rows);
    if (transform === this.appliedAnchor) return;
    this.appliedAnchor = transform;
    screen.style.transform = transform;
  }

  /// `paste` events aimed at the terminal (see `claimPasteEvent`). One on the
  /// search bar's input keeps its native paste.
  private onPasteEvent = (ev: ClipboardEvent): void => {
    const target = ev.target as Node | null;
    if (!target || !this.term.element?.contains(target)) return;
    const text = claimPasteEvent(ev);
    // The paste ends any IME run, as a keydown would have: a later revision
    // of the old buffer must not send DELs into the pasted text.
    this.ime?.endRun();
    void this.pasteClipboard(() => Promise.resolve(text));
  };

  /// Paste the clipboard into the PTY (`runPaste`). `readText` defaults to a
  /// script read of the clipboard: Rust on macOS, where WKWebView answers
  /// `navigator.clipboard.readText()` with a "Paste" callout, the webview
  /// elsewhere.
  ///
  /// The image read happens in Rust (`paste_clipboard_image`), not via
  /// `navigator.clipboard.read()`. WebView2's async clipboard image read
  /// returned blobs whose `arrayBuffer()` was empty, which the backend
  /// faithfully wrote to disk as 0-byte PNGs whose paths were then typed into
  /// the shell. The webview branch is gone rather than kept as a fallback: the
  /// failure was silent and produced a plausible-looking path.
  private async pasteClipboard(
    readText: () => Promise<string> = IS_MAC
      ? () => api.readClipboardText()
      : () => navigator.clipboard.readText(),
  ): Promise<void> {
    await runPaste({
      readImage: () => api.pasteClipboardImage(),
      readText: async () => {
        const text = await readText();
        if (text && this.spawned) this.opts.onUserPaste?.(text);
        return text;
      },
      family: this.shellFamily,
      bracketed: () => this.term.modes.bracketedPasteMode,
      canWrite: () => this.spawned,
      onImage: () => {
        this.userInputAt = Date.now();
        this.opts.onUserAction?.();
      },
      wsl: isWslExecutable(this.opts.shellExecutable),
      // Through `pasteTail`, like sendToPane / fan-out pastes, so a long user
      // paste and a queued agent paste never interleave their chunks.
      write: (data) => this.queueWrite([data]),
      writeAll: (chunks) => this.queueWrite(chunks),
      reportImageError: (e) =>
        this.term.writeln(
          `\x1b[31m${t("terminal.pasteImageFailed").replace("{error}", describeError(e))}\x1b[0m`,
        ),
      reportPathRefused: (path) =>
        this.term.writeln(
          `\x1b[31m${t("terminal.pastePathUnsupported").replace("{path}", path)}\x1b[0m`,
        ),
    });
  }

  /// Write `chunks` in order as one unit behind everything already on
  /// `pasteTail`. A failure rejects for the caller but does not poison the
  /// queue (or set `pasteFailed`, which belongs to agent pastes).
  private queueWrite(chunks: readonly string[]): Promise<void> {
    const run = this.pasteTail.then(async () => {
      for (const chunk of chunks) await api.writePane(this.id, ENCODER.encode(chunk));
    });
    this.pasteTail = run.catch(() => {});
    return run;
  }

  /// One dim line above the resumed conversation, e.g.
  /// `── 세션 복원 (claude · 3시간 전) ──`. No prompt and no modal: the pane
  /// is a terminal, and if the resume is wrong Ctrl-C is cheaper than a
  /// dialog on every launch (spec §4).
  ///
  /// Every part goes through i18n (rule 7). The age suffix is appended
  /// straight after the number, so each translation carries whatever
  /// separator its own language wants.
  private writeResumeBanner(plan: ResumePlan): void {
    const { unit, count } = describeAge(plan.age_secs);
    const age =
      unit === "now"
        ? t("terminal.agentAgeNow")
        : unit === "minutes"
          ? `${count}${t("terminal.agentAgeMinutes")}`
          : `${count}${t("terminal.agentAgeHours")}`;
    const label = t("terminal.agentResumed");
    this.term.write(
      `\x1b[2m── ${label} (${plan.agent} · ${age}) ──\x1b[0m\r\n`,
    );
  }

  /// The other half of spec §4.3: a session was recorded here and is recent,
  /// but its transcript is gone — pruned by the agent itself or by a
  /// `~/.claude` cleanup — so the pane starts fresh and says why.
  private writeMissingBanner(): void {
    this.term.write(
      `\x1b[2m── ${t("terminal.agentResumeMissing")} ──\x1b[0m\r\n`,
    );
  }

  private resizePty(cols: number, rows: number): void {
    void api.resizePane({ id: this.id, rows, cols, pixelWidth: 0, pixelHeight: 0 });
  }

  private currentDims(): { cols: number; rows: number } {
    const cols = this.term.cols || 80;
    const rows = this.term.rows || 24;
    return { cols, rows };
  }

  /// Debounce scrollback saves to ~2s after output settles, instead of
  /// serializing the whole buffer on every chunk (which would thrash disk
  /// I/O during a fast-scrolling build log or `cat` of a large file).
  private scheduleScrollbackSave(): void {
    if (
      !shouldSaveScrollback({
        // Agent panes are not special-cased here: `save_scrollback` decides
        // per pane whether to write, skip (a resume still in flight) or drop
        // (a live agent) the blob (spec §5).
        persistEnabled: this.everSpawned && (this.opts.persistScrollback?.() ?? false),
        hadUserActivity: this.hadUserActivity,
      })
    ) {
      return;
    }
    // One timer for a burst of output, not one per chunk: it re-arms itself
    // until the output has been quiet for SCROLLBACK_QUIET_MS, but saves
    // regardless once SCROLLBACK_MAX_WAIT_MS has passed since the burst began.
    this.lastOutputSaveAt = Date.now();
    if (this.scrollbackSaveTimer !== undefined) return;
    this.scrollbackBurstStartedAt = this.lastOutputSaveAt;
    const check = (): void => {
      const wait = scrollbackSaveDelay({
        now: Date.now(),
        burstStartedAt: this.scrollbackBurstStartedAt,
        lastOutputAt: this.lastOutputSaveAt,
        quietMs: SCROLLBACK_QUIET_MS,
        maxWaitMs: SCROLLBACK_MAX_WAIT_MS,
      });
      if (wait > 0) {
        this.scrollbackSaveTimer = window.setTimeout(check, wait);
        return;
      }
      this.scrollbackSaveTimer = undefined;
      void this.saveScrollbackNow(true);
    };
    this.scrollbackSaveTimer = window.setTimeout(check, SCROLLBACK_QUIET_MS);
  }

  /// Serialize and save the buffer, after any save already in flight: the
  /// serialization happens when this save's turn comes, so the last save to
  /// run always carries the newest buffer.
  ///
  /// `askFirst` (the periodic save only; unload and quit cannot await an
  /// extra round trip) asks the backend whether it would write the blob, so a
  /// buffer it would discard is never serialised. A failed query saves as before.
  private saveScrollbackNow(askFirst = false): Promise<void> {
    this.scrollbackSaveTail = this.scrollbackSaveTail.then(async () => {
      try {
        if (askFirst) {
          const wanted = await api.scrollbackWanted(this.id).catch(() => true);
          if (!wanted || this.disposed) return;
        }
        await api.saveScrollback(
          this.id,
          // The text only: a full-screen program's frame and modes must not
          // greet the next shell.
          this.serializeAddon.serialize({
            scrollback: SCROLLBACK_SAVE_LINES,
            excludeAltBuffer: true,
            excludeModes: true,
          }),
        );
      } catch (e) {
        console.warn("save scrollback failed:", e);
      }
    });
    return this.scrollbackSaveTail;
  }

  /// Quit-time flush (`scrollbackRegistry`): the same gate as the unload save.
  flushScrollbackIfNeeded(): Promise<void> {
    if (
      this.disposed ||
      !shouldSaveScrollback({
        persistEnabled: this.everSpawned && (this.opts.persistScrollback?.() ?? false),
        hadUserActivity: this.hadUserActivity,
      })
    ) {
      return Promise.resolve();
    }
    return this.saveScrollbackNow();
  }

  /// Tear down this pane. `permanent` distinguishes the two callers:
  ///  - `true`  — the user explicitly closed this pane (WorkspaceManager's
  ///    `closeFocused`) or deleted its workspace (`deleteWorkspace`). The PTY
  ///    is killed AND its saved scrollback is deleted, since there is no
  ///    "next mount" to restore into.
  ///  - `false` (default) — app shutdown. WorkspaceManager never calls
  ///    `dispose()` on this path (see `main.ts`'s `beforeunload` → `flush()`,
  ///    which only persists config); this default exists so `dispose()` is
  ///    safe-by-default (no accidental scrollback deletion) if a future
  ///    caller is added without reading this comment.
  dispose(permanent = false): void {
    this.disposed = true;
    this.chatObserver?.disconnect();
    this.chatView?.dispose();
    this.chatView = null;
    this.cleanupLang();
    this.cleanupAppearance();
    this.cancelPendingPrompt();
    for (const done of [...this.promptWaiters]) done();
    this.hotkeyBar?.dispose();
    if (this.statusTimer !== undefined) window.clearInterval(this.statusTimer);
    if (this.scrollbackSaveTimer !== undefined) {
      window.clearTimeout(this.scrollbackSaveTimer);
    }
    window.removeEventListener("beforeunload", this.flushScrollbackOnUnload);
    this.unregisterScrollbackFlusher?.();
    this.unregisterScrollbackFlusher = null;
    if (this.pendingAnchorRaf) cancelAnimationFrame(this.pendingAnchorRaf);
    for (const u of this.unlisteners) u();
    this.unlisteners = [];
    this.ime?.dispose();
    this.termHost.removeEventListener("paste", this.onPasteEvent, { capture: true });
    this.pathLinks?.dispose();
    if (this.pendingResizeRaf) cancelAnimationFrame(this.pendingResizeRaf);
    this.pendingResizeRaf = 0;
    if (this.settleRaf) cancelAnimationFrame(this.settleRaf);
    this.settleRaf = 0;
    if (this.observerTimer !== undefined) window.clearTimeout(this.observerTimer);
    this.hostObserver?.disconnect();
    this.hostObserver = null;
    if (this.spawned || this.exited) {
      void api.killPane(this.id).catch(() => {});
    }
    if (permanent) {
      // Unconditional (not gated on the live toggle): a file may exist from
      // when persistence was previously on, and the backend delete is a
      // no-op if there's nothing to remove, so this can't leave an orphaned
      // scrollback file behind after the user permanently closes the pane.
      void api.deleteScrollback(this.id).catch(() => {});
      // Same reasoning, for the agent session: the pane is gone for good,
      // so nothing should ever resume into it again.
      void api.clearAgentSession(this.id).catch(() => {});
    }
    this.term.dispose();
    this.element.remove();
  }
}
