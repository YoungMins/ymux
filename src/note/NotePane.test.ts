// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotePane } from "./NotePane";
import { NOTE_MAX_CHARS } from "./noteModel";

function make(text = "", color = "") {
  const onChange = vi.fn();
  const pane = new NotePane({ id: "n1", text, color, onChange });
  document.body.appendChild(pane.element);
  const area = pane.element.querySelector("textarea")!;
  return { pane, area, onChange };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("NotePane", () => {
  it("shows the stored text and colour (empty colour = yellow)", () => {
    const { pane, area } = make("hello", "");
    expect(area.value).toBe("hello");
    expect(pane.element.dataset.noteColor).toBe("yellow");
    expect(make("", "blue").pane.element.dataset.noteColor).toBe("blue");
  });

  it("saves about 500 ms after the last keystroke, once", () => {
    const { area, onChange } = make();
    area.value = "a";
    area.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(400);
    area.value = "ab";
    area.dispatchEvent(new Event("input"));
    vi.advanceTimersByTime(400);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("ab", "yellow");
  });

  it("saves on blur, and not again when nothing changed", () => {
    const { area, onChange } = make();
    area.value = "x";
    area.dispatchEvent(new Event("input"));
    area.dispatchEvent(new Event("blur"));
    expect(onChange).toHaveBeenCalledTimes(1);
    area.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("choosing a colour saves it at once", () => {
    const { pane, onChange } = make("t");
    pane.element.querySelector<HTMLButtonElement>('.note-pane__swatch[data-color="pink"]')!.click();
    expect(onChange).toHaveBeenCalledWith("t", "pink");
    expect(pane.element.dataset.noteColor).toBe("pink");
  });

  it("clips what it reports and flushes pending text on dispose", () => {
    const { pane, area, onChange } = make();
    area.value = "y".repeat(NOTE_MAX_CHARS + 10);
    pane.dispose();
    expect(onChange.mock.calls[0][0]).toHaveLength(NOTE_MAX_CHARS);
    expect(pane.element.isConnected).toBe(false);
  });

  it("has no PTY: spawn resolves and zoom needs no box", async () => {
    const { pane } = make();
    await expect(pane.spawn()).resolves.toBeUndefined();
    expect(pane.setCanvasZoom(0.5)).toBeNull();
  });
});
