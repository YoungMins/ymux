// Dev server only (`/src/chat/demo.html`; vite builds index.html alone): the
// chat view over a fake host, for screenshots. Query: ?theme=light, ?w=320,
// ?state=menu|working|ready (default working), ?open=1 opens some cards,
// ?dir=rtl, ?h=250, ?lang=de. Model control: ?agent=claude|codex|agy, ?pop=1
// opens it, ?models=empty|unknown|unset|none (list unread, nothing known, no
// effort known, chip hidden). Subagents: ?subs=none hides them, ?sub=1 opens
// one, ?subpop=1 opens the button's list. ?lang=ko has a Korean conversation
// with every kind of row. ?at=<selector> scrolls to one, ?scale=0.72 draws at a
// canvas zoom, ?focus=<selector> focuses, ?type= fills the message box.
// Command cards: ?card=resume|autocompact, ?sessions=loading|empty|fail|many.
// ?rows=commands adds command cards and compaction dividers; ?compacting=1
// sends /compact (with the default ?state=working, after the queue chip).
// ?history=1 puts a long tool-heavy turn and two days of older pages before the
// conversation: scroll up a little for the prompt bar, which pages them in.

import "../style.css";
import type { ChatItem, ToolKind, ChatDiff, ModelState } from "./host";
import { setLang } from "../i18n/i18n";
import { applyAppearance } from "../appearance/appearance";
import { createChatView } from "./ChatView";
import { FakeHost, page, peekReply } from "./fakeHost";

const query = new URLSearchParams(location.search);
applyAppearance(query.get("theme") ?? "dark");
if (query.get("dir")) document.documentElement.dir = query.get("dir")!;

if (query.get("lang")) setLang(query.get("lang") as Parameters<typeof setLang>[0]);

const agent = query.get("agent") ?? "claude";
const levels = ["low", "medium", "high", "xhigh", "max"];
const model = (id: string, label: string, efforts: string[], default_effort = "medium") => ({ id, label, efforts, default_effort });
const CATALOG: Record<string, ModelState["models"]> = {
  claude: [
    model("claude-fable-5-2", "Fable 5.2", levels, "high"),
    model("claude-opus-5-6", "Opus 5.6", levels, "high"),
    model("claude-sonnet-5-6", "Sonnet 5.6", levels, "medium"),
    model("claude-haiku-5-5", "Haiku 5.5", [], ""),
    ...["Opus 5.5", "Sonnet 5.5", "Fable 5.1", "Opus 5", "Sonnet 5", "Opus 4.8", "Sonnet 4.6", "Haiku 4.5", "Opus 4.6", "Sonnet 4.5", "Opus 4.5", "Opus 4.1"].map(
      (label) => ({ ...model(`claude-${label.toLowerCase().replace(/[ .]/g, "-")}`, label, levels, "high"), older: true }),
    ),
  ],
  codex: [
    model("gpt-6.1-codex", "GPT-6.1 Codex", ["low", "medium", "high", "xhigh", "ultra"]),
    model("gpt-6.1-codex-mini", "GPT-6.1 Codex mini", ["low", "medium", "high"]),
  ],
  agy: [
    model("gemini-4-neon", "Gemini 4 Neon", ["low", "high"], "high"),
    model("gemini-4-flash", "Gemini 4 Flash", [], ""),
  ],
};
function modelState(): ModelState | null {
  const kind = query.get("models");
  const models = CATALOG[agent] ?? CATALOG.claude;
  if (kind === "none") return null;
  // ?model=<id> runs that one (an older one opens the list expanded).
  const first = models.find((m) => m.id === query.get("model")) ?? models[agent === "claude" ? 1 : 0];
  const effort = kind === "unset" ? "" : (query.get("effort") ?? "high");
  const current = { id: first.id, label: first.label, effort, source: "conversation" as const };
  return { agent, models: kind === "empty" ? [] : models, current: kind === "unknown" ? null : current, turn: "t1" };
}

const now = Date.now();
/// Ids are line offsets; with ?history=1 there is room for older pages below.
const FIRST = query.get("history") ? 1_000_000 : 0;
let line = FIRST;
const id = (): string => `${(line += 100)}.0`;
const msg = (role: "user" | "assistant", text: string, ago: number): ChatItem => ({ id: id(), role, text, ts_ms: now - ago });
const tool = (
  call: string,
  name: string,
  kind: ToolKind,
  text: string,
  extra: Partial<NonNullable<ChatItem["tool"]>> = {},
): ChatItem => ({ id: id(), role: "tool", text, ts_ms: now - 30_000, tool: { call, name, kind, more: false, ...extra } });
const result = (call: string, preview: string, ok = true, diff?: ChatDiff, more = false): ChatItem => ({
  id: `${(line += 100)}.40`,
  role: "result",
  text: "",
  ts_ms: now - 25_000,
  result: { call, ok, preview, lines: preview.split("\n").length, diff, more },
});

const diff: ChatDiff = {
  added: 4,
  removed: 2,
  truncated: false,
  hunks: [
    {
      old_start: 41,
      new_start: 41,
      lines: [
        " export function nextDelay(attempt: number): number {",
        "-  return 1000 * attempt;",
        "-}",
        "+  const base = Math.min(30_000, 500 * 2 ** attempt);",
        "+  // Full jitter keeps reconnecting clients apart.",
        "+  return Math.random() * base;",
        "+}",
        " ",
      ],
    },
  ],
};

const todos = [
  { text: "Read the reconnect code", status: "completed" as const },
  { text: "Add exponential backoff with jitter", status: "completed" as const },
  { text: "Cover it with tests", status: "in_progress" as const },
  { text: "Update the changelog", status: "pending" as const },
];

const items: ChatItem[] = [
  msg("user", "The reconnect hammers the server when it restarts. Can you add backoff?", 120_000),
  msg("assistant", "I'll look at how reconnects are scheduled first.", 110_000),
  tool("a", "Grep", "search", "setTimeout.*reconnect"),
  result("a", "src/net/socket.ts:88:    setTimeout(() => this.reconnect(), nextDelay(n));"),
  tool("b", "Read", "read", "src/net/backoff.ts", { path: "/repo/src/net/backoff.ts" }),
  result("b", "export function nextDelay(attempt: number): number {\n  return 1000 * attempt;\n}"),
  tool("p", "TodoWrite", "todo", "4 items", { todos }),
  tool("c", "Edit", "edit", "src/net/backoff.ts", { path: "/repo/src/net/backoff.ts" }),
  result("c", "The file has been updated.", true, diff),
  tool("d", "Bash", "shell", "npx vitest run src/net"),
  result("d", "FAIL src/net/backoff.test.ts\n  expected 2000 to be less than 1000\n1 failed, 6 passed", false, undefined, true),
  msg(
    "assistant",
    [
      "The old delay grew **linearly** with no cap. The new one is exponential with *full jitter*:",
      "",
      "```ts",
      "const base = Math.min(30_000, 500 * 2 ** attempt);",
      "return Math.random() * base;",
      "```",
      "",
      "| attempt | old | new (max) |",
      "|---|---|---|",
      "| 1 | 1 s | 1 s |",
      "| 4 | 4 s | 8 s |",
      "| 8 | 8 s | 30 s |",
      "",
      "One test still asserts the old value; I'm updating it. See [the notes](https://example.com/backoff).",
    ].join("\n"),
    40_000,
  ),
  msg("user", "Good. Also run the whole suite.", 20_000),
  tool("e", "Write", "write", "src/net/backoff.test.ts", { path: "/repo/src/net/backoff.test.ts" }),
  result("e", "File created.", true, { added: 12, removed: 0, truncated: false, hunks: [] }),
  tool("f", "Agent", "agent", "Check the changelog format"),
  result("f", "Uses Keep a Changelog."),
  tool("g", "Bash", "shell", "pnpm test"),
];

const ko: ChatItem[] = [
  msg("user", "greet.js가 빈 이름을 받으면 이상하게 나와. 고치고 테스트도 돌려줘.", 300_000),
  msg("assistant", "먼저 파일과 호출하는 곳을 확인하겠습니다.", 290_000),
  tool("k0", "Glob", "search", "src/**/*.js"),
  result("k0", "src/greet.js\nsrc/index.js"),
  tool("k1", "Grep", "search", "greet\\("),
  result("k1", "src/index.js:12"),
  tool("k2", "Read", "read", "src/greet.js", { path: "/repo/src/greet.js" }),
  result("k2", "export function greet(name) {}"),
  tool("k3", "Edit", "edit", "src/net/backoff.ts", { path: "/repo/src/net/backoff.ts" }),
  result("k3", "The file has been updated.", true, diff),
  tool("k4", "Bash", "shell", "NODE_ENV=test npm test -- greet --reporter=dot"),
  result("k4", "FAIL src/greet.test.js > 빈 이름은 '손님'으로 부른다\n  expected '안녕, !' to be '안녕, 손님!'\n1 failed, 6 passed", false, undefined, true),
  msg(
    "assistant",
    [
      "`greet`가 빈 이름을 처리하도록 고쳤습니다. 원인은 `name.trim()`을 부르기 전에 값이 있는지 확인하지 않은 것이고, `src/greet.js`와 [관련 문서](https://example.com)를 함께 보면 이해하기 쉽습니다.",
      "",
      "## 바뀐 점",
      "",
      "- 빈 문자열과 공백은 **손님**으로 부릅니다.",
      "- 이름 앞뒤의 공백을 지웁니다.",
      "",
      "```js",
      "// 이름이 없으면 손님으로 부른다",
      "export function greet(name = \"\") {",
      "  const who = name.trim() || \"손님\";",
      "  return { text: `안녕, ${who}!`, length: 42 };",
      "}",
      "```",
      "",
      "| 경우 | 입력 | 이전 결과 | 새 결과 | 시간(ms) |",
      "|---|---|---|---|--:|",
      "| 빈 문자열 | `\"\"` | 안녕, ! | 안녕, 손님! | 0.8 |",
      "| 공백 | `\"  \"` | 안녕,   ! | 안녕, 손님! | 1.2 |",
      "| 이름 | `\"민수\"` | 안녕, 민수! | 안녕, 민수! | 10.4 |",
      "| 긴 이름 | `\"Alexandra\"` | 안녕, Alexandra! | 안녕, Alexandra! | 11.0 |",
      "",
      "직접 확인하려면:",
      "",
      "```bash",
      "# 테스트만 다시 실행",
      "cd ~/repo && npm test -- greet --watch | tee \"$HOME/out.log\"",
      "```",
    ].join("\n"),
    200_000,
  ),
  ...["src/greet.js", "src/greet.test.js", "src/index.js", "src/net/socket.ts", "docs/guide/ko/인사말.md", "package.json", "CHANGELOG.md", "README.md"].flatMap((f, i) => [
    tool(`kf${i}`, "Edit", "edit", f, { path: `/repo/${f}` }),
    result(`kf${i}`, "ok", true, { added: 3 + i * 7, removed: i, truncated: false, hunks: [] }),
  ]),
  msg("user", "좋아. 이제 전체 테스트를 실행해줘.", 60_000),
  tool("k8", "TodoWrite", "todo", "TodoWrite", { todos }),
  tool("k9", "Task", "agent", "변경 기록 형식 확인"),
  result("k9", "Keep a Changelog 형식"),
  tool("k10", "Bash", "shell", "pnpm test"),
];

const host = new FakeHost();
const running = (id: string, name: string, task: string, ago: number, status: "working" | "waiting" = "working") =>
  ({ id, name, task, model: "claude-sonnet-5-6", status, started_ms: now - ago, ended_ms: 0 });
const finished = (id: string, name: string, task: string, took: number) =>
  ({ id, name, task, model: "claude-haiku-5-5", status: "done" as const, started_ms: now - 600_000, ended_ms: now - 600_000 + took });
host.subagentList =
  query.get("subs") === "none"
    ? []
    : [
        running("a1", "Explore", "Find every place that schedules a reconnect", 95_000),
        running("a2", "executor", "Add exponential backoff with full jitter", 42_000),
        running("a3", "test-engineer", "Cover the delay function with tests", 12_000, "waiting"),
        finished("b1", "Explore", "Read the socket code", 31_000),
        finished("b2", "Explore", "Check the changelog format", 12_000),
        finished("b3", "code-reviewer", "Review the diff", 140_000),
        finished("b4", "writer", "Draft the release note", 22_000),
        finished("b5", "Explore", "Look for other retry loops", 48_000),
      ];
host.subRead = (pos) => ({
  state: "ok",
  page:
    pos.after === undefined
      ? page(
          [
            msg("user", "Find every place that schedules a reconnect.", 95_000),
            tool("s1", "Grep", "search", "reconnect\\("),
            result("s1", "src/net/socket.ts:88\nsrc/net/stream.ts:41"),
            msg("assistant", "There are two: `socket.ts` and `stream.ts`. Only the first one backs off.", 50_000),
          ],
          { conv: "s1", start: 0, end: 10_000 },
        )
      : page([], { conv: "s1", start: pos.after, end: pos.after }),
});
const shown = query.get("lang") === "ko" ? ko : items;
const history = FIRST > 0;
const HOUR = 3_600_000;
const olderPages: ChatItem[][] = [];
if (history) {
  const turn = (role: "user" | "assistant" | "tool", text: string, ago: number, at: number): ChatItem =>
    role === "tool"
      ? { ...tool(`h${at}`, "Bash", "shell", text), id: `${at}.0`, ts_ms: now - ago }
      : { id: `${at}.0`, role, text, ts_ms: now - ago };
  const calls = (from: number, ago: number): ChatItem[] =>
    Array.from({ length: 30 }, (_, i) => turn("tool", `npx vitest run src/net/case-${from + i * 100}.test.ts`, ago, from + i * 100));
  olderPages.push(
    [
      turn("user", "Yesterday's first ask: set up the reconnect tests.", 27 * HOUR, 1000),
      turn("assistant", "Done. The harness is in `src/net/testing.ts`.", 27 * HOUR, 2000),
      turn("user", "Now go through every socket test and make it deterministic.\nTake your time.", 26 * HOUR, 3000),
    ],
    calls(100_000, 25 * HOUR),
    calls(200_000, 2 * HOUR),
    calls(300_000, HOUR),
  );
}
const startOf = (items: ChatItem[]): number => Number(items[0].id.split(".")[0]);
host.idle = (pos) => {
  if (pos.before === undefined) return { state: "ok", page: page([], { conv: "c1", start: pos.after, end: pos.after }) };
  const found = [...olderPages].reverse().find((p) => startOf(p) < pos.before!);
  const start = found ? startOf(found) : 0;
  return {
    state: "ok",
    page: page(found ?? [], { start, end: pos.before, older: found !== undefined && found !== olderPages[0] }),
  };
};
host.replies.push({
  state: "ok",
  page: page(shown, { start: FIRST, end: line + 1, older: true }),
});
const menu = query.get("state") === "menu";
host.agentName = agent;
const korean = query.get("lang") === "ko";
host.commandList = [
  { name: "/deploy", description: korean ? "스테이징에 배포하고 상태 확인" : "Deploy to staging and check health", args: "[env]", source: "project" },
  { name: "/standup", description: korean ? "어제 한 일 정리" : "Summarize yesterday's work", args: "", source: "user" },
  { name: "/ship:pr", description: korean ? "PR 만들기" : "Open a pull request", args: "[title]", source: "plugin" },
  { name: agent === "codex" ? "$review-notes" : "/review-notes", description: korean ? "리뷰 메모 작성" : "Write review notes", args: "", source: "skill" },
];
host.modelState = modelState();
host.phaseNow = menu ? "waiting" : query.get("state") === "ready" ? "ready" : "working";
host.queued = query.get("state") === "ready" ? [] : ["then bump the version"];
host.peekNow = menu
  ? peekReply({
      menu_id: "m1",
      question: ["Do you want to run this command?", "pnpm test"],
      menu: [
        { n: 1, label: "Yes", selected: true, input: false },
        { n: 2, label: "Yes, and don't ask again for pnpm", selected: false, input: false },
        { n: 3, label: "No, and tell Claude what to do differently", selected: false, input: true },
      ],
    })
  : peekReply({ lines: ["> pnpm test", "", " RUN  v3.2.7", " ✓ src/net/socket.test.ts (9)", " ⠙ src/net/backoff.test.ts"] });

const sessions = query.get("sessions");
const titles = [
  "Add exponential backoff to the reconnect loop",
  "greet.js가 빈 이름을 받으면 이상하게 나오는 문제 고치기",
  "<img src=x onerror=alert(1)> markup stays text",
  "A very long title that goes on and on about refactoring the whole network layer until it no longer fits on one line at any width",
  "إصلاح إعادة الاتصال",
];
host.sessionList = Array.from({ length: sessions === "many" ? 30 : sessions === "empty" ? 0 : 5 }, (_, i) => ({
  id: `0198c0de-0000-7000-8000-${String(i).padStart(12, "0")}`,
  title: titles[i % titles.length],
  at_ms: now - [30_000, 900_000, 7_200_000, 90_000_000, 3_000_000_000][i % 5] - i * 1000,
  current: i === 0,
}));
if (sessions === "loading") host.sessionReply = new Promise(() => undefined);
if (sessions === "fail") {
  host.sessionReply = Promise.reject(new Error("demo"));
  host.sessionReply.catch(() => undefined);
}
if (query.get("rows") === "commands") {
  const at = () => ({ ts_ms: now - 15_000 });
  const commandItem = (name: string, args = ""): ChatItem => ({
    id: id(), role: "command", text: args ? `${name} ${args}` : name, command: { name, args }, ...at(),
  });
  const outputItem = (text: string): ChatItem => ({ id: id(), role: "output", text, ...at() });
  const divider = (before: number, after: number): ChatItem => ({
    id: id(), role: "compact", text: "", compact: { trigger: "auto", before, after }, ...at(),
  });
  const first = host.replies[0];
  if (first && !(first instanceof Promise) && first.state === "ok") {
    first.page.items.push(
      commandItem("/model", "opus"),
      outputItem("Set model to Opus 5.6"),
      divider(367_000, 52_000),
      commandItem("/compact"),
      outputItem("Compacted"),
      commandItem("/context", "all"),
      outputItem(Array.from({ length: 30 }, (_, i) => `Memory file ${i + 1}: ~/.claude/rules/rule-${i + 1}.md  ${120 + i} tokens`).join("\n")),
      divider(0, 0),
      commandItem("/init"),
    );
    first.page.end = line + 1;
  }
}
const view = createChatView("demo", host);
if (query.get("scale")) view.setFontSize(13 * Number(query.get("scale")));
const frame = document.createElement("div");
const width = query.get("w");
const height = query.get("h");
frame.style.cssText = `height:${height ? `${Number(height)}px` : "100vh"};margin:0 auto;${width ? `width:${Number(width)}px;border-inline:1px solid var(--border)` : ""}`;
frame.appendChild(view.element);
document.body.style.margin = "0";
document.body.appendChild(frame);
view.setShown(true);
if (query.get("open")) {
  setTimeout(() => {
    for (const card of view.element.querySelectorAll<HTMLElement>(".chat-tool")) {
      const text = card.textContent ?? "";
      if (text.includes("backoff.ts") && text.includes("+4")) card.querySelector<HTMLButtonElement>(".chat-tool__head")?.click();
    }
  }, 300);
}

if (query.get("pop")) setTimeout(() => view.element.querySelector<HTMLButtonElement>(".chat-model__chip")?.click(), 500);
if (query.get("sub") || query.get("subpop")) {
  setTimeout(() => {
    const click = (sel: string): void => view.element.querySelector<HTMLButtonElement>(sel)?.click();
    if (!view.element.querySelector<HTMLElement>(".chat-subs-btn")!.hidden) click(".chat-subs-btn");
    if (query.get("sub")) click('.chat-subs__row[data-id="a1"]');
  }, 500);
}
const late = (key: string, run: (value: string) => void): void => {
  const value = query.get(key);
  if (value) setTimeout(() => run(value), 900);
};
late("type", (text) => {
  const input = view.element.querySelector<HTMLTextAreaElement>(".chat-composer__input")!;
  input.focus();
  input.value = text;
  input.dispatchEvent(new Event("input"));
  // ?keys=ArrowDown,Enter presses them after the text.
  for (const key of query.get("keys")?.split(",") ?? []) {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  }
});
late("at", (sel) => view.element.querySelector(sel)?.scrollIntoView({ block: "start" }));
late("focus", (sel) => view.element.querySelector<HTMLElement>(sel)?.focus());
late("card", (kind) => {
  const input = view.element.querySelector<HTMLTextAreaElement>(".chat-composer__input")!;
  input.focus();
  input.value = `/${kind}`;
  input.dispatchEvent(new Event("input"));
  view.element.querySelector<HTMLButtonElement>(".chat-composer__send")!.click();
});
late("compacting", () => {
  const input = view.element.querySelector<HTMLTextAreaElement>(".chat-composer__input")!;
  input.value = "/compact";
  input.dispatchEvent(new Event("input"));
  view.element.querySelector<HTMLButtonElement>(".chat-composer__send")!.click();
});
