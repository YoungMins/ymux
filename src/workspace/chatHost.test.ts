// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { paneEvents } from "../canvas/events";
import { DialogDebounce } from "../remote/dialogState";
import { MenuIds } from "../remote/menuId";
import { peek } from "../remote/remoteOps";
import { TerminalPane } from "../terminal/TerminalPane";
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
      typeText: (s: string) => typed.push(s),
    });
    const mgr = Object.create(WorkspaceManager.prototype) as WorkspaceManager;
    const lead = { kind: "claude", source: "hook", status: "done", tool: null };
    Object.assign(mgr, {
      _agents: { [ID]: { lead, subagents: [] } },
      rawAgents: {},
      interrupted: new Set(),
      chatUnsent: new Set(),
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
    return { mgr, typed, host: mgr.chatHostFor(ID) };
  }
  const question = ["Proceed?", "❯ 1. Yes", "  2. No", "", "Enter to select · Esc to cancel"];
  const echo = ["❯ 1. fix the header", "  2. fix the footer", "", "● Done.", "────", "❯ ", "────"];

  it("offers an open question, never the user's own numbered message", async () => {
    const open = rig(question);
    const p = open.host.peek(20);
    expect(p.menu.map((o) => o.label)).toEqual(["Yes", "No"]);
    expect(await open.host.answer(1, "Yes", p.menu_id)).toBe("sent");
    expect(open.typed).toEqual(["1"]);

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
