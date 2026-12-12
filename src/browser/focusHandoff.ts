// Keyboard-focus bookkeeping for embedded browser child webviews.
//
// A child webview (`eb-*`) that holds OS keyboard focus and is then hidden
// (popup open, workspace switch, canvas card) or destroyed strands focus: the
// main webview gets no keys until the user clicks. So before such a child goes
// away, focus is handed back to the main webview and the last terminal.
//
// This only ever runs on that one transition. It is never driven by a window
// focus/blur handler (that made a focus-steal loop before).

import { api } from "../ipc/bridge";

/// Who holds keyboard focus: the main webview, a child (its pane id), or
/// nobody known yet.
export type FocusHolder = "main" | { child: string } | null;

/// True when `paneId`'s child webview is the one holding focus, i.e. it must
/// hand focus back before it is hidden or destroyed.
export function needsHandBack(holder: FocusHolder, paneId: string): boolean {
  return holder !== null && holder !== "main" && holder.child === paneId;
}

let holder: FocusHolder = null;
let refocus: (() => void) | null = null;

export function noteChildFocused(paneId: string): void {
  holder = { child: paneId };
}

export function noteMainFocused(): void {
  holder = "main";
}

/// Registered by the workspace manager: focuses the last focused terminal.
export function setRefocus(fn: (() => void) | null): void {
  refocus = fn;
}

/// Runs `action` (hide or destroy the child). When `paneId`'s child holds
/// keyboard focus, focus goes back to the main webview first and `action`
/// follows; otherwise `action` runs at once, in call order.
export function afterHandBack(paneId: string, action: () => void): void {
  if (!needsHandBack(holder, paneId)) {
    action();
    return;
  }
  void handBack().then(action);
}

/// After the handoff IPC, focus may go back to a terminal only if the page did
/// not put it somewhere on purpose meanwhile (a palette or dialog input):
/// the active element is unchanged, or nothing real (null / body) holds it.
export function shouldRefocus(
  before: Element | null,
  after: Element | null,
  body: Element | null,
): boolean {
  return after === before || after === null || after === body;
}

/// `afterHandBack` for a hide: the handoff is async, so `stillWantsHidden` is
/// asked again once it is done, and a show that arrived meanwhile wins.
export function hideAfterHandBack(
  paneId: string,
  stillWantsHidden: () => boolean,
  hide: () => void,
): void {
  afterHandBack(paneId, () => {
    if (stillWantsHidden()) hide();
  });
}

async function handBack(): Promise<void> {
  holder = "main";
  const before = document.activeElement;
  try {
    await api.focusMainWebview();
  } catch {
    // Best effort: the child is going away regardless.
  }
  if (shouldRefocus(before, document.activeElement, document.body)) refocus?.();
}

/// Tracks clicks and keys in the main document as "main holds focus".
export function watchMainFocus(doc: Document = document): void {
  const mark = (): void => noteMainFocused();
  doc.addEventListener("pointerdown", mark, true);
  doc.addEventListener("focusin", mark, true);
  doc.addEventListener("keydown", mark, true);
}
