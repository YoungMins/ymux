// Pure detector for an agent CLI screen that needs a human answer: a folder
// trust / first-run dialog or any numbered select menu. Fan-out must never
// paste or press Enter into one (owner decision: ymux never pre-accepts an
// agent's trust dialog), so the ready gate stands down while this matches.

import { POINTER_RULE } from "../terminal/logicalLines";

/// `completion`: a command's completion list under the input row. Nothing may
/// be pasted over it, but it is no question to the user.
export type BlockKind = "trust" | "select" | "completion";

/// `kind` as far as "the agent is waiting" goes.
export function dialogOnly<T extends string>(kind: T | null): T | null {
  return kind === "completion" ? null : kind;
}

/// How many rows are looked at, counted up from the last row with text.
export const SCAN_ROWS = 30;

/// Phrases only a trust / first-run dialog prints (lowercase). One is enough.
/// Words like "trust" or "approve" alone are deliberately absent: they occur
/// in ordinary prose and code output. A real approval menu is caught by the
/// select shape below.
export const STRONG = [
  "do you trust the files in this folder",
  "do you trust the contents of this directory",
  "do you trust the contents of this project",
  "do you trust this folder",
  "do you trust this directory",
  "trust this folder",
  "trust this directory",
  "allow codex to work in this folder",
  "quick safety check",
  "is this a project you created or one you trust",
  "yes, proceed",
];

/// A selection cursor on a numbered option: `❯ 1. Yes`, `› 2) No`, also
/// inside a box border (`│ ❯ 1. Yes │`).
const SELECT = /^[\s│┃|]*[❯›]\s*\d+[.)]\s+\S/;

/// The key hint under a dialog whose options carry no numbers, among them
/// Claude Code's "Bypass Permissions" warning, where Enter means "No, exit":
/// `enter to confirm · esc to cancel`, `enter continue · esc back`.
const FOOTER = /\benter (?:to )?(?:confirm|select|continue)\b/;
/// Prose ("then press Enter to continue.") is told apart by the shape: a hint
/// starts with a key or lists several.
const HINT = /^(?:press )?(?:enter|esc|↑|↓|tab)|·|\besc\b/;
/// It is the lowest thing on the screen, but for a border or a status row.
const FOOTER_ROWS = 5;

/// The agent's own input line (`❯ `, `› Ask anything`). A dialog replaces it,
/// so whatever stands above one is history, among it the user's own numbered
/// message echoed as `❯ 1. do x`.
const INPUT = /^\s*[❯›](?!\s*\d+[.)]\s)/;

/// agy lists completions under its input row while a command is in it, with a
/// footer that reads like a dialog's (`enter Select · tab Complete`, on two
/// rows in a narrow panel). Both the `tab complete` hint and a command in an
/// input row are needed: a dialog replaces the input row.
const RULE = /^[\s│┃|╰╯└┘]*[─━═]{3,}/;
const COMPLETES = /\btab (?:to )?complete\b/;
const COMMAND_INPUT = /^[\s│┃|]*[>❯›]\s*[/$]\S/;

const HIGHLIGHT = /^[\s│┃|]*[>❯›]\s+/;

/// How much of the pasted text's first line identifies its echo.
const ECHO_CHARS = 40;
const ECHO_MIN = 4;

/// `lines` without the rows that echo the start of `pasted` (the agent shows
/// our own prompt back, e.g. Codex's `› 1. do x`, which looks like a menu).
export function dropEchoRows(lines: readonly string[], pasted: string): string[] {
  const first = pasted.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  const needle = first.trim().slice(0, ECHO_CHARS).trim();
  if (needle.length < ECHO_MIN) return [...lines];
  return lines.filter((row) => !row.includes(needle));
}

/// The lowest `SCAN_ROWS` rows of the visible screen, not counting the blank
/// rows below them: Codex and agy draw their trust dialog at the TOP of the
/// screen, which in a tall panel is far above the bottom rows.
function scanned(lines: readonly string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  return lines.slice(Math.max(0, end - SCAN_ROWS), end);
}

/// The input row holds `pasted` (or the start of it, where the row is cut),
/// and Enter would take it: no other entry of the list under it is highlighted.
function inputShows(rows: readonly string[], pasted: string): boolean {
  // The box's own rule under it tells the input row from a highlighted list row.
  const commands = rows.filter((r, i) => COMMAND_INPUT.test(r) && RULE.test(rows[i + 1] ?? ""));
  const row = commands.pop() ?? [...rows].reverse().find((r) => COMMAND_INPUT.test(r));
  if (row === undefined) return false;
  const needle = (pasted.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").trim();
  // A highlighted entry names the command itself or, past it, its argument.
  const names = [needle, needle.split(/\s+/).pop()];
  const other = rows
    .slice(rows.lastIndexOf(row) + 1)
    .filter((r) => HIGHLIGHT.test(r))
    .some((r) => !r.replace(HIGHLIGHT, "").trim().split(/\s{2,}/).some((column) => names.includes(column)));
  if (other) return false;
  const body = row.replace(/^[\s│┃|]*[>❯›]\s*/, "").replace(/[\s│┃|]+$/, "");
  return body === needle || (body.length >= 20 && needle.startsWith(body));
}

/// `submitting`: `echoOf` was just pasted and Enter is about to follow, so a
/// completion list over that very text is no obstacle.
/// `lines`: the whole visible screen. `echoOf`: text this program pasted into the pane; rows echoing it are not
/// evidence of a dialog.
export function detectBlockingScreen(
  lines: readonly string[],
  echoOf?: string,
  submitting = false,
): BlockKind | null {
  const mine = (rows: readonly string[]): readonly string[] => (echoOf ? dropEchoRows(rows, echoOf) : rows);
  const rows = scanned(mine(lines));
  for (const row of rows) {
    const low = row.toLowerCase();
    if (STRONG.some((p) => low.includes(p))) return "trust";
  }
  // Found before our own text is dropped: right after a paste it is the very
  // text in the input line.
  const screen = scanned(lines);
  let live = screen.length;
  const isInput = (r: string): boolean =>
    INPUT.test(r) || POINTER_RULE.test(r) || (/^\s*[❯›]/.test(r) && mine([r]).length === 0);
  while (live > 0 && !isInput(screen[live - 1])) live--;
  if (mine(screen.slice(live)).some((r) => SELECT.test(r))) return "select";
  const last = rows.filter((r) => r.trim() !== "").slice(-FOOTER_ROWS)
    .map((r) => r.toLowerCase().replace(/^[\s│┃|]+|[\s│┃|]+$/g, ""));
  const commandTyped = screen.some((r) => COMMAND_INPUT.test(r));
  let completion = false;
  for (const [i, r] of last.entries()) {
    if (!FOOTER.test(r) || !HINT.test(r) || last.slice(i + 1).some((x) => INPUT.test(x))) continue;
    if (!commandTyped || !COMPLETES.test(`${r} ${last[i + 1] ?? ""}`)) return "select";
    completion = true;
  }
  if (!completion || (submitting && echoOf !== undefined && inputShows(screen, echoOf))) return null;
  return "completion";
}
