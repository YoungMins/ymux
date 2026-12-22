import { describe, expect, it } from "vitest";
import { dialogRows, optionDetails } from "./chatDialog";
import { menuIsPending, screenShowsDialog } from "./dialogState";

/// Word-wrapped as an agent's TUI does it, continuation rows indented alike.
function wrap(text: string, width: number): string[] {
  const rows: string[] = [];
  let row = " ";
  for (const word of text.split(" ")) {
    if (row.trim() !== "" && row.length + 1 + word.length > width) {
      rows.push(row);
      row = " ";
    }
    row += ` ${word}`;
  }
  return [...rows, row];
}

const FOOTERS = [
  "tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
  "↑/↓ to navigate · enter to select · esc to cancel",
  "←/→ to switch · ↑/↓ to navigate · enter to select · esc to cancel",
  "Press enter to confirm or esc to cancel",
];
const AFTER = ["", "[OMC#5.6.2L] | Model: Opus | ctx:12%", "⏺ main", "◯ Explore  Find the files"];
const MENU = ["Do you want to proceed?", "❯ 1. Yes", "  2. No"];
const INPUT = ["────────────", "❯ ", "────────────", "  ? for shortcuts"];

describe.each([100, 70, 60, 50, 40, 34, 28])("at %i columns", (width) => {
  it.each(FOOTERS)("the menu over `%s` is pending", (footer) => {
    const screen = [...MENU, "", ...wrap(footer, width), ...AFTER];
    expect(menuIsPending(screen)).toBe(true);
    expect(screenShowsDialog(screen)).toBe(true);
    // Answered: the input box or the working indicator is back.
    expect(menuIsPending([...screen, ...INPUT])).toBe(false);
    expect(menuIsPending([...screen, "✻ Working… (esc to interrupt)"], undefined, true)).toBe(false);
  });
});

describe("a menu with no hint", () => {
  it("counts when the agent itself says it waits, not under an input line", () => {
    const screen = [...MENU, "● some output"];
    expect(menuIsPending(screen)).toBe(false);
    expect(menuIsPending(screen, undefined, true)).toBe(true);
    expect(menuIsPending([...screen, ...INPUT], undefined, true)).toBe(false);
  });
});

describe("the last prompt's echo", () => {
  const options = ["Which?", "❯ 1. 진행해줘 (추천)", "  2. 멈춰", "", "  Enter to select · Esc to cancel"];
  it("never takes an option that repeats the prompt's words", () => {
    expect(menuIsPending(options, "진행해줘")).toBe(true);
    expect(screenShowsDialog(options, "진행해줘")).toBe(true);
    expect(menuIsPending(options.slice(0, 3), "진행해줘")).toBe(true);
  });
  it("is still dropped from the user's own row", () => {
    expect(menuIsPending(["› 1. do x", "  2. then y"], "1. do x\n2. then y")).toBe(false);
  });
});

describe("a tall wrapped menu", () => {
  it("is a dialog though it starts far above the bottom rows", () => {
    const rows = ["Which?", "❯ 1. A", ...Array<string>(24).fill("     more about it"), "  2. B", "", "  Esc to cancel"];
    expect(screenShowsDialog(rows)).toBe(true);
  });
});

describe("optionDetails", () => {
  it("joins the rows under each option", () => {
    const rows = [
      "│ ❯ 1. Option A              │",
      "│      the quick one, which  │",
      "│      needs no migration    │",
      "│   2. Option B              │",
      "│                            │",
      "  Enter to select · Esc to cancel",
    ];
    expect(optionDetails(rows)).toEqual(["the quick one, which needs no migration", ""]);
  });
});

describe("dialogRows", () => {
  const unnumbered = [
    "● earlier output",
    "────────────────────",
    " WARNING: bypass permissions",
    "",
    " ❯ No, exit",
    "   Yes, I accept",
    "",
    " Enter to confirm · Esc to",
    " cancel",
  ];
  const shown = ["WARNING: bypass permissions", "❯ No, exit", "Yes, I accept", "Enter to confirm · Esc to", "cancel"];

  it("gives an unnumbered dialog's rows", () => {
    expect(dialogRows(unnumbered, false)).toEqual(shown);
    expect(dialogRows(unnumbered, true)).toEqual(shown);
  });

  it("gives nothing for an ordinary screen, and the bottom rows while waiting", () => {
    expect(dialogRows(["● done", ...INPUT], false)).toEqual([]);
    expect(dialogRows([...unnumbered, ...INPUT], false)).toEqual([]);
    expect(dialogRows(["Allow this tool?", "yes or no"], true)).toEqual(["Allow this tool?", "yes or no"]);
    expect(dialogRows(Array<string>(30).fill("x"), true)).toHaveLength(14);
  });
});

describe.each([100, 70, 60, 50, 40, 34, 28])("wrapped option labels at %i columns", (width) => {
  it("stays a pending menu", () => {
    const [first, ...more] = wrap("3. No, and tell Claude what to do differently (esc)", width);
    const rows = ["Proceed?", "\u276f 1. Yes", "  2. No", first, ...more.map((r) => `    ${r}`), "", "  Esc to cancel"];
    expect(menuIsPending(rows)).toBe(true);
    expect(screenShowsDialog(rows)).toBe(true);
  });
});

describe("footers captured from a live Claude Code", () => {
  const plan = [
    "❯ 1. Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session",
    "  2. Yes, manually approve edits",
    "  3. Tell Claude what to change",
    "     shift+tab to approve with this feedback",
    "",
    " ctrl+g to edit in Notepad · …ng-perlis-of-2286486d.md · esc to cancel",
  ];
  const ask = ["Which one?", "❯ 1. A", "  2. B", ""];

  it("keeps the plan approval pending", () => {
    expect(menuIsPending(plan)).toBe(true);
    expect(screenShowsDialog(plan)).toBe(true);
    expect(optionDetails(plan)).toHaveLength(3);
  });

  it.each(["←/→ to switch · enter to select · esc to cancel", "enter to select · esc to cancel", "tab to amend · esc to cancel"])(
    "keeps the menu over `%s` pending",
    (footer) => {
      expect(menuIsPending([...ask, footer])).toBe(true);
      expect(screenShowsDialog([...ask, footer])).toBe(true);
    },
  );
});
