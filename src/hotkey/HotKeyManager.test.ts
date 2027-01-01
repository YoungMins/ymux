// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const saved: string[] = [];
let fail = false;
let rev = 0;
vi.mock("../ipc/bridge", () => ({
  api: {},
  describeError: String,
  onLibraryChanged: vi.fn(),
  libraryApi: {
    put: async (i: { label: string }) => {
      if (fail) throw "disk";
      saved.push(i.label);
      return { rev: -1, items: [], read_only: false };
    },
  },
}));

import { openHotKeyManager } from "./HotKeyManager";
import { applySnapshot } from "../library/store";

const btn = (name: string): HTMLButtonElement =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === name || b.title === name)!;
const flush = (): Promise<unknown> => new Promise((r) => setTimeout(r, 0));
const open = () => {
  const commit = vi.fn();
  openHotKeyManager([{ label: "own", command: "ls" }], null, commit, () => undefined);
  return commit;
};

afterEach(() => {
  document.body.replaceChildren();
  saved.length = 0;
});

describe("HotKeyManager, shared list", () => {
  it("stays open on a failed save, then saves a moved row once", async () => {
    const commit = open();
    fail = true;
    btn("Move to shared").click();
    btn("Save").click();
    await flush();
    expect(commit).not.toHaveBeenCalled();
    expect(document.querySelector(".hotkey-modal__error")!.textContent).toContain("disk");
    fail = false;
    btn("Save").click();
    await flush();
    expect(saved).toEqual(["own"]);
    expect(commit).toHaveBeenCalledWith([]);
    expect(document.querySelector(".hotkey-modal")).toBeNull();
  });

  it("does not add a second copy of a hotkey that is already shared", async () => {
    applySnapshot({
      rev: ++rev,
      items: [{ id: "a", kind: "hotkey", label: "own", text: "ls", batch: false, color: "", updated_ms: 1 }],
      read_only: false,
    });
    const commit = open();
    btn("Move to shared").click();
    btn("Save").click();
    await flush();
    expect(saved).toEqual([]);
    expect(commit).toHaveBeenCalledWith([]);
  });

  it("locks a read-only shared list and still saves the panel's", async () => {
    applySnapshot({
      rev: ++rev,
      read_only: true,
      items: [{ id: "a", kind: "hotkey", label: "a", text: "a", batch: false, color: "", updated_ms: 1 }],
    });
    const commit = open();
    const shared = [...document.querySelectorAll<HTMLInputElement>(".hotkey-modal__list--shared :is(input, textarea, button)")];
    expect(shared.length).toBeGreaterThan(0);
    expect(shared.every((el) => el.disabled)).toBe(true);
    expect(btn("Move to shared")).toBeUndefined();
    btn("Save").click();
    await flush();
    expect(commit).toHaveBeenCalledWith([{ label: "own", command: "ls", batch: false }]);
    expect(saved).toEqual([]);
  });
});
