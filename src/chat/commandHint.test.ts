// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCommand } from "./host";
import { CommandHint, COMMANDS_TTL_MS, ROWS_AT_ONCE } from "./commandHint";
import { COMMANDS, type CommandTable } from "./commandTable";
import { choicesOf, commandList, complete, rank, route, typing } from "./commandMatch";
import { commandString, commandStringKeys } from "../i18n/chatCommandStrings";
import { ALL_LANGS } from "../i18n/i18n";

const table: CommandTable = {
  claude: [
    { name: "/clear", args: "", desc: "", aliases: ["/reset", "/new"] },
    { name: "/model", args: "[model]", desc: "", screen: true },
    { name: "/effort", args: "[low|medium|high]", desc: "" },
    { name: "/memory", args: "", desc: "", screen: true },
    { name: "/add-dir", args: "<path>", desc: "" },
  ],
  codex: [{ name: "/model", args: "", desc: "", screen: true }],
  agy: [],
};
const own: ChatCommand[] = [
  { name: "/deploy", description: "Ship it", args: "", source: "project" },
  { name: "/me:model", description: "Mine", args: "", source: "plugin" },
  { name: "$review", description: "Skill", args: "", source: "skill" },
];
const names = (word: string, agent: "claude" | "codex" = "claude"): string[] =>
  rank(commandList(table[agent], own), word).map((m) => m.command.name);

describe("command matching", () => {
  it("ranks prefix, then part, then fuzzy, built-ins first", () => {
    expect(names("/m")).toEqual(["/model", "/memory", "/me:model"]);
    expect(names("/dir")).toEqual(["/add-dir"]);
    expect(names("/mod")).toEqual(["/model", "/me:model"]);
    expect(names("/dpl")).toEqual(["/deploy"]);
    expect(names("/zzz")).toEqual([]);
    expect(names("$rev", "codex")).toEqual(["$review"]);
  });
  it("matches an alias and shows the main name", () => {
    const [first] = rank(commandList(table.claude, []), "/reset");
    expect([first.command.name, first.exact, first.marks]).toEqual(["/clear", true, []]);
  });
  it("marks the matched letters", () => {
    expect(rank(commandList(table.claude, []), "/dir")[0].marks).toEqual([5, 6, 7]);
  });
  it("completes only the first word and its value", () => {
    expect(typing("/mo", 3, "/")?.kind).toBe("word");
    expect(typing("/effort lo", 10, "/")).toMatchObject({ kind: "value", word: "lo", command: "/effort" });
    for (const [text, caret] of [["say /mo", 7], ["/mo", 0], ["/a b c", 6], ["$x", 2]] as const) {
      expect(typing(text, caret, "/")).toBeNull();
    }
    expect(complete("/mo", typing("/mo", 3, "/")!, "/model", true)).toEqual({ text: "/model ", caret: 7 });
  });
  it("reads fixed choices", () => {
    expect(choicesOf("[low|medium|high]")).toEqual(["low", "medium", "high"]);
    expect(choicesOf("<path>")).toEqual([]);
    expect(choicesOf("[a b|c]")).toEqual([]);
  });
  it("routes a send", () => {
    const list = commandList(table.claude, own);
    expect(route(list, "/model")).toBe("models");
    expect(route(list, "/model opus")).toBe("send");
    expect(route(list, "/memory")).toBe("screen");
    expect(route(list, "/clear")).toBe("send");
    expect(route(list, "hello /memory")).toBe("send");
  });
  it("has every string in all 13 languages, and every built-in's", () => {
    for (const key of commandStringKeys) {
      for (const { code } of ALL_LANGS) expect(commandString(key, code), `${key}:${code}`).toBeTruthy();
    }
    for (const b of Object.values(COMMANDS).flat()) expect(commandStringKeys).toContain(b.desc);
    const used = new Set(Object.values(COMMANDS).flat().map((b) => b.desc));
    expect(commandStringKeys.filter((k) => k.startsWith("chat.cmd.d.") && !used.has(k))).toEqual([]);
  });
  it("keeps to the app's words", () => {
    // The glossary of i18n.test.ts, which does not see these strings.
    const banned: Array<[Parameters<typeof commandString>[1], RegExp]> = [
      ["ko", /pane|작업공간/i], ["ja", /ペイン/], ["zh", /窗格|代理/], ["hi", /पेन/],
      ["tr", /bölme/i], ["vi", /(?<![\p{L}])ô(?![\p{L}])|\bkhung\b|tác tử/iu],
    ];
    for (const [lang, re] of banned) {
      expect(commandStringKeys.filter((k) => re.test(commandString(k, lang)!)), lang).toEqual([]);
    }
  });
  it("offers the everyday ones first, the rest by name", () => {
    const first = (agent: "claude" | "codex" | "agy"): string[] =>
      rank(commandList(COMMANDS[agent], []), "/").map((m) => m.command.name);
    expect(first("claude").slice(0, 11)).toEqual([
      "/clear", "/compact", "/model", "/effort", "/context", "/usage", "/resume", "/code-review", "/init", "/config", "/help",
    ]);
    const rest = first("codex").slice(first("codex").indexOf("/init") + 1, -2);
    expect(first("codex").slice(-2).sort()).toEqual(["/exit", "/logout"]);
    expect(rest.filter((n) => n !== "/config")).toEqual(rest.filter((n) => n !== "/config").sort((a, b) => a.localeCompare(b)));
  });
  it("never starts a short prefix on a way out, when there is another", () => {
    const top = (word: string): string => rank(commandList(COMMANDS.claude, []), word)[0].command.name;
    for (const word of ["/", "/e", "/ex", "/l", "/lo", "/log"]) {
      expect(["/exit", "/logout"], word).not.toContain(top(word));
    }
    expect([top("/exit"), top("/quit"), top("/logout"), top("/logo")]).toEqual(["/exit", "/exit", "/logout", "/logout"]);
  });
  it("knows which commands only the terminal shows", () => {
    const how = (agent: "claude" | "codex" | "agy", text: string): string => route(commandList(COMMANDS[agent], []), text);
    for (const text of ["/cost", "/usage", "/status", "/help", "/context", "/doctor", "/theme", "/resume", "/fast"]) {
      expect(how("claude", text), text).toBe("screen");
    }
    for (const text of ["/clear", "/compact", "/model x", "/effort high", "/init", "/review", "/resume x", "/fast on"]) {
      expect(how("claude", text), text).toBe("send");
    }
    expect([how("codex", "/review"), how("codex", "/init"), how("agy", "/usage")]).toEqual(["screen", "send", "screen"]);
  });
  it("names every built-in once per CLI", () => {
    for (const list of Object.values(COMMANDS)) {
      const all = list.map((b) => b.name);
      expect(all.length).toBeGreaterThan(40);
      expect(new Set(all).size).toBe(all.length);
    }
  });
});

let hint: CommandHint;
let input: HTMLTextAreaElement;
let agent: string | null;
let fetches: number;
let list: Promise<ChatCommand[]>;
let models: ReturnType<typeof vi.fn>;

const options = (): HTMLElement[] => [...hint.popup.querySelectorAll<HTMLElement>('[role="option"]')];
const shown = (): string[] => options().map((o) => o.querySelector(".chat-cmd__name")!.textContent!);
const chosen = (): string | undefined =>
  options().find((o) => o.getAttribute("aria-selected") === "true")?.querySelector(".chat-cmd__name")!.textContent!;
const type = (text: string): void => {
  input.value = text;
  input.setSelectionRange(text.length, text.length);
  input.dispatchEvent(new Event("input"));
};
const press = (key: string, init: KeyboardEventInit = {}): boolean =>
  hint.keydown(new KeyboardEvent("keydown", { key, cancelable: true, ...init }));
const flush = (): Promise<void> => vi.advanceTimersByTimeAsync(0).then(() => undefined);

beforeEach(() => {
  vi.useFakeTimers();
  const root = document.createElement("div");
  const anchor = document.createElement("div");
  input = document.createElement("textarea");
  anchor.appendChild(input);
  root.appendChild(anchor);
  document.body.appendChild(root);
  agent = "claude";
  fetches = 0;
  list = Promise.resolve([]);
  models = vi.fn(() => true);
  hint = new CommandHint({
    input,
    anchor,
    root,
    commands: () => (fetches++, list),
    agent: () => agent,
    openModels: models as unknown as () => boolean,
    table,
  });
  root.append(hint.popup, hint.hint);
  input.focus();
});
afterEach(() => {
  hint.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("command suggestions", () => {
  it("opens on a leading slash and ties the box to the list", () => {
    type("hi /");
    expect(hint.isOpen).toBe(false);
    type("/");
    expect(shown()).toEqual(["/clear", "/model", "/effort", "/add-dir", "/memory"]);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(options()[0].id);
    type("/zz");
    expect(hint.isOpen).toBe(false);
    agent = "shell";
    type("/");
    expect(hint.isOpen).toBe(false);
  });

  it("moves with wrapping and accepts with Tab or Enter", () => {
    type("/m");
    press("ArrowUp");
    expect(chosen()).toBe("/memory");
    press("ArrowDown");
    expect(chosen()).toBe("/model");
    expect(press("Enter")).toBe(true);
    expect(input.value).toBe("/model ");
    expect(input.selectionStart).toBe(7);
    type("/mem");
    expect(press("Tab")).toBe(true);
    expect(input.value).toBe("/memory");
    expect(hint.isOpen).toBe(false);
    // The second Enter is the composer's.
    expect(press("Enter")).toBe(false);
  });

  it("lets Enter send a command written out", () => {
    type("/clear");
    expect(hint.isOpen).toBe(true);
    expect(press("Enter")).toBe(false);
    type("/reset");
    expect(press("Enter")).toBe(false);
  });

  it("leaves keys alone during composition and with modifiers", () => {
    type("/m");
    expect(press("Enter", { isComposing: true })).toBe(false);
    expect(press("ArrowUp", { keyCode: 229 })).toBe(false);
    expect(press("Enter", { shiftKey: true })).toBe(false);
    expect(input.value).toBe("/m");
  });

  it("closes on Escape, keeping the key, until the word changes", () => {
    type("/m");
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    const outside = vi.fn();
    document.body.addEventListener("keydown", outside);
    input.addEventListener("keydown", (ev) => hint.keydown(ev), { once: true });
    input.dispatchEvent(e);
    document.body.removeEventListener("keydown", outside);
    expect([hint.isOpen, e.defaultPrevented]).toEqual([false, true]);
    expect(outside).not.toHaveBeenCalled();
    input.dispatchEvent(new Event("keyup"));
    expect(hint.isOpen).toBe(false);
    type("/me");
    expect(hint.isOpen).toBe(true);
  });

  it("offers fixed values and hints the arguments", () => {
    type("/effort ");
    expect(shown()).toEqual(["low", "medium", "high"]);
    // Nothing is chosen: Enter is the composer's.
    expect(chosen()).toBeUndefined();
    expect(press("Enter")).toBe(false);
    press("ArrowUp");
    expect(chosen()).toBe("high");
    press("Escape");
    type("/effort");
    type("/effort ");
    expect(hint.hint.textContent).toBe("/effort [low|medium|high]");
    type("/effort me");
    press("Tab");
    expect(input.value).toBe("/effort medium");
    expect(hint.isOpen).toBe(false);
    type("/add-dir x");
    expect(hint.isOpen).toBe(false);
    expect(hint.hint.hidden).toBe(false);
  });

  it("accepts on click and highlights on hover without taking focus", () => {
    type("/m");
    options()[1].dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    expect(chosen()).toBe("/memory");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    options()[1].dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    options()[1].click();
    expect(input.value).toBe("/memory");
  });

  it("adds the user's own when they arrive, keeping the chosen row", async () => {
    let arrive!: (c: ChatCommand[]) => void;
    list = new Promise((r) => (arrive = r));
    type("/m");
    press("ArrowDown");
    arrive(own);
    await flush();
    expect(shown()).toEqual(["/model", "/memory", "/me:model"]);
    expect(chosen()).toBe("/memory");
    expect(options()[2].querySelector(".chat-cmd__tag")!.textContent).toBe("plugin");
    expect(options()[0].querySelector(".chat-cmd__tag--screen")).not.toBeNull();
    type("/me");
    expect(fetches).toBe(1);
    await vi.advanceTimersByTimeAsync(COMMANDS_TTL_MS);
    type("/m");
    expect(fetches).toBe(2);
  });

  it("does not let a late list replace a command written out", async () => {
    let arrive!: (c: ChatCommand[]) => void;
    list = new Promise((r) => (arrive = r));
    type("/me");
    arrive([{ name: "/me", description: "", args: "", source: "user" }]);
    await flush();
    expect(chosen()).toBe("/me");
    expect(press("Enter")).toBe(false);
  });

  it("draws a long list a part at a time", async () => {
    list = Promise.resolve(
      Array.from({ length: 250 }, (_, n): ChatCommand => ({ name: `/z${String(n).padStart(3, "0")}`, description: "", args: "", source: "user" })),
    );
    type("/z");
    await flush();
    expect(options()).toHaveLength(ROWS_AT_ONCE);
    hint.popup.dispatchEvent(new Event("scroll"));
    expect(options()).toHaveLength(ROWS_AT_ONCE * 2);
    press("ArrowUp");
    expect(options()).toHaveLength(250);
    expect(chosen()).toBe("/z249");
    expect(options().filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(1);
  });

  it("never takes letters found here and there on Enter", () => {
    type("/mry");
    expect(shown()).toEqual(["/memory"]);
    expect(chosen()).toBeUndefined();
    expect(press("Enter")).toBe(false);
    expect(input.value).toBe("/mry");
    // Chosen by hand, or with Tab, it is taken.
    press("ArrowDown");
    expect(press("Enter")).toBe(true);
    expect(input.value).toBe("/memory");
    type("/mry");
    press("Tab");
    expect(input.value).toBe("/memory");
    // A part of a name is a prefix too.
    type("/dir");
    expect(chosen()).toBe("/add-dir");
  });

  it("stays closed for a box nobody is in", () => {
    input.blur();
    type("/m");
    expect(hint.isOpen).toBe(false);
  });

  it("opens the model popover, or says the terminal is needed", () => {
    expect(hint.route("/model")).toBe("models");
    expect(models).toHaveBeenCalledOnce();
    models.mockReturnValue(false);
    expect(hint.route("/model")).toBe("screen");
    expect(hint.route("/model opus")).toBe("send");
    expect(hint.route("/memory")).toBe("screen");
  });
});
