import { describe, expect, it } from "vitest";
import { menuIsPending, screenShowsDialog } from "../remote/dialogState";
import { detectBlockingScreen, dialogOnly, dropEchoRows } from "./blockingScreen";

const claudeTrust = [
  "╭──────────────────────────────────────────────╮",
  "│ Do you trust the files in this folder?       │",
  "│                                              │",
  "│ C:\Users\me\.ymux-worktrees\repo\fanout-1    │",
  "│ ❯ 1. Yes, proceed                            │",
  "│   2. No, exit                                │",
  "╰──────────────────────────────────────────────╯",
];

describe("detectBlockingScreen", () => {
  it("matches Claude Code's folder trust dialog", () => {
    expect(detectBlockingScreen(claudeTrust)).toBe("trust");
    expect(detectBlockingScreen(["Quick safety check: Is this a project you created or one you trust?"])).toBe("trust");
  });
  it("matches Codex's trust dialog", () => {
    expect(
      detectBlockingScreen([
        "> You are running Codex in /tmp/repo",
        "  Do you trust the contents of this directory? Working with untrusted contents",
        "› 1. Yes, continue",
        "  2. No, quit",
      ]),
    ).toBe("trust");
    expect(detectBlockingScreen(["Allow Codex to work in this folder without asking for approval"])).toBe("trust");
  });
  it("matches Antigravity CLI's trust dialog", () => {
    expect(
      detectBlockingScreen([
        "Accessing workspace:",
        "C:\\wt",
        "Do you trust the contents of this project?",
        "Antigravity CLI requires permission to read, edit, and execute files here.",
        "> Yes, I trust this folder",
        "  No, exit",
        "  ↑/↓ Navigate · enter Confirm",
      ]),
    ).toBe("trust");
    // Its idle prompt is not a dialog.
    expect(detectBlockingScreen(["> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)"])).toBeNull();
    // The question alone is enough.
    expect(detectBlockingScreen(["Do you trust the contents of this project?"])).toBe("trust");
  });
  it("finds a dialog drawn at the top of a tall screen", () => {
    const blank = Array<string>(70).fill("");
    const codex = ["Folder access", "C:\\repo", "", "Trust this folder? Codex can read, edit, and run files here", "", "› 1. Trust and continue", "  2. Back to Agent Command Center"];
    expect(detectBlockingScreen([...codex, ...blank])).toBe("trust");
    expect(detectBlockingScreen(["Pick one", "❯ 1. Light", "  2. Dark", ...blank])).toBe("select");
    // Old text far above the rows in use is still not a dialog.
    expect(detectBlockingScreen([...codex, ...Array<string>(40).fill("output"), ...blank])).toBeNull();
  });
  it("is case-insensitive", () => {
    expect(detectBlockingScreen(["TRUST THIS FOLDER"])).toBe("trust");
  });
  it("matches a generic numbered select menu", () => {
    expect(detectBlockingScreen(["Pick one", "❯ 1. Light", "  2. Dark"])).toBe("select");
    expect(detectBlockingScreen(["› 2) Allow once", "  3) Deny"])).toBe("select");
  });
  it("ignores a normal prompt box", () => {
    expect(detectBlockingScreen(["╭────╮", "│ ❯ fix the failing test │", "╰────╯", "  ? for shortcuts"])).toBeNull();
    expect(detectBlockingScreen(["› Ask Codex to do anything"])).toBeNull();
    expect(detectBlockingScreen([])).toBeNull();
  });
  it("does not match the weak word trust or approve in prose", () => {
    expect(detectBlockingScreen(["I do not trust this parser; it should approve inputs", "const trusted = true;"])).toBeNull();
    expect(detectBlockingScreen(["1. first step", "2. second step"])).toBeNull();
  });
  it("only looks at the last 30 rows", () => {
    const old = [...claudeTrust, ...Array.from({ length: 30 }, () => "output")];
    expect(detectBlockingScreen(old)).toBeNull();
  });
});

describe("bordered select menus", () => {
  it("matches a boxed permission menu", () => {
    expect(
      detectBlockingScreen([
        "╭──────────────────────────────────────────────╮",
        "│ Bash command                                 │",
        "│ Do you want to proceed?                      │",
        "│ ❯ 1. Yes                                     │",
        "│   2. Yes, and don't ask again                │",
        "│   3. No, and tell Claude what to do          │",
        "╰──────────────────────────────────────────────╯",
      ]),
    ).toBe("select");
  });
  it("matches a boxed login method menu", () => {
    expect(
      detectBlockingScreen([
        "│ Select login method:                         │",
        "│ ┃ ❯ 1. Claude account with subscription      │",
        "│   2. Anthropic Console account               │",
      ]),
    ).toBe("select");
  });
  it("matches a boxed theme menu with an ASCII border", () => {
    expect(detectBlockingScreen(["| > Choose the text style", "| › 1) Dark mode", "|   2) Light mode"])).toBe("select");
  });
  it("still ignores a boxed prompt that is not a numbered option", () => {
    expect(detectBlockingScreen(["│ ❯ 1 file changed │"])).toBeNull();
    expect(detectBlockingScreen(["│ ❯ fix the 2. bug │"])).toBeNull();
  });
});

describe("what stands above the agent's input line", () => {
  const input = ["────────", "❯ ", "────────", "auto mode on"];
  it("is history: the user's own numbered message, or prose about Enter", () => {
    expect(detectBlockingScreen(["❯ 1. fix the header", "  2. fix the footer", "● Done.", ...input])).toBeNull();
    expect(detectBlockingScreen(["• Run it, then press Enter to continue.", "› Ask Codex to do anything", "gpt-5"])).toBeNull();
    expect(detectBlockingScreen(["then press Enter to continue."])).toBeNull();
  });
  it("still is while the next message sits in the input line", () => {
    const typed = ["❯ 1. fix the header", "  2. fix the footer", "● Done.", "────", "❯ Say only THREE.", "────"];
    expect(detectBlockingScreen(typed, "Say only THREE.")).toBeNull();
    const numbered = typed.map((r) => r.replace("Say only THREE.", "1. second list"));
    expect(detectBlockingScreen(numbered, "1. second list\n2. more")).toBeNull();
  });
  it("does not hide an open question", () => {
    expect(detectBlockingScreen(["❯ 1. fix the header", "❯ run it", "Proceed?", "❯ 1. Yes", "  2. No"])).toBe("select");
    expect(detectBlockingScreen([...input, "Do you trust this folder?"])).toBe("trust");
  });
});

describe("dialogs without numbers", () => {
  const bypass = [
    "WARNING: Claude Code running in Bypass Permissions mode",
    "",
    "❯ No, exit",
    "  Yes, I accept",
    "",
    "enter to confirm · esc to cancel",
  ];
  it("knows them by the key hint at the bottom", () => {
    expect(detectBlockingScreen([...bypass, "", ""])).toBe("select");
    expect(detectBlockingScreen(["> Yes", "  No", "↑/↓ Navigate · enter Confirm", "auto · Gemini"])).toBe("select");
  });
  it("knows a boxed, a wrapped and a bare one", () => {
    expect(detectBlockingScreen(["│ Ready │", "│ enter to confirm │", "╰──────╯"])).toBe("select");
    expect(detectBlockingScreen(["Login successful.", "Press Enter to continue…"])).toBe("select");
    expect(detectBlockingScreen(["❯ No, exit", "enter to confirm", "· esc to", "cancel · tab", "to switch"])).toBe("select");
  });
  it("does not take the same words further up for one", () => {
    expect(detectBlockingScreen([...bypass, "output", "────", "❯ ", "auto mode on"])).toBeNull();
    expect(detectBlockingScreen(["press enter to send a message"])).toBeNull();
  });
});

describe("echo of our own pasted prompt", () => {
  const echo = ["› 1. do x", "  2. then y", "  gpt-5 · 100% context left"];
  it("is a false menu without echo handling", () => {
    expect(detectBlockingScreen(echo)).toBe("select");
  });
  it("is ignored when the rows echo the pasted text", () => {
    expect(detectBlockingScreen(echo, "1. do x\n2. then y")).toBeNull();
  });
  it("does not hide a real dialog that merely shares the screen", () => {
    expect(detectBlockingScreen(["› 1. do x", "Do you trust the files in this folder?"], "1. do x")).toBe("trust");
    expect(detectBlockingScreen(["› 1. do x", "❯ 1. Yes", "  2. No"], "1. do x")).toBe("select");
  });
  it("matches on the first ~40 chars of the first non-empty line", () => {
    const long = "1. " + "a".repeat(80);
    expect(detectBlockingScreen(["› " + long.slice(0, 60)], long + "\nmore")).toBeNull();
    expect(dropEchoRows(["", "x"], "\n\n  1. do x  ")).toEqual(["", "x"]);
  });
  it("a too-short first line drops nothing", () => {
    expect(dropEchoRows(["❯ 1. Yes"], "1")).toEqual(["❯ 1. Yes"]);
    expect(dropEchoRows(["a"], "   ")).toEqual(["a"]);
  });
});

describe("a slash command's completion list", () => {
  const rule = "─".repeat(60);
  const agy = (input: string, hint = ["  ↑/↓ Navigate · enter Select · tab Complete"]): string[] => [
    rule,
    input,
    rule,
    "> Gemini Hydrogen (High)  gemini-4-hydrogen-high",
    "",
    ...hint,
    "esc to cancel                         auto · Gemini Neon · high",
  ];
  const command = "/model gemini-4-hydrogen-high";
  const typed = `> ${command}`;

  it("lets Enter follow the command we just pasted", () => {
    expect(detectBlockingScreen(agy(typed), command, true)).toBeNull();
  });

  it("reads the input row, not a highlighted row of the list", () => {
    const list = (input: string, row: string): string[] => [rule, input, rule, row, "", "  enter Select · tab Complete"];
    expect(detectBlockingScreen(list("> /clear", "> /clear   Clear the conversation"), "/clear", true)).toBeNull();
    expect(detectBlockingScreen(list("> /mod", "> /model   Set the model"), "/model", true)).toBe("completion");
  });

  it("holds Enter while the list highlights another command", () => {
    const list = (row: string): string[] => [rule, "> /mod", rule, row, "", "  enter Select · tab Complete"];
    expect(detectBlockingScreen(list("> /model   Set the model"), "/mod", true)).toBe("completion");
    expect(detectBlockingScreen(list("> /mod   Moderate"), "/mod", true)).toBeNull();
    expect(detectBlockingScreen(list("  /model   Set the model"), "/mod", true)).toBeNull();
  });

  it("is in the way of a paste, over someone's typed command or our old one", () => {
    expect(detectBlockingScreen(agy("> /mod"))).toBe("completion");
    expect(detectBlockingScreen(agy(typed), command)).toBe("completion");
    expect(detectBlockingScreen(agy("> /mod"), command, true)).toBe("completion");
    expect(detectBlockingScreen(agy("> /model"), "/mod", true)).toBe("completion");
  });

  it("is found with the footer wrapped onto two rows", () => {
    const wrapped = agy(typed, ["  ↑/↓ Navigate · enter Select", "  · tab Complete"]);
    expect(detectBlockingScreen(wrapped, command, true)).toBeNull();
    expect(detectBlockingScreen(wrapped)).toBe("completion");
  });

  it("is nothing the phone or the chat would call a question", () => {
    expect(dialogOnly(detectBlockingScreen(agy("> /mod")))).toBeNull();
    expect(screenShowsDialog(agy(typed))).toBe(false);
    expect(menuIsPending(agy(typed))).toBe(false);
  });

  it("a picker without `tab Complete` still blocks under an old command", () => {
    expect(detectBlockingScreen(agy(typed, ["  ↑/↓ Navigate · enter Select"]), command, true)).toBe("select");
  });

  it("a dialog below an echoed command still blocks", () => {
    const history = ["❯ /model sonnet", "", "Switch model?"];
    expect(detectBlockingScreen([...history, "❯ 1. Yes", "  2. No"], "/model sonnet", true)).toBe("select");
    expect(detectBlockingScreen([...history, "  Enter to confirm · Esc to cancel"], "/model sonnet", true)).toBe("select");
  });

  it("a trust phrase wins over the list", () => {
    expect(detectBlockingScreen(["Do you trust this folder?", ...agy(typed)], command, true)).toBe("trust");
  });

  it("Claude's and Codex's popups carry no dialog footer", () => {
    expect(detectBlockingScreen(["❯ /mod", "  /model   Set the AI model", "  /mcp     Manage MCP servers"])).toBeNull();
    expect(detectBlockingScreen(["› $rev", "", "  $review   Review changes", "  tab to complete · esc to close"])).toBeNull();
  });
});
