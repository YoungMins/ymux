import { describe, expect, it } from "vitest";
import { NOTE_MAX_CHARS, clipNoteText, noteColor, noteTitle } from "./noteModel";

describe("noteColor", () => {
  it("empty or unknown means yellow", () => {
    expect(noteColor("")).toBe("yellow");
    expect(noteColor(undefined)).toBe("yellow");
    expect(noteColor("magenta")).toBe("yellow");
    expect(noteColor("pink")).toBe("pink");
  });
});

describe("clipNoteText", () => {
  it("keeps short text and clips long text to the limit", () => {
    expect(clipNoteText("abc")).toBe("abc");
    expect(clipNoteText("x".repeat(NOTE_MAX_CHARS + 50))).toHaveLength(NOTE_MAX_CHARS);
  });
  it("does not leave half a surrogate pair", () => {
    const text = "x".repeat(NOTE_MAX_CHARS - 1) + "\u{1F600}";
    const out = clipNoteText(text);
    expect(out).toBe("x".repeat(NOTE_MAX_CHARS - 1));
  });
});

describe("noteTitle", () => {
  it("is the first non-blank line", () => {
    expect(noteTitle("\n  \n  hello  \nworld", "Memo")).toBe("hello");
    expect(noteTitle("a\r\nb", "Memo")).toBe("a");
  });
  it("falls back when empty", () => {
    expect(noteTitle("", "Memo")).toBe("Memo");
    expect(noteTitle(" \n\t", "Memo")).toBe("Memo");
  });
  it("shortens long lines by characters", () => {
    const t = noteTitle("한".repeat(100), "Memo");
    expect([...t]).toHaveLength(40);
    expect(t.endsWith("…")).toBe(true);
  });
});
