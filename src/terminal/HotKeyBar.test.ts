// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const writes: string[] = [];
vi.mock("../ipc/bridge", () => ({
  api: {
    writePane: vi.fn(async (_id: string, bytes: Uint8Array) => {
      writes.push(new TextDecoder().decode(bytes));
    }),
  },
  libraryApi: {},
  onLibraryChanged: vi.fn(),
  describeError: String,
}));
const toasts = vi.fn();
vi.mock("../ui/Toast", () => ({ showToast: (t: string) => toasts(t) }));
vi.mock("../hotkey/HotKeyManager", () => ({ openHotKeyManager: vi.fn() }));

import { HotKeyBar, type HotKeyBarOptions } from "./HotKeyBar";
import { applySnapshot } from "../library/store";
import type { HotKeyDef, LibraryItem } from "../types";
import type { SendOutcome } from "../chat/host";

let rev = 0;
function library(...items: [string, string, boolean?][]): void {
  applySnapshot({
    rev: ++rev,
    read_only: false,
    items: items.map(([label, text, batch]): LibraryItem => ({ id: label, kind: "hotkey", label, text, batch: !!batch, color: "", updated_ms: 1 })),
  });
}

function make(initial: HotKeyDef[], over: Partial<HotKeyBarOptions> = {}) {
  return new HotKeyBar({ paneId: "p", initial, initialBgColor: null, onChange: () => undefined, onBgColorChange: () => undefined, ...over });
}

const shape = (bar: HotKeyBar): string[] =>
  [...bar.element.children].map((c) =>
    c.className.includes("divider") ? "|" : c.className.includes("manage") ? "gear" : c.className.includes("shared") ? `shared:${c.textContent}` : c.textContent!,
  );
const click = async (bar: HotKeyBar, label: string): Promise<void> => {
  [...bar.element.querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  library();
  writes.length = 0;
  toasts.mockClear();
});

describe("HotKeyBar", () => {
  it("shows the panel's, then the shared ones, and follows the library", () => {
    const around = vi.fn((render: () => void) => render());
    const bar = make([{ label: "own", command: "ls" }, { label: "same", command: "x" }], { around });
    expect(around).not.toHaveBeenCalled();
    library(["same", "x"], ["all", "pwd"]);
    expect(shape(bar)).toEqual(["own", "|", "shared:same", "shared:all", "gear"]);
    expect(around).toHaveBeenCalledTimes(1);
    // A memo is saved: the hotkeys are the same, so nothing is redrawn.
    library(["same", "x"], ["all", "pwd"]);
    expect(around).toHaveBeenCalledTimes(1);
    bar.setHotKeys([]);
    expect(shape(bar)).toEqual(["shared:same", "shared:all", "gear"]);
    expect(bar.element.classList.contains("hotkey-bar--empty")).toBe(false);
    library();
    expect(bar.element.classList.contains("hotkey-bar--empty")).toBe(true);
    bar.dispose();
    library(["late", "x"]);
    expect(shape(bar)).toEqual(["gear"]);
  });

  it("sends once for two quick clicks", async () => {
    let done!: (o: SendOutcome) => void;
    const send = vi.fn(() => new Promise<SendOutcome>((r) => (done = r)));
    library(["go", "x"]);
    const bar = make([], { sendPrompt: send });
    await click(bar, "go");
    await click(bar, "go");
    expect(send).toHaveBeenCalledTimes(1);
    done("sent");
    await new Promise((r) => setTimeout(r, 0));
    await click(bar, "go");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("says a different one is refused during a send, and still types a batch one", async () => {
    const send = vi.fn(() => new Promise<SendOutcome>(() => undefined));
    library(["go", "x"], ["other", "y"], ["lines", "c", true]);
    const bar = make([], { sendPrompt: send });
    await click(bar, "go");
    await click(bar, "other");
    expect(send).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveBeenCalledTimes(1);
    await click(bar, "lines");
    expect(writes).toEqual(["c\r"]);
    expect(toasts).toHaveBeenCalledTimes(1);
  });

  it("sends a shared hotkey to an agent whole, and types it raw without one", async () => {
    let agent = true;
    let outcome: SendOutcome = "sent";
    const send = vi.fn((_: string) => Promise.resolve(outcome));
    const onSubmit = vi.fn();
    library(["two", "a\nb\n"], ["lines", "c\nd", true]);
    const bar = make([{ label: "own", command: "o" }], { sendPrompt: (t) => (agent ? send(t) : null), onSubmit });

    await click(bar, "two");
    expect(send).toHaveBeenLastCalledWith("a\nb");
    expect(writes).toEqual([]);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(toasts).not.toHaveBeenCalled();

    // A refused message is reported, never typed raw.
    for (const o of ["blocked", "failed", "typed", "no-agent"] as const) {
      outcome = o;
      await click(bar, "two");
    }
    expect(toasts).toHaveBeenCalledTimes(4);
    expect(writes).toEqual([]);

    // Line by line, and a panel's own, stay raw with an agent too.
    send.mockClear();
    await click(bar, "lines");
    await click(bar, "own");
    expect(send).not.toHaveBeenCalled();
    expect(writes).toEqual(["c\r", "d\r", "o\r"]);

    agent = false;
    writes.length = 0;
    await click(bar, "two");
    expect(writes).toEqual(["a\rb\r"]);
  });
});
