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
      height += 500;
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

  it("counts from the message when opened in the middle of a turn", async () => {
    host.phaseNow = "working";
    await start([ok([{ ...user("0.0"), ts_ms: Date.now() - 300_000 }])]);
    await flush(700);
    expect($(".chat-status__time").textContent).toMatch(/^5m /);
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
});
