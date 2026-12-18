// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { askConfirm, askText, dismissDialog } from "./Dialog";

const key = (key: string): KeyboardEvent =>
  new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });

describe("dismissDialog", () => {
  it("cancels an open confirm without the user, and does nothing when none is open", async () => {
    dismissDialog();
    const answer = askConfirm("Close the running agent?");
    expect(document.querySelector(".dialog")).not.toBeNull();
    dismissDialog();
    expect(await answer).toBe(false);
    expect(document.querySelector(".dialog")).toBeNull();
  });
});

describe("askText keys", () => {
  it("Enter submits, and no key reaches the window's shortcut handler", async () => {
    const onWindow = vi.fn();
    window.addEventListener("keydown", onWindow);
    const answer = askText("Name", "old");
    const input = document.querySelector<HTMLInputElement>(".dialog__input")!;
    input.value = "new";
    input.dispatchEvent(key("W"));
    input.dispatchEvent(key("Enter"));
    expect(await answer).toBe("new");
    window.removeEventListener("keydown", onWindow);
    expect(onWindow).not.toHaveBeenCalled();
  });

  it("Escape cancels", async () => {
    const answer = askText("Name", "old");
    document.querySelector(".dialog__input")!.dispatchEvent(key("Escape"));
    expect(await answer).toBeNull();
  });
});
