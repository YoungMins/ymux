// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { mountCommandPalette, toggle } from "./CommandPalette";
import type { CommandDef } from "./commands";

const key = (el: HTMLElement, k: string): void => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
};

describe("CommandPalette ARIA", () => {
  const ran: string[] = [];
  const cmds: CommandDef[] = [
    { id: "a", label: () => "Alpha", action: () => void ran.push("a") },
    { id: "b", label: () => "Beta", keybinding: "Ctrl+Shift+B", action: () => void ran.push("b") },
  ];
  let opener: HTMLButtonElement;

  beforeEach(() => {
    document.body.innerHTML = '<button id="op">x</button>';
    opener = document.getElementById("op") as HTMLButtonElement;
    opener.focus();
    mountCommandPalette(document.body, cmds);
  });

  it("is a combobox over a listbox of options", () => {
    toggle();
    const input = document.querySelector<HTMLInputElement>(".palette__input")!;
    const list = document.querySelector<HTMLElement>(".palette__list")!;
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-controls")).toBe(list.id);
    expect(list.getAttribute("role")).toBe("listbox");
    const opts = [...list.querySelectorAll<HTMLElement>("[role=option]")];
    expect(opts).toHaveLength(2);
    expect(opts[0].getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(opts[0].id);
    expect(document.querySelector(".palette")!.getAttribute("role")).toBe("dialog");
  });

  it("moves aria-activedescendant with the arrows", () => {
    toggle();
    const input = document.querySelector<HTMLInputElement>(".palette__input")!;
    key(input, "ArrowDown");
    const opts = [...document.querySelectorAll<HTMLElement>("[role=option]")];
    expect(opts[1].getAttribute("aria-selected")).toBe("true");
    expect(opts[0].getAttribute("aria-selected")).toBe("false");
    expect(input.getAttribute("aria-activedescendant")).toBe(opts[1].id);
  });

  it("shows the shortcut in the placeholder and returns focus on close", () => {
    toggle();
    const input = document.querySelector<HTMLInputElement>(".palette__input")!;
    expect(input.placeholder).toMatch(/\((Ctrl|⌃|⌘)/);
    key(input, "Escape");
    expect(document.activeElement).toBe(opener);
  });
});
