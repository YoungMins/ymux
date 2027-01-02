// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem, ChatReply, ChatViewHandle, SendOutcome } from "./host";
import { createChatView, POLL_IDLE_MS } from "./ChatView";
import { clearDrafts } from "./composer";
import { FakeHost, page, peekReply } from "./fakeHost";
import { chatStrings } from "../i18n/chatStrings";
import { ALL_LANGS } from "../i18n/i18n";
import { renderInto } from "./markdownView";
import * as markdown from "../editor/markdown";

const user = (id: string, text = "hi"): ChatItem => ({ id, role: "user", text, ts_ms: 1000 });
const say = (id: string, text = "answer"): ChatItem => ({ id, role: "assistant", text, ts_ms: 2000 });
const call = (id: string, c: string): ChatItem => ({
  id,
  role: "tool",
  text: "npm test",
  ts_ms: 1500,
  tool: { call: c, name: "Bash", kind: "shell", path: "/x/a.ts", more: true },
});
const ok = (items: ChatItem[], over = {}): ChatReply => ({ state: "ok", page: page(items, over) });

let host: FakeHost;
let view: ChatViewHandle;

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => view.element.querySelector<T>(sel)!;
const all = (sel: string): HTMLElement[] => [...view.element.querySelectorAll<HTMLElement>(sel)];
const flush = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const next = async (): Promise<void> => flush(POLL_IDLE_MS);
const enter = (init: KeyboardEventInit = {}): void => {
  $("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
};
const type = (text: string): void => {
  const t = $<HTMLTextAreaElement>("textarea");
  t.value = text;
  t.dispatchEvent(new Event("input"));
};
const sends = (): unknown[][] => host.calls.filter((c) => c[0] === "send");

async function start(replies: ChatReply[] = []): Promise<void> {
  host.replies.push(...replies);
  view = createChatView("p1", host);
  document.body.appendChild(view.element);
  view.setShown(true);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  clearDrafts();
});
afterEach(() => {
  view?.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("chat view", () => {
  it("keeps nodes, selection state and open cards across updates", async () => {
    await start([ok([user("0.0"), call("10.0", "a")])]);
    const bubble = $(".chat-msg--user");
    const card = $(".chat-tool");
    const input = $("textarea");
    card.querySelector<HTMLElement>(".chat-tool__head")!.click();
    host.replies.push(
      ok([{ id: "100.40", role: "result", text: "", ts_ms: 3000, result: { call: "a", ok: true, preview: "fine", lines: 1, more: false } }, say("100.0")], { start: 100, end: 200 }),
    );
    await next();
    expect($(".chat-msg--user")).toBe(bubble);
    expect($(".chat-tool")).toBe(card);
    expect($("textarea")).toBe(input);
    expect(card.dataset.state).toBe("ok");
    expect(card.querySelector(".chat-tool__output pre")!.textContent).toBe("fine");
    expect(host.reads[1]).toEqual({ conv: "c1", after: 100 });
  });

  it("shows a failure closed, opens the file and fetches the rest", async () => {
    await start([
      ok([
        call("10.0", "a"),
        { id: "20.40", role: "result", text: "", ts_ms: 3000, result: { call: "a", ok: false, preview: "boom\nmore", lines: 2, more: true } },
      ]),
    ]);
    expect($(".chat-tool__error").textContent).toBe("boom");
    expect($(".chat-tool__error").hidden).toBe(false);
    $(".chat-tool__path").click();
    expect(host.calls).toContainEqual(["openFile", "/x/a.ts"]);
    $(".chat-tool__head").click();
    host.detailReply = { result: "ok", text: "the whole output", truncated: false };
    $(".chat-tool__more").click();
    await flush();
    expect(host.calls.filter((c) => c[0] === "detail").map((c) => c[2])).toEqual(["10.0", "20.40"]);
    expect($(".chat-tool__body").textContent).toContain("the whole output");
  });

  it("does not show a person the model's instructions after a stop", async () => {
    const preview = "The user doesn't want to proceed with this tool use. STOP what you are doing";
    await start([
      ok([call("10.0", "a"), { id: "20.40", role: "result", text: "", ts_ms: 3000, result: { call: "a", ok: false, preview, lines: 1, more: false } }]),
    ]);
    expect($(".chat-tool__error").textContent).not.toContain("STOP");
    $(".chat-tool__head").click();
    expect($(".chat-tool__body").textContent).not.toContain("STOP");
  });

  it("replaces the window for a newest page and drains while newer", async () => {
    await start([
      ok([user("0.0", "one")], { newer: true, end: 50 }),
      ok([], { start: 50, end: 4000, newer: true }),
      ok([say("4000.0", "two")], { start: 4000, end: 4100 }),
    ]);
    expect(host.reads.map((r) => r.after)).toEqual([undefined, 50, 4000]);
    expect(all(".chat-msg")).toHaveLength(2);
    host.replies.push(ok([say("9000.0", "newest")], { start: 9000, end: 9100 }));
    await next();
    expect(all(".chat-msg")).toHaveLength(1);
  });

  it("starts over when the conversation changes under a read in flight", async () => {
    let finish!: (r: ChatReply) => void;
    await start([ok([user("0.0", "old")])]);
    host.replies.push(new Promise<ChatReply>((r) => (finish = r)));
    await next();
    const reads = host.reads.length;
    host.change();
    await next();
    // One request at a time.
    expect(host.reads.length).toBe(reads);
    finish(ok([user("0.0", "fresh")], { conv: "c2" }));
    await flush();
    expect(all(".chat-bubble").map((b) => b.textContent)).toEqual(["fresh"]);
    expect(host.reads[host.reads.length - 1].conv).toBe("c2");
  });

  it("loads older without losing the place", async () => {
    await start([ok([user("100.0")], { start: 100, end: 200, older: true })]);
    const scroll = $(".chat-scroll");
    let height = 1000;
    Object.defineProperties(scroll, {
      scrollHeight: { get: () => height },
      clientHeight: { get: () => 200 },
    });
    scroll.scrollTop = 300;
    scroll.dispatchEvent(new Event("scroll"));
    host.replies.push(
      new Promise<ChatReply>((r) =>
        queueMicrotask(() => {
          height = 1000;
          r(ok([user("0.0")], { start: 0, end: 100 }));
        }),
      ),
    );
    const list = $(".chat-list");
    const insert = list.insertBefore.bind(list);
    list.insertBefore = <T extends Node>(n: T, ref: Node | null): T => {
      // Messages only: a day separator is a row too.
      if ((n as unknown as Element).classList.contains("chat-msg")) height += 500;
      return insert(n, ref) as T;
    };
    $(".chat-older").click();
    await flush();
    expect(host.reads[host.reads.length - 1]).toEqual({ conv: "c1", before: 100 });
    expect(scroll.scrollTop).toBe(800);
    expect(all(".chat-msg")).toHaveLength(2);
    expect($(".chat-pill").hidden).toBe(true);
    host.replies.push(ok([say("200.0")], { start: 200, end: 300 }));
    await next();
    expect($(".chat-pill").hidden).toBe(false);
    expect(scroll.scrollTop).toBe(800);
  });

  it("does not send on an IME Enter or Shift+Enter", async () => {
    await start();
    type("한글");
    enter({ isComposing: true });
    enter({ keyCode: 229 });
    enter({ shiftKey: true });
    await flush();
    expect(sends()).toEqual([]);
    enter();
    await flush();
    expect(sends()).toEqual([["send", "한글", []]]);
    expect($<HTMLTextAreaElement>("textarea").value).toBe("");
  });

  it("shows the message at once and drops it when the transcript has it", async () => {
    await start([ok([say("0.0")])]);
    let done!: (o: SendOutcome) => void;
    host.outcome = new Promise<SendOutcome>((r) => (done = r));
    type("do it");
    enter();
    enter();
    await flush();
    expect(sends()).toHaveLength(1);
    expect($(".chat-msg--pending .chat-bubble").textContent).toBe("do it");
    host.replies.push(ok([user("100.0", "do it")], { start: 100, end: 200 }));
    await next();
    expect(all(".chat-msg--pending")).toHaveLength(0);
    done("sent");
    await flush();
    expect(all(".chat-msg--user")).toHaveLength(1);
  });

  it.each(["blocked", "failed", "no-agent"] as const)("keeps the text when the send is %s", async (outcome) => {
    await start();
    host.outcome = outcome;
    type("keep me");
    enter();
    await flush();
    expect($<HTMLTextAreaElement>("textarea").value).toBe("keep me");
    expect($(".chat-composer__note").hidden).toBe(false);
    expect(all(".chat-msg--pending")).toHaveLength(0);
  });

  it("offers the terminal after a typed send, and keeps the draft per panel", async () => {
    await start();
    host.outcome = "typed";
    type("hello");
    enter();
    await flush();
    expect($<HTMLTextAreaElement>("textarea").value).toBe("");
    $(".chat-composer__note button").click();
    expect(host.calls).toContainEqual(["showTerminal"]);
    view.attach(["/tmp/a.png"]);
    type("draft");
    view.dispose();
    view = createChatView("p1", host);
    expect($<HTMLTextAreaElement>("textarea").value).toBe("draft");
    expect($(".chat-chips--files").textContent).toContain("a.png");
  });

  it("answers only what the host would accept, and keeps a half-typed answer", async () => {
    const menu = [
      { n: 1, label: "Yes", selected: true, input: false },
      { n: 2, label: "Type something", selected: false, input: true },
    ];
    host.phaseNow = "waiting";
    host.peekNow = peekReply({ menu, menu_id: "m1", question: ["Proceed?"], fill: true });
    await start();
    const [yes, other] = all(".chat-option") as HTMLButtonElement[];
    expect(other.disabled).toBe(true);
    const input = $<HTMLInputElement>(".chat-menu__input");
    input.value = "half";
    host.peekNow = { ...host.peekNow, menu_id: "m2" };
    await flush(1000);
    expect($(".chat-menu__input")).toBe(input);
    expect(input.value).toBe("half");
    yes.click();
    expect(host.calls).toContainEqual(["answer", 1, "Yes", "m2"]);
    expect(yes.disabled).toBe(true);
    expect($(".chat-banner").hidden).toBe(true);
  });

  it("sends no key without a menu: only the terminal is offered", async () => {
    host.phaseNow = "waiting";
    host.peekNow = peekReply({ blocked: "trust" });
    await start();
    expect($(".chat-menu").hidden).toBe(true);
    $(".chat-banner [data-action=terminal]").click();
    expect(host.calls.map((c) => c[0])).toEqual(["showTerminal"]);
  });

  it("shows the screen while working and interrupts from Stop", async () => {
    host.phaseNow = "working";
    host.peekNow = peekReply({ lines: ["compiling…"] });
    await start();
    expect($(".chat-status").hidden).toBe(false);
    expect($(".chat-status__screen").hidden).toBe(true);
    $(".chat-status__line button").click();
    expect($(".chat-status__screen").textContent).toBe("compiling…");
    $(".chat-composer__stop").click();
    expect(host.calls).toContainEqual(["interrupt"]);
  });

  it("gives a withdrawn prompt back to the empty box", async () => {
    host.phaseNow = "working";
    await start();
    type("fix the bug");
    enter();
    await flush();
    expect($(".chat-msg--pending")).not.toBeNull();
    host.restored = "fix the bug";
    $(".chat-composer__stop").click();
    await flush();
    const input = $<HTMLTextAreaElement>(".chat-composer__input");
    expect($(".chat-msg--pending")).toBeNull();
    expect([input.value, input.selectionStart]).toEqual(["fix the bug", 11]);
    expect($(".chat-list").textContent).not.toContain("Not sent");
  });

  it("marks a withdrawn prompt as not sent when something else is written", async () => {
    host.phaseNow = "working";
    await start();
    type("fix the bug");
    enter();
    await flush();
    type("another thing");
    host.restored = "fix the bug";
    $(".chat-composer__stop").click();
    await flush();
    expect($<HTMLTextAreaElement>(".chat-composer__input").value).toBe("another thing");
    expect($(".chat-msg--pending")).toBeNull();
    expect($(".chat-list").textContent).toContain("Not sent");
    enter();
    await flush();
    expect($(".chat-list").textContent).not.toContain("Not sent");
  });

  it("stops saying sending once the agent is idle and the transcript went on", async () => {
    host.phaseNow = "ready";
    await start([ok([user("0.0")], { start: 0, end: 100 })]);
    type("lost prompt");
    enter();
    await flush();
    expect($(".chat-msg--pending .chat-msg__meta")).not.toBeNull();
    host.replies.push(ok([say("100.0", "something else")], { start: 100, end: 200 }));
    await next();
    expect($(".chat-msg--pending .chat-bubble").textContent).toBe("lost prompt");
    expect($(".chat-msg--pending .chat-msg__meta")).toBeNull();
  });

  it("empties on /clear and stays empty until the next conversation", async () => {
    const old = ok([user("0.0"), say("10.0", "old answer")], { start: 0, end: 100 });
    await start([old]);
    host.replies.push(old, old);
    type("/clear");
    enter();
    await flush();
    await next();
    expect($(".chat-list").textContent).toBe("");
    // The file it left still grows by lines that are no message.
    host.replies.push(ok([user("0.0"), say("10.0", "old answer"), say("110.0", "read late")], { start: 0, end: 180 }));
    await next();
    expect($(".chat-list").textContent).toBe("");
    host.replies.push(ok([user("0.0", "fresh")], { conv: "c2", start: 0, end: 50 }));
    await next();
    expect($(".chat-list").textContent).toContain("fresh");
  });

  it("says when there is no agent or no conversation yet", async () => {
    host.agentName = null;
    host.phaseNow = "none";
    await start([{ state: "unbound" }]);
    expect($(".chat-banner").hidden).toBe(false);
    type("x");
    expect($<HTMLButtonElement>(".chat-composer__send").disabled).toBe(true);
    expect($(".chat-empty").hidden).toBe(false);
  });

  it("never shows the age of an old turn", async () => {
    host.phaseNow = "working";
    await start([ok([{ ...user("0.0"), ts_ms: Date.now() - 1_368_000 }])]);
    await flush(700);
    expect($(".chat-status__time").textContent).toBe("0s");
  });

  it("counts from when the host first saw it working, or a later message", async () => {
    host.phaseNow = "working";
    host.since = Date.now() - 300_000;
    await start([ok([{ ...user("0.0"), ts_ms: Date.now() - 900_000 }], { start: 0, end: 100 })]);
    await flush(700);
    expect($(".chat-status__time").textContent).toMatch(/^5m /);
    host.replies.push(ok([{ ...user("100.0"), ts_ms: Date.now() - 60_000 }], { start: 100, end: 200 }));
    await next();
    expect($(".chat-status__time").textContent).toMatch(/^1m /);
  });

  it("shows a delivered queued message as sending until the transcript has it", async () => {
    host.phaseNow = "working";
    host.queued = ["first", "second"];
    await start([ok([user("0.0")], { start: 0, end: 100 })]);
    expect($(".chat-msg--pending")).toBeNull();
    host.queued = ["second"];
    host.delivered = { n: 1, text: "first" };
    host.phaseNow = "ready";
    host.change();
    await flush(200);
    expect($(".chat-msg--pending .chat-bubble").textContent).toBe("first");
    host.replies.push(ok([user("100.0", "first")], { start: 100, end: 200 }));
    await next();
    expect($(".chat-msg--pending")).toBeNull();
  });

  it("makes no bubble for a message taken off the queue", async () => {
    host.phaseNow = "working";
    host.queued = ["first"];
    await start();
    $(".chat-chip button").click();
    host.change();
    await flush(200);
    expect(host.queued).toEqual([]);
    expect($(".chat-msg--pending")).toBeNull();
  });

  it("drops an unanswered bubble when there is no transcript to read", async () => {
    host.phaseNow = "ready";
    await start([{ state: "unbound" }]);
    host.idle = () => ({ state: "unbound" });
    type("never recorded");
    enter();
    await flush();
    expect($(".chat-msg--pending")).not.toBeNull();
    await flush(65_000);
    expect($(".chat-msg--pending")).toBeNull();
  });

  it("keeps a bubble for as long as the agent works, then gives it up", async () => {
    host.phaseNow = "working";
    await start([{ state: "unbound" }]);
    host.idle = () => ({ state: "unbound" });
    type("read this later");
    enter();
    await flush(300_000);
    expect($(".chat-msg--pending")).not.toBeNull();
    host.phaseNow = "ready";
    host.change();
    await flush(30_000);
    expect($(".chat-msg--pending")).not.toBeNull();
    await flush(35_000);
    expect($(".chat-msg--pending")).toBeNull();
  });

  it("restores a first prompt although the conversation appeared meanwhile", async () => {
    host.phaseNow = "working";
    await start([{ state: "unbound" }]);
    type("first ever");
    enter();
    await flush();
    let done!: (r: { restored: string }) => void;
    host.interrupt = () => new Promise((r) => (done = r));
    $(".chat-composer__stop").click();
    host.replies.push(ok([], { conv: "c1" }));
    await next();
    done({ restored: "first ever" });
    await flush();
    expect($<HTMLTextAreaElement>(".chat-composer__input").value).toBe("first ever");
    expect($(".chat-msg--pending")).toBeNull();
  });

  it("gives a cancelled send's text back, once and without a note", async () => {
    host.phaseNow = "ready";
    let done!: (outcome: SendOutcome) => void;
    await start();
    host.send = () => new Promise((r) => (done = r));
    type("stop me");
    enter();
    await flush();
    host.phaseNow = "working";
    host.change();
    await flush(200);
    host.restored = "stop me";
    $(".chat-composer__stop").click();
    await flush();
    done("stopped");
    await flush();
    expect($<HTMLTextAreaElement>(".chat-composer__input").value).toBe("stop me");
    expect($(".chat-msg--pending")).toBeNull();
    expect($(".chat-list").textContent).not.toContain("Not sent");
    expect($<HTMLElement>(".chat-composer [role=status]").hidden).toBe(true);
  });

  it("shows an option's description, and no working line beside the card", async () => {
    host.phaseNow = "working";
    host.peekNow = peekReply({
      menu_id: "m1",
      menu: [{ n: 1, label: "Yes", selected: true, input: false, detail: "Runs it once" } as never],
    });
    await start();
    expect($(".chat-option__detail").textContent).toBe("Runs it once");
    expect($(".chat-status").hidden).toBe(true);
  });

  it("shows the rows of a question it could not parse, and follows them", async () => {
    host.phaseNow = "working";
    host.peekNow = { ...peekReply({}), dialog: ["Pick one <b>", "  a) x"] } as never;
    await start();
    const rows = (): HTMLElement => $(".chat-banner__dialog");
    expect(rows().textContent).toBe("Pick one <b>\n  a) x");
    expect(rows().children).toHaveLength(0);
    expect($(".chat-status").hidden).toBe(true);
    host.peekNow = { ...peekReply({}), dialog: ["Now another"] } as never;
    host.change();
    await flush(200);
    expect(rows().textContent).toBe("Now another");
    host.peekNow = peekReply({});
    host.change();
    await flush(200);
    expect($(".chat-banner").hidden).toBe(true);
    expect($(".chat-status").hidden).toBe(false);
  });

  it("shows a plan open, as markdown, never folded away, and reads the whole of it", async () => {
    const plan: ChatItem = {
      id: "10.0",
      role: "tool",
      text: "ExitPlanMode",
      ts_ms: 1,
      tool: { call: "p", name: "ExitPlanMode", kind: "other", plan: "## Steps\n<img src=x onerror=alert(1)>", more: true },
    };
    const calls = [1, 2, 3, 4, 5].map((n) => call(`${10 + n}.0`, `c${n}`));
    host.detailReply = { result: "ok", text: "## Whole plan", truncated: false };
    await start([ok([user("0.0"), plan, ...calls])]);
    await flush(300);
    const box = (): HTMLElement => $(".chat-plan__content");
    expect($(".chat-plan").closest("[hidden]")).toBeNull();
    expect(box().hidden).toBe(false);
    expect(box().querySelector("[onerror]")).toBeNull();
    $('[data-action="plan"]').click();
    await flush(300);
    expect(box().textContent).toContain("Whole plan");
    $(".chat-plan__title").click();
    expect(box().hidden).toBe(true);
  });

  it("renders markdown inside an agent's own section tags", async () => {
    const answer = "<analysis>\n**Request**: see `greet.js`\n</analysis>\n\n<results>\n<files>\n- one\n</files>\n\n<details>\nkept as HTML\n</details>\n\n```\n<results>\n```";
    await start([ok([user("0.0"), say("10.0", answer)])]);
    await flush(300);
    const body = $(".chat-msg--assistant .chat-body");
    expect(body.querySelector("strong")!.textContent).toBe("Request");
    expect(body.querySelector("li")!.textContent).toBe("one");
    expect(body.textContent).toContain("<analysis>");
    expect(body.querySelector("details")).not.toBeNull();
    expect(body.querySelector("pre")!.textContent).toContain("<results>");
    expect(body.textContent).not.toContain("&lt;");
  });

  it("draws the result that arrives after Show all", async () => {
    host.phaseNow = "working";
    host.detailReply = { result: "ok", text: "the long command", truncated: false };
    await start([ok([call("10.0", "a")])]);
    $(".chat-tool__head").click();
    $(".chat-tool__more").click();
    await flush();
    expect($(".chat-tool__body").textContent).toContain("the long command");
    host.replies.push(
      ok([{ id: "100.40", role: "result", text: "", ts_ms: 3000, result: { call: "a", ok: true, preview: "arrived", lines: 1, more: false } }], { start: 100, end: 200 }),
    );
    await flush(700);
    expect($(".chat-tool__body").textContent).toContain("arrived");
  });

  it("finds text, also inside closed cards", async () => {
    await start([ok([user("0.0", "find the needle"), call("10.0", "a")])]);
    view.openSearch();
    const input = $<HTMLInputElement>(".chat-search__input");
    input.value = "npm";
    input.dispatchEvent(new Event("input"));
    expect($(".chat-hit--current")).toBe($(".chat-tool"));
    expect($(".chat-search__count").textContent).toBe("1/1");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(all(".chat-hit")).toHaveLength(0);
    expect($(".chat-search").hidden).toBe(true);
  });

  it("polls only while shown and leaves nothing behind", async () => {
    await start();
    view.setShown(false);
    const reads = host.reads.length;
    await flush(60_000);
    expect(host.reads.length).toBe(reads);
    view.setShown(true);
    host.change();
    view.dispose();
    await flush(60_000);
    expect(host.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("chat rendering", () => {
  it("lets no markdown fetch anything", () => {
    const box = document.createElement("div");
    const hostile = [
      "![remote](https://evil.test/a.png) ![local](pic.png)",
      '<picture><source srcset="https://evil.test/s.png"><img src="https://evil.test/i.png"></picture>',
      '<video poster="https://evil.test/p.png" src="https://evil.test/v.mp4"></video>',
      '<audio src="https://evil.test/a.mp3"></audio><input type="image" src="https://evil.test/x.png">',
      '<table background="https://evil.test/t.png"><tr><td>c</td></tr></table>',
      "```js\nconst a = 1;\n```",
    ].join("\n\n");
    renderInto(markdown, box, hostile, () => {});
    expect(box.querySelectorAll("[src], [srcset], [poster], [background], video, audio, source")).toHaveLength(0);
    expect(box.textContent).toContain("remote");
    expect(box.querySelector(".chat-code__lang")!.textContent).toBe("js");
  });

  it("opens file links and path-like inline code, and nothing else", async () => {
    await start([
      ok([
        say(
          "0.0",
          "[a](src/a.ts:12) [b](C:/r/b.ts) [c](d.rs:3) [u](//srv/x.ts) `lib/e.ts` `npm test`\n\n```\n[k](C:/k) src/f.ts\n```",
        ),
      ]),
    ]);
    await vi.waitFor(() => expect(all(".chat-md a").length).toBeGreaterThan(0));
    for (const a of all(".chat-md a")) a.click();
    expect(all("code.chat-path").map((c) => c.textContent)).toEqual(["lib/e.ts"]);
    $("code.chat-path").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(host.calls.filter((c) => c[0] === "openFile").map((c) => c[1])).toEqual([
      "src/a.ts",
      "C:/r/b.ts",
      "d.rs",
      "lib/e.ts",
    ]);
    expect($(".chat-code pre").textContent).toContain("[k](C:/k)");
  });

  it("says how far the plan is for a plan update without a summary", async () => {
    const plan: ChatItem = {
      ...call("10.0", ""),
      text: "TodoWrite",
      tool: { call: "", name: "TodoWrite", kind: "todo", more: false, todos: [{ text: "a", status: "completed" }] },
    };
    await start([ok([plan])]);
    expect($(".chat-tool__summary").textContent).not.toBe("TodoWrite");
  });

  it("has every chat string in all 13 languages with the same placeholders", () => {
    for (const [key, entry] of Object.entries(chatStrings)) {
      const holes = (s: string): string => [...s.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort().join();
      for (const { code } of ALL_LANGS) {
        expect(entry[code], `${key}:${code}`).toBeTruthy();
        expect(holes(entry[code]!), `${key}:${code}`).toBe(holes(entry.en!));
      }
    }
  });

  it("lists a turn's changed files, folding beyond six", async () => {
    const edit = (n: number): ChatItem => ({
      id: `${n}.0`,
      role: "tool",
      text: `Edit: /repo/f${n}.ts`,
      ts_ms: 1500,
      tool: { call: `e${n}`, name: "Edit", kind: "edit", path: `/repo/f${n}.ts`, more: false, diff: { hunks: [], added: n, removed: 0, truncated: false } },
    });
    const done = (n: number): ChatItem => ({ id: `${n}.40`, role: "result", text: "", ts_ms: 4000, result: { call: `e${n}`, ok: true, preview: "", lines: 0, more: false } });
    const edits = Array.from({ length: 9 }, (_, i) => i + 1).flatMap((n) => [edit(n), done(n)]);
    await start([ok([user("0.0"), ...edits, say("50.0")])]);
    const shown = (): HTMLElement[] => all(".chat-files__row").filter((r) => !r.hidden);
    expect(shown()).toHaveLength(6);
    expect(shown()[0].textContent).toContain("f1.ts");
    shown()[1].click();
    expect(host.calls).toContainEqual(["openFile", "/repo/f2.ts"]);
    $(".chat-files__more").click();
    expect(shown()).toHaveLength(9);
    expect(document.activeElement).toBe(shown()[6]);
    expect($(".chat-files__more")).toBeNull();
  });

  it("shows a tool's name and argument apart, its time, and only a failure in words", async () => {
    const bash = (id: string, c: string): ChatItem => ({ ...call(id, c), text: "Bash: npm test", tool: { call: c, name: "Bash", kind: "shell", more: false } });
    const end = (id: string, c: string, good: boolean): ChatItem => ({ id, role: "result", text: "", ts_ms: 3700, result: { call: c, ok: good, preview: "boom", lines: 1, more: false } });
    await start([ok([user("0.0"), bash("10.0", "a"), end("20.0", "a", true), bash("30.0", "b"), end("40.0", "b", false)])]);
    const [good, bad] = all(".chat-tool");
    expect(good.querySelector(".chat-tool__name")!.textContent).toBe("Bash");
    expect(good.querySelector(".chat-tool__summary")!.textContent).toBe("npm test");
    expect(good.querySelector(".chat-tool__time")!.textContent).toBe("2.2s");
    expect(good.querySelector(".chat-tool__state .chat-icon")).toBeNull();
    expect(bad.querySelector(".chat-tool__state")!.textContent).not.toBe("");
  });
});
