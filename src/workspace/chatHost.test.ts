// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { paneEvents } from "../canvas/events";
import { api, chatApi } from "../ipc/bridge";
import type { ContextMenuItem } from "../menu/ContextMenu";
import { DialogDebounce } from "../remote/dialogState";
import { MenuIds } from "../remote/menuId";
import { peek, type RemoteHost } from "../remote/remoteOps";
import { TerminalPane } from "../terminal/TerminalPane";
import { PaneStatusMachine } from "../terminal/paneStatus";
import { afterStop, hasDraft, isRestoredPrompt, noteShellPrompt, noteWrite, resetInput } from "../terminal/inputDraft";
import { StaleWaiting } from "../remote/staleWaiting";
import { noteGivenPanel } from "./givenPanels";
import { ChatReadyLatch, pressFocusesPane } from "./chatMode";
import { PromptQueues } from "./promptQueue";
import { WorkspaceManager } from "./WorkspaceManager";

describe("WorkspaceManager.remoteHost", () => {
  it("is built once: the phone and the chat view share its menu ids", () => {
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, { _agents: {}, remoteHostMemo: null, remoteMenus: null });
    const host = mgr.remoteHost();
    expect(mgr.remoteHost()).toBe(host);
    expect(host.menus).toBeInstanceOf(MenuIds);
  });
});

describe("the chat view's host", () => {
  const ID = "p1";
  /// A pane whose screen is `rows`; `typed` collects what reaches the PTY.
  function rig(rows: string[]) {
    const typed: string[] = [];
    const pane = Object.assign(Object.create(TerminalPane.prototype) as TerminalPane, {
      lastSentText: null,
      screenText: () => rows,
      screenLogicalText: () => rows,
      screenTail: () => rows,
      screenBlock: () => null,
      // As the real one: through `api.writePane`.
      typeText: (s: string) => {
        noteWrite(ID, s);
        return typed.push(s) > 0;
      },
    });
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    const lead = { kind: "claude", source: "hook", status: "done", tool: null };
    Object.assign(mgr, {
      _agents: { [ID]: { lead, subagents: [] } },
      rawAgents: {},
      interrupted: new Set(),
      chatUnsent: new Set(),
      modelBusy: new Set(),
      deliveries: new Map(),
      promptBusy: new Set(),
      paneStatus: new Map(),
      remoteDialogs: new DialogDebounce(),
      remoteHostMemo: null,
      remoteMenus: null,
      findPaneById: () => pane,
      promptQueues: { count: () => 0 },
      noteAnswer: () => {},
    });
    const shared = mgr.remoteHost();
    Object.assign(shared, { listInput: () => ({ workspaces: [], agents: {} }) });
    return { mgr, pane, typed, host: mgr.chatHostFor(ID) };
  }
  const question = ["Proceed?", "❯ 1. Yes", "  2. No", "", "Enter to select · Esc to cancel"];
  const echo = ["❯ 1. fix the header", "  2. fix the footer", "", "● Done.", "────", "❯ ", "────"];

  it("offers an open question, never the user's own numbered message", async () => {
    const open = rig(question);
    const p = open.host.peek(20);
    expect(p.menu.map((o) => o.label)).toEqual(["Yes", "No"]);
    expect(await open.host.answer(1, "Yes", p.menu_id)).toBe("sent");
    expect(open.typed).toEqual(["1"]);
    // A menu answer, the phone's too, leaves nothing in the agent's box.
    expect(hasDraft(ID)).toBe(false);
    // Typed in the terminal: only a digit while a numbered menu is up.
    const menuDigit = (rows: string[], data: string) =>
      (rig(rows).pane as unknown as { menuDigit(d: string): boolean }).menuDigit(data);
    expect([menuDigit(question, "2"), menuDigit(question, "x"), menuDigit(echo.slice(4), "2")]).toEqual([true, false, false]);
    resetInput(ID);

    const own = rig(echo);
    expect(own.host.peek(20)).toMatchObject({ menu: [], menu_id: "" });
    // Even with an id somebody else (the phone) was given for it.
    const id = peek(own.mgr.remoteHost(), ID, 20).menu_id;
    expect(id).not.toBe("");
    expect(await own.host.answer(1, "fix the header", id)).toBe("stale");
    expect(own.typed).toEqual([]);
  });

  it("holds the next message while the last one sits unsent, and takes a stopped agent out of its chain", async () => {
    const { mgr, host, typed } = rig([]);
    let result = "pasted";
    let sends = 0;
    Object.assign(mgr, { sendToPane: async () => (sends++, result) });
    expect(await host.send("one", [])).toBe("typed");
    result = "sent";
    expect(await host.send("two", [])).toBe("blocked");
    expect(sends).toBe(1);
    (mgr as unknown as { chatUnsent: Set<string> }).chatUnsent.clear();
    expect(await host.send("two", [])).toBe("sent");

    const seen: string[] = [];
    const off = paneEvents.subscribe("user-input", (e) => void seen.push(e.paneId));
    host.interrupt();
    off();
    expect(typed).toEqual(["\x1b"]);
    expect(seen).toEqual([ID]);
  });
});

describe("the chat view's model control", () => {
  const ID = "p1";
  const change = { what: "model" as const, id: "opus", effort: "" };
  function rig(over: Record<string, unknown> = {}) {
    resetInput(ID);
    const sent: { text: string; expect?: string }[] = [];
    const held: string[] = [];
    const pane = Object.assign(Object.create(TerminalPane.prototype) as TerminalPane, {
      lastSentText: "1. an earlier numbered prompt",
      typing: false,
      userInputAt: null,
      screenText: () => [] as string[],
      screenBlock: () => null,
      holdStatus: () => held.push("hold"),
    });
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    const state = { phase: "ready", linked: false, result: "sent" };
    const remote: Record<string, unknown> = {};
    let release = (): void => {};
    const gate = over.held ? new Promise<void>((done) => (release = done)) : Promise.resolve();
    const queues = new PromptQueues();
    Object.assign(mgr, {
      _agents: { [ID]: { lead: { kind: "claude", source: "hook", status: "done", tool: null }, subagents: [] } },
      rawAgents: {},
      interrupted: new Set(),
      chatUnsent: new Set(),
      modelBusy: new Set(),
      deliveries: new Map(),
      promptBusy: new Set(),
      paneStatus: new Map(),
      remoteHostMemo: { phase: () => state.phase },
      findPaneById: () => pane,
      promptQueues: queues,
      linkSummary: () => ({ out: 0, active: state.linked }),
      sendToPane: async (...a: unknown[]) => {
        const [text, expect, command] = [a[1] as string, a[3] as string, a[9]];
        held.push(command ? "command" : "prompt");
        sent.push({ text, expect });
        pane.lastSentText = text;
        await gate;
        return state.result;
      },
      ...over,
    });
    // The shared host's own `send`, built for real.
    const real = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(real, { _agents: {}, remoteHostMemo: null, remoteMenus: null, emitUserInput: () => {} });
    const shared = Object.assign(remote, real.remoteHost()) as unknown as RemoteHost;
    Object.assign(real, { chatUnsent: new Set(), modelBusy: (mgr as unknown as { modelBusy: Set<string> }).modelBusy });
    return { mgr, pane, state, sent, held, queues, shared, release: () => release(), host: mgr.chatHostFor(ID) };
  }

  it("types the command for that agent alone, without counting as the user's prompt", async () => {
    const r = rig({ held: true });
    const seen: string[] = [];
    const off = paneEvents.subscribe("user-input", (e) => void seen.push(e.paneId));
    const first = r.host.setModel(change);
    expect(await r.host.setModel(change)).toBe("busy");
    // The queue and the phone stay out of the paste-to-Enter gap.
    expect(await r.shared.send(ID, "hi")).toBe("waiting");
    r.queues.add(ID, "later");
    (r.mgr as unknown as { pumpQueue(id: string): void }).pumpQueue(ID);
    expect(r.queues.holds(ID, null)).toBeNull();
    r.release();
    expect(await first).toBe("sent");
    off();
    expect(r.sent).toEqual([{ text: "/model opus", expect: "claude" }]);
    expect(r.pane.lastSentText).toBe("1. an earlier numbered prompt");
    expect(seen).toEqual([]);
    // Held before the paste's echo, and submitted as a command.
    expect(r.held).toEqual(["hold", "command"]);
  });

  it("sends a chat message after a model change has finished, not into it", async () => {
    const r = rig({ held: true });
    Object.assign((r.mgr as unknown as { remoteHostMemo: object }).remoteHostMemo, {
      terminal: () => r.pane,
      agentKind: () => "claude",
      queued: () => 0,
    });
    const first = r.host.setModel(change);
    const message = r.host.send("hi", []);
    await new Promise((done) => setTimeout(done, 150));
    expect(r.sent.map((s) => s.text)).toEqual(["/model opus"]);
    r.release();
    expect(await first).toBe("sent");
    expect(await message).toBe("sent");
    expect(r.sent.map((s) => s.text)).toEqual(["/model opus", "hi"]);
  });

  it("changes no model after a Stop unless the box can be read", async () => {
    let box: string | null = null;
    const r = rig();
    Object.assign(r.pane, { inputBoxText: () => box });
    noteWrite(ID, "\x1b");
    expect(await r.host.setModel(change)).toBe("blocked");
    expect(r.sent).toEqual([]);
    // A readable box goes on to the send, which does the clearing.
    box = "say A";
    expect(await r.host.setModel(change)).toBe("sent");
  });

  it("does not claim success while the CLI asks something", async () => {
    let asked = false;
    const r = rig();
    Object.assign(r.mgr, {
      sendToPane: async () => {
        asked = true;
        return "sent";
      },
    });
    Object.assign(r.pane, {
      screenText: () => (asked ? ["Switch model?", "\u276f 1. Yes", "  2. No", "", "Enter to select \u00b7 Esc to cancel"] : []),
    });
    expect(await r.host.setModel(change)).toBe("blocked");
  });

  it("refuses when the command could land somewhere else", async () => {
    const r = rig();
    r.state.phase = "working";
    expect(await r.host.setModel(change)).toBe("busy");
    r.state.phase = "ready";
    r.state.linked = true;
    expect(await r.host.setModel(change)).toBe("linked");
    r.state.linked = false;
    // Recalled, pasted or left there by a send without Enter.
    noteWrite(ID, "\x1b[A");
    expect(await r.host.setModel(change)).toBe("blocked");
    noteWrite(ID, "\r");
    r.queues.add(ID, "next");
    r.queues.claim(ID, "ready", () => false, 0);
    expect(await r.host.setModel(change)).toBe("busy");
    expect(r.sent).toEqual([]);
  });

  it("lists the snapshot's subagents when the desktop cannot read any", async () => {
    vi.spyOn(chatApi, "subagents").mockRejectedValueOnce(new Error("no"));
    const r = rig();
    Object.assign(r.mgr, {
      _agents: { [ID]: { lead: null, subagents: [{ id: "a1", agent_type: "Explore", status: "working" }] } },
    });
    expect(await r.host.subagents()).toMatchObject([{ id: "a1", name: "Explore", status: "working" }]);
  });

  it("remembers a command left unsent", async () => {
    const r = rig();
    r.state.result = "pasted";
    expect(await r.host.setModel(change)).toBe("blocked");
    expect(await r.host.setModel(change)).toBe("blocked");
    expect(r.sent).toHaveLength(1);
  });
});

describe("Show as chat on a plain terminal", () => {
  const claude = { id: "claude", name: "Claude Code", program: "claude", path: "", bypass_args: ["--dangerously-skip-permissions"], powershell_only: false, note: "" };

  it("types the launcher's line, asks for the chat, and checks again on the click", async () => {
    const writes: string[] = [];
    vi.spyOn(api, "detectAgents").mockResolvedValue([claude]);
    const spec = { view_mode: "" };
    const pane = Object.assign(Object.create(TerminalPane.prototype) as { typing: boolean }, {
      typing: false,
      statusMachine: { status: "idle" },
      term: { buffer: { active: { type: "normal" } } },
      ptyUp: () => true,
      screenBlock: () => null,
      noteSubmit: () => {},
      writeRaw: async (s: string) => void writes.push(s),
    });
    const latch = new ChatReadyLatch();
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, {
      config: { chat_ui: true, workspaces: [] },
      _agents: {},
      chatStates: new Map(),
      chatLatch: latch,
      chatAgents: [claude],
      managerPane: null,
      findPaneById: () => pane,
      paneShellFamily: () => "posix",
      getPaneSpec: () => spec,
      updatePaneSpec: (_id: string, f: (p: typeof spec) => void) => f(spec),
      syncChatView: () => {},
    });
    resetInput("p1");
    noteShellPrompt("p1", "file:///C:/");
    const menu = () => (mgr as unknown as { chatMenuEntries(id: string): ContextMenuItem[] }).chatMenuEntries("p1");
    const entries = menu();
    expect(entries[0].submenu).toHaveLength(1);
    const pick = (entries[0].submenu as ContextMenuItem[])[0];

    // A line recalled with Up while the menu was open.
    noteWrite("p1", "\x1b[A");
    pick.onSelect?.();
    expect(writes).toEqual([]);
    expect(menu()[0]).toMatchObject({ disabled: true });

    noteWrite("p1", "\r");
    noteShellPrompt("p1", "file:///C:/");
    // vim opened while the menu was up.
    const screen = (pane as unknown as { term: { buffer: { active: { type: string } } } }).term.buffer.active;
    screen.type = "alternate";
    pick.onSelect?.();
    expect(writes).toEqual([]);
    expect(menu()[0]).toMatchObject({ disabled: true });

    screen.type = "normal";
    pick.onSelect?.();
    expect(writes).toEqual(["claude --dangerously-skip-permissions\r"]);
    expect(spec.view_mode).toBe("chat");
    // The latch is still closed: a trust screen stays in the terminal.
    expect(latch.observe("p1", "claude", () => true)).toBe(false);
  });
});

describe("a model command is no turn", () => {
  it("leaves a finished pane finished: no new running, so no second done", () => {
    let now = 0;
    const seen: string[] = [];
    const m = new PaneStatusMachine((s) => seen.push(s), 4000);
    m.onSubmit(now);
    m.tick((now += 5000), false);
    m.onCommand();
    // The echo and the command's own output.
    m.onOutput((now += 10));
    m.tick((now += 5000), false);
    expect(seen).toEqual(["running", "done"]);
  });
});

describe("a press inside a panel", () => {
  it("leaves focus to the chat view, but returns it to the terminal elsewhere", () => {
    const panel = document.createElement("div");
    panel.innerHTML = '<div class="pane__chat"><button></button></div><div class="pane__title"></div><input>';
    const press = (sel: string): boolean => pressFocusesPane(panel.querySelector(sel)!);
    expect(press(".pane__chat button")).toBe(false);
    expect(press(".pane__title")).toBe(true);
    expect(press("input")).toBe(false);
  });
});

describe("a prompt the agent put back after a Stop", () => {
  const ID = "p9";
  /// `boxes`: what the input box reads, call by call (the last one repeats).
  function rig(kind: string, boxes: (string | null)[], sent: string | null = "say A") {
    resetInput(ID);
    noteWrite(ID, "\x1b");
    const keys: string[] = [];
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, { _agents: { [ID]: { lead: { kind } } } });
    const pane = {
      lastSentText: sent,
      inputBoxText: () => (boxes.length > 1 ? boxes.shift()! : boxes[0]),
      writeRaw: async (d: string) => {
        keys.push(d);
        noteWrite(ID, d);
      },
    };
    const go = (): Promise<boolean> =>
      (mgr as unknown as { clearRestored(id: string, p: object): Promise<boolean> }).clearRestored(ID, pane);
    return { keys, go };
  }

  it("is cleared with one Ctrl+C before the next one is pasted", async () => {
    for (const kind of ["claude", "codex"]) {
      const r = rig(kind, ["say\nA", "say\nA", ""]);
      expect(await r.go()).toBe(true);
      expect(r.keys).toEqual(["\x03"]);
    }
  });

  it("gets no Ctrl+C on an empty or unreadable box", async () => {
    for (const box of ["", null]) {
      const r = rig("claude", [box]);
      expect(await r.go()).toBe(true);
      expect(r.keys).toEqual([]);
    }
  });

  it("holds the paste back for other text, for agy, and for a box that stays full", async () => {
    for (const r of [rig("claude", ["mine"]), rig("agy", ["say A"]), rig("claude", ["say A"], null)]) {
      expect(await r.go()).toBe(false);
      expect(r.keys).toEqual([]);
    }
    const stuck = rig("claude", ["say A"]);
    expect(await stuck.go()).toBe(false);
    expect(stuck.keys).toEqual(["\x03"]);
    expect(afterStop(ID)).toBe(true);
    // Never a second one: the first may have worked behind a slow screen.
    expect(await stuck.go()).toBe(false);
    expect(stuck.keys).toEqual(["\x03"]);
    noteWrite(ID, "\x1b");
    expect(await stuck.go()).toBe(false);
    expect(stuck.keys).toEqual(["\x03", "\x03"]);
  });

  it("matches a wrapped or cut box, not another start", () => {
    const long = "please look through the whole repository and list every broken test";
    expect(isRestoredPrompt("please look through the whole repository and\n  list", long)).toBe(true);
    expect(isRestoredPrompt("please look", long)).toBe(false);
  });

  it("is reported by interrupt, for the composer", async () => {
    resetInput(ID);
    const typed: string[] = [];
    const term = { typeText: (d: string) => typed.push(d) > 0, lastSentText: "say A", inputBoxText: () => "say A" };
    const pane = Object.assign(Object.create(TerminalPane.prototype) as object, term);
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, {
      remoteHostMemo: { terminal: () => pane, phase: () => "working" },
      deliveries: new Map(),
      findPaneById: () => pane,
      emitUserInput: () => {},
    });
    expect(await mgr.chatHostFor(ID).interrupt()).toEqual({ restored: "say A" });
    expect(typed).toEqual(["\x1b"]);
  });
});

describe("a Stop that overtakes a send", () => {
  const ID = "p10";
  /// A pane whose paste waits for `enter()` before the Enter is considered.
  function rig(kind: string) {
    resetInput(ID);
    const keys: string[] = [];
    let box = "";
    let enter = (): void => {};
    const gate = new Promise<void>((done) => (enter = done));
    const pane = Object.assign(Object.create(TerminalPane.prototype) as object, {
      lastSentText: null as string | null,
      screenBlock: () => null,
      pasteText(text: string) {
        box = this.lastSentText = text;
        return true;
      },
      pasteFlushed: async () => true,
      inputBoxText: () => box,
      writeRaw: async (d: string) => {
        keys.push(d);
        noteWrite(ID, d);
        if (d === "\x03") box = "";
      },
      typeText: (d: string) => {
        keys.push(d);
        noteWrite(ID, d);
        return true;
      },
      submitAfterPaste: async (_ms: number, ok: () => boolean, _at: unknown, _c: unknown, onEnter: () => void) => {
        await gate;
        if (!ok()) return false;
        onEnter();
        keys.push("\r");
        noteWrite(ID, "\r");
        return true;
      },
    });
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, {
      _agents: { [ID]: { lead: { kind, status: "done" }, subagents: [] } },
      deliveries: new Map(),
      queueSent: new Map(),
      remoteHostMemo: { terminal: () => pane, phase: () => "ready" },
      findPaneById: () => pane,
      emitUserInput: () => {},
      workspaceOfPane: () => 1,
    });
    const send = () => mgr.sendToPane(ID, "say A", true, undefined, undefined, false, undefined, undefined, true);
    return { mgr, pane, keys, send, enter, host: mgr.chatHostFor(ID), taken: () => (box = "") };
  }

  it("says a send it cancelled was stopped, and names a delivered queued prompt", async () => {
    vi.useFakeTimers();
    const r = rig("claude");
    Object.assign((r.mgr as unknown as { remoteHostMemo: object }).remoteHostMemo, {
      agentKind: () => "claude",
      queued: () => 0,
      send: (id: string, text: string) => r.mgr.sendToPane(id, text, true, undefined, undefined, false, undefined, undefined, true),
    });
    Object.assign(r.mgr, { chatUnsent: new Set(), modelBusy: new Set(), promptBusy: new Set() });
    const sent = r.host.send("say A", []);
    await vi.advanceTimersByTimeAsync(0);
    void r.host.interrupt();
    r.enter();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await sent).toBe("stopped");

    const queues = new PromptQueues();
    Object.assign(r.mgr, {
      promptQueues: queues,
      linkCtl: { router: {} },
      agentSnapshotAt: Number.MAX_SAFE_INTEGER,
      queuePhaseOf: () => "ready",
      queueChanged: () => {},
      tabLabelFor: () => "p",
      activeId: 1,
    });
    expect(r.host.queueDelivered!()).toBeNull();
    queues.add(ID, "queued one");
    const text = queues.claim(ID, "ready", () => false, Date.now())!;
    const done = (r.mgr as unknown as { deliverQueued(i: string, p: object, t: string): Promise<void> }).deliverQueued(ID, r.pane, text);
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(r.host.queueDelivered!()).toEqual({ n: 1, text: "queued one" });
    vi.useRealTimers();
  });

  it("leaves a stopped queued prompt's queue free", async () => {
    vi.useFakeTimers();
    const r = rig("claude");
    const queues = new PromptQueues();
    Object.assign(r.mgr, {
      promptQueues: queues,
      linkCtl: { router: {} },
      agentSnapshotAt: 0,
      queuePhaseOf: () => "ready",
      queueChanged: () => {},
      tabLabelFor: () => "p",
      activeId: 1,
    });
    queues.add(ID, "say A");
    queues.add(ID, "then B");
    const text = queues.claim(ID, "ready", () => false, 0)!;
    const done = (r.mgr as unknown as { deliverQueued(i: string, p: object, t: string): Promise<void> }).deliverQueued(
      ID,
      r.pane,
      text,
    );
    await vi.advanceTimersByTimeAsync(0);
    const stopped = r.host.interrupt();
    r.enter();
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect(await stopped).toEqual({ restored: "say A" });
    expect(r.keys).toEqual(["\x03"]);
    expect(queues.holds(ID, null)).toBeNull();
    expect(queues.claim(ID, "ready", () => false, Date.now() + 100_000)).toBe("then B");
    vi.useRealTimers();
  });

  it("drops a message still waiting for a model change", async () => {
    vi.useFakeTimers();
    const r = rig("claude");
    const modelBusy = new Set([ID]);
    Object.assign(r.mgr, { modelBusy, chatUnsent: new Set(), promptBusy: new Set() });
    const sent = r.host.send("later", []);
    await vi.advanceTimersByTimeAsync(200);
    const stopped = r.host.interrupt();
    await vi.advanceTimersByTimeAsync(200);
    expect(await sent).toBe("stopped");
    expect(await stopped).toEqual({ restored: "later" });
    expect(r.keys).toEqual([]);
    vi.useRealTimers();
  });

  it("takes the pasted text back instead of sending it", async () => {
    vi.useFakeTimers();
    for (const kind of ["claude", "codex"]) {
      const r = rig(kind);
      const sent = r.send();
      await vi.advanceTimersByTimeAsync(0);
      const stopped = r.host.interrupt();
      r.enter();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await stopped).toEqual({ restored: "say A" });
      expect(await sent).toBe("waiting");
      expect(r.keys).toEqual(["\x03"]);
    }
    vi.useRealTimers();
  });

  it("lets agy's Enter go out and stops it afterwards", async () => {
    vi.useFakeTimers();
    const r = rig("agy");
    const sent = r.send();
    await vi.advanceTimersByTimeAsync(0);
    void r.host.interrupt();
    r.enter();
    await vi.advanceTimersByTimeAsync(0);
    expect(await sent).toBe("sent");
    expect(r.keys).toEqual(["\r"]);
    r.taken();
    await vi.advanceTimersByTimeAsync(200);
    expect(r.keys).toEqual(["\r", "\x1b"]);
    vi.useRealTimers();
  });

  it("after the Enter, waits for the agent to take the prompt before Escape", async () => {
    vi.useFakeTimers();
    const r = rig("claude");
    const sent = r.send();
    r.enter();
    await vi.advanceTimersByTimeAsync(0);
    expect(await sent).toBe("sent");
    void r.host.interrupt();
    await vi.advanceTimersByTimeAsync(300);
    expect(r.keys).toEqual(["\r"]);
    r.taken();
    await vi.advanceTimersByTimeAsync(200);
    expect(r.keys).toEqual(["\r", "\x1b"]);
    vi.useRealTimers();
  });
});

describe("what the chat's peek adds", () => {
  function rig(rows: string[], status: string) {
    const pane = Object.assign(Object.create(TerminalPane.prototype) as object, {
      lastSentText: null,
      screenText: () => rows,
      screenLogicalText: () => rows,
      screenBlock: () => null,
    });
    const real = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(real, { _agents: {}, remoteHostMemo: null, remoteMenus: null });
    const shared = Object.assign(real.remoteHost(), {
      listInput: () => ({ workspaces: [] }),
      terminal: () => pane,
      phase: () => (status === "waiting" ? "waiting" : "ready"),
      agentKind: () => "claude",
      agentKey: () => "k",
      inputGen: () => 1,
    });
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, {
      staleWaiting: new StaleWaiting(),
      _agents: { p: { lead: { kind: "claude", status } } },
      remoteHostMemo: shared,
      findPaneById: () => pane,
    });
    return { mgr, chat: () => mgr.chatHostFor("p").peek(50), phone: () => peek(shared, "p", 50) };
  }

  it("takes the agent's word for a menu with no hint", () => {
    const rows = ["Go?", "\u276f 1. Yes", "  2. No", "some status"];
    expect(rig(rows, "working").chat().menu).toEqual([]);
    expect(rig(rows, "waiting").chat().menu).toHaveLength(2);
  });

  it("gives an unnumbered dialog's rows", () => {
    const r = rig(["Sure?", "\u276f No", "  Yes", "Enter to confirm \u00b7 Esc to cancel"], "working").chat();
    expect(r.menu).toEqual([]);
    expect(r.dialog).toContain("\u276f No");
  });

  it("adds option descriptions for the chat only", () => {
    const rows = ["Which?", "\u276f 1. A", "     the quick one", "  2. B", "", "  Esc to cancel"];
    const r = rig(rows, "working");
    expect(r.chat().menu[0].detail).toBe("the quick one");
    expect(r.phone().menu[0]).not.toHaveProperty("detail");
  });
});

describe("a waiting the screen has outlived", () => {
  const rule = "\u2500".repeat(40);
  const answered = [rule, "\u276f ", rule, "\u23f8 manual mode on \u00b7 esc to interrupt", "", "\u23fa main"];
  const dialog = ["Do you want to proceed?", "\u276f 1. Yes", "  2. No", "", "Esc to cancel"];

  it("is working after 2 s, and waiting again the moment a dialog is up", async () => {
    vi.useFakeTimers();
    let rows = answered;
    const sent: string[] = [];
    const pane = Object.assign(Object.create(TerminalPane.prototype) as object, {
      lastSentText: null,
      screenTail: () => rows,
      screenBlock: () => (rows === dialog ? "select" : null),
      pasteText: (t: string) => sent.push(t) > 0,
    });
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, {
      staleWaiting: new StaleWaiting(),
      interrupted: new Set(),
      deliveries: new Map(),
      paneStatus: new Map(),
      remoteDialogs: new DialogDebounce(),
      _agents: { p: { lead: { kind: "claude", source: "hook", status: "waiting", tool: null }, subagents: [] } },
      findPaneById: () => pane,
    });
    const phase = () => (mgr as unknown as { queuePhaseOf(id: string): string }).queuePhaseOf("p");
    expect(phase()).toBe("waiting");
    await vi.advanceTimersByTimeAsync(2000);
    expect(phase()).toBe("working");
    rows = dialog;
    expect(phase()).toBe("waiting");
    expect(await mgr.sendToPane("p", "hi", true)).toBe("waiting");
    expect(sent).toEqual([]);
    vi.useRealTimers();
  });
});

describe("a panel widened for the chat", () => {
  const canvas = (moved: object[], zoom = 1) => ({
    isSplit: () => false,
    fullscreenId: () => null,
    areaSize: () => ({ w: 1600, h: 900 }),
    screenToWorld: (p: { x: number; y: number }) => ({ x: p.x / zoom, y: p.y / zoom }),
    arrangeBegin: () => ({}),
    arrangeSet: (_id: string, r: object) => void moved.push(r),
    arrangeEnd: vi.fn(),
  });
  const widen = (panels: { id: string; x: number; y: number; w: number; h: number }[]) => {
    const moved: object[] = [];
    const c = canvas(moved);
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, {
      config: { workspaces: [{ id: 1, panels: panels.map((p) => ({ ...p, z: 1, spec: { id: p.id } })) }] },
      canvases: new Map([[1, c]]),
      persistDebounced: () => {},
    });
    (mgr as unknown as { widenForChat(id: string): void }).widenForChat("p");
    expect(c.arrangeEnd.mock.calls).toEqual(moved.length ? [["p", true]] : []);
    return moved;
  };
  const p = { id: "p", x: 10, y: 20, w: 800, h: 500 };

  it("takes the chat's size only from the default, over no neighbour", () => {
    const chat = [{ x: 10, y: 20, w: 696, h: 760 }];
    expect(widen([p])).toEqual(chat);
    expect(widen([{ ...p, w: 793, h: 484 }])).toEqual(chat);
    expect(widen([{ ...p, w: 900 }])).toEqual([]);
    expect(widen([p, { id: "q", x: 10, y: 536, w: 800, h: 500 }])).toEqual([]);
  });

  it("narrows a panel that fills the area, keeping its height, after a window resize too", () => {
    const column = (h: number) => [{ x: 10, y: 20, w: 696, h }];
    expect(widen([{ ...p, w: 1600, h: 900 }])).toEqual(column(900));
    const full = { ...p, w: 2223, h: 1308 };
    expect(widen([full])).toEqual([]);
    noteGivenPanel("p", { w: 2223, h: 1308 });
    expect(widen([full])).toEqual(column(1308));
    expect(widen([{ ...full, w: 2000 }])).toEqual([]);
    localStorage.clear();
  });

  it("is a column as tall as the anchor, to its right, for a new default-chat agent", async () => {
    const run = async (panels: object[], agent: string) => {
      let at: unknown;
      const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
      Object.assign(mgr, {
        config: { chat_ui: true, chat_default_agents: ["claude"], workspaces: [{ id: 1, panels }] },
        activeId: 1,
        shells: [],
        canvases: new Map([[1, canvas([])]]),
        activePaneId: () => "a",
        resolveShell: (s: string) => s,
        insertPanel: async (...a: unknown[]) => void (at = a[5]),
      });
      await mgr.newPanel({ shell: "s", startupCmd: agent, agent });
      return at;
    };
    const anchor = { x: 0, y: 0, w: 2223, h: 1308, z: 1, spec: { id: "a", pane_kind: "note" } };
    const term = { ...anchor, spec: { id: "a" } };
    expect(await run([term], "claude")).toEqual({ size: { w: 696, h: 1308 }, center: { x: 2587, y: 654 } });
    expect(await run([{ ...term, w: 800, h: 500 }], "claude")).toMatchObject({ size: { w: 696, h: 760 } });
    expect(await run([anchor], "claude")).toMatchObject({ size: { w: 696, h: 760 } });
    expect(await run([term], "codex")).toEqual({ size: undefined, center: undefined });
  });

  it("reopens a closed chat where it stood", async () => {
    const ws = { id: 1, panels: [] as object[] };
    const seen: unknown[] = [];
    const spec = { id: "p" };
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    Object.assign(mgr, {
      config: { workspaces: [ws] },
      activeId: 1,
      closedStack: { pop: () => ({ spec, closedAt: 0, rect: { x: 10, y: 20, w: 696, h: 760 } }) },
      forgetClosed: () => {},
      activePaneId: () => null,
      insertPanel: async (...a: unknown[]) => {
        seen.push(a[5]);
        ws.panels.push({ spec });
      },
    });
    await mgr.reopenClosedPane();
    expect(seen).toEqual([{ size: { w: 696, h: 760 }, center: { x: 358, y: 400 } }]);
  });
});
