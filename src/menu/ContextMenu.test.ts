// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeContextMenu, showContextMenu, type ContextMenuEntry } from "./ContextMenu";

const key = (k: string): void => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
};

const items = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(".context-menu__item")];

describe("ContextMenu keyboard", () => {
  let opener: HTMLButtonElement;
  let picked: string[];
  let entries: ContextMenuEntry[];

  beforeEach(() => {
    document.body.innerHTML = '<button id="op">open</button>';
    opener = document.getElementById("op") as HTMLButtonElement;
    opener.focus();
    picked = [];
    entries = [
      { header: "Group" },
      { label: "Off", disabled: true, onSelect: () => picked.push("off") },
      { label: "A", onSelect: () => picked.push("a") },
      "separator",
      { label: "B", checked: true, onSelect: () => picked.push("b") },
      { label: "C", checked: false, checkbox: true, onSelect: () => picked.push("c") },
    ];
    showContextMenu(10, 10, entries);
  });

  afterEach(() => closeContextMenu());

  it("focuses the first enabled item on open", () => {
    expect(document.activeElement).toBe(items()[1]);
    expect(items()[1].textContent).toBe("A");
  });

  it("marks disabled and stateful rows for assistive tech", () => {
    const [off, , b, c] = items();
    expect(off.getAttribute("aria-disabled")).toBe("true");
    expect(b.getAttribute("role")).toBe("menuitemradio");
    expect(b.getAttribute("aria-checked")).toBe("true");
    expect(c.getAttribute("role")).toBe("menuitemcheckbox");
    expect(c.getAttribute("aria-checked")).toBe("false");
    expect(b.textContent).toBe("B");
  });

  it("ArrowDown/ArrowUp wrap and skip disabled rows", () => {
    key("ArrowDown");
    expect(document.activeElement?.textContent).toBe("B");
    key("ArrowDown");
    expect(document.activeElement?.textContent).toBe("C");
    key("ArrowDown");
    expect(document.activeElement?.textContent).toBe("A");
    key("ArrowUp");
    expect(document.activeElement?.textContent).toBe("C");
  });

  it("Home and End jump to the ends", () => {
    key("End");
    expect(document.activeElement?.textContent).toBe("C");
    key("Home");
    expect(document.activeElement?.textContent).toBe("A");
  });

  it("Enter and Space activate, close and hand focus back", () => {
    key("ArrowDown");
    key("Enter");
    expect(picked).toEqual(["b"]);
    expect(document.querySelector(".context-menu")).toBeNull();
    expect(document.activeElement).toBe(opener);

    showContextMenu(10, 10, entries);
    key(" ");
    expect(picked).toEqual(["b", "a"]);
  });

  it("Escape closes and returns focus to the opener", () => {
    key("Escape");
    expect(document.querySelector(".context-menu")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("does not activate a disabled row", () => {
    const spy = vi.fn();
    items()[0].addEventListener("click", spy);
    items()[0].click();
    expect(picked).toEqual([]);
  });
});

describe("ContextMenu submenu", () => {
  it("replaces the menu with the group's entries beside the row and runs a choice from it", () => {
    document.body.innerHTML = "";
    const picked: string[] = [];
    showContextMenu(10, 10, [
      { label: "Plain", onSelect: () => picked.push("plain") },
      { label: "Group", submenu: [{ label: "Inner", onSelect: () => picked.push("inner") }] },
    ]);
    const group = items()[1];
    expect(group.getAttribute("aria-haspopup")).toBe("menu");
    group.click();
    expect(items().map((i) => i.textContent)).toEqual(["Inner"]);
    items()[0].click();
    expect(picked).toEqual(["inner"]);
    expect(document.querySelector(".context-menu")).toBeNull();
  });

  it("Escape and ArrowLeft go up one level at a time, then Escape closes and hands focus back", () => {
    document.body.innerHTML = '<button id="op2">open</button>';
    const op = document.getElementById("op2") as HTMLButtonElement;
    op.focus();
    showContextMenu(10, 10, [
      { label: "Plain", onSelect: () => {} },
      { label: "Group", submenu: [{ label: "Inner", onSelect: () => {} }] },
    ]);
    key("ArrowDown");
    key("ArrowRight");
    expect(items().map((i) => i.textContent)).toEqual(["Inner"]);
    key("ArrowLeft");
    expect(items().map((i) => i.textContent)).toEqual(["Plain", "Group"]);
    expect(document.activeElement?.textContent).toBe("Group");
    key("ArrowRight");
    key("Escape");
    expect(items().map((i) => i.textContent)).toEqual(["Plain", "Group"]);
    key("Escape");
    expect(document.querySelector(".context-menu")).toBeNull();
    expect(document.activeElement).toBe(op);
  });
});