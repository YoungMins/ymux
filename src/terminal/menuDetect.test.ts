// Menu detection: the numbered menu on an agent's screen (remote answer/peek, dialog check).
import { describe, expect, it } from "vitest";
import { isInputOption, menuOptions, menuQuestion, sameOption } from "./menuDetect";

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
