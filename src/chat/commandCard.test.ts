// @vitest-environment jsdom
// Cards for commands: routing, the resume and auto-compact cards, the rows the
// transcript draws and how sent commands settle.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem, ChatReply, ChatSession, ChatViewHandle } from "./host";
import { createChatView, POLL_IDLE_MS } from "./ChatView";
import { clearDrafts } from "./composer";
import { commandList, route } from "./commandMatch";
import { COMMANDS } from "./commandTable";
import { buildRows, reconcile, type Pending } from "./chatModel";
import { FakeHost, page, peekReply } from "./fakeHost";
import { chatStrings } from "../i18n/chatStrings";
import { ALL_LANGS, setLang } from "../i18n/i18n";

const ID = (n: number): string => `0198c0de-0000-7000-8000-${String(n).padStart(12, "0")}`;
const session = (n: number, over: Partial<ChatSession> = {}): ChatSession =>
  ({ id: ID(n), title: `Talk ${n}`, at_ms: Date.now() - n * 60_000, current: false, ...over });
const user = (id: string, text = "hi", ts = 1000): ChatItem => ({ id, role: "user", text, ts_ms: ts });
const say = (id: string, ts = 2000): ChatItem => ({ id, role: "assistant", text: "answer", ts_ms: ts });
const command = (id: string, name: string, args = "", ts = 3000): ChatItem =>
  ({ id, role: "command", text: args ? `${name} ${args}` : name, ts_ms: ts, command: { name, args } });
const output = (id: string, text: string, ts = 3000, more = false): ChatItem =>
  ({ id, role: "output", text, ts_ms: ts, more });
const compact = (id: string, before = 0, after = 0): ChatItem =>
  ({ id, role: "compact", text: "", ts_ms: 3000, compact: { trigger: "auto", before, after } });
const ok = (items: ChatItem[], over = {}): ChatReply => ({ state: "ok", page: page(items, over) });

let host: FakeHost;
let view: ChatViewHandle;
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => view.element.querySelector<T>(sel)!;
const all = (sel: string): HTMLElement[] => [...view.element.querySelectorAll<HTMLElement>(sel)];
const flush = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const input = (): HTMLTextAreaElement => $<HTMLTextAreaElement>(".chat-composer__input");
const key = (el: Element, k: string): void => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
};
const enter = async (text: string): Promise<void> => {
  input().focus();
  input().value = text;
  input().setSelectionRange(text.length, text.length);
  input().dispatchEvent(new Event("input"));
  key(input(), "Enter");
  await flush();
};
const sent = (): unknown[] => host.calls.filter((c) => c[0] === "send").map((c) => c[1]);
const terminals = (): number => host.calls.filter((c) => c[0] === "showTerminal").length;
const card = (): HTMLElement => $(".chat-card");
const rows = (): HTMLButtonElement[] => all(".chat-card__row") as HTMLButtonElement[];

async function start(replies: ChatReply[] = [ok([user("0.0")])]): Promise<void> {
  host.replies.push(...replies);
  view = createChatView("card", host);
  document.body.appendChild(view.element);
  view.setShown(true);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  host.phaseNow = "ready";
  clearDrafts();
  setLang("en");
});
afterEach(() => {
  view?.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("command card routing", () => {
  const how = (agent: "claude" | "codex" | "agy", text: string): string => route(commandList(COMMANDS[agent], []), text);
  it("takes the bare commands, and only those", () => {
    expect([how("claude", "/resume"), how("claude", "/continue"), how("codex", "/resume")]).toEqual(["resume", "resume", "resume"]);
    expect(how("claude", "/autocompact")).toBe("autocompact");
    expect([how("claude", `/resume ${ID(1)}`), how("codex", `/resume ${ID(1)}`), how("claude", "/autocompact auto")])
      .toEqual(["send", "send", "send"]);
    expect([how("agy", "/resume"), how("agy", "/switch")]).toEqual(["screen", "screen"]);
  });
});

describe("resume card", () => {
  it("lists, marks the present one, moves with the arrows and sends the choice", async () => {
    host.sessionList = [session(1, { current: true }), session(2, { title: "<b>x</b>" }), session(3), session(4, { id: "1; rm -rf" })];
    await start();
    await enter("/resume");
    expect([sent(), input().value, card().hidden]).toEqual([[], "", false]);
    expect(rows().map((r) => r.querySelector(".chat-card__title")!.textContent)).toEqual(["Talk 1", "<b>x</b>", "Talk 3"]);
    expect(rows()[0].getAttribute("aria-current")).toBe("true");
    expect(rows()[0].getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(rows()[1]);
    key(rows()[1], "ArrowDown");
    expect(document.activeElement).toBe(rows()[2]);
    key(rows()[2], "ArrowDown");
    expect(document.activeElement).toBe(rows()[1]);
    rows()[0].click();
    expect(sent()).toEqual([]);
    rows()[1].click();
    await flush();
    expect([sent(), card().hidden, terminals()]).toEqual([[`/resume ${ID(2)}`], true, 0]);
    expect(document.activeElement).toBe(input());
  });

  it("closes on Escape and gives the focus back", async () => {
    host.sessionList = [session(2)];
    await start();
    await enter("/resume");
    key(rows()[0], "Escape");
    expect([card().hidden, document.activeElement === input(), host.calls.some((c) => c[0] === "interrupt")])
      .toEqual([true, true, false]);
  });

  it("does not pull back focus that leaves by itself", async () => {
    host.sessionList = [session(2)];
    await start();
    await enter("/resume");
    const elsewhere = document.body.appendChild(document.createElement("button"));
    elsewhere.focus();
    expect([card().hidden, document.activeElement === elsewhere]).toEqual([true, true]);
  });

  it("says when it is loading, empty or failed, and offers the terminal's list", async () => {
    let fail!: (e: unknown) => void;
    host.sessionReply = new Promise((_, no) => (fail = no));
    await start();
    await enter("/resume");
    const state = (): string => $(".chat-card__state").textContent!;
    expect(state()).toBe("Loading…");
    fail(new Error("no"));
    await flush();
    expect(state()).toBe("The list could not be read.");
    key(card(), "Escape");
    host.sessionReply = null;
    await enter("/resume");
    expect(state()).toContain("No conversations");
    $(".chat-card__terminal").click();
    await flush();
    expect([sent(), terminals(), card().hidden]).toEqual([["/resume"], 1, true]);
  });

  it("keeps a choice that could not be sent", async () => {
    host.sessionList = [session(2)];
    host.outcome = "blocked";
    await start();
    await enter("/resume");
    rows()[0].click();
    await flush();
    expect(input().value).toBe(`/resume ${ID(2)}`);
    expect($(".chat-composer__note").hidden).toBe(false);
  });

  it("drops a list that arrives for a card opened before", async () => {
    let late!: (v: ChatSession[]) => void;
    host.sessionReply = new Promise((done) => (late = done));
    await start();
    await enter("/resume");
    key(card(), "Escape");
    host.sessionReply = null;
    host.sessionList = [session(2)];
    await enter("/resume");
    late([session(9)]);
    await flush();
    expect(rows().map((r) => r.querySelector(".chat-card__title")!.textContent)).toEqual(["Talk 2"]);
  });

  const dialogs: [string, ReturnType<typeof peekReply> & { dialog?: string[] }][] = [
    ["menu", peekReply({ menu_id: "m1", question: ["Run it?"], menu: [{ n: 1, label: "Yes", selected: true, input: false }] })],
    ["screen dialog", { ...peekReply(), dialog: ["Continue?"] }],
  ];
  it.each(dialogs)("gets out of the way of a %s, sending nothing", async (_, peek) => {
    host.sessionList = [session(2)];
    await start();
    input().value = "";
    await enter("/resume");
    host.peekNow = peek;
    host.phaseNow = "waiting";
    host.change();
    await flush(200);
    expect([card().hidden, document.activeElement === input(), sent(), input().value]).toEqual([true, true, [], ""]);
    // Typed while it is there: the text stays, no card over the dialog.
    await enter("/resume");
    expect([card().hidden, sent(), input().value]).toEqual([true, [], "/resume"]);
    expect($(".chat-composer__note").hidden).toBe(false);
  });

  it("waits for the next message on codex, also after a queued choice", async () => {
    host.agentName = "codex";
    host.sessionList = [session(2)];
    host.outcome = "queued";
    await start([ok([user("0.0", "old")], { agent: "codex" })]);
    await enter("/resume");
    rows()[0].click();
    await flush();
    expect($(".chat-list").textContent).toContain("old");
    host.delivered = { n: 1, text: `/resume ${ID(2)}` };
    host.change();
    await flush(200);
    expect($(".chat-list").textContent).toBe("");
    expect($(".chat-empty").textContent).toContain("after the first message");
  });
});

describe("auto-compact card", () => {
  it("sends Auto or digits only", async () => {
    await start();
    await enter("/autocompact");
    expect(card().hidden).toBe(false);
    $(".chat-card__auto").click();
    await flush();
    await enter("/autocompact");
    const field = $<HTMLInputElement>(".chat-card__number");
    const set = $<HTMLButtonElement>(".chat-card__set");
    expect(set.disabled).toBe(true);
    field.value = "12a,000; x";
    field.dispatchEvent(new Event("input"));
    expect(field.value).toBe("12000");
    key(field, "Enter");
    await flush();
    expect(sent()).toEqual(["/autocompact auto", "/autocompact 12000"]);
    expect(card().hidden).toBe(true);
  });
});

describe("command rows", () => {
  const kinds = (items: ChatItem[]): string[] => buildRows(items, "ready").map((r) => r.type);
  it("joins a command with its output, leaves a lone output and draws a divider", () => {
    const list = buildRows([output("1.0", "lone"), command("2.0", "/cost"), output("3.0", "a"), output("3.1", "b"), compact("4.0")], "ready");
    expect(list.map((r) => r.type)).toEqual(["output", "command", "compact"]);
    expect(list[1].type === "command" && list[1].outputs.map((o) => o.text)).toEqual(["a", "b"]);
  });
  it("does not stretch a turn's time, and a command starts its own", () => {
    const list = buildRows([user("0.0"), say("1.0"), command("2.0", "/cost", "", 3_600_000), output("3.0", "x", 3_600_000)], "ready");
    const footer = list.find((r) => r.type === "footer");
    expect(footer?.type === "footer" && footer.ms).toBe(1000);
    expect(list.map((r) => r.type)).toEqual(["user", "assistant", "footer", "command"]);
    expect(kinds([user("0.0"), compact("1.0"), say("2.0")])).toEqual(["user", "compact", "assistant", "footer"]);
  });
  const sending = (text: string): Pending => ({ id: 1, text, attachments: 0, at: 0, after: "0.0", idle: true });
  it("settles a sent command by its item, /compact also by the divider", () => {
    const left = (text: string, item: ChatItem): number => reconcile([sending(text)], [item], 1).length;
    expect(left("/review x", command("5.0", "/code-review", "x"))).toBe(0);
    expect(left("/deploy", command("5.0", "/ops:deploy"))).toBe(0);
    expect(left("/cost", command("5.0", "/context"))).toBe(1);
    expect(left("/compact", compact("5.0"))).toBe(0);
    expect(left("/init", compact("5.0"))).toBe(1);
    expect(left("compact it", compact("5.0"))).toBe(1);
    expect(left("please run", command("5.0", "/init", "please run"))).toBe(1);
  });

  it("draws the card, folds long output and shows the whole of it", async () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    host.detailReply = { result: "ok", text: `${long}\n<img src=x>`, truncated: false };
    await start([ok([command("1.0", "/context", "all"), output("2.0", long, 3000, true), compact("3.0", 367_000, 52_000), compact("4.0", 0, 9)])]);
    expect($(".chat-command__line").textContent).toBe("/context all");
    expect($(".chat-command__out").textContent).not.toContain("line 29");
    $(".chat-command [data-action='more']").click();
    await flush();
    expect($(".chat-command__out").textContent).toContain("<img src=x>");
    expect($(".chat-command img")).toBeNull();
    const [first, second] = all(".chat-compact");
    expect(first.getAttribute("role")).toBe("separator");
    expect(first.textContent).toBe("Conversation compacted · 367k → 52k");
    expect(first.getAttribute("aria-label")).toBe("Conversation compacted · 367k → 52k");
    expect(second.textContent).toBe("Conversation compacted");
  });

  it("joins an output that arrives later, or a command from an older page", async () => {
    await start([ok([output("20.0", "out")], { start: 20, end: 30, older: true })]);
    expect($(".chat-command__line")).toBeNull();
    host.replies.push(ok([command("10.0", "/cost")], { start: 10, end: 20 }));
    $(".chat-older").click();
    await flush();
    expect(all(".chat-command").length).toBe(1);
    expect($(".chat-command__line").textContent).toBe("/cost");
    host.replies.push(ok([output("30.0", "more")], { start: 30, end: 40 }));
    await flush(POLL_IDLE_MS);
    expect($(".chat-command").textContent).toContain("more");
  });

  it("shows a bubble for a recorded command and says compacting while it runs", async () => {
    await start([ok([user("0.0")], { start: 0, end: 100 })]);
    await enter("/status");
    expect($(".chat-msg--pending")).toBeNull();
    host.replies.push(ok([], { start: 100, end: 100 }));
    await enter("/compact");
    expect($(".chat-msg--pending").textContent).toContain("/compact");
    host.phaseNow = "working";
    host.change();
    await flush(200);
    expect($(".chat-status__text").textContent).toBe("Compacting…");
    host.replies.push(ok([compact("100.0", 1000, 500)], { start: 100, end: 200 }));
    await flush(POLL_IDLE_MS);
    expect($(".chat-msg--pending")).toBeNull();
    expect($(".chat-status__text").textContent).toBe("Working");
  });

  it("says compacting for a recorded command with no divider before it", async () => {
    host.phaseNow = "working";
    const item = { ...command("1.0", "/compact"), command: { name: "compact", args: "" } };
    await start([ok([user("0.0"), item])]);
    await flush(700);
    expect($(".chat-status__text").textContent).toBe("Compacting…");
    view.dispose();
    document.body.replaceChildren();
    await start([ok([compact("0.5"), item])]);
    await flush(700);
    expect($(".chat-status__text").textContent).toBe("Working");
  });

  it("has the new strings in every language", () => {
    const keys = Object.keys(chatStrings).filter((k) => /^chat\.(resume|compact|command)\./.test(k));
    expect(keys.length).toBeGreaterThan(10);
    for (const k of keys) for (const { code } of ALL_LANGS) expect(chatStrings[k][code], `${k}:${code}`).toBeTruthy();
  });
});

const call = (id: string, c: string, ts = 6000): ChatItem =>
  ({ id, role: "tool", text: "edit", ts_ms: ts, tool: { call: c, name: "Edit", kind: "edit", more: false } });

describe("a command the CLI never records", () => {
  const status = (): string => $(".chat-status__text").textContent!;
  const bubbles = (): string[] => all(".chat-msg--pending").map((e) => e.textContent!);
  const toolState = (): string | undefined => $(".chat-tool")?.dataset.state;
  const footers = (): number => all(".chat-turn").length;
  const work = async (phase: "working" | "ready"): Promise<void> => {
    host.phaseNow = phase;
    host.change();
    await flush(200);
  };
  const arrives = async (items: ChatItem[], from: number): Promise<void> => {
    host.replies.push(ok(items, { start: from, end: from + 100 }));
    await flush(POLL_IDLE_MS);
  };
  const begin = (items = [user("0.0")]): Promise<void> => start([ok(items, { start: 0, end: 100 })]);

  it("goes once a later turn is recorded, and never ends that turn", async () => {
    await begin();
    await enter("/rename x");
    expect(bubbles().length).toBe(1);
    await enter("question");
    await work("working");
    const now = Date.now();
    await arrives([user("100.0", "question", now), call("101.0", "c1", now + 5000)], 100);
    expect(bubbles()).toEqual([]);
    expect([status(), toolState(), footers()]).toEqual(["Working", "running", 0]);
  });

  it("does not end the turn while it is still pending", async () => {
    await begin([user("0.0"), call("1.0", "c1")]);
    await work("working");
    expect(toolState()).toBe("running");
    host.agentName = "claude";
    host.phaseNow = "ready";
    host.change();
    await flush(200);
    await enter("/rename x");
    await work("working");
    expect([bubbles().length, toolState(), footers()]).toEqual([1, "running", 0]);
  });

  it("is not kept alive by the agent working", async () => {
    await begin();
    await enter("/rename x");
    await work("working");
    await flush(70_000);
    expect(bubbles()).toEqual([]);
  });

  it.each([
    ["unrecorded", [] as ChatItem[]],
    ["recorded", [command("100.0", "/compact")]],
  ])("drops /compact on Stop (%s), then a question works normally", async (_, record) => {
    await begin();
    await enter("/compact");
    await work("working");
    if (record.length) await arrives(record, 100);
    expect(status()).toBe("Compacting…");
    $(".chat-composer__stop").click();
    await flush();
    expect([bubbles(), sent()]).toEqual([[], ["/compact"]]);
    await work("ready");
    await enter("question");
    await work("working");
    expect(status()).toBe("Working");
    expect(bubbles().join()).not.toContain("/compact");
  });

  it("keeps a long /compact until its divider", async () => {
    await begin();
    await enter("/compact");
    await work("working");
    await flush(300_000);
    expect([bubbles().length, status()]).toEqual([1, "Compacting…"]);
    await arrives([compact("100.0", 1000, 500)], 100);
    expect([bubbles(), status()]).toEqual([[], "Working"]);
  });

  it("drops /compact with the turn that ran it", async () => {
    await begin();
    await enter("/compact");
    await work("working");
    await work("ready");
    expect(bubbles()).toEqual([]);
  });

  it("keeps a queued /compact through the turn before it", async () => {
    await begin();
    await work("working");
    host.outcome = "queued";
    await enter("/compact");
    await work("ready");
    host.delivered = { n: 1, text: "/compact" };
    host.change();
    await flush(200);
    expect(bubbles().length).toBe(1);
    await work("working");
    expect(status()).toBe("Compacting…");
    await work("ready");
    expect(bubbles()).toEqual([]);
  });

  const bubble = (id: number, text: string, after = "0.0", at = 1000): Pending =>
    ({ id, text, attachments: 0, at, after, idle: true });
  it("settles by a later turn, but not by the record of an earlier message", () => {
    const left = (pending: Pending[], ...items: ChatItem[]): number[] =>
      reconcile(pending, items, 2000).map((p) => p.id);
    expect(left([bubble(2, "/rename x")], user("1.0", "next", 1500))).toEqual([]);
    expect(left([bubble(1, "a"), bubble(2, "/rename x")], user("1.0", "a", 1500))).toEqual([2]);
    // Sent before the first page: what was already there is not a later turn.
    expect(left([bubble(2, "/rename x", "")], user("1.0", "old", 500))).toEqual([2]);
    expect(left([bubble(2, "/rename x", "")], user("1.0", "new", 1500))).toEqual([]);
  });

  it("counts the time to live of a command from the send, of a message from the last work", () => {
    const left = (text: string): number => reconcile([bubble(1, text, "0.0", 0)], [], 600_000, 599_000).length;
    expect([left("/rename x"), left("/tmp/x is broken"), left("fix it")]).toEqual([0, 1, 1]);
  });

  it("counts a command as a later turn for an old unfinished tool", () => {
    const list = buildRows([user("0.0"), call("1.0", "c1"), command("2.0", "/init")], "working");
    const tool = list.find((r) => r.type === "tools");
    expect(tool?.type === "tools" && tool.tools[0].state).toBe("done");
  });
});

describe("searching command output", () => {
  const find = async (query: string): Promise<number> => {
    const field = $<HTMLInputElement>(".chat-search__input");
    field.value = query;
    field.dispatchEvent(new Event("input"));
    await flush();
    return all(".chat-hit").length;
  };
  it("looks at the items' own text: folded lines yes, the button label no", async () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    await start([ok([command("1.0", "/context"), output("2.0", long), output("3.0", "lone", 3000, true)])]);
    expect($(".chat-command [data-action='more']")).not.toBeNull();
    expect([await find("line 29"), await find("show all"), await find("/context")]).toEqual([1, 0, 1]);
  });
});

describe("Codex's partial list", () => {
  const open = async (agent: "claude" | "codex", list: ChatSession[]): Promise<void> => {
    host.agentName = agent;
    host.sessionList = list;
    await start([ok([user("0.0")], { agent })]);
    await enter("/resume");
  };
  const note = (): string => card().querySelector(".chat-card__note")?.textContent ?? "";

  it("says so under the list", async () => {
    await open("codex", [session(2)]);
    expect(note()).toContain("Only recent conversations");
    expect($(".chat-card__list .chat-card__note")).toBeNull();
  });

  it("does not claim there is none when the list is empty", async () => {
    await open("codex", []);
    expect($(".chat-card__state").textContent).toContain("No recent conversations");
    expect(note()).toContain("Only recent conversations");
  });

  it("says nothing of the kind for Claude", async () => {
    await open("claude", [session(2)]);
    expect(note()).toBe("");
  });
});

describe("a language change with a card open", () => {
  it("keeps the typed count, the selection and the focus", async () => {
    await start();
    await enter("/autocompact");
    const before = $<HTMLInputElement>(".chat-card__number");
    before.focus();
    before.value = "12000";
    before.dispatchEvent(new Event("input"));
    before.setSelectionRange(1, 3);
    setLang("ko");
    await flush();
    const field = $<HTMLInputElement>(".chat-card__number");
    expect(field).not.toBe(before);
    expect([card().hidden, field.value, field.selectionStart, field.selectionEnd]).toEqual([false, "12000", 1, 3]);
    expect(document.activeElement).toBe(field);
    expect($<HTMLButtonElement>(".chat-card__set").disabled).toBe(false);
  });

  it("keeps the focused conversation", async () => {
    host.sessionList = [session(2), session(3)];
    await start();
    await enter("/resume");
    key(rows()[0], "ArrowDown");
    setLang("ko");
    await flush();
    expect(document.activeElement).toBe(rows()[1]);
    expect(rows().map((r) => r.tabIndex)).toEqual([-1, 0]);
  });
});
