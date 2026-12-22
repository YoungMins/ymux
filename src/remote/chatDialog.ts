// What the chat view adds to the phone's peek of a dialog: the description
// under each option, and the dialog's own rows when it cannot be answered by
// number. Local only. Pure.

import { POINTER_RULE } from "../terminal/logicalLines";
import { findMenu } from "../terminal/menuDetect";
import { HINT_ANY, INPUT_ROW, INTERRUPT, isRule, unframe } from "./dialogState";

/// Rows of a dialog shown at most.
export const DIALOG_SHOWN = 14;
/// A pointer this far above an `enter to confirm` hint belongs to it.
const POINTER_ROWS = 10;

const indent = (row: string): number => /^[\s│┃║|]*/.exec(row)![0].length;

/// Per option of the menu on screen, the rows under it joined ("" = none).
export function optionDetails(rows: readonly string[]): string[] {
  const { options, end } = findMenu(rows);
  const at: number[] = [];
  // Upwards from the last option, so an older list is never taken.
  for (let i = end, k = options.length - 1; i >= 0 && k >= 0; i--) {
    const m = /^[❯›>→▶]?\s*(\d{1,2})[.)]\s+/.exec(unframe(rows[i]));
    if (m && m[1] === options[k].n) {
      at[k] = i;
      k--;
    }
  }
  return options.map((_, k) => {
    const out: string[] = [];
    if (at[k] === undefined) return "";
    const column = rows[at[k]].search(/\d/);
    for (let i = at[k] + 1; i < (at[k + 1] ?? rows.length); i++) {
      const text = unframe(rows[i]);
      if (text === "" || isRule(text) || indent(rows[i]) <= column || HINT_ANY.test(text)) break;
      out.push(text);
    }
    return out.join(" ");
  });
}

/// The rows of the dialog on screen, question to footer: of an unnumbered one
/// (`❯ Yes` / `No` / `enter to confirm`), and, while the agent is `waiting`,
/// of whatever stands at the bottom. Empty = none.
export function dialogRows(rows: readonly string[], waiting: boolean): string[] {
  let end = rows.length - 1;
  while (end >= 0 && unframe(rows[end]) === "") end--;
  // The lowest row of a hint, the footer possibly wrapped onto several.
  let hint = -1;
  for (let i = end; i >= 0 && i > end - 8 && hint < 0; i--) {
    const pair = `${unframe(rows[i - 1] ?? "")} ${unframe(rows[i])}`;
    if (HINT_ANY.test(pair)) hint = i;
  }
  const answered = hint >= 0 && rows.slice(hint + 1).some((r) => INPUT_ROW.test(r) || POINTER_RULE.test(r) || INTERRUPT.test(r));
  if (!waiting) {
    if (hint < 0 || answered) return [];
    const above = rows.slice(Math.max(0, hint - POINTER_ROWS), hint);
    if (!above.some((r) => /^[\s│┃║|]*[❯›]\s+(?!\d+[.)]\s)\S/.test(r))) return [];
  }
  const last = hint >= 0 && !answered ? hint : end;
  const out: string[] = [];
  for (let i = last; i >= 0 && out.length < DIALOG_SHOWN; i--) {
    const text = unframe(rows[i]);
    // A rule over the dialog ends it; one inside its last rows does not.
    if (isRule(text)) {
      if (out.length > 3) break;
    } else if (text !== "") out.unshift(text);
  }
  return out;
}
