// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { t } from "../i18n/i18n";
import { libraryApi } from "../ipc/bridge";
import type { LibraryItem, LibrarySnapshot } from "../types";
import { applySnapshot, sharedMemos } from "./store";
import { MemosView } from "./MemosView";

let rev = 0;
let items: LibraryItem[] = [];
let readOnly = false;

const snap = (): LibrarySnapshot => ({ rev: ++rev, items: items.map((i) => ({ ...i })), read_only: readOnly });
const memo = (id: string, text: string): LibraryItem => ({
  id, kind: "memo", label: "", text, batch: false, color: "yellow", updated_ms: 1,
});
/** A change made elsewhere. */
const elsewhere = (next: LibraryItem[]): void => {
  items = next;
  applySnapshot(snap());
};

let put: MockInstance<typeof libraryApi.put>;
let remove: MockInstance<typeof libraryApi.remove>;
let view: MemosView;

beforeEach(() => {
  vi.useFakeTimers();
  readOnly = false;
  elsewhere([]);
  put = vi.spyOn(libraryApi, "put").mockImplementation(async (item) => {
    const { base: _, ...kept } = item;
    // As library.rs's `clean_text` does.
    const text = kept.text.replace(/\r\n/g, "\n").replace(/[^\P{Cc}\n\t]/gu, "").slice(0, 20_000);
    const full = { ...kept, text, updated_ms: 2 };
    const at = items.findIndex((i) => i.id === item.id);
    if (at < 0) items.unshift(full);
    else items[at] = full;
    return snap();
  });
  remove = vi.spyOn(libraryApi, "remove").mockImplementation(async (id) => {
    items = items.filter((i) => i.id !== id);
    return snap();
  });
  view = new MemosView();
  document.body.append(view.element);
});

afterEach(() => {
  view.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const areas = (): HTMLTextAreaElement[] => [...view.element.querySelectorAll("textarea")];
const add = (): void => view.element.querySelector<HTMLButtonElement>(".memos__new")!.click();
const del = (): void => view.element.querySelector<HTMLButtonElement>(".memo-card__delete")!.click();
const type = (area: HTMLTextAreaElement, value: string): void => {
  area.value = value;
  area.dispatchEvent(new Event("input"));
};
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe("MemosView saving", () => {
  it("saves 500 ms after the last key, and only a change", async () => {
    elsewhere([memo("a", "one")]);
    const [area] = areas();
    type(area, "two");
    await tick(400);
    type(area, "three");
    await tick(400);
    expect(put).not.toHaveBeenCalled();
    await tick(100);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0][0]).toMatchObject({ id: "a", text: "three", kind: "memo", color: "yellow" });
    area.focus();
    area.blur();
    await tick(1000);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("saves on blur without waiting", async () => {
    elsewhere([memo("a", "one")]);
    const [area] = areas();
    area.focus();
    type(area, "two");
    area.blur();
    await tick();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("stores a new memo only once it has text", async () => {
    add();
    const [area] = areas();
    area.blur();
    type(area, "  \n");
    await tick(600);
    await view.flush();
    expect(put).not.toHaveBeenCalled();
    type(area, "hello");
    await tick(500);
    expect(put).toHaveBeenCalledTimes(1);
    expect(areas()).toEqual([area]);
    expect(sharedMemos().map((m) => m.text)).toEqual(["hello"]);
  });

  it("keeps the text when a save fails, says so, and retries on blur", async () => {
    elsewhere([memo("a", "one")]);
    const [area] = areas();
    put.mockRejectedValueOnce(new Error("disk"));
    area.focus();
    type(area, "two");
    await tick(500);
    const note = view.element.querySelector<HTMLElement>(".memo-card__error")!;
    expect(note.hidden).toBe(false);
    expect(area.value).toBe("two");
    area.blur();
    await tick();
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1][0].base).toBe("one");
    expect(items[0].text).toBe("two");
    expect(note.hidden).toBe(true);
  });

  it("flush writes what is still waiting, including an edit made during a save", async () => {
    elsewhere([memo("a", "one")]);
    const [area] = areas();
    type(area, "two");
    const first = view.flush();
    type(area, "three");
    await Promise.all([first, view.flush()]);
    expect(items[0].text).toBe("three");
  });
});

describe("MemosView changes from elsewhere", () => {
  it("replaces an untouched memo, adds and drops others, keeping the textarea", () => {
    elsewhere([memo("a", "one"), memo("b", "two")]);
    const [a] = areas();
    elsewhere([memo("c", "new"), memo("a", "changed")]);
    expect(areas().map((x) => x.value)).toEqual(["new", "changed"]);
    expect(areas()[1]).toBe(a);
  });

  it("does not overwrite an unsaved edit", async () => {
    elsewhere([memo("a", "one")]);
    const [area] = areas();
    type(area, "mine");
    elsewhere([memo("a", "theirs")]);
    expect(area.value).toBe("mine");
    await tick(500);
    expect(items[0].text).toBe("mine");
  });

  it("waits until the user leaves a memo being typed in", () => {
    elsewhere([memo("a", "one")]);
    const [area] = areas();
    area.focus();
    elsewhere([memo("a", "theirs")]);
    expect(area.value).toBe("one");
    area.blur();
    expect(area.value).toBe("theirs");
    expect(put).not.toHaveBeenCalled();
  });

  it("sends the previous save as the next one's base", async () => {
    elsewhere([memo("a", "one")]);
    const [area] = areas();
    area.focus();
    type(area, "two");
    await tick(500);
    type(area, "three");
    await tick(500);
    expect(put.mock.calls.map((c) => c[0].base)).toEqual(["one", "two"]);
  });

  it("sends the old base after an outside change while typing, and shows the copy", async () => {
    elsewhere([memo("a", "one")]);
    const [area] = areas();
    area.focus();
    type(area, "mine");
    area.setSelectionRange(2, 2);
    elsewhere([memo("a", "theirs")]);
    put.mockImplementationOnce(async () => {
      items = [memo("a", "mine"), memo("copy", "theirs")];
      return snap();
    });
    await tick(500);
    expect(put.mock.calls[0][0]).toMatchObject({ text: "mine", base: "one" });
    expect(areas().map((x) => x.value)).toEqual(["mine", "theirs"]);
    expect(areas()[0]).toBe(area);
    expect(document.activeElement).toBe(area);
    expect(area.selectionStart).toBe(2);
  });

  it("is read-only when the library is", () => {
    readOnly = true;
    elsewhere([memo("a", "one")]);
    expect(areas()[0].readOnly).toBe(true);
    expect(view.element.querySelector<HTMLButtonElement>(".memos__new")!.disabled).toBe(true);
    expect(view.element.querySelector<HTMLElement>(".memos__readonly")!.hidden).toBe(false);
  });
});

describe("MemosView delete", () => {
  const toast = (): HTMLButtonElement | null => document.querySelector("button.toast");

  it("removes a memo and puts the same id back on Undo, with the unsaved text", async () => {
    elsewhere([memo("a", "one")]);
    type(areas()[0], "edited");
    del();
    await tick();
    expect(remove).toHaveBeenCalledWith("a");
    expect(areas()).toHaveLength(0);
    toast()!.click();
    await tick();
    expect(put.mock.calls.at(-1)![0]).toMatchObject({ id: "a", text: "edited" });
    expect(areas().map((x) => x.value)).toEqual(["edited"]);
  });

  it("deletes a memo holding characters the library strips", async () => {
    elsewhere([memo("a", "one")]);
    areas()[0].focus();
    type(areas()[0], "two\u001b");
    await tick(500);
    del();
    await tick();
    expect(remove).toHaveBeenCalledWith("a");
    expect(areas()).toHaveLength(0);
  });

  it("deletes only the card's own text when the memo changed elsewhere meanwhile", async () => {
    elsewhere([memo("a", "one")]);
    type(areas()[0], "mine");
    elsewhere([memo("a", "theirs")]);
    del();
    await tick();
    expect(remove).not.toHaveBeenCalled();
    expect(areas().map((x) => x.value)).toEqual(["theirs"]);
    toast()!.click();
    await tick();
    expect(areas().map((x) => x.value).sort()).toEqual(["mine", "theirs"]);
  });

  it("does not ask the backend about a memo it never stored, and offers no Undo for a blank one", async () => {
    add();
    del();
    await tick(600);
    expect(areas()).toHaveLength(0);
    expect(remove).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(toast()).toBeNull();
  });

  it("offers Undo for a memo whose first save failed", async () => {
    put.mockRejectedValueOnce(new Error("disk"));
    add();
    type(areas()[0], "only here");
    await tick(500);
    del();
    await tick();
    expect(remove).not.toHaveBeenCalled();
    toast()!.click();
    await tick();
    expect(items.map((i) => i.text)).toEqual(["only here"]);
  });

  it("drops the save error once there is nothing left to save", async () => {
    elsewhere([memo("a", "one")]);
    put.mockRejectedValueOnce(new Error("disk"));
    type(areas()[0], "two");
    await tick(500);
    type(areas()[0], "one");
    await tick(500);
    expect(view.element.querySelector<HTMLElement>(".memo-card__error")!.hidden).toBe(true);
  });

  it("closes the colour choice on a press outside it", () => {
    elsewhere([memo("a", "one")]);
    const swatches = view.element.querySelector<HTMLElement>(".memo-card__swatches")!;
    view.element.querySelector<HTMLButtonElement>(".memo-card__dot")!.click();
    swatches.querySelector("button")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(swatches.hidden).toBe(false);
    areas()[0].dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(swatches.hidden).toBe(true);
  });

  it("keeps the memo when the removal fails", async () => {
    elsewhere([memo("a", "one")]);
    remove.mockRejectedValueOnce(new Error("disk"));
    del();
    await tick();
    expect(areas().map((x) => x.value)).toEqual(["one"]);
    expect(areas()[0].readOnly).toBe(false);
    const error = view.element.querySelector<HTMLElement>(".memo-card__error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe(t("memoLib.deleteFailed"));
  });
});
