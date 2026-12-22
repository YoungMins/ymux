// Menu detection: the numbered menu on an agent's screen (remote answer/peek, dialog check).
import { describe, expect, it } from "vitest";
import { menuIsPending, screenShowsDialog } from "../remote/dialogState";
import {
  checkBox,
  fillTarget,
  formSteps,
  isInputOption,
  menuOptions,
  menuQuestion,
  pointerOnText,
  questionForm,
  sameOption,
} from "./menuDetect";

describe("menuOptions", () => {
  it("finds a live menu by its pointer", () => {
    const screen = [
      "Do you want to make this edit to api.ts?",
      "❯ 1. Yes",
      "  2. Yes, and don't ask again this session",
      "  3. No, and tell Claude what to do differently (esc)",
    ];
    expect(menuOptions(screen)).toEqual([
      { n: "1", label: "Yes", selected: true, input: false },
      { n: "2", label: "Yes, and don't ask again this session", selected: false, input: false },
      { n: "3", label: "No, and tell Claude what to do differently (esc)", selected: false, input: true },
    ]);
  });

  it("follows the pointer and allows a description under an option", () => {
    const screen = ["  1. Plan", "     think first", "› 2. Code", "  3. Ask"];
    expect(menuOptions(screen).map((o) => [o.n, o.selected])).toEqual([
      ["1", false],
      ["2", true],
      ["3", false],
    ]);
  });

  it("ignores a numbered list in an answer, and an old menu above a new one", () => {
    expect(menuOptions(["Steps:", "1. Read the file", "2. Fix the bug"])).toEqual([]);
    const two = ["❯ 1. Old", "  2. Older", "done", "  1. New", "❯ 2. Newer"];
    expect(menuOptions(two).map((o) => o.label)).toEqual(["New", "Newer"]);
  });
});

describe("isInputOption", () => {
  it("knows the choices that open a text field", () => {
    for (const l of ["No, and tell Codex what to do differently (esc)", "Type something.", "Other", "직접 입력", "その他"]) {
      expect(isInputOption(l), l).toBe(true);
    }
    for (const l of ["Yes", "Yes, and don't ask again this session", "Plan mode", "Otherwise skip"]) {
      expect(isInputOption(l), l).toBe(false);
    }
  });
});

describe("menuQuestion", () => {
  it("finds the lines a menu answers, without frames", () => {
    const screen = ["older output", "", "╭──────────╮", "│ Bash command │", "│   rm -rf build │", "│ Do you want to proceed? │", "│ ❯ 1. Yes │", "│   2. No │"];
    expect(menuQuestion(screen)).toEqual(["Bash command", "rm -rf build", "Do you want to proceed?"]);
    expect(menuQuestion(["just text"])).toEqual([]);
  });
});

describe("sameOption", () => {
  const menu = ["Question?", "❯ 1. Yes", "  2. No, tell Claude what to do differently"];
  const two = menuOptions(menu)[1];
  it("finds the same number and label", () => {
    expect(sameOption(menu, two)?.n).toBe("2");
  });
  it("is null when the menu moved on", () => {
    expect(sameOption(["Done.", "> "], two)).toBeNull();
    expect(sameOption(["❯ 1. Yes", "  2. Something else"], two)).toBeNull();
    expect(sameOption(null, two)).toBeNull();
  });
});

const TABS = "←  ☐ Colour  ☐ Size  ✔ Submit  →";
const MULTI_TABS = [
  TABS,
  "",
  "Which colours?",
  "",
  "❯ 1. [ ] Red",
  "  2. [✔] Green",
  "  3. [ ] Blue",
  "  4. [ ] Type something",
  "",
  "     Next",
];

describe("checkBox", () => {
  it("reads the box and the label", () => {
    expect(checkBox("[ ] Red")).toEqual({ checked: false, rest: "Red" });
    expect(checkBox("[✔] Green")).toEqual({ checked: true, rest: "Green" });
    expect(checkBox("[×] Blue")).toEqual({ checked: true, rest: "Blue" });
    expect(checkBox("Red")).toBeNull();
    expect(checkBox("[x]Red")).toBeNull();
  });
});

describe("questionForm", () => {
  it("finds a 2.0.77 multi-select with tabs", () => {
    const f = questionForm(MULTI_TABS);
    expect(f).toEqual({ multi: true, tabs: true, review: false, onText: false, submitButton: false });
    expect(formSteps(MULTI_TABS)).toEqual({ next: true, back: true });
  });

  it("works with the legacy console glyphs", () => {
    const rows = [
      "<-  [ ] Colour  [×] Size  √ Submit  ->".replace("<-", "←").replace("->", "→"),
      "",
      "Which colours?",
      "> 1. [ ] Red",
      "  2. [×] Green",
      "  3. [ ] Type something",
    ];
    expect(questionForm(rows)).toMatchObject({ multi: true, tabs: true });
    expect(formSteps(rows)).toEqual({ next: true, back: true });
  });

  it("offers back but not next on the review step", () => {
    const rows = [TABS, "", "Ready?", "❯ 1. Submit answers", "  2. Cancel"];
    expect(questionForm(rows)).toMatchObject({ review: true, tabs: true, multi: false });
    expect(formSteps(rows)).toEqual({ next: false, back: true });
  });

  it("a single single-select question is not a form", () => {
    const rows = ["Pick one", "❯ 1. Red", "  2. Green", "  3. Type something."];
    expect(questionForm(rows)).toBeNull();
    expect(formSteps(rows)).toBeNull();
  });

  it("a single-select question of several has tabs and both steps", () => {
    const rows = [TABS, "", "Size?", "❯ 1. Small", "  2. Large", "  3. Type something."];
    expect(formSteps(rows)).toEqual({ next: true, back: true });
  });

  const SEP = "─".repeat(40);
  const Q1_21 = [
    SEP,
    " Ask  캡처1   캡처2   Submit",
    "",
    " [화면 캡처 1] PC 터미널 화면을 캡처한 뒤 아무거나 고르세요.",
    " > 1. 강아지",
    "        테스트용",
    "   2. 고양이",
    "        테스트용",
    "   3. Type something else",
    "",
    " ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel",
  ];
  const Q2_21 = [
    SEP,
    " Ask  캡처1 √   캡처2   Submit",
    "",
    " [화면 캡처 2] 여기서도 PC 터미널 화면을 캡처한 뒤 골라 제출해 주세요.",
    " > 1. [ ] 아침",
    "        테스트용",
    "   2. [ ] 점심",
    "        테스트용",
    "   3. [ ] 저녁",
    "        테스트용",
    "   4. [ ] Type something else",
    "     Next",
    "",
    " ↑/↓ to navigate · ←/→ to switch · space to toggle · esc to cancel",
  ];

  it("2.1.347 single-select first question: tabs, both steps, fill row 3", () => {
    expect(questionForm(Q1_21)).toMatchObject({ multi: false, tabs: true, review: false, onText: false });
    expect(formSteps(Q1_21)).toEqual({ next: true, back: true });
    expect(fillTarget(Q1_21)).toEqual({ n: 3, pointer: 1, count: 3 });
  });

  it("2.1.347 multi-select last question: tabs, both steps, no fill", () => {
    expect(questionForm(Q2_21)).toMatchObject({ multi: true, tabs: true, onText: false });
    expect(formSteps(Q2_21)).toEqual({ next: true, back: true });
    expect(fillTarget(Q2_21)).toBeNull();
  });

  it("2.1.347 question screens are pending menus", () => {
    for (const rows of [Q1_21, Q2_21]) {
      expect(menuIsPending(rows)).toBe(true);
      expect(screenShowsDialog(rows)).toBe(true);
    }
  });

  it("2.1.347 pointer on the free-text row offers no step", () => {
    const rows = Q1_21.map((r) => r.replace("> 1.", "  1.").replace("  3. Type", "> 3. Type"));
    expect(pointerOnText(rows)).toBe(true);
    expect(formSteps(rows)).toEqual({ next: false, back: false });
  });

  it("the footer alone marks tabs; the Ask row alone needs its separator", () => {
    const noAsk = Q1_21.filter((r) => !r.includes("Ask"));
    expect(formSteps(noAsk)).toEqual({ next: true, back: true });
    const bare = Q1_21.filter((r) => !r.includes("Ask") && !r.includes("to switch"));
    expect(questionForm(bare)).toBeNull();
    const noSep = Q1_21.slice(1).filter((r) => !r.includes("to switch"));
    expect(questionForm(noSep)).toBeNull();
  });

  it("chat text saying Ask ... Submit is not a tab row", () => {
    const rows = ["Ask  me  to Submit", "", "Pick one", "❯ 1. Red", "  2. Green", "  3. Type something."];
    expect(questionForm(rows)).toBeNull();
  });

  it("a permission prompt is not a form", () => {
    expect(questionForm(["Do you want to proceed?", "❯ 1. Yes", "  2. No, and tell Claude what to do differently"])).toBeNull();
  });

  it("a numbered list in an agent answer is not a form", () => {
    expect(questionForm(["Steps:", "  1. [ ] write", "  2. [ ] test"])).toBeNull();
  });

  it("turns both steps off while the pointer is on the text row", () => {
    const rows = MULTI_TABS.map((r) => r.replace("❯ 1.", "  1.").replace("  4. [ ]", "❯ 4. [ ]"));
    expect(questionForm(rows)).toMatchObject({ onText: true });
    expect(formSteps(rows)).toEqual({ next: false, back: false });
  });

  it("has no next on a last multi-select with a Submit button and no tab row", () => {
    const rows = ["Which?", "❯ 1. [ ] Red", "  2. [ ] Blue", "  3. [ ] Type something", "", "     Submit"];
    expect(questionForm(rows)).toMatchObject({ multi: true, tabs: false, submitButton: true });
    expect(formSteps(rows)).toEqual({ next: false, back: false });
  });

  it("a lone multi-select with a Next button has next but no back", () => {
    const rows = ["Which?", "❯ 1. [ ] Red", "  2. [ ] Blue", "", "     Next"];
    expect(formSteps(rows)).toEqual({ next: true, back: false });
  });
});

describe("pointerOnText", () => {
  it("sees Type something, with or without a box, but not a tell-Claude row", () => {
    expect(pointerOnText(["Q", "  1. Red", "❯ 2. Type something."])).toBe(true);
    expect(pointerOnText(["Q", "  1. [ ] Red", "❯ 2. [ ] Type something"])).toBe(true);
    expect(pointerOnText(["Q", "❯ 1. Red", "  2. Type something."])).toBe(false);
    expect(pointerOnText(["Run?", "  1. Yes", "❯ 2. No, and tell Claude what to do differently"])).toBe(false);
    expect(pointerOnText(["plain text"])).toBe(false);
  });
});
describe("fillTarget", () => {
  const Q = (pointer: number, last = "Type something.", count = 4) => [
    "Which timeframe?",
    "",
    ...Array.from({ length: count - 1 }, (_, i) => `${pointer === i + 1 ? "❯" : " "} ${i + 1}. Option ${i + 1}`),
    `${pointer === count ? "❯" : " "} ${count}. ${last}`,
  ];

  it("finds the empty free-text row of a single-select question", () => {
    expect(fillTarget(Q(1))).toEqual({ n: 4, pointer: 1, count: 4 });
    expect(fillTarget(Q(4))).toEqual({ n: 4, pointer: 4, count: 4 });
    expect(fillTarget(Q(2, "Type something else"))).toEqual({ n: 4, pointer: 2, count: 4 });
    expect(fillTarget(Q(1, "type something", 2))).toEqual({ n: 2, pointer: 1, count: 2 });
  });

  it("reads a legacy > pointer", () => {
    expect(fillTarget(Q(3).map((r) => r.replace("❯", ">")))).toEqual({ n: 4, pointer: 3, count: 4 });
  });

  it("is null for check boxes, the review step, a permission prompt and a filled row", () => {
    expect(fillTarget(["Q?", "❯ 1. [ ] Red", "  2. [ ] Green", "  3. [ ] Type something"])).toBeNull();
    expect(fillTarget(["Review", "❯ 1. Submit answers", "  2. Cancel"])).toBeNull();
    expect(
      fillTarget(["Do you want to proceed?", "❯ 1. Yes", "  2. No, and tell Claude what to do differently"]),
    ).toBeNull();
    expect(fillTarget(Q(1, "three days"))).toBeNull();
  });

  it("is null when the text row is not last, doubled, or there is a countdown", () => {
    expect(fillTarget(["Q?", "❯ 1. Red", "  2. Type something.", "  3. Blue"])).toBeNull();
    expect(fillTarget(["Q?", "❯ 1. Type something.", "  2. Type something."])).toBeNull();
    expect(fillTarget([...Q(1), "auto-continue in 5s"])).toBeNull();
    expect(fillTarget([...Q(1), "press any key to stay"])).toBeNull();
    expect(fillTarget(["no menu here"])).toBeNull();
  });

  it("is null for a menu of more than nine options", () => {
    expect(fillTarget(Q(1, "Type something.", 10))).toBeNull();
    expect(fillTarget(Q(1, "Type something.", 9))).not.toBeNull();
  });
});

describe("a menu taller than the bottom rows", () => {
  const tall = ["Which one?", "\u276f 1. A", ...Array<string>(34).fill("     more"), "  2. B"];
  it("keeps its question, and is none once its last option is far up", () => {
    expect(menuOptions(tall)).toHaveLength(2);
    expect(menuQuestion(tall)).toEqual(["Which one?"]);
    expect(menuOptions([...tall, ...Array<string>(35).fill("out")])).toEqual([]);
  });
});
