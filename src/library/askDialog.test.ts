// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryItem, LibrarySnapshot } from "../types";

const { writes, answers, server, snapshot, answer } = vi.hoisted(() => {
  const server = { rev: 0, items: [] as LibraryItem[] };
  const answers: unknown[][] = [];
  const snapshot = (): LibrarySnapshot => ({ rev: ++server.rev, read_only: false, items: server.items });
  const answer = (verb: string) => async (id: string, seen: unknown) => {
    answers.push([verb, id, seen]);
    server.items = server.items.map((i) => (i.id === id ? { ...i, ask: undefined } : i));
    return snapshot();
  };
  return { writes: [] as string[], answers, server, snapshot, answer };
});

vi.mock("../ipc/bridge", () => ({
  api: {
    writePane: vi.fn(async (_id: string, bytes: Uint8Array) => {
      writes.push(new TextDecoder().decode(bytes));
    }),
  },
  libraryApi: { accept: answer("accept"), reject: answer("reject"), put: vi.fn(), remove: vi.fn(), reorder: vi.fn() },
  onLibraryChanged: vi.fn(),
  describeError: String,
}));
vi.mock("../ui/Toast", () => ({ showToast: vi.fn() }));

import { HotKeyBar } from "../terminal/HotKeyBar";
import { openHotKeyManager } from "../hotkey/HotKeyManager";
import { clearDrafts } from "../chat/composer";
import { createChatView } from "../chat/ChatView";
import { FakeHost } from "../chat/fakeHost";
import { revealHidden } from "./askDialog";
import { sharedAsDef, visibleHotkeys } from "./hotkeys";
import { applySnapshot } from "./store";

const COMMAND = "echo hi\nrm -rf x\u202e";
const waiting = (prev: NonNullable<LibraryItem["ask"]>["prev"] = null): LibraryItem => ({
  id: "a",
  kind: "hotkey",
  label: "go",
  text: COMMAND,
  batch: true,
  color: "",
  updated_ms: 1,
  ask: { from: "<b>Pixel</b>", prev },
});
const load = (...next: LibraryItem[]): void => {
  server.items = next;
  applySnapshot(snapshot());
};
const tick = () => new Promise((r) => setTimeout(r, 0));
const dialog = () => document.querySelector<HTMLElement>(".ask-dialog")!;
const press = async (label: string): Promise<void> => {
  [...dialog().querySelectorAll("button")].find((b) => b.textContent === label)!.click();
  await tick();
};
const sent = vi.fn(async () => "sent" as const);

beforeEach(() => {
  document.body.replaceChildren();
  writes.length = answers.length = 0;
  sent.mockClear();
  load(waiting());
});

function bar(): HotKeyBar {
  const b = new HotKeyBar({
    paneId: "p",
    initial: [],
    initialBgColor: null,
    onChange: () => undefined,
    onBgColorChange: () => undefined,
    sendPrompt: sent,
  });
  document.body.appendChild(b.element);
  return b;
}

describe("a hotkey a phone wrote", () => {
  it("only asks on the bar, shows all of it and starts on later", async () => {
    const b = bar();
    b.element.querySelector<HTMLButtonElement>(".hotkey-bar__btn--ask")!.click();
    expect(dialog().querySelector("pre")!.textContent).toBe("echo hi↵\nrm -rf x⟨U+202E⟩");
    expect(dialog().textContent).toContain("<b>Pixel</b>");
    expect(document.activeElement!.textContent).toBe("Later");
    await press("Later");
    expect([writes, answers, sent.mock.calls]).toEqual([[], [], []]);

    b.element.querySelector<HTMLButtonElement>(".hotkey-bar__btn--ask")!.click();
    await press("Use the new one");
    expect(answers).toEqual([["accept", "a", { label: "go", text: COMMAND, batch: true }]]);
    // Accepted, and only a further click runs it.
    expect([writes, sent.mock.calls]).toEqual([[], []]);
    expect(b.element.querySelector(".hotkey-bar__btn--ask")).toBeNull();
    b.dispose();
  });

  it("never sends from the chat's list", async () => {
    clearDrafts();
    const host = new FakeHost();
    host.hotkeyList = { shared: [sharedAsDef(waiting())], own: [] };
    const view = createChatView("p1", host);
    document.body.appendChild(view.element);
    view.setShown(true);
    view.element.querySelector<HTMLElement>(".chat-composer__hotkeys")!.click();
    view.element.querySelector<HTMLElement>(".chat-hotkeys__row--ask")!.click();
    await tick();
    expect(host.calls.filter((c) => c[0] === "send")).toEqual([]);
    expect(dialog()).not.toBeNull();
    await press("Later");
    view.dispose();
  });

  it("is answered, not edited, in the manager", async () => {
    load(waiting({ label: "go", text: "ls", batch: false }));
    openHotKeyManager([], null, () => undefined, () => undefined);
    const row = document.querySelector<HTMLElement>(".hotkey-modal__row--ask")!;
    expect(row.querySelector("input, textarea")).toBeNull();
    row.querySelector("button")!.click();
    expect(dialog().textContent).toContain("ls");
    await press("Put the old one back");
    expect(answers.map((a) => a[0])).toEqual(["reject"]);
    expect(document.querySelector(".hotkey-modal__row--ask")).toBeNull();
  });

  it("does not hide the panel's own identical one", () => {
    const own = [{ label: "go", command: COMMAND, batch: true }];
    expect(visibleHotkeys(own, [sharedAsDef(waiting())]).own).toEqual(own);
    expect(revealHidden("a\tb c\u00a0d\u3164")).toBe("a→\tb c⟨U+00A0⟩d⟨U+3164⟩");
  });
});
