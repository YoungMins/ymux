// A safety net for a backend `waiting` that outlives its question (Claude
// keeps the agent's input box, or its working indicator, on screen): the chat
// and the phone stop saying it waits. The backend's status is not touched.
// Pure: the clock is passed in.

import { POINTER_RULE } from "../terminal/logicalLines";
import { SPINNER } from "../workspace/interrupted";
import { dialogRows } from "./chatDialog";
import { INPUT_ROW, INTERRUPT, isRule, screenShowsDialog, unframe } from "./dialogState";

/// The screen must have moved on this long before it is believed.
export const STALE_WAITING_MS = 2000;
/// Rows from the bottom the box is in (status rows and the agent list stand
/// below it), and rows above it the spinner is in (a task list may follow it).
const LIVE_ROWS = 20;
const SPINNER_ROWS = 8;

/// What the screen says the agent is doing instead of asking: `working` (its
/// spinner above the input box, or the interrupt hint below it; a narrow panel
/// cuts the hint short), `ready` (the box alone), or null (a dialog, or no
/// box: still waiting). The box has a rule on both sides, so a user's own
/// message echoed above is none.
export function movedOn(rows: readonly string[], echoOf?: string): "working" | "ready" | null {
  if (screenShowsDialog(rows, echoOf) || dialogRows(rows, false).length > 0) return null;
  const live = rows.slice(-LIVE_ROWS);
  const ruled = (row: string | undefined): boolean => isRule(unframe(row ?? ""));
  for (let i = live.length - 1; i > 0; i--) {
    // Or the pointer stands on the upper rule itself, the text below it.
    if (!POINTER_RULE.test(live[i - 1]) && (!INPUT_ROW.test(live[i]) || !ruled(live[i - 1]))) continue;
    const end = live.findIndex((r, j) => j > i && ruled(r));
    if (end < 0) continue;
    const spinning = live.slice(Math.max(0, i - 1 - SPINNER_ROWS), i - 1).some((r) => SPINNER.test(r));
    return spinning || live.slice(end + 1).some((r) => INTERRUPT.test(r)) ? "working" : "ready";
  }
  return null;
}

export class StaleWaiting {
  private since = new Map<string, number>();

  /// The status to show for a pane whose backend says `waiting`, `screen`
  /// being `movedOn` now: null = still waiting. A dialog brings it back at once.
  observe(id: string, screen: "working" | "ready" | null, now: number): "working" | "ready" | null {
    if (screen === null) {
      this.since.delete(id);
      return null;
    }
    const since = this.since.get(id) ?? now;
    this.since.set(id, since);
    return now - since >= STALE_WAITING_MS ? screen : null;
  }

  forget(id: string): void {
    this.since.delete(id);
  }
}
