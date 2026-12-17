// Shared interface for anything that renders inside a canvas panel. The
// WorkspaceManager / WorkspaceCanvas operate on this interface so they don't
// have to distinguish between terminal and browser panes — each implementation
// owns its own DOM element and lifecycle.

import type { Uuid } from "../types";

export interface Pane {
  readonly id: Uuid;
  readonly element: HTMLElement;
  focus(): void;
  /// Recompute size from the container. For terminals this fits xterm; for
  /// browser panes it's a no-op. Safe to call repeatedly.
  /// `pinGrid` (canvas zoom): skip the fit, so the PTY is not resized, but
  /// still resync the viewport scroll and settle a deferred restore (rule 14).
  scheduleFit(opts?: { pinGrid?: boolean }): void;
  /// A drag is resizing this pane every frame: hold the host-box observer so
  /// no real fit (PTY resize) runs until the drag ends and refits once.
  holdBoxObserver?(on: boolean): void;
  /// Bring the underlying resource online (spawn PTY / navigate iframe). Must
  /// be idempotent: calling twice should not double-spawn.
  spawn(): Promise<void>;
  /// Release every resource. DOM element is removed. `permanent` (default
  /// false) distinguishes an explicit user close (kill pane / delete
  /// workspace) from app shutdown; implementations that persist per-pane
  /// state keyed by pane id (e.g. TerminalPane's scrollback file) use it to
  /// delete that state only on a true permanent close.
  dispose(permanent?: boolean): void;
  /// The unsaved-changes veto (spec §3.5). Resolves false to cancel the
  /// close. Absent means "always closable"; only EditorPane implements it.
  /// Every caller that disposes a pane for good MUST await it first —
  /// `dispose()` itself cannot say no.
  canClose?(): Promise<boolean>;
  /// Canvas zoom. Result: `{width,height}` = the pane element's box (CSS px)
  /// to use; `null` = applied, size the panel as world * zoom (editor);
  /// `"unmeasured"` = NOTHING was applied (terminal cell metrics not
  /// measurable yet), keep the previous size and retry after layout.
  /// Terminal: font = base * zoom with no refit, so cols/rows never change;
  /// the font change re-measures synchronously (xterm CharSizeService), so
  /// the returned box already matches the new font.
  setCanvasZoom?(zoom: number): { width: number; height: number } | null | "unmeasured";
  /// Native / embedded browser: false hides the OS child window, true shows it
  /// and forces one bounds sync. `zoom` is the page zoom to show it at (the
  /// canvas zoom; 1 in fullscreen and split mode).
  setCanvasLive?(live: boolean, zoom?: number): void;
}
