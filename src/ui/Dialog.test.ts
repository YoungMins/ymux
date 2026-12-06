// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { askText } from "./Dialog";

const key = (key: string): KeyboardEvent =>
  new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });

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
