// @vitest-environment jsdom
// jsdom has no layout: each row of the transcript is given 100px.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem, ChatReply, ChatViewHandle } from "./host";
import { createChatView, POLL_IDLE_MS } from "./ChatView";
import { HARD_MAX_ITEMS } from "./chatModel";
import { clearDrafts } from "./composer";
import { FakeHost, page } from "./fakeHost";
import { chatNavStrings } from "../i18n/chatNavStrings";

const NOON = new Date(2027, 0, 2, 12).getTime();
const user = (id: string, text: string): ChatItem => ({ id, role: "user", text, ts_ms: NOON });
const say = (id: string, text = "answer"): ChatItem => ({ id, role: "assistant", text, ts_ms: NOON });
const ok = (items: ChatItem[], over = {}): ChatReply => ({ state: "ok", page: page(items, over) });

let host: FakeHost;
let view: ChatViewHandle;

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => view.element.querySelector<T>(sel)!;
const all = (sel: string): HTMLElement[] => [...view.element.querySelectorAll<HTMLElement>(sel)];
const flush = async (ms = 100): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const bar = (): HTMLElement => $(".chat-prompt");
const barText = (): string => $(".chat-prompt__text").textContent!;
const scroller = (): HTMLElement => $(".chat-scroll");
const olderReads = (): number => host.reads.filter((r) => r.before !== undefined).length;
const rowAt = (id: string): number => $(`.chat-list > [data-item="${id}"]`).offsetTop;
const scrollTo = async (top: number): Promise<void> => {
  scroller().scrollTop = top;
  scroller().dispatchEvent(new Event("scroll"));
  await flush();
};

/// A window of `items` that begins at offset 1000, with more before it.
async function start(items: ChatItem[], over = {}): Promise<void> {
  host.replies.push(ok(items, { start: 1000, end: 2000, older: true, ...over }));
  view = createChatView("p1", host);
  document.body.appendChild(view.element);
  view.setShown(true);
  await flush();
  Object.defineProperties(scroller(), {
    scrollHeight: { configurable: true, get: () => 100_000 },
    clientHeight: { get: () => 200 },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      const list = this.parentElement;
      return list?.classList.contains("chat-list") ? [...list.children].indexOf(this) * 100 : 0;
    },
  });
  host = new FakeHost();
  clearDrafts();
});

afterEach(() => {
  view?.dispose();
  delete (HTMLElement.prototype as { offsetTop?: number }).offsetTop;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("prompt bar", () => {
  it("shows the prompt of what is read, only away from the end", async () => {
    await start([user("1000.0", "first\nsecond line"), say("1100.0"), user("1200.0", "later"), say("1300.0")]);
    expect(bar().hidden).toBe(true);
    await scrollTo(rowAt("1100.0"));
    expect(bar().hidden).toBe(false);
    expect(barText()).toBe("first");
    expect($(".chat-prompt__time").title).toContain("2027");
    expect(olderReads()).toBe(0);
    await scrollTo(100_000 - 200);
    expect(bar().hidden).toBe(true);
  });

  it("puts a clicked prompt under the bar, stays there, and moves on from it", async () => {
    await start([user("1000.0", "one"), say("1100.0"), user("1200.0", "two"), say("1300.0"), user("1400.0", "three")]);
    await scrollTo(rowAt("1300.0"));
    expect(barText()).toBe("two");
    $(".chat-prompt__go").click();
    expect(scroller().scrollTop).toBe(rowAt("1200.0"));
    // The next read renders again: the reader stays.
    host.replies.push(ok([say("2000.0")], { start: 2000, end: 2100 }));
    await flush(POLL_IDLE_MS);
    expect(scroller().scrollTop).toBe(rowAt("1200.0"));
    expect(barText()).toBe("two");
    $(".chat-prompt__bar [aria-label='Next message of mine']").click();
    await flush();
    expect(barText()).toBe("three");
  });

  it("pages older until the prompt is found", async () => {
    await start([say("1000.0")]);
    const pages: Record<number, ChatReply> = {
      1000: ok([say("900.0")], { start: 900, end: 1000, older: true }),
      // A line crossed in steps: nothing new, but the window moved.
      900: ok([], { start: 800, end: 900, older: true }),
      800: ok([user("700.0", "the ask"), say("750.0")], { start: 700, end: 800, older: true }),
    };
    host.idle = (pos) => (pos.before !== undefined ? pages[pos.before] : ok([], { start: pos.after, end: pos.after }));
    await scrollTo(100);
    expect(barText()).toBe("the ask");
    await flush(POLL_IDLE_MS * 2);
    expect(olderReads()).toBe(3);
  });

  it("stops at the cap and says so", async () => {
    await start([say("100000.0")], { start: 100_000 });
    host.idle = (pos) => {
      if (pos.before === undefined) return ok([], { start: pos.after, end: pos.after });
      const from = pos.before - 10_000;
      // Results with no call draw nothing: the count is what matters here.
      const filler = (i: number): ChatItem => ({ id: `${from + i}.0`, role: "result", text: "", ts_ms: 0 });
      return ok(Array.from({ length: 500 }, (_, i) => filler(i)), { start: from, end: pos.before, older: true });
    };
    await scrollTo(100);
    await flush(1000);
    expect(olderReads()).toBe(HARD_MAX_ITEMS / 500);
    expect(bar().hidden).toBe(false);
    expect(barText()).toBe(chatNavStrings["chat.nav.tooFar"].en);
    expect($(".chat-prompt__go").getAttribute("aria-disabled")).toBe("true");
    // Back at the end the window is trimmed; looking back is not tried again.
    await scrollTo(100_000 - 200);
    host.replies.push(ok([say("200000.0")], { start: 100_100, end: 200_100 }));
    host.replies.unshift(ok([], { start: 2000, end: 100_100 }));
    await flush(POLL_IDLE_MS * 2);
    await scrollTo(100);
    await flush(1000);
    expect(olderReads()).toBe(HARD_MAX_ITEMS / 500);
    expect(barText()).not.toBe(chatNavStrings["chat.nav.looking"].en);
  });

  it("does not ask again and again when the read fails", async () => {
    await start([say("1000.0")]);
    host.idle = (pos) => (pos.before !== undefined ? { state: "error" } : ok([], { start: pos.after, end: pos.after }));
    await scrollTo(100);
    await flush(POLL_IDLE_MS * 3);
    expect(olderReads()).toBe(1);
    expect(bar().hidden).toBe(true);
  });

  it.each(["the end", "a subagent", "a hidden view"])("stops looking at %s", async (where) => {
    host.subagentList = [{ id: "a1", name: "Explore", task: "look", model: "", status: "working", started_ms: NOON, ended_ms: 0 }];
    await start([say("1000.0")]);
    let answer!: (r: ChatReply) => void;
    const held = new Promise<ChatReply>((r) => (answer = r));
    host.idle = (pos) => ok([], { start: pos.after, end: pos.after });
    host.replies.push(held);
    await scrollTo(100);
    expect(barText()).toBe(chatNavStrings["chat.nav.looking"].en);
    if (where === "the end") await scrollTo(100_000 - 200);
    else if (where === "a subagent") {
      $(".chat-subs-btn").click();
      $(".chat-subs__row").click();
    } else view.setShown(false);
    answer(ok([say("900.0")], { start: 900, end: 1000, older: true }));
    await flush(POLL_IDLE_MS * 2);
    expect(olderReads()).toBe(1);
    expect(bar().hidden).toBe(true);
  });

  it("goes to an earlier prompt that has to be loaded first", async () => {
    await start([user("1000.0", "now"), say("1100.0")]);
    await scrollTo(rowAt("1100.0"));
    host.replies.push(ok([user("900.0", "before"), say("950.0")], { start: 900, end: 1000, older: false }));
    $(".chat-prompt__bar [aria-label='Previous message of mine']").click();
    await flush();
    expect(scroller().scrollTop).toBe(rowAt("900.0"));
    expect(barText()).toBe("before");
  });

  it("lists the prompts newest first, loads older ones, and gives focus back", async () => {
    await start([user("1000.0", "one"), user("1200.0", "two"), say("1300.0")]);
    await scrollTo(rowAt("1300.0"));
    const trigger = $(".chat-prompt__bar [aria-label='My messages']");
    trigger.click();
    const texts = (): (string | null)[] => all(".chat-prompt-pop__row .chat-prompt-pop__text").map((e) => e.textContent);
    expect(texts()).toEqual(["two", "one"]);
    expect(document.activeElement).toBe($(".chat-prompt-pop__row"));
    // The first older page has no prompt of the reader's: it goes on.
    host.replies.push(
      ok([say("900.0")], { start: 900, end: 1000, older: true }),
      ok([user("800.0", "zero")], { start: 800, end: 900, older: false }),
    );
    $(".chat-prompt-pop__more").click();
    await flush();
    expect(texts()).toEqual(["two", "one", "zero"]);
    expect(all(".chat-prompt-pop__more")).toHaveLength(0);
    expect($(".chat-prompt-pop").contains(document.activeElement)).toBe(true);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect($(".chat-prompt-pop").hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(host.calls).not.toContainEqual(["interrupt"]);
  });

  it("times the reader's messages and separates days, but not pending ones", async () => {
    await start([{ ...user("1000.0", "old"), ts_ms: NOON - 86_400_000 }, user("1100.0", "new"), { ...user("1200.0", "untimed"), ts_ms: 0 }]);
    expect(all(".chat-day").map((e) => e.textContent)).toEqual(["Yesterday", "Today"]);
    expect(all(".chat-msg__time")).toHaveLength(2);
    expect($(".chat-msg__time").title).toContain("2027");
    host.phaseNow = "ready";
    host.outcome = new Promise(() => undefined);
    $<HTMLTextAreaElement>("textarea").value = "pending";
    $<HTMLTextAreaElement>("textarea").dispatchEvent(new Event("input"));
    $("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    expect(all(".chat-msg--pending")).toHaveLength(1);
    expect(all(".chat-msg--pending time")).toHaveLength(0);
  });

  it("names a prompt that a trim dropped, and pages only when asked for it", async () => {
    await start([user("1000.0", "the old ask"), say("1100.0")]);
    const filler = (i: number): ChatItem => ({ id: `${2000 + i}.0`, role: "result", text: "", ts_ms: 0 });
    const long = Array.from({ length: 700 }, (_, i) => filler(i));
    host.replies.push(ok([...long, say("3000.0")], { start: 2000, end: 4000 }));
    await flush(POLL_IDLE_MS);
    await scrollTo(100);
    expect(barText()).toBe("the old ask");
    expect(olderReads()).toBe(0);
    host.replies.push(ok([user("1000.0", "the old ask"), say("1100.0")], { start: 1000, end: 2200, older: false }));
    $(".chat-prompt__go").click();
    await flush();
    expect(olderReads()).toBe(1);
    expect(scroller().scrollTop).toBe(rowAt("1000.0"));
  });

  it("keeps the place while paging back, and still reads new output", async () => {
    await start([say("1000.0", "here")]);
    Object.defineProperty(scroller(), "scrollHeight", {
      configurable: true,
      get: () => 10_000 + $(".chat-list").children.length * 100,
    });
    let answer!: (r: ChatReply) => void;
    host.idle = (pos) =>
      pos.before !== undefined
        ? ok([user("800.0", "the ask")], { start: 800, end: 900, older: false })
        : ok([], { start: pos.after, end: pos.after });
    host.replies.push(new Promise<ChatReply>((r) => (answer = r)));
    await scrollTo(100);
    const place = rowAt("1000.0") - scroller().scrollTop;
    await flush(POLL_IDLE_MS);
    const before = host.reads.length;
    answer(ok([say("900.0")], { start: 900, end: 1000, older: true }));
    await flush();
    // The poll that came due goes first, then the next older page.
    expect(host.reads.slice(before, before + 2).map((r) => (r.before === undefined ? "after" : "before"))).toEqual(["after", "before"]);
    expect(barText()).toBe("the ask");
    expect(rowAt("1000.0") - scroller().scrollTop).toBe(place);
  });

  it("moves on to the next prompt from above all of them", async () => {
    await start([say("1000.0"), say("1100.0"), user("1200.0", "the first loaded")]);
    host.idle = (pos) => (pos.before !== undefined ? new Promise(() => undefined) as never : ok([], { start: pos.after, end: pos.after }));
    await scrollTo(100);
    $(".chat-prompt__bar [aria-label='Next message of mine']").click();
    await flush();
    expect(scroller().scrollTop).toBe(rowAt("1200.0"));
    expect(barText()).toBe("the first loaded");
  });
});
