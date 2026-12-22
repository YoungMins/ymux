// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatItem, ChatReply, ChatSubagent, ChatViewHandle } from "./host";
import { createChatView, POLL_IDLE_MS } from "./ChatView";
import { clearDrafts } from "./composer";
import { FakeHost, page, peekReply } from "./fakeHost";
import { cardFits, clearCollapsed, elapsed, SUBS_POLL_MS } from "./subagentPanel";

const sub = (id: string, status: ChatSubagent["status"], over: Partial<ChatSubagent> = {}): ChatSubagent => ({
  id,
  name: id,
  task: `task of ${id}`,
  model: "",
  status,
  started_ms: 0,
  ended_ms: 0,
  ...over,
});
const user = (id: string, text: string): ChatItem => ({ id, role: "user", text, ts_ms: 1000 });
const say = (id: string, text: string): ChatItem => ({ id, role: "assistant", text, ts_ms: 2000 });
const ok = (items: ChatItem[], over = {}): ChatReply => ({ state: "ok", page: page(items, over) });

let host: FakeHost;
let view: ChatViewHandle;

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => view.element.querySelector<T>(sel)!;
const all = (sel: string): HTMLElement[] => [...view.element.querySelectorAll<HTMLElement>(sel)];
const flush = async (ms = 0): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
};
const card = (): HTMLElement => $(".chat-subs");
const toggle = (): HTMLButtonElement => $(".chat-subs-btn");
const pop = (): HTMLElement => $(".chat-subs-pop");
const row = (id: string): HTMLButtonElement => $(`.chat-subs__row[data-id="${id}"]`);
const rowIds = (sel: string): string[] => all(`${sel} .chat-subs__row`).map((r) => r.dataset.id!);
const texts = (): string[] => all(".chat-list .chat-bubble, .chat-list .chat-body").map((e) => e.textContent!.trim());
const escape = (el: Element): KeyboardEvent => {
  const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e;
};
/// A 1200px scroller holds the column and the card.
function widen(width = 1200): void {
  Object.defineProperty($(".chat-scroll"), "clientWidth", { configurable: true, value: width });
  view.setFontSize(13);
}
const scrollBox = (): HTMLElement => {
  const s = $(".chat-scroll");
  Object.defineProperty(s, "scrollHeight", { configurable: true, value: 2000 });
  Object.defineProperty(s, "clientHeight", { configurable: true, value: 300 });
  return s;
};

async function start(subs: ChatSubagent[] = [], items: ChatItem[] = [user("0.0", "main question")]): Promise<void> {
  host.subagentList = subs;
  host.replies.push(ok(items));
  view = createChatView("p1", host);
  document.body.appendChild(view.element);
  view.setShown(true);
  await flush();
}
async function open(id: string): Promise<void> {
  if (card().hidden) toggle().click();
  row(id).click();
  await flush();
}
const own = (): ChatReply => ok([user("0.0", "sub task"), say("10.0", "sub answer")], { conv: "s1" });

beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  host.subRead = (pos) => (pos.after === undefined ? own() : ok([], { conv: "s1", start: pos.after, end: pos.after }));
  clearDrafts();
  clearCollapsed();
});
afterEach(() => {
  view?.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("subagent list logic", () => {
  it("fits the card only beside the column", () => {
    expect(cardFits(1200, 676, 16, 195)).toBe(true);
    expect(cardFits(867, 676, 16, 195)).toBe(true);
    expect(cardFits(866, 676, 16, 195)).toBe(false);
    expect(cardFits(0, 0, 0, 195)).toBe(false);
  });
  it("times a subagent", () => {
    expect(elapsed(sub("a", "working"), 9000)).toBe("");
    expect(elapsed(sub("a", "working", { started_ms: 1000 }), 6000)).not.toBe("");
    expect(elapsed(sub("a", "done", { started_ms: 1000 }), 6000)).toBe("");
  });
});

describe("subagent panel", () => {
  it("shows nothing when there are none", async () => {
    await start([]);
    widen();
    expect([card().hidden, toggle().hidden, pop().hidden]).toEqual([true, true, true]);
  });

  it("is a card when wide and an icon when narrow or collapsed", async () => {
    await start([sub("a", "working")]);
    expect([card().hidden, toggle().hidden]).toEqual([true, false]);
    widen();
    expect([card().hidden, toggle().hidden]).toEqual([false, true]);
    expect(card().contains(row("a"))).toBe(true);
    $(".chat-subs__pin").click();
    expect([card().hidden, toggle().hidden]).toEqual([true, false]);
    widen(800);
    widen();
    expect(card().hidden).toBe(true);
    toggle().click();
    $(".chat-subs__pin").click();
    expect(card().hidden).toBe(false);
  });

  it("counts running ones on the icon, else the total", async () => {
    await start([sub("a", "working"), sub("b", "waiting"), sub("c", "done")]);
    expect($(".chat-subs-btn__badge").textContent).toBe("2");
    expect(toggle().getAttribute("aria-label")).toContain("2 running");
    host.subagentList = [sub("a", "done"), sub("b", "done"), sub("c", "done")];
    await flush(SUBS_POLL_MS + 1000);
    expect($(".chat-subs-btn__badge").textContent).toBe("3");
    expect($(".chat-subs-btn__badge").classList).toContain("chat-subs-btn__badge--idle");
  });

  it("lists running ones first and folds the finished", async () => {
    await start([sub("a", "working"), sub("b", "done"), sub("c", "done")]);
    expect(rowIds(".chat-subs__list:not(.chat-subs__list--finished)")).toEqual(["a"]);
    expect(rowIds(".chat-subs__list--finished")).toEqual(["b", "c"]);
    expect($(".chat-subs__list--finished").hidden).toBe(true);
    $(".chat-subs__fold").click();
    expect($(".chat-subs__list--finished").hidden).toBe(false);
    expect($(".chat-subs__fold").getAttribute("aria-expanded")).toBe("true");
    expect(row("a").querySelector(".chat-sr")!.textContent).toBe("Working");
  });

  it("leaves out a second line that only repeats the name", async () => {
    await start([
      sub("a", "working", { name: "Explorer", task: "explorer" }),
      sub("b", "working", { name: "Explorer the 2nd", task: "explorer" }),
      sub("c", "working", { name: "Explorer", task: "find the tests" }),
    ]);
    widen();
    await flush();
    expect(row("a").querySelector(".chat-subs__task")).toBeNull();
    expect(row("b").querySelector(".chat-subs__task")).toBeNull();
    expect(row("c").querySelector(".chat-subs__task")!.textContent).toBe("find the tests");
  });

  it("keeps a focused row across an update", async () => {
    await start([sub("a", "working"), sub("b", "working")]);
    widen();
    row("b").focus();
    host.subagentList = [sub("b", "working", { task: "new" }), sub("a", "working")];
    await flush(SUBS_POLL_MS + 1000);
    expect(rowIds(".chat-subs")).toEqual(["b", "a"]);
    expect(document.activeElement).toBe(row("b"));
  });

  it("opens as a popover that Escape closes", async () => {
    await start([sub("a", "working")]);
    toggle().click();
    expect(pop().hidden).toBe(false);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    const e = escape(row("a"));
    expect(e.defaultPrevented).toBe(true);
    expect(pop().hidden).toBe(true);
    expect(document.activeElement).toBe(toggle());
    toggle().click();
    $("textarea").dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(pop().hidden).toBe(true);
  });

  it("polls only while shown and something runs", async () => {
    await start([sub("a", "done")]);
    let reads = host.subagentReads;
    await flush(SUBS_POLL_MS * 3);
    expect(host.subagentReads).toBe(reads);
    host.subagentList = [sub("a", "working")];
    host.change();
    await flush(200);
    reads = host.subagentReads;
    await flush(SUBS_POLL_MS * 2 + 500);
    expect(host.subagentReads).toBeGreaterThan(reads);
    view.setShown(false);
    reads = host.subagentReads;
    await flush(SUBS_POLL_MS * 3);
    expect(host.subagentReads).toBe(reads);
  });

  it("clears the list for another conversation", async () => {
    await start([sub("a", "done")]);
    host.subagentList = [];
    host.replies.push(ok([], { conv: "c2" }));
    await flush(POLL_IDLE_MS);
    expect(toggle().hidden).toBe(true);
  });
});

describe("a subagent's conversation", () => {
  it("opens read-only and gives the conversation back as it was", async () => {
    await start([sub("a", "working")]);
    const s = scrollBox();
    const bubble = $(".chat-msg--user");
    const input = $<HTMLTextAreaElement>("textarea");
    input.value = "draft";
    input.dispatchEvent(new Event("input"));
    s.scrollTop = 500;
    s.dispatchEvent(new Event("scroll"));
    await open("a");
    expect(texts()).toEqual(["sub task", "sub answer"]);
    expect($(".chat-subhead").hidden).toBe(false);
    expect($(".chat-subhead__name").textContent).toBe("a");
    expect($(".chat-composer").hidden).toBe(true);
    expect($(".chat-readonly").hidden).toBe(false);
    expect(document.activeElement).toBe($(".chat-subhead__back"));
    toggle().click();
    expect(row("a").getAttribute("aria-current")).toBe("true");
    escape(row("a"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    const reads = host.reads.length;
    $(".chat-subhead__back").click();
    expect($(".chat-msg--user")).toBe(bubble);
    expect(texts()).toEqual(["main question"]);
    expect(s.scrollTop).toBe(500);
    expect(input.value).toBe("draft");
    expect($(".chat-composer").hidden).toBe(false);
    expect(document.activeElement).toBe(toggle());
    expect(host.calls.filter((c) => c[0] === "send")).toEqual([]);
    // Read on from where it was, not from the start.
    await flush();
    expect(host.reads.slice(reads).every((r) => r.after === 100)).toBe(true);
  });

  it("returns focus to the row of the card", async () => {
    await start([sub("a", "working")]);
    widen();
    await open("a");
    $(".chat-readonly button").click();
    expect(document.activeElement).toBe(row("a"));
  });

  it("drops a late reply of the other conversation", async () => {
    await start([sub("a", "working"), sub("b", "working")]);
    let late!: (r: ChatReply) => void;
    host.subRead = (_p, id) => (id === "a" ? new Promise((r) => (late = r)) : ok([say("0.0", "from b")], { conv: "s2" }));
    await open("a");
    await open("b");
    late(own());
    await flush();
    expect(texts()).toEqual(["from b"]);
    host.replies.push(new Promise<ChatReply>((r) => (late = r)) as never);
    $(".chat-subhead__back").click();
    await flush();
    host.subRead = () => own();
    await open("a");
    late(ok([say("200.0", "late main")], { start: 100, end: 300 }));
    await flush();
    expect(texts()).not.toContain("late main");
  });

  it("goes back on Escape, search first, and keeps the key", async () => {
    await start([sub("a", "done")]);
    await open("a");
    const outside = vi.fn();
    window.addEventListener("keydown", outside);
    view.openSearch();
    escape($(".chat-search__input"));
    expect($(".chat-search").hidden).toBe(true);
    expect($(".chat-subhead").hidden).toBe(false);
    view.openSearch();
    escape($(".chat-subhead__back"));
    expect($(".chat-search").hidden).toBe(true);
    expect($(".chat-subhead").hidden).toBe(false);
    toggle().click();
    escape(row("a"));
    expect($(".chat-subhead").hidden).toBe(false);
    escape($(".chat-subhead__back"));
    expect($(".chat-subhead").hidden).toBe(true);
    window.removeEventListener("keydown", outside);
    expect(outside).not.toHaveBeenCalled();
    expect(host.calls.filter((c) => c[0] === "interrupt")).toEqual([]);
  });

  it("still shows the main agent's question", async () => {
    await start([sub("a", "working")]);
    await open("a");
    host.phaseNow = "waiting";
    host.peekNow = peekReply({ menu_id: "m1", question: ["Allow?"], menu: [{ n: 1, label: "Yes", selected: true, input: false }] });
    host.change();
    await flush(200);
    expect($(".chat-menu").hidden).toBe(false);
    host.peekNow = peekReply({ blocked: "trust" as never });
    host.change();
    await flush(200);
    expect($(".chat-banner").hidden).toBe(false);
  });

  it("says when it cannot be read", async () => {
    await start([sub("a", "done")]);
    host.subRead = () => ({ state: "unbound" });
    await open("a");
    expect($(".chat-empty").textContent).toContain("not available");
    expect($(".chat-subhead__back").hidden).toBe(false);
  });

  it("is left when the pane's conversation becomes another", async () => {
    await start([sub("a", "working")]);
    await open("a");
    host.idle = () => ok([], { conv: "c2" });
    host.subagentList = [];
    await flush(POLL_IDLE_MS);
    await flush(POLL_IDLE_MS);
    expect($(".chat-subhead").hidden).toBe(true);
    expect(texts()).toEqual([]);
    expect(toggle().hidden).toBe(true);
  });

  it("reads a picture and the whole text of the subagent", async () => {
    await start([sub("a", "done")]);
    host.subRead = () => ok([{ ...say("0.0", "cut"), more: true, images: [{ id: "0.100", type: "png", size: 1 }] }], { conv: "s1" });
    await open("a");
    expect(host.calls).toContainEqual(["picture", "s1", "0.100", "a"]);
    $('[data-action="more"]').click();
    await flush();
    expect(host.calls).toContainEqual(["detail", "s1", "0.0", "a"]);
  });
});

describe("subagents: the edges", () => {
  const tool: ChatItem = {
    id: "10.0",
    role: "tool",
    text: "npm test",
    ts_ms: 1500,
    tool: { call: "c", name: "Bash", kind: "shell", more: false },
  };

  it("keeps a late whole text in its own conversation", async () => {
    await start([sub("a", "done")], [{ ...say("0.0", "main cut"), more: true }]);
    let late!: (r: { result: "ok"; text: string; truncated: boolean }) => void;
    host.detail = () => new Promise((r) => (late = r));
    $('[data-action="more"]').click();
    host.subRead = () => ok([say("0.0", "sub text")], { conv: "s1" });
    await open("a");
    late({ result: "ok", text: "main whole", truncated: false });
    await flush();
    view.setFontSize(14);
    expect(texts()).toEqual(["sub text"]);
  });

  it("redraws when the subagent finishes, and reads again after a resume", async () => {
    await start([sub("a", "working")]);
    host.subRead = (p) => (p.after === undefined ? ok([tool], { conv: "s1" }) : ok([], { conv: "s1", start: p.after, end: p.after }));
    await open("a");
    const state = (): string => $(".chat-tool").dataset.state!;
    expect(state()).toBe("running");
    host.subagentList = [sub("a", "done")];
    await flush(SUBS_POLL_MS + POLL_IDLE_MS);
    expect(state()).toBe("done");
    let reads = host.subReads.length;
    await flush(POLL_IDLE_MS * 2);
    expect(host.subReads.length).toBe(reads);
    host.subagentList = [sub("a", "working")];
    host.change();
    await flush(200);
    expect(state()).toBe("running");
    host.subagentList = [sub("a", "done")];
    await flush(SUBS_POLL_MS + POLL_IDLE_MS);
    reads = host.subReads.length;
    await flush(POLL_IDLE_MS * 2);
    expect(host.subReads.length).toBe(reads);
  });

  it("does not bring the old list back after /clear", async () => {
    await start([sub("a", "done")]);
    const input = $<HTMLTextAreaElement>("textarea");
    input.value = "/clear";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await flush();
    host.change();
    await flush(200);
    expect(toggle().hidden).toBe(true);
    host.subagentList = [sub("n", "working")];
    host.idle = () => ok([], { conv: "c2" });
    await flush(POLL_IDLE_MS);
    expect(rowIds(".chat-subs-pop")).toEqual(["n"]);
  });

  it("leaves an IME's Escape alone", async () => {
    await start([sub("a", "done")]);
    await open("a");
    view.openSearch();
    $(".chat-search__input").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }),
    );
    expect($(".chat-search").hidden).toBe(false);
    expect($(".chat-subhead").hidden).toBe(false);
  });

  it("moves no row while the popover is open, and regroups on the next opening", async () => {
    await start([sub("a", "working"), sub("b", "working")]);
    toggle().click();
    row("b").focus();
    host.subagentList = [sub("c", "working"), sub("a", "working"), sub("b", "done")];
    await flush(SUBS_POLL_MS + 1000);
    expect(rowIds(".chat-subs-pop")).toEqual(["a", "b", "c"]);
    expect(row("b").closest("[hidden]")).toBeNull();
    expect($(".chat-subs__fold").hidden).toBe(true);
    expect(document.activeElement).toBe(row("b"));
    toggle().click();
    expect(row("b").closest("[hidden]")).not.toBeNull();
    expect($(".chat-subs__fold").hidden).toBe(false);
  });

  it("adds no line to a row while the popover is open", async () => {
    await start([sub("a", "working"), sub("b", "working")]);
    toggle().click();
    const lines = (): number => row("a").children.length;
    const before = lines();
    host.subagentList = [sub("a", "working", { model: "sonnet" }), sub("b", "working")];
    await flush(SUBS_POLL_MS + 1000);
    expect(lines()).toBe(before);
    toggle().click();
    expect(row("a").querySelector(".chat-subs__model")!.textContent).toBe("sonnet");
  });

  it("refuses a click on a row that just appeared under the pointer", async () => {
    await start([sub("a", "working")]);
    toggle().click();
    host.subagentList = [sub("a", "working"), sub("c", "working")];
    await flush(SUBS_POLL_MS + 1000);
    host.subagentList = [sub("a", "working"), sub("c", "working"), sub("d", "working")];
    const click = (): void => void row("d").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    for (let i = 0; i < 100 && !row("d"); i++) await flush(100);
    click();
    await flush();
    expect($(".chat-subhead").hidden).toBe(true);
    await flush(300);
    click();
    await flush();
    expect($(".chat-subhead").hidden).toBe(false);
  });

  it("takes dropped files to the main conversation, never to a hidden draft", async () => {
    await start([sub("a", "working")]);
    await open("a");
    view.attach([]);
    expect($(".chat-subhead").hidden).toBe(false);
    view.attach(["/tmp/a.txt"]);
    await flush();
    expect($(".chat-subhead").hidden).toBe(true);
    expect($(".chat-composer").closest("[hidden]")).toBeNull();
    expect(all(".chat-chips--files .chat-chip").map((c) => c.textContent)).toEqual([expect.stringContaining("a.txt")]);
    expect(texts()).toEqual(["main question"]);
  });

  it("marks Back once the main agent has answered, not for its tool calls", async () => {
    await start([sub("a", "working")]);
    await open("a");
    const back = $(".chat-subhead__back");
    const tool: ChatItem = { id: "200.0", role: "tool", text: "x", ts_ms: 1, tool: { call: "c", name: "Bash", kind: "shell", more: false } };
    host.replies.push(ok([tool], { start: 100, end: 300 }));
    await flush(POLL_IDLE_MS * 3);
    expect(back.querySelector(".chat-subhead__news")).toBeNull();
    const plain = back.getAttribute("aria-label");
    host.replies.push(ok([say("300.0", "done")], { start: 300, end: 400 }));
    await flush(POLL_IDLE_MS * 3);
    expect(back.querySelector(".chat-subhead__news")).not.toBeNull();
    expect(back.getAttribute("aria-label")).not.toBe(plain);
    back.click();
    await flush();
    await open("a");
    expect($(".chat-subhead__news")).toBeNull();
  });

  it("has a strip of its own only while something is in it", async () => {
    await start([]);
    expect($(".chat-strip").hidden).toBe(true);
    host.subagentList = [sub("a", "working")];
    host.change();
    await flush(SUBS_POLL_MS + 1000);
    expect($(".chat-strip").hidden).toBe(false);
    expect($(".chat-strip").contains(toggle())).toBe(true);
    widen();
    expect([$(".chat-strip").hidden, card().hidden]).toEqual([true, false]);
    row("a").click();
    await flush();
    expect($(".chat-strip").hidden).toBe(false);
    expect($(".chat-strip").classList.contains("chat-strip--sub")).toBe(true);
    $(".chat-subhead__back").click();
    await flush();
    expect($(".chat-strip").hidden).toBe(true);
    expect($(".chat-strip").classList.contains("chat-strip--sub")).toBe(false);
  });
});
