// Finding the numbered menu an agent shows on the terminal screen (`❯ 1. Yes`):
// its options, the question above it, and whether a choice is still on screen.
// Used by the remote answer/peek ops and the dialog-state check. Pure: text
// lines in, options out.

/// One choice of a menu an agent shows (`❯ 1. Yes`): its number, its text,
/// and whether the menu's pointer is on it.
export interface MenuOption {
  n: string;
  label: string;
  selected: boolean;
  /// Picking it opens a text field in the agent ("No, and tell Claude what
  /// to do differently", "Type something", "Other"): the answer needs the
  /// text first and sends both.
  input: boolean;
}

/// Labels of choices that take typed text, in the agents' own wording and a
/// few translations of "other / type it yourself".
const INPUT_OPTION =
  /tell \S+ (what to do|differently)|what to do differently|type (something|your own|an answer)|something else|^other\b|custom|직접 입력|기타|다른 (답|내용)|自分で入力|その他|其他|自定义|otro|autre|outro|другое|diğer|andere/i;

export function isInputOption(label: string): boolean {
  return INPUT_OPTION.test(label.trim());
}

/// A screen line without the box it may be drawn in (`│ ❯ 1. Yes │`).
function unframe(line: string): string {
  return line.replace(/^[\s│┃║|]+/, "").replace(/[\s│┃║|]+$/, "");
}

const OPTION = /^\s*([❯›>→▶])?\s*(\d{1,2})[.)]\s+(\S.*?)\s*$/;
/// Rows from the bottom of the screen a menu's last option must be in.
const MENU_ROWS = 30;
/// Rows from the bottom its first may be in: a narrow panel makes it tall.
export const TALL_ROWS = 80;

/// The menu at the bottom of `lines`, if one is up: a run of numbered rows
/// 1, 2, 3, … one of which carries a pointer (❯ › > → ▶). The pointer is what
/// tells a live menu from a numbered list in the agent's answer. Rows between
/// the options (a description under one) are allowed.
export function menuOptions(lines: readonly string[]): MenuOption[] {
  return findMenu(lines).options;
}

/// `menuOptions` plus where the menu sits: `end` is the index in `lines` of
/// its last option row (-1 when there is no menu) and `pointer` the glyph on
/// the selected option.
export function findMenu(lines: readonly string[]): { options: MenuOption[]; end: number; pointer: string } {
  const base = Math.max(0, lines.length - TALL_ROWS);
  let best: MenuOption[] = [];
  let end = -1;
  let pointer = "";
  let runPointer = "";
  let run: MenuOption[] = [];
  for (let i = base; i < lines.length; i++) {
    const m = OPTION.exec(unframe(lines[i]));
    if (!m) continue;
    const opt = { n: m[2], label: m[3], selected: !!m[1], input: isInputOption(m[3]) };
    if (Number(opt.n) === run.length + 1) run.push(opt);
    else if (opt.n === "1") {
      run = [opt];
      runPointer = "";
    } else continue;
    if (m[1]) runPointer = m[1];
    if (run.length >= 2 && run.some((o) => o.selected)) {
      best = [...run];
      end = i;
      pointer = runPointer;
    }
  }
  if (end < lines.length - MENU_ROWS) return { options: [], end: -1, pointer: "" };
  return { options: best, end, pointer };
}

/// A multi-select row's check box (`[ ] label`, `[✔] label`; the legacy
/// console draws `[×]`): whether it is ticked and the label without it.
/// `null` for a label with no box.
export function checkBox(label: string): { checked: boolean; rest: string } | null {
  const m = /^\[([ ✔✓√×xX])\]\s+(\S.*)$/.exec(label);
  return m ? { checked: m[1] !== " ", rest: m[2] } : null;
}

/// The agent's own free-text row of a question ("Type something").
const FREE_TEXT_ROW = /^type something\b/i;

/// Is the menu's pointer on the agent's free-text row? A digit typed there
/// goes into that text. Deliberately narrower than `isInputOption`, which also
/// covers a permission prompt's "No, and tell Claude what to do differently".
export function pointerOnText(rows: readonly string[]): boolean {
  const sel = menuOptions(rows).find((o) => o.selected);
  if (!sel) return false;
  const label = checkBox(sel.label)?.rest ?? sel.label;
  return FREE_TEXT_ROW.test(label);
}

/// The agent's free-text row while it is still empty: what Claude Code shows
/// as the placeholder (`Type something.`; `Type something else` in newer builds).
export const FREE_TEXT_EMPTY = /^type something(?: else)?\.?$/i;

/// Claude Code's countdown before it answers a question on its own.
const AUTO_CONTINUE = /auto-continue in|any key to stay/i;

/// Is the auto-continue countdown on screen (a key press would cancel it)?
export function autoContinueCountdown(rows: readonly string[]): boolean {
  return rows.slice(-MENU_ROWS).some((r) => AUTO_CONTINUE.test(r));
}

/// Where a phone may type its own answer: a single-select question whose last
/// option is the agent's empty free-text row. `n` is that row's number,
/// `pointer` the number of the option the pointer is on, `count` the options.
/// `null` for a multi-select question, the review step, a permission prompt, a
/// row that already holds text, a countdown, or a menu of more than nine.
export interface FillTarget {
  n: number;
  pointer: number;
  count: number;
}

export function fillTarget(rows: readonly string[]): FillTarget | null {
  const { options, end } = findMenu(rows);
  if (options.length < 2 || options.length > 9 || end < 0) return null;
  const empty = (o: MenuOption) => FREE_TEXT_EMPTY.test(o.label.trim());
  if (!empty(options[options.length - 1]) || options.slice(0, -1).some(empty)) return null;
  if (options.some((o) => checkBox(o.label) !== null)) return null;
  if (options.some((o) => /^submit answers$/i.test(o.label.trim()))) return null;
  if (autoContinueCountdown(rows)) return null;
  const sel = options.find((o) => o.selected);
  if (!sel) return null;
  return { n: options.length, pointer: Number(sel.n), count: options.length };
}

/// The tab row of a question form: a chip per question (`☐ Header`, `☒` once
/// answered; `[ ]` / `[×]` on the legacy console) then `✔ Submit` (`√`).
const FORM_TABS = /(?:☐|☒|\[ \]|\[×\])\s+\S.*(?:✔|√)\s+Submit\b/;

/// Claude Code 2.1's tab row: `Ask  Header1 √  Header2   Submit` (the current
/// tab is inverse video, which plain text does not carry), drawn under a
/// full-width `─` row; `←/→ to switch` in the footer shows only with tabs.
/// The tab row alone is not trusted (chat text can say "Ask ... Submit").
const FORM_TABS_21 = /^Ask\s+\S.*\S\s+Submit$/;
const SEPARATOR = /^[─━═]{8,}$/;
const FORM_FOOTER_SWITCH = /←\s*\/?\s*→\s+to switch/;

/// What a Claude Code question form looks like on the screen now.
export interface QuestionForm {
  /// A multi-select question: at least two options carry a check box.
  multi: boolean;
  /// The tab row of a several-question form is shown above the options.
  tabs: boolean;
  /// The final step: an option reading "Submit answers".
  review: boolean;
  /// The pointer is on the free-text row.
  onText: boolean;
  /// A bare `Submit` button row follows the options (the last question).
  submitButton: boolean;
}

/// The question form at the bottom of `rows`, or `null` when no form is up
/// (a plain menu, a permission prompt, a numbered list in an answer, or a
/// single single-select question).
export function questionForm(rows: readonly string[]): QuestionForm | null {
  const { options, end } = findMenu(rows);
  if (options.length < 2 || end < 0) return null;
  const multi = options.filter((o) => !o.input && checkBox(o.label) !== null).length >= 2;
  // The first option's row, searching up from the last one.
  let first = -1;
  for (let i = end; i >= Math.max(0, rows.length - TALL_ROWS); i--) {
    const m = OPTION.exec(unframe(rows[i]));
    if (m && m[2] === "1" && m[3] === options[0].label) {
      first = i;
      break;
    }
  }
  let tabs = false;
  for (let i = first - 1; i >= 0 && i >= first - 12 && first > 0; i--) {
    const row = unframe(rows[i]);
    if (FORM_TABS.test(row) || (FORM_TABS_21.test(row) && i > 0 && SEPARATOR.test(unframe(rows[i - 1])))) {
      tabs = true;
      break;
    }
  }
  if (!tabs) {
    for (let i = end + 1; i < rows.length && i <= end + 8; i++) {
      if (FORM_FOOTER_SWITCH.test(rows[i])) {
        tabs = true;
        break;
      }
    }
  }
  if (!multi && !tabs) return null;
  const review = options.some((o) => /^submit answers$/i.test((checkBox(o.label)?.rest ?? o.label).trim()));
  let submitButton = false;
  for (let i = end + 1; i < rows.length && i <= end + 4; i++) {
    if (unframe(rows[i]).replace(/^[❯›>→▶]\s*/, "").trim() === "Submit") {
      submitButton = true;
      break;
    }
  }
  return { multi, tabs, review, onText: pointerOnText(rows), submitButton };
}

/// Which steps a phone may take through the form on screen: `next` (the
/// following question; from the last one, its submit step) and `back`.
/// `null` when no form is up. Both are off while the pointer is on the
/// free-text row (the arrows would not move the form there), and a last
/// multi-select question with only a `Submit` button and no tab row has no
/// step to take.
export function formSteps(rows: readonly string[]): { next: boolean; back: boolean } | null {
  const f = questionForm(rows);
  if (!f) return null;
  return {
    next: !f.review && !f.onText && !(f.submitButton && !f.tabs),
    back: f.tabs && !f.onText,
  };
}

/// The choice `o` as the screen shows it now: same number and label, or null
/// when the menu changed under the user (answered elsewhere, a new prompt).
export function sameOption(lines: readonly string[] | null, o: MenuOption): MenuOption | null {
  if (!lines) return null;
  return menuOptions(lines).find((x) => x.n === o.n && x.label === o.label) ?? null;
}

/// The question a menu at the bottom of `lines` answers: up to `max` lines
/// just above its first choice, frames and blanks dropped ("Do you want to
/// run `rm -rf build`?"). Empty when there is no menu.
export function menuQuestion(lines: readonly string[], max = 3): string[] {
  const { options: opts, end } = findMenu(lines);
  if (opts.length === 0) return [];
  let first = -1;
  for (let i = end; i >= 0 && first < 0; i--) {
    const m = /^[❯›>→▶]?\s*(\d{1,2})[.)]\s+/.exec(unframe(lines[i]));
    if (m !== null && m[1] === opts[0].n && lines[i].includes(opts[0].label)) first = i;
  }
  if (first <= 0) return [];
  const out: string[] = [];
  for (let i = first - 1; i >= 0 && out.length < max; i--) {
    const text = lines[i].replace(/[│┃║╭╮╰╯─━═┌┐└┘|]/g, "").trim();
    if (text === "") {
      if (out.length > 0) break;
      continue;
    }
    out.unshift(text);
  }
  return out;
}
