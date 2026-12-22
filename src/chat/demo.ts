// Dev server only (`/src/chat/demo.html`; vite builds index.html alone): the
// chat view over a fake host, for screenshots. Query: ?theme=light, ?w=320,
// ?state=menu|working (default working), ?open=1 opens some cards, ?dir=rtl.

import "../style.css";
import type { ChatItem, ToolKind, ChatDiff } from "./host";
import { createChatView } from "./ChatView";
import { FakeHost, page, peekReply } from "./fakeHost";

const query = new URLSearchParams(location.search);
if (query.get("theme") === "light") document.documentElement.dataset.theme = "light";
if (query.get("dir")) document.documentElement.dir = query.get("dir")!;

const now = Date.now();
let line = 0;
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

const host = new FakeHost();
host.replies.push({ state: "ok", page: page(items, { start: 0, end: line + 1, older: true }) });
const menu = query.get("state") === "menu";
host.phaseNow = menu ? "waiting" : "working";
host.queued = ["then bump the version"];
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

const view = createChatView("demo", host);
const frame = document.createElement("div");
const width = query.get("w");
frame.style.cssText = `height:100vh;margin:0 auto;${width ? `width:${Number(width)}px;border-inline:1px solid var(--border)` : ""}`;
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

