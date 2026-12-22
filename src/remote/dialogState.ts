// Remote server: is the agent blocked on a dialog, as far as a phone should be
// told. Two pure pieces: the screen test (stricter than fan-out's
// `detectBlockingScreen`, which must err on the side of not pasting) and the
// debounce that keeps one odd frame from flipping a pane's status.

import { STRONG } from "../fanout/blockingScreen";
import { POINTER_RULE } from "../terminal/logicalLines";
import { findMenu } from "../terminal/menuDetect";

/// Rows from the bottom a dialog's last option must be in (a wrapped menu may
/// start far above). A menu answered a while ago is still in the scrollback.
export const DIALOG_ROWS = 20;
/// Rows from the bottom a known trust / first-run phrase must be in.
export const PHRASE_ROWS = 6;

/// The dialog's own key hints, wherever they sit in a footer a narrow panel has
/// wrapped ("tab to amend · … · esc to" / "cancel").
export const HINT_ANY =
  /\besc(?:ape)? to (?:cancel|go back|exit|reject|close|dismiss)\b|\benter to (?:select|confirm|continue)\b|\bpress (?:enter|esc)\b|[↑↓]\s*\/\s*[↑↓]|arrow keys|to navigate\b|\btab to amend\b|←\s*\/\s*→ to switch/i;
/// A hint row on its own.
const HINT_ROW = /^(press\s+)?(esc|escape|enter|tab)\b[^.]*\bto\b|[↑↓]/i;
const FOOTER = /context left|for shortcuts|shift\+tab/i;
/// The bare button under a multi-select question's options.
const BUTTON = /^(?:[❯›>→▶]\s*)?(?:Submit|Next)$/;
export const INTERRUPT = /\b(?:esc|escape|ctrl\+c) to interrupt\b/i;
/// The agent's own input line: a pointer not followed by a numbered option.
export const INPUT_ROW = /^[\s│┃║|]*[❯›>](?!\s*\d+[.)]\s)(?:\s|[│┃║|]|$)/;

export function unframe(row: string): string {
  return row.replace(/^[\s│┃║|]+/, "").replace(/[\s│┃║|]+$/, "");
}

export function isRule(text: string): boolean {
  return text !== "" && /^[\s─━═╭╮╰╯┌┐└┘├┤┬┴┼\-_=+]*$/.test(text);
}

/// What stands under a menu's last option, read paragraph by paragraph (a
/// wrapped footer is one). `over`: an input line or a working indicator, so the
/// question is gone. `hint`: the dialog's own hint follows the options, after
/// which nothing else matters. `other`: something else came first.
function under(after: readonly string[]): { over: boolean; hint: boolean; other: boolean } {
  const out = { over: false, hint: false, other: false };
  let paragraph: string[] = [];
  const close = (): void => {
    if (paragraph.length === 0) return;
    const texts = paragraph.map(unframe);
    const joined = texts.join(" ");
    if (INTERRUPT.test(joined)) out.over = true;
    else if (!out.hint && !out.other) {
      if (HINT_ANY.test(joined) || texts.some((t) => HINT_ROW.test(t))) out.hint = true;
      // A description under the last option sits deeper than the options do.
      else if (!texts.every((t, i) => FOOTER.test(t) || BUTTON.test(t) || /^[│┃║|]? {4,}\S/.test(paragraph[i].trimEnd()))) {
        out.other = true;
      }
    }
    paragraph = [];
  };
  for (const row of after) {
    if ((INPUT_ROW.test(row) && !BUTTON.test(unframe(row))) || POINTER_RULE.test(row)) out.over = true;
    const text = unframe(row);
    if (text === "" || isRule(text)) close();
    else paragraph.push(row);
  }
  close();
  return out;
}

/// The menu is a PENDING question, not history. Never with an input line or a
/// working indicator under it; else the dialog's own hint settles it, and
/// without one only footer chrome and descriptions may follow (the user's own
/// numbered prompt echoed back is followed by output). `waiting`: the agent
/// itself says it asks something, so no hint is needed. A plain `>` pointer is
/// what Claude Code draws on the user's own message, so it needs one of both.
function isPending(after: readonly string[], pointer: string, waiting: boolean): boolean {
  const { over, hint, other } = under(after);
  if (over) return false;
  if (waiting || hint) return true;
  return !other && pointer !== ">";
}

/// `rows` without the echo of the last prompt: a pointer row whose whole body
/// starts with its first line. A menu with a hint under it is left whole (an
/// option may well repeat the prompt's words).
function dropOwnEcho(rows: readonly string[], pasted: string | undefined): string[] {
  const needle = (pasted?.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim().slice(0, 40).trim();
  const menu = findMenu(rows);
  if (needle.length < 4 || (menu.options.length >= 2 && under(rows.slice(menu.end + 1)).hint)) return [...rows];
  return rows.filter((row) => {
    const body = /^[\s│┃║|]*[❯›>]\s*(.*?)[\s│┃║|]*$/.exec(row)?.[1];
    // A narrow panel wraps the echo before the needle ends.
    return body === undefined || !(body.startsWith(needle) || (body.length >= 20 && needle.startsWith(body)));
  });
}

/// The screen (`rows`: one string per terminal row, trailing blanks dropped)
/// shows a real dialog: a numbered menu with a pointer on one option and at
/// least one more numbered option (the very shape the phone's answer buttons
/// are built from, `menuOptions`) that is still pending (`isPending`) and ends
/// near the bottom, or one of the known blocking dialogs in the last few rows.
/// `echoOf`: the last prompt sent to the pane; rows echoing it are not
/// evidence of anything.
export function screenShowsDialog(rows: readonly string[], echoOf?: string): boolean {
  const lines = dropOwnEcho(rows, echoOf);
  const menu = findMenu(lines);
  if (
    menu.options.length >= 2 &&
    lines.length - 1 - menu.end <= DIALOG_ROWS &&
    isPending(lines.slice(menu.end + 1), menu.pointer, false)
  ) {
    return true;
  }
  return lines
    .slice(-PHRASE_ROWS)
    .some((row) => STRONG.some((p) => row.toLowerCase().includes(p)));
}

/// Whether the menu found in `rows` (any length) is a question still open, not
/// the user's own numbered message echoed back or one answered long ago. For
/// the chat view, whose buttons type into a terminal nobody sees. `waiting`:
/// the agent's own status says so.
export function menuIsPending(rows: readonly string[], echoOf?: string, waiting = false): boolean {
  const lines = dropOwnEcho(rows, echoOf);
  const menu = findMenu(lines);
  return menu.options.length >= 2 && isPending(lines.slice(menu.end + 1), menu.pointer, waiting);
}

/// A raw yes/no per pane is turned into a stable one: a change is believed
/// only when seen on two evaluations at least `gapMs` apart with nothing to
/// the contrary between them. Flapping input therefore never moves the state.
export class DialogDebounce {
  private panes = new Map<string, { stable: boolean; since: number | null }>();

  constructor(private readonly gapMs = 1500) {}

  /// One evaluation: the screen shows (`seen`) a dialog or not, at `now`.
  observe(id: string, seen: boolean, now: number): void {
    const e = this.panes.get(id) ?? { stable: false, since: null };
    this.panes.set(id, e);
    if (seen === e.stable) {
      e.since = null;
    } else if (e.since === null) {
      e.since = now;
    } else if (now - e.since >= this.gapMs) {
      e.stable = seen;
      e.since = null;
    }
  }

  /// The believed state; false for a pane never observed. No side effects.
  stable(id: string): boolean {
    return this.panes.get(id)?.stable ?? false;
  }

  /// Forget every pane not in `ids`.
  retainOnly(ids: Iterable<string>): void {
    const keep = new Set(ids);
    for (const id of [...this.panes.keys()]) if (!keep.has(id)) this.panes.delete(id);
  }

  /// Not evaluated now (the agent's status makes the screen irrelevant) or the
  /// pane is gone: start over.
  forget(id: string): void {
    this.panes.delete(id);
  }
}
