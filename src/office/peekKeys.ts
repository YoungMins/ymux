// Key buttons: enough to answer an agent's menu or dialog (move, pick a
// number, confirm, back out). Pure: a key name to the bytes a terminal would send for it.

export type PeekKey = "up" | "down" | "left" | "right" | "enter" | "esc" | "tab" | "1" | "2" | "3";

export const PEEK_KEYS: readonly { key: PeekKey; label: string }[] = [
  { key: "up", label: "↑" },
  { key: "down", label: "↓" },
  { key: "left", label: "←" },
  { key: "right", label: "→" },
  { key: "enter", label: "Enter" },
  { key: "esc", label: "Esc" },
  { key: "tab", label: "Tab" },
  { key: "1", label: "1" },
  { key: "2", label: "2" },
  { key: "3", label: "3" },
];

/// The bytes for `key`. Arrows follow the app's cursor-key mode (DECCKM):
/// full-screen apps that turn it on expect `ESC O A`, everything else `ESC [ A`.
export function keyBytes(key: PeekKey, applicationCursor: boolean): string {
  switch (key) {
    case "up":
      return applicationCursor ? "\x1bOA" : "\x1b[A";
    case "down":
      return applicationCursor ? "\x1bOB" : "\x1b[B";
    case "right":
      return applicationCursor ? "\x1bOC" : "\x1b[C";
    case "left":
      return applicationCursor ? "\x1bOD" : "\x1b[D";
    case "enter":
      return "\r";
    case "esc":
      return "\x1b";
    case "tab":
      return "\t";
    default:
      return key;
  }
}

/// What a key pressed with the peek's screen focused sends to the terminal,
/// or null for keys it leaves alone (modifiers, function keys, a key in the
/// middle of an IME composition). Typed characters go as themselves, Ctrl+A…Z
/// as control codes.
export function directKey(
  ev: { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean; isComposing?: boolean },
  applicationCursor: boolean,
): string | null {
  if (ev.isComposing || ev.key === "Process" || ev.key === "Unidentified" || ev.metaKey) return null;
  const arrows: Record<string, PeekKey> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
  if (arrows[ev.key]) return keyBytes(arrows[ev.key], applicationCursor);
  switch (ev.key) {
    case "Enter":
      return "\r";
    case "Backspace":
      return "\x7f";
    case "Tab":
      return ev.shiftKey ? "\x1b[Z" : "\t";
    case "Escape":
      return "\x1b";
    case "Delete":
      return "\x1b[3~";
    case "Home":
      return "\x1b[H";
    case "End":
      return "\x1b[F";
  }
  if (ev.key.length !== 1) return null;
  if (ev.ctrlKey && !ev.altKey) {
    const c = ev.key.toLowerCase().charCodeAt(0);
    return c >= 97 && c <= 122 ? String.fromCharCode(c - 96) : null;
  }
  return ev.altKey ? `\x1b${ev.key}` : ev.key;
}
