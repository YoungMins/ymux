// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/headless";
import { TerminalPane } from "./TerminalPane";

/// A pane without xterm: only what the chat overlay touches.
function fakePane() {
  const view = {
    element: document.createElement("textarea"),
    focus: vi.fn(() => view.element.focus()),
    setShown: vi.fn(),
    setFontSize: vi.fn(),
    attach: vi.fn(),
    openSearch: vi.fn(),
    selection: vi.fn(() => ""),
    dispose: vi.fn(),
  };
  const element = document.createElement("div");
  element.tabIndex = 0;
  const termHost = document.createElement("div");
  element.appendChild(termHost);
  document.body.appendChild(element);
  const term = { focus: vi.fn(), blur: vi.fn(), options: {} };
  const pane = Object.create(TerminalPane.prototype) as TerminalPane;
  Object.assign(pane, {
    element,
    termHost,
    term,
    opts: { createChatView: async () => view },
    statusMachine: { onFocus: vi.fn() },
    hotkeyBar: null,
    searchBar: null,
    chatMode: false,
    chatEl: null,
    chatView: null,
    chatDrops: [],
    chatLoading: false,
    chatFailed: false,
    chatOnScreen: true,
    chatObserver: null,
    disposed: false,
    canvasZoom: 1,
    baseFontSize: 14,
    scheduleFit: vi.fn(),
  });
  const written = vi.fn();
  Object.assign(pane, { typeText: written });
  return { pane, view, element, termHost, term, written, fit: (pane as unknown as { scheduleFit: unknown }).scheduleFit };
}

const loaded = () => new Promise<void>((r) => setTimeout(r, 0));

describe("TerminalPane chat mode", () => {
  it("hides the terminal without removing its box, and comes back", async () => {
    const { pane, view, element, termHost, fit } = fakePane();
    pane.setChatMode(true);
    expect(termHost.style.visibility).toBe("hidden");
    expect(termHost.style.display).toBe("");
    expect(fit).not.toHaveBeenCalled();
    await loaded();
    expect(element.querySelector(".pane__chat")?.contains(view.element)).toBe(true);
    pane.setChatMode(false);
    expect(termHost.style.visibility).toBe("");
    expect(view.setShown).toHaveBeenLastCalledWith(false);
    expect(fit).toHaveBeenCalledWith({ pinGrid: false });
  });

  it("starts below the title row while that has a badge", () => {
    const { pane, element, termHost } = fakePane();
    const at = (e: HTMLElement, top: number): void => void Object.defineProperty(e, "offsetTop", { value: top });
    const titleEl = document.createElement("div");
    const bar = document.createElement("div");
    // Without hotkeys the bar floats over the title row.
    bar.className = "hotkey-bar--empty";
    at(bar, 4);
    at(termHost, 20);
    let account: { id: string; name: string; color: string } | null = { id: "b", name: "Work", color: "" };
    Object.assign(pane, { titleEl, hotkeyBar: { element: bar }, spec: { title: "x" }, id: "p", spawned: false });
    Object.assign((pane as unknown as { opts: object }).opts, { accountBadge: () => account });
    pane.paintTitle();
    pane.setChatMode(true);
    const chat = element.querySelector<HTMLElement>(".pane__chat")!;
    expect(chat.style.top).toBe("20px");
    account = null;
    pane.paintTitle();
    expect(chat.style.top).toBe("4px");
  });

  it("keeps files dropped while the view is still loading", async () => {
    const { pane, view } = fakePane();
    pane.setChatMode(true);
    pane.typePaths(["C:\\a.png"]);
    await loaded();
    expect(view.attach.mock.calls).toEqual([[["C:\\a.png"]]]);
  });

  it("never focuses xterm and sends dropped files to the composer", async () => {
    const { pane, view, term, written } = fakePane();
    pane.setChatMode(true);
    pane.focus();
    await loaded();
    pane.focus();
    pane.toggleSearch();
    pane.typePaths(["C:\\a.png"]);
    expect(term.focus).not.toHaveBeenCalled();
    expect(view.focus).toHaveBeenCalled();
    expect(view.openSearch).toHaveBeenCalled();
    expect(view.attach).toHaveBeenCalledWith(["C:\\a.png"]);
    expect(written).not.toHaveBeenCalled();
  });

  it("never hands the keyboard to the shell when the view falls away", async () => {
    const { pane, view, element, term } = fakePane();
    pane.setChatMode(true);
    await loaded();
    view.element.focus();
    pane.setChatMode(false);
    expect(term.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(element);
  });

  it("stays a terminal when the view cannot be loaded", async () => {
    const { pane, termHost } = fakePane();
    Object.assign(pane, {
      opts: {
        createChatView: async () => {
          throw new Error("no");
        },
      },
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    pane.setChatMode(true);
    await loaded();
    expect(pane.chatOn).toBe(false);
    expect(termHost.style.visibility).toBe("");
    pane.setChatMode(true);
    expect(pane.chatOn).toBe(false);
    quiet.mockRestore();
  });
});

describe("TerminalPane.inputBoxText on one row", () => {
  it("sees past the dim placeholder and the drawn cursor, not typed text", async () => {
    const empty = async (screen: string): Promise<boolean> => {
      const term = new Terminal({ rows: 5, cols: 40, allowProposedApi: true });
      await new Promise<void>((done) => term.write(screen, done));
      const pane = Object.assign(Object.create(TerminalPane.prototype) as object, { spawned: true, term });
      return (pane as unknown as TerminalPane).inputBoxText() === "";
    };
    expect(await empty("history\r\n\u276f \x1b[7m \x1b[0m\r\n")).toBe(true);
    expect(await empty("\u203a \x1b[2mAsk Codex to do anything\x1b[0m")).toBe(true);
    expect(await empty("\u2502 \u276f \x1b[7mT\x1b[0;2mry it\x1b[0m   \u2502")).toBe(true);
    expect(await empty("\u276f fix the tes\x1b[7mt\x1b[0m")).toBe(false);
    expect(await empty("no input row here")).toBe(false);
  });
});

describe("TerminalPane.inputBoxText", () => {
  it("reads every row of the box, not the list or status under it", async () => {
    const term = new Terminal({ rows: 8, cols: 40, allowProposedApi: true });
    const rule = "\u2500".repeat(20);
    const screen = [`\u276f old`, rule, `\u276f first line`, "  second line", rule, "> Auto mode: on"].join("\r\n");
    await new Promise<void>((done) => term.write(screen, done));
    const pane = Object.assign(Object.create(TerminalPane.prototype) as object, { spawned: true, term });
    expect((pane as unknown as TerminalPane).inputBoxText()?.split(/\s+/)).toEqual(["first", "line", "second", "line"]);
    await new Promise<void>((done) => term.write(`\x1b[2J\x1b[H${rule}\r\n\u276f Fix this:\r\n\r\n  details\r\n${rule}`, done));
    expect((pane as unknown as TerminalPane).inputBoxText()?.split(/\s+/)).toEqual(["Fix", "this:", "details"]);
  });
});
