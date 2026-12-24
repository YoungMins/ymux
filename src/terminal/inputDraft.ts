// What was written to a pane's terminal, for the two places that type a
// command of their own into it: "Show as chat" (the shell must sit at an empty
// prompt) and the chat view's model control (the agent's input box must be
// empty). Every write of the page passes `api.writePane`, which tells this.
// Runtime only.

import { mirrorableInput } from "../workspace/broadcast";

interface State {
  /// Writes of the user's or ymux's own (not the terminal's replies).
  writes: number;
  /// Something was written since the last submit.
  draft: boolean;
  /// Inside a bracketed paste: its newlines submit nothing.
  pasting: boolean;
  /// The last character written.
  last: string;
  /// `writes` when the local shell last reported its prompt; -1 = a report
  /// from another host; null = none since the shell started.
  promptAt: number | null;
  /// The host of the shell's first report: the local one.
  host: string | null;
  /// Submitted lines whose prompt has not been reported yet.
  owed: number;
  /// `writes` at the last report from any host.
  reportAt: number;
  /// Escape since the last submit: an agent may have put its prompt back.
  stopped: boolean;
  /// Our one Ctrl+C for this Escape has been sent.
  clearTried: boolean;
  /// Prompt reports since the shell started.
  reports: number;
  /// A line was submitted since the last report.
  submitted: boolean;
}

const panes = new Map<string, State>();

const fresh = (): State => ({
  writes: 0,
  draft: false,
  pasting: false,
  last: "",
  promptAt: null,
  host: null,
  owed: 0,
  reportAt: -1,
  stopped: false,
  clearTried: false,
  reports: 0,
  submitted: false,
});

/// Keys that type no text and so start no draft: Escape, Shift+Tab, Left,
/// Right, Home, End, PageUp, PageDown. Up and Down recall history and do.
// eslint-disable-next-line no-control-regex
const NO_TEXT = /^\x1b(?:|\[(?:1;\d)?[CDHF]|O[CDHF]|\[[1456](?:;\d)?~|\[Z)$/;

function state(pane: string): State {
  let s = panes.get(pane);
  if (!s) panes.set(pane, (s = fresh()));
  return s;
}

/// A new shell is starting in `pane`.
export function resetInput(pane: string): void {
  panes.set(pane, fresh());
}

/// `data` is being written to `pane`. When in doubt the draft stays: only a
/// submit (Enter outside a paste, not a continuation) and Ctrl+C empty it.
export function noteWrite(pane: string, data: string): void {
  if (!mirrorableInput(data)) return;
  const s = state(pane);
  // An Enter on a line nothing was written to, after a report: the shell is at
  // its prompt again, whatever went unreported before (a program's own Enters).
  if (data === "\r" && !s.draft && !s.pasting && s.reportAt === s.writes) s.owed = 0;
  s.writes++;
  // Alt+Enter is one write; an Enter after the Esc key is a plain Enter.
  if (s.last === "\x1b") s.last = "";
  if (NO_TEXT.test(data)) {
    if (data === "\x1b") {
      s.stopped = true;
      s.clearTried = false;
    }
    s.last = data.slice(-1);
    return;
  }
  if (data === "\x03") {
    s.draft = s.pasting = s.stopped = false;
    s.owed = Math.max(1, s.owed);
    s.last = data;
    return;
  }
  for (const part of data.replace(/\r\n/g, "\r").split(/(\x1b\[20[01]~|\r)/)) {
    if (part === "") continue;
    if (part === "\x1b[200~") s.pasting = s.draft = true;
    else if (part === "\x1b[201~") s.pasting = false;
    // After `\` or Esc it is a new line in the agent's box, not a submit.
    else if (part === "\r") {
      s.draft = s.pasting || s.last === "\\" || s.last === "\x1b";
      if (!s.draft) {
        s.submitted = true;
        s.owed++;
        s.stopped = s.clearTried = false;
      }
    } else {
      s.draft = true;
      const lines = s.pasting ? 0 : part.split("\n").length - 1;
      if (lines > 0) s.submitted = true;
      s.owed += lines;
    }
    s.last = part[part.length - 1];
  }
}

export function hasDraft(pane: string): boolean {
  return panes.get(pane)?.draft ?? false;
}

export function afterStop(pane: string): boolean {
  return panes.get(pane)?.stopped ?? false;
}

/// A send was stopped before its Enter: as after an Escape, the box may hold
/// text that a later paste must not be glued to.
export function noteStopped(pane: string): void {
  const s = state(pane);
  s.stopped = true;
  s.clearTried = false;
}

/// Our Ctrl+C to clear a restored prompt was just written: the box is still to
/// be looked at until the next submit, and gets no second one (on an empty box
/// it would exit the agent).
export function noteClearSent(pane: string): void {
  const s = state(pane);
  s.stopped = s.clearTried = true;
}

export function clearWasSent(pane: string): boolean {
  return panes.get(pane)?.clearTried ?? false;
}

/// Whether the box text `box` is the prompt `sent`, as an agent wraps it (rows
/// gain and lose spaces) or shows only its start.
export function isRestoredPrompt(box: string, sent: string | null): boolean {
  const squash = (s: string): string => s.replace(/\s+/g, "");
  const b = squash(box);
  const p = squash(sent ?? "");
  return b !== "" && (b === p || (b.length >= 40 && p.startsWith(b)));
}

/// Put back an empty draft after a write that typed no text (a menu answer).
export function forgetDraft(pane: string): void {
  state(pane).draft = false;
}

/// The shell's OSC 7 report (`file://host/path`), one per prompt. A host other
/// than the first one seen is a remote shell (ssh). The prompt counts only when
/// every submitted line has had its report.
export function noteShellPrompt(pane: string, report: string): void {
  const host = /^file:\/\/([^/]*)\//.exec(report)?.[1];
  if (host === undefined) return;
  const s = state(pane);
  s.host ??= host;
  s.reportAt = s.writes;
  s.reports++;
  s.submitted = false;
  if (s.owed > 0) s.owed--;
  s.promptAt = host === s.host && s.owed === 0 ? s.writes : -1;
}

/// The shell (local or not) reported a prompt and no line was submitted since:
/// an agent typed at that prompt is not running. Typing without Enter does not
/// count, and nor does `shellPrompt`'s count of owed reports, which drifts
/// while an agent runs. Alone it is not proof: a command written before the
/// first prompt is reported after it (see `TerminalPane.atShellPrompt`).
export function noSubmitSinceReport(pane: string): boolean {
  const s = panes.get(pane);
  return !!s && s.reports > 0 && !s.submitted;
}

/// How many prompts the pane's shell has reported.
export function promptReports(pane: string): number {
  return panes.get(pane)?.reports ?? 0;
}

/// `free`: the local shell reported a prompt and nothing was written since,
/// typed-ahead text included. `unknown`: it never reported one.
/// Known limits: fish reports only when the folder changes, so it stays `taken`
/// after a command until a `cd`; an ssh host that reports the local host's name
/// (or a remote cmd / PowerShell, which reports none) is taken for local.
export function shellPrompt(pane: string): "free" | "taken" | "unknown" {
  const s = panes.get(pane);
  if (!s || s.promptAt === null) return "unknown";
  return s.promptAt === s.writes && !s.draft ? "free" : "taken";
}
