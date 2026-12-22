// @vitest-environment jsdom
// The command list inside the chat view: the composer's keys and sends.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatViewHandle } from "./host";
import { createChatView } from "./ChatView";
import { clearDrafts } from "./composer";
import { FakeHost, page } from "./fakeHost";
import { subName } from "./subagentPanel";
import { setLang } from "../i18n/i18n";

let host: FakeHost;
let view: ChatViewHandle;

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => view.element.querySelector<T>(sel)!;
const input = (): HTMLTextAreaElement => $<HTMLTextAreaElement>(".chat-composer__input");
const flush = (ms = 0): Promise<void> => vi.advanceTimersByTimeAsync(ms).then(() => undefined);
const type = (text: string): void => {
  input().focus();
  input().value = text;
  input().setSelectionRange(text.length, text.length);
  input().dispatchEvent(new Event("input"));
};
const press = async (key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> => {
  const down = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  input().dispatchEvent(down);
  input().dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
  await flush();
  return down;
};
const open = (): boolean => !$(".chat-cmd").hidden;
const sent = (): unknown[] => host.calls.filter((c) => c[0] === "send").map((c) => c[1]);
const terminals = (): number => host.calls.filter((c) => c[0] === "showTerminal").length;

async function start(): Promise<void> {
  view = createChatView("cmd", host);
  document.body.appendChild(view.element);
  view.setShown(true);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  host.phaseNow = "ready";
  host.modelState = {
    agent: "claude",
    models: [{ id: "m", label: "M", efforts: ["low", "high"], default_effort: "low" }],
    current: { id: "m", label: "M", effort: "low", source: "conversation" },
    turn: "t1",
  };
  host.replies.push({ state: "ok", page: page([]) });
  clearDrafts();
  setLang("en");
});
afterEach(() => {
  view?.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("command list in the chat view", () => {
  it("sends a written-out command once", async () => {
    await start();
    type("/init");
    expect(open()).toBe(true);
    await press("Enter");
    expect(sent()).toEqual(["/init"]);
    expect(open()).toBe(false);
    expect(terminals()).toBe(0);
  });

  it("completes with Enter and does not send", async () => {
    await start();
    type("/ini");
    await press("Enter");
    expect(input().value).toBe("/init");
    expect(sent()).toEqual([]);
  });

  it("shows the terminal for a command only it can show, sent or queued", async () => {
    await start();
    type("/status");
    await press("Enter");
    expect([sent(), terminals()]).toEqual([["/status"], 1]);
    host.outcome = "queued";
    type("/status");
    await press("Enter");
    expect(terminals()).toBe(2);
    host.outcome = "blocked";
    type("/status");
    await press("Enter");
    expect(terminals()).toBe(2);
  });

  it("handles a command typed past the list the same way", async () => {
    await start();
    // Escape first: the list has no part in it.
    type("/cost");
    await press("Escape");
    $(".chat-composer__send").click();
    await flush();
    expect([sent(), terminals()]).toEqual([["/cost"], 1]);
    type("/nosuchcommand");
    await press("Enter");
    type("/color blue");
    await press("Enter");
    expect([sent().length, terminals()]).toEqual([3, 1]);
  });

  it("opens our model popover for /model and sends nothing", async () => {
    await start();
    type("/model");
    await press("Enter");
    expect([sent(), input().value, open()]).toEqual([[], "", false]);
    expect($(".chat-model-pop").hidden).toBe(false);
    type("/model opus");
    await press("Enter");
    expect(sent()).toEqual(["/model opus"]);
  });

  it("keeps the popover open after the send button, under the pane's click rule", async () => {
    await start();
    // As TerminalPane's: a click on anything but a control focuses the view.
    const pane = document.createElement("div");
    pane.addEventListener("click", (e) => {
      if (!(e.target as Element).closest("button, textarea")) view.focus();
    });
    document.body.appendChild(pane);
    pane.appendChild(view.element);
    type("/model");
    $(".chat-composer__send").click();
    await flush();
    expect([sent(), $(".chat-model-pop").hidden]).toEqual([[], false]);
  });

  it("opens the popover for /effort and a space, and Enter", async () => {
    await start();
    type("/effort ");
    expect(open()).toBe(true);
    await press("Enter");
    expect([sent(), $(".chat-model-pop").hidden]).toEqual([[], false]);
  });

  it("sends /model and shows the terminal when there is no popover", async () => {
    host.modelState = null;
    await start();
    type("/model");
    await press("Enter");
    expect([sent(), terminals()]).toEqual([["/model"], 1]);
  });

  it("closes the list alone on Escape, and leaves an IME's keys", async () => {
    await start();
    type("/in");
    await press("Enter", { isComposing: true });
    await press("Escape", { keyCode: 229 });
    expect([open(), input().value]).toEqual([true, "/in"]);
    const outside = vi.fn();
    document.body.addEventListener("keydown", outside);
    const escape = await press("Escape");
    document.body.removeEventListener("keydown", outside);
    expect([open(), escape.defaultPrevented, outside.mock.calls.length]).toEqual([false, true, 0]);
    expect(host.calls.filter((c) => c[0] === "interrupt")).toEqual([]);
  });

  it("keeps the list closed for a recalled command and a restored draft", async () => {
    await start();
    type("/init");
    await press("Enter");
    await press("ArrowUp");
    expect([input().value, open()]).toEqual(["/init", false]);
    type("/ini");
    view.dispose();
    document.body.replaceChildren();
    host.replies.push({ state: "ok", page: page([]) });
    await start();
    expect([input().value, open()]).toEqual(["/ini", false]);
  });

  it("closes while the view is hidden", async () => {
    await start();
    type("/in");
    view.setShown(false);
    expect(open()).toBe(false);
  });

  it("sends a path as written", async () => {
    await start();
    type("/tmp");
    await press("Enter");
    expect(sent()).toEqual(["/tmp"]);
  });

  describe("/clear", () => {
    const talk = (): number => view.element.querySelectorAll(".chat-msg--user").length;
    const open_ = async (agent = "claude"): Promise<void> => {
      host.agentName = agent;
      host.replies = [{ state: "ok", page: page([{ id: "0.0", role: "user", text: "hi", ts_ms: 1 }]) }];
      // Claude goes on appending to the file it left.
      host.idle = () => ({ state: "ok", page: page([], { start: 100, end: 100 }) });
      await start();
      expect(talk()).toBe(1);
    };
    const send = async (text: string): Promise<void> => {
      type(text);
      await press("Escape");
      await press("Enter");
      await flush(200);
    };

    it.each(["/clear", "/clear fresh start", "/new", "/reset"])("clears the chat: %s", async (text) => {
      await open_();
      await send(text);
      expect(talk()).toBe(0);
    });

    it("knows the agent's own names", async () => {
      await open_("codex");
      await send("/reset");
      expect(talk()).toBe(1);
      await send("/new");
      expect(talk()).toBe(0);
    });

    it("clears when a queued one is delivered", async () => {
      await open_();
      host.outcome = "queued";
      host.queued = ["/clear later"];
      host.phaseNow = "working";
      host.change();
      await flush(200);
      await send("/clear later");
      expect(talk()).toBe(1);
      host.queued = [];
      host.delivered = { n: 1, text: "/clear later" };
      host.phaseNow = "ready";
      host.change();
      await flush(200);
      expect(talk()).toBe(0);
    });

    it("keeps the chat when a queued one is taken back", async () => {
      await open_();
      host.outcome = "queued";
      host.queued = ["/clear"];
      await send("/clear");
      $(".chat-chips--queue .chat-chip__x").click();
      host.change();
      await flush(200);
      expect([host.queued, talk()]).toEqual([[], 1]);
    });
  });

  it("lists the user's own with its source", async () => {
    host.commandList = [{ name: "/deploy", description: "Ship it", args: "", source: "project" }];
    await start();
    type("/depl");
    await flush();
    expect($(".chat-cmd__name").textContent).toBe("/deploy");
    expect($(".chat-cmd__tag").textContent).toBe("project");
  });

  it("closes when a subagent's conversation opens", async () => {
    host.subagentList = [{ id: "a1", name: "subagent", task: "t", model: "", status: "working", started_ms: 1, ended_ms: 0 }];
    host.subRead = () => ({ state: "ok", page: page([], { conv: "s1" }) });
    await start();
    type("/in");
    expect($(".chat-subs__row .chat-subs__name").textContent).toBe("Subagent");
    $('.chat-subs__row[data-id="a1"]').click();
    await flush();
    expect(open()).toBe(false);
    expect($(".chat-subhead").textContent).toContain("Subagent");
    setLang("ko");
    expect($(".chat-subs__row .chat-subs__name").textContent).toBe("서브에이전트");
    expect($(".chat-subhead").textContent).toContain("서브에이전트");
  });

  it("translates only Antigravity's fixed name", () => {
    setLang("ko");
    expect([subName("subagent"), subName("Explore")]).toEqual(["서브에이전트", "Explore"]);
  });
});
