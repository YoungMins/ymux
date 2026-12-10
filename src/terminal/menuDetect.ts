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
/// Rows from the bottom of the screen a menu is looked for in.
const MENU_ROWS = 30;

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
  const base = Math.max(0, lines.length - MENU_ROWS);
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
  return { options: best, end, pointer };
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
  const opts = menuOptions(lines);
  if (opts.length === 0) return [];
  const tail = lines.slice(-30);
  const first = tail.findIndex((l) => {
    const m = /^[❯›>→▶]?\s*(\d{1,2})[.)]\s+/.exec(unframe(l));
    return m !== null && m[1] === opts[0].n && l.includes(opts[0].label);
  });
  if (first <= 0) return [];
  const out: string[] = [];
  for (let i = first - 1; i >= 0 && out.length < max; i--) {
    const text = tail[i].replace(/[│┃║╭╮╰╯─━═┌┐└┘|]/g, "").trim();
    if (text === "") {
      if (out.length > 0) break;
      continue;
    }
    out.unshift(text);
  }
  return out;
}
