// Pure helpers for memo panels (`pane_kind: "note"`): colours, text clipping,
// and the title a memo shows (its first line).

export const NOTE_MAX_CHARS = 20_000;
export const NOTE_COLORS = ["yellow", "orange", "green", "blue", "purple", "pink", "grey"] as const;
export type NoteColor = (typeof NOTE_COLORS)[number];
export const DEFAULT_NOTE_COLOR: NoteColor = "yellow";

/** Paper colour of each memo colour (dark text on all of them). */
export const NOTE_PAPER: Record<NoteColor, string> = {
  yellow: "#fff3a3",
  orange: "#ffd8a8",
  green: "#c8f0c0",
  blue: "#bfdcff",
  purple: "#dccbff",
  pink: "#ffd0e4",
  grey: "#e0e0e0",
};

/** A stored colour name as a known colour; empty or unknown = yellow. */
export function noteColor(stored: string | null | undefined): NoteColor {
  return (NOTE_COLORS as readonly string[]).includes(stored ?? "") ? (stored as NoteColor) : DEFAULT_NOTE_COLOR;
}

/** Text kept at most `NOTE_MAX_CHARS` long (never splitting a surrogate pair). */
export function clipNoteText(text: string): string {
  if (text.length <= NOTE_MAX_CHARS) return text;
  const cut = text.slice(0, NOTE_MAX_CHARS);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Memo text as the library keeps it (`clean_text` in library.rs). */
export function cleanMemoText(text: string): string {
  return clipNoteText(text.replace(/\r\n/g, "\n").replace(/[^\P{Cc}\n\t]/gu, ""));
}

const TITLE_MAX = 40;

/** The first non-blank line, trimmed and shortened; `fallback` when there is none. */
export function noteTitle(text: string, fallback: string): string {
  const line = text.split(/\r\n|\r|\n/).find((l) => l.trim() !== "")?.trim() ?? "";
  if (line === "") return fallback;
  const chars = [...line];
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX - 1).join("") + "…" : line;
}
