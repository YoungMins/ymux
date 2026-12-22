// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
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
