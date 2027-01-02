// Pure decisions of the prompt bar (promptBar.ts) and of the times in the
// transcript: which messages the reader wrote, which one a place in the
// conversation belongs to, day separators and time labels. No DOM.

import { compareIds, isUserTurn, type Row } from "./chatModel";
import type { ChatItem } from "./host";

/// A message the user wrote: not a stopped-turn record, not what a linked
/// agent or a link setup typed in the user's name (canvas/linkProtocol.ts).
function isOwnMessage(item: ChatItem): boolean {
  if (!isUserTurn(item)) return false;
  const text = item.text.trimStart();
  return !text.startsWith("[ymux-msg") && !text.startsWith("[ymux-setup]");
}

/// The user's messages, and the commands that set the agent to work: those
/// with a reply or a tool before the next message or command (`/autopilot x`,
/// not `/model`).
export function ownPrompts(items: readonly ChatItem[]): ChatItem[] {
  const out: ChatItem[] = [];
  let command: ChatItem | null = null;
  for (const item of items) {
    if (item.role === "user" || item.role === "command") {
      command = item.role === "command" ? item : null;
      if (isOwnMessage(item)) out.push(item);
    } else if (command && (item.role === "assistant" || item.role === "tool")) {
      out.push(command);
      command = null;
    }
  }
  return out;
}

/// The prompt that `topId` belongs to: the last one at or before it.
export function governing(prompts: readonly ChatItem[], topId: string): ChatItem | null {
  for (let i = prompts.length - 1; i >= 0; i--) if (compareIds(prompts[i].id, topId) <= 0) return prompts[i];
  return null;
}

/// The prompt before (-1) or after (1) `id`.
export function neighbour(prompts: readonly ChatItem[], id: string, dir: -1 | 1): ChatItem | null {
  if (dir > 0) return prompts.find((p) => compareIds(p.id, id) > 0) ?? null;
  for (let i = prompts.length - 1; i >= 0; i--) if (compareIds(prompts[i].id, id) < 0) return prompts[i];
  return null;
}

/// The item a row stands at, by its key (chatModel `buildRows`).
export function rowItemId(key: string): string {
  // Not recorded yet: after everything loaded.
  if (key === "notSent" || key.startsWith("p:")) return `${Number.MAX_SAFE_INTEGER}.0`;
  return key.startsWith("f:") || key.startsWith("d:") ? key.slice(2) : key;
}

/// The first line that says something.
export function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
}

// ── Days and times ─────────────────────────────────────────────────

const dayNumber = (d: Date): number => d.getFullYear() * 10_000 + d.getMonth() * 100 + d.getDate();

const itemOf = (row: Row): ChatItem | null =>
  row.type === "tools" ? row.tools[0].item : "item" in row ? row.item : null;

/// `rows` with a separator before the first row of each later local day.
/// A time of 0 is unknown; a clock that goes back adds nothing.
export function withDays(rows: readonly Row[]): Row[] {
  const out: Row[] = [];
  let last = 0;
  for (const row of rows) {
    const item = itemOf(row);
    if (item && item.ts_ms > 0) {
      const day = dayNumber(new Date(item.ts_ms));
      if (day > last) {
        last = day;
        out.push({ type: "day", key: `d:${item.id}`, ts: item.ts_ms });
      }
    }
    out.push(row);
  }
  return out;
}

const formats = new Map<string, Intl.DateTimeFormat>();
function format(lang: string, name: string, options: Intl.DateTimeFormatOptions, ts: number): string {
  const key = `${lang}|${name}`;
  let f = formats.get(key);
  if (!f) formats.set(key, (f = new Intl.DateTimeFormat(lang, options)));
  return f.format(ts);
}

const relative = new Map<string, Intl.RelativeTimeFormat>();

/// "Today", "Yesterday", else the date; the year only when it is not this one.
export function dayLabel(ts: number, lang: string, now = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const midnight = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(n) - midnight(d)) / 86_400_000);
  if (days === 0 || days === 1) {
    let f = relative.get(lang);
    if (!f) relative.set(lang, (f = new Intl.RelativeTimeFormat(lang, { numeric: "auto" })));
    const word = f.format(-days, "day");
    return word.charAt(0).toLocaleUpperCase(lang) + word.slice(1);
  }
  return d.getFullYear() === n.getFullYear()
    ? format(lang, "day", { month: "short", day: "numeric" }, ts)
    : format(lang, "dayYear", { month: "short", day: "numeric", year: "numeric" }, ts);
}

export const timeLabel = (ts: number, lang: string): string => format(lang, "time", { timeStyle: "short" }, ts);

/// Date and time under a message: no "Today", which would go stale overnight.
export function stampLabel(ts: number, lang: string, now = Date.now()): string {
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear();
  return format(lang, sameYear ? "stamp" : "stampYear", {
    ...(sameYear ? {} : { year: "numeric" }), month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }, ts);
}
export const fullLabel = (ts: number, lang: string): string =>
  format(lang, "full", { dateStyle: "full", timeStyle: "short" }, ts);

/// The time alone for today, else with its day.
export function whenLabel(ts: number, lang: string, now = Date.now()): string {
  const time = timeLabel(ts, lang);
  return dayNumber(new Date(ts)) === dayNumber(new Date(now)) ? time : `${dayLabel(ts, lang, now)} ${time}`;
}
