import type { Terminal } from "@xterm/xterm";

/// Scrollbar/buffer re-sync after a layout rebuild.
///
/// xterm.js drives its viewport from a *real* scrollable `<div>`
/// (`.xterm-viewport`): a wheel notch adds pixels to that element's
/// `scrollTop`, and the resulting native `scroll` event is translated back into
/// a buffer row (`Math.round(scrollTop / rowHeight)`). The DOM scrollbar is
/// therefore the authority for where the wheel lands.
///
/// The browser silently resets `scrollTop` to 0 whenever an element's layout
/// box is destroyed — which ymux does routinely:
///   * the canvas re-parents a panel's element and hides it behind another's
///     fullscreen or a card,
///   * `WorkspaceManager` hides inactive workspaces with `display: none`.
///
/// xterm keeps its own `ydisp` across all of that and never notices the drift:
/// `Viewport.syncScrollArea()` only runs off a buffer scroll or a resize, and
/// an idle pane has neither. So the next single wheel notch is applied to a
/// `scrollTop` of 0, maps back to buffer row ~0, and the view teleports to the
/// very top of the scrollback.
///
/// Fix: nudge the buffer one line and straight back. Each nudge fires the
/// scroll event that makes xterm re-run its own scrollbar sync (using its own
/// exact row height), and the pair is a no-op for the visible view and for
/// xterm's `isUserScrolling` state.
///
/// Returns the `Terminal.scrollLines()` arguments to apply, in order — empty
/// when the scrollbar is already in step with the buffer.
///
/// @param viewportY  `buffer.active.viewportY` — first buffer row on screen.
/// @param baseY      `buffer.active.baseY` — first row when scrolled to bottom.
/// @param scrollTop  `.xterm-viewport`'s DOM scroll offset, or `null` when it
///                   could not be read (then staleness is assumed).
export function resyncNudge(
  viewportY: number,
  baseY: number,
  scrollTop: number | null,
): readonly number[] {
  // Nothing has scrolled out of view yet, so a scrollTop of 0 is the truth.
  if (baseY === 0) return [];
  // A destroyed layout box always resets to exactly 0. Any other value means
  // the scrollbar survived and still matches the buffer.
  if (scrollTop !== null && scrollTop !== 0) return [];
  // The buffer genuinely sits at the top of the scrollback — 0 is correct.
  if (viewportY === 0) return [];
  // Up one line, then back down. `scrollLines` ignores a no-op move, so the
  // order matters: from any `viewportY > 0` both steps really move.
  return [-1, 1];
}

/// Is the DOM scroll range one row (or more) shorter than the buffer needs?
/// `scrollHeight - clientHeight` should span `baseY` rows; when xterm syncs
/// its scroll area while the renderer's height is stale (a fit that ran with
/// the renderer paused), the range ends above the last row and scrolling to
/// the bottom stops short of the prompt.
export function scrollRangeShort(
  scrollH: number,
  clientH: number,
  rowH: number,
  baseY: number,
  rows = 0,
): boolean {
  if (!(rowH > 0) || baseY <= 0) return false;
  // The viewport box keeps a sub-row remainder below the last full row; the
  // scroll range is that much shorter than baseY rows and is not a deficit.
  const rem = rows > 0 ? Math.max(0, clientH - rows * rowH) : 0;
  // Any deficit of a pixel or more counts: rounding to whole rows hid a
  // shortfall of under half a row, which still cuts the last line off.
  return scrollH - clientH < baseY * rowH - rem - 1;
}

/// What `settleScrollRange` does this frame. A viewport with no height is
/// still hidden or not laid out: retry on a later frame, a bounded number of
/// times, rather than leave the scroll area sized against nothing.
export const SETTLE_MAX_RETRIES = 10;
export function settleAction(
  clientH: number | null,
  short: boolean,
  rowsChanged: boolean,
  attempt: number,
): "retry" | "sync" | "none" {
  if (clientH === 0) return attempt < SETTLE_MAX_RETRIES ? "retry" : "none";
  return rowsChanged || short ? "sync" : "none";
}

/// What a scheduled fit does. The pinned fit (canvas zoom != 1) must not
/// resize the PTY, but still has to repair the scroll area.
export function fitPlan(pin: boolean): { fit: boolean; settle: boolean } {
  return { fit: !pin, settle: true };
}

/// Should a ResizeObserver tick on the terminal host schedule a fit? Only when
/// the box really changed from the one last seen, and never for a box with no
/// size (hidden: the show paths refit). Comparing against the last observed
/// size is also what stops fit -> box change -> fit from looping.
export function hostBoxChanged(
  last: { w: number; h: number } | null,
  w: number,
  h: number,
): boolean {
  if (!(w > 0) || !(h > 0)) return false;
  return !last || last.w !== w || last.h !== h;
}

/// Is this `scroll` event one the browser made by clamping, not the user?
///
/// When the scroll area shrinks (`CSI 3 J` clears the scrollback, the font gets
/// smaller) or the viewport box grows, the browser clamps `scrollTop` to the
/// new maximum and queues a scroll event. xterm 5.5 flags only the events of
/// its own `scrollTop` writes (`_ignoreNextScrollEvent`), and after a shrink the
/// clamp already left `scrollTop` at the value it wanted, so it writes nothing
/// and flags nothing. If output arrives before the event is delivered, xterm
/// maps the old offset to a row above the new bottom, scrolls the buffer up and
/// sets `isUserScrolling`: the view stays there while the output runs on.
///
/// A clamp always lands on the maximum. A wheel notch or scrollbar drag upward
/// lands below it, and a user already scrolled up has `viewportY < baseY`, so
/// neither is ever taken for one.
export function isClampScroll(
  viewportY: number,
  baseY: number,
  scrollTop: number,
  scrollH: number,
  clientH: number,
): boolean {
  // 1 px: scrollHeight and clientHeight are rounded, scrollTop is not.
  return viewportY === baseY && scrollH - clientH - scrollTop <= 1;
}

/// Make xterm ignore clamp scrolls (`isClampScroll`). Listens on `host`, an
/// ancestor of `.xterm-viewport`, in the capture phase so it runs before
/// xterm's own listener. Sets xterm 5.5's private
/// `_core.viewport._ignoreNextScrollEvent`, which that listener consumes for
/// this same event; if the field is gone, nothing is changed.
export function guardClampScroll(term: Terminal, host: HTMLElement): void {
  host.addEventListener(
    "scroll",
    (ev) => {
      const el = ev.target as HTMLElement;
      if (!el.classList?.contains("xterm-viewport")) return;
      // Hidden: xterm returns before consuming the flag, which would then
      // swallow a later scroll by the user.
      if (!el.offsetParent) return;
      const viewport = (term as any)._core?.viewport;
      if (typeof viewport?._ignoreNextScrollEvent !== "boolean") return;
      const buf = term.buffer.active;
      if (isClampScroll(buf.viewportY, buf.baseY, el.scrollTop, el.scrollHeight, el.clientHeight)) {
        viewport._ignoreNextScrollEvent = true;
      }
    },
    { capture: true },
  );
}
