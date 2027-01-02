// Pure state of the chat view: the loaded window of one conversation, how pages
// join it, what is paired with what, and the rows the view draws. No DOM.
//
// Cursors (CLAUDE.md rule 19): `after: e` was honoured only if the page's
// `start` is `e`, `before: s` only if its `end` is `s`; anything else is a
// newest page and replaces the window.

import type { ChatDiff, ChatItem, ChatPage, ChatResult, ChatTodo, ChatTool } from "./host";
import type { AgentPhase } from "../workspace/promptQueue";
import { COMMANDS } from "./commandTable";

/// Items kept while following the bottom; a trim brings it back to TRIM_TO.
export const MAX_ITEMS = 600;
export const TRIM_TO = 500;
/// Loading older stops here (the view says so).
export const HARD_MAX_ITEMS = 2000;

export interface Conversation {
  /// "" until a page was read.
  conv: string;
  agent: string;
  items: ChatItem[];
  start: number;
  end: number;
  older: boolean;
  newer: boolean;
}

export function emptyConversation(): Conversation {
  return { conv: "", agent: "", items: [], start: 0, end: 0, older: false, newer: false };
}

/// Where an item sits: `<line offset>.<n>`, both integers.
export function idKey(id: string): [number, number] {
  const dot = id.indexOf(".");
  return dot < 0 ? [Number(id), 0] : [Number(id.slice(0, dot)), Number(id.slice(dot + 1))];
}

export function compareIds(a: string, b: string): number {
  const [ao, an] = idKey(a);
  const [bo, bn] = idKey(b);
  return ao - bo || an - bn;
}

function merge(a: readonly ChatItem[], b: readonly ChatItem[]): ChatItem[] {
  const byId = new Map<string, ChatItem>();
  for (const it of a) byId.set(it.id, it);
  for (const it of b) byId.set(it.id, it);
  return [...byId.values()].sort((x, y) => compareIds(x.id, y.id));
}

export type PageEffect = "reset" | "append" | "prepend" | "replace";

export interface PageRequest {
  after?: number;
  before?: number;
}

/// Join `page` (the answer to `req`) into `c`. `reset`: another conversation.
export function applyPage(c: Conversation, page: ChatPage, req: PageRequest): { next: Conversation; effect: PageEffect } {
  const fresh: Conversation = {
    conv: page.conv,
    agent: page.agent,
    items: merge([], page.items),
    start: page.start,
    end: page.end,
    older: page.older,
    newer: page.newer,
  };
  if (page.conv !== c.conv) return { next: fresh, effect: c.conv === "" ? "replace" : "reset" };
  if (req.after !== undefined && page.start === req.after) {
    return {
      next: { ...c, agent: page.agent, items: merge(c.items, page.items), end: page.end, newer: page.newer },
      effect: "append",
    };
  }
  if (req.before !== undefined && page.end === req.before) {
    return {
      next: { ...c, items: merge(page.items, c.items), start: page.start, older: page.older },
      effect: "prepend",
    };
  }
  return { next: fresh, effect: "replace" };
}

/// Drop the oldest lines above the cap (whole lines, so `start` stays a line
/// offset). Returns `c` unchanged below the cap.
export function trimOldest(c: Conversation, max = MAX_ITEMS, to = TRIM_TO): Conversation {
  if (c.items.length <= max) return c;
  let cut = c.items.length - to;
  const offset = idKey(c.items[cut].id)[0];
  while (cut > 0 && idKey(c.items[cut - 1].id)[0] === offset) cut--;
  if (cut <= 0) return c;
  return { ...c, items: c.items.slice(cut), start: offset, older: true };
}

// ── Optimistic user bubbles ────────────────────────────────────────

export interface Pending {
  id: number;
  text: string;
  attachments: number;
  at: number;
  /// The last item when it was sent: only newer ones can be it.
  after: string;
  /// Sent to a resting agent: the last loaded turn is over.
  idle: boolean;
  /// A `/compact` whose turn the view has seen running.
  running?: boolean;
}

export const PENDING_TTL_MS = 60_000;

const INTERRUPTED = new Set(["[Request interrupted by user]", "[Request interrupted by user for tool use]"]);

/// Claude's record of a stopped turn, written in the user's name.
export function isInterrupt(item: ChatItem): boolean {
  return item.role === "user" && INTERRUPTED.has(item.text) && !item.images?.length;
}

/// A message the user really sent.
export function isUserTurn(item: ChatItem): boolean {
  return item.role === "user" && !isInterrupt(item);
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

/// "/review" -> "/code-review": the CLI records a command by its own name.
function canonical(word: string): string {
  return COMMANDS.claude.find((c) => c.aliases?.includes(word))?.name ?? word;
}

const firstWord = (text: string): string => norm(text).split(" ")[0];

export const isCompact = (text: string): boolean => firstWord(text) === "/compact";

/// A slash command, not a message that starts with a path.
export const isCommand = (text: string): boolean => /^\/[^/\s]+$/.test(firstWord(text));

/// The record of the sent command `text`: its own item, or for `/compact` the
/// divider.
function records(item: ChatItem, text: string): boolean {
  const word = firstWord(text);
  if (!word.startsWith("/")) return false;
  if (item.role === "compact") return word === "/compact";
  if (item.role !== "command" || !item.command) return false;
  const name = item.command.name.replace(/^\/?/, "/");
  // A plugin's command is recorded with its namespace.
  return canonical(name) === canonical(word) || name.endsWith(`:${word.slice(1)}`);
}

function matches(p: Pending, item: ChatItem): boolean {
  if (p.after !== "" && compareIds(item.id, p.after) <= 0) return false;
  if (records(item, p.text)) return true;
  if (!isUserTurn(item)) return false;
  const sent = norm(p.text);
  if (sent === "") return p.attachments > 0;
  const got = norm(item.text);
  // Attachment paths may sit before the text; a long message arrives cut.
  return got.includes(sent) || (item.more === true && got !== "" && sent.startsWith(got.replace(/…$/, "")));
}

/// One normalised line per line, each between newlines.
const lined = (s: string): string => `\n${s.split("\n").map(norm).filter(Boolean).join("\n")}\n`;

/// Pending bubbles the transcript has not shown yet (first sent, first matched).
/// `busyAt`: when the agent was last working or waiting (it may read a queued
/// message only then, so the time to live counts from it).
export function reconcile(
  pending: readonly Pending[],
  items: readonly ChatItem[],
  now: number,
  busyAt = 0,
): Pending[] {
  /// Claimed items, with what of their text is left for a joined message.
  const rest = new Map<string, string>();
  /// The newest item claimed so far: a later message cannot be it or older.
  let floor = "";
  const out: Pending[] = [];
  for (const p of pending) {
    let hit = items.find((it) => !rest.has(it.id) && matches(p, it));
    if (hit) {
      const got = lined(hit.text);
      const sent = lined(p.text).slice(1, -1);
      const at = got.indexOf(sent);
      rest.set(hit.id, p.idle || sent === "" || at < 0 ? "" : got.slice(at + sent.length));
    } else if (!p.idle && norm(p.text) !== "") {
      // agy joins the messages it queued into one item, line after line.
      // An attachment's path is typed on the message's own first line.
      const sent = p.attachments > 0 ? lined(p.text).slice(1) : lined(p.text);
      hit = items.find((it) => rest.get(it.id)?.includes(sent) && matches(p, it));
      if (hit) {
        const left = rest.get(hit.id)!;
        rest.set(hit.id, left.slice(left.indexOf(sent) + sent.length - 1));
      }
    }
    if (hit) {
      if (floor === "" || compareIds(hit.id, floor) > 0) floor = hit.id;
    } else {
      // A command may never be recorded: it goes with the next turn or by its
      // own age. `/compact` stays while `running` (the view ends that).
      const command = isCommand(p.text);
      const passed = command && items.some((it) =>
        isUserTurn(it) && !rest.has(it.id) && (floor === "" || compareIds(it.id, floor) > 0) &&
        // Sent before the first page: only its time says it came later.
        (p.after === "" ? it.ts_ms >= p.at : compareIds(it.id, p.after) > 0));
      const fresh = command ? p.running || now - p.at < PENDING_TTL_MS : now - Math.max(p.at, busyAt) < PENDING_TTL_MS;
      if (passed || !fresh) continue;
      // Reconciled again and again: an item taken above stays taken.
      const raise = floor !== "" && (p.after === "" || compareIds(floor, p.after) > 0);
      out.push(raise ? { ...p, after: floor } : p);
    }
  }
  return out;
}

// ── Tools, turns and rows ──────────────────────────────────────────

/// `done`: no result will say how it went (agy), or the turn was cut off.
export type ToolState = "running" | "ok" | "failed" | "done";

export interface ToolRow {
  item: ChatItem;
  tool: ChatTool;
  result?: ChatResult;
  /// The item that carries the result (its pictures, its `detail`).
  resultItem?: ChatItem;
  state: ToolState;
  /// The applied change when the result has one, else the call's own.
  diff?: ChatDiff;
}

export interface ChangedFile {
  path: string;
  added: number;
  removed: number;
}

export type Row =
  | { type: "user"; key: string; item: ChatItem }
  | { type: "stopped"; key: string; item: ChatItem }
  | { type: "assistant"; key: string; item: ChatItem }
  | { type: "tools"; key: string; tools: ToolRow[] }
  /// Pictures a tool handed the agent, with no call of their own.
  | { type: "pictures"; key: string; item: ChatItem }
  | { type: "footer"; key: string; ms: number; files: ChangedFile[] }
  /// A command and what it printed.
  | { type: "command"; key: string; item: ChatItem; outputs: ChatItem[] }
  /// Output with no command before it (in what is loaded).
  | { type: "output"; key: string; item: ChatItem }
  | { type: "compact"; key: string; item: ChatItem }
  /// A new local day begins (promptNav.ts `withDays`).
  | { type: "day"; key: string; ts: number }
  /// `stale`: the agent is idle and the transcript went on without it.
  | { type: "pending"; key: string; pending: Pending; stale: boolean }
  /// A stopped prompt that could not go back into the message box.
  | { type: "notSent"; key: string };

function changedFiles(tools: readonly ToolRow[]): ChangedFile[] {
  const files = new Map<string, ChangedFile>();
  for (const t of tools) {
    const kind = t.tool.kind;
    if (t.state === "failed" || t.state === "running" || (kind !== "edit" && kind !== "write")) continue;
    if (!t.tool.path) continue;
    const { added = 0, removed = 0 } = t.diff ?? {};
    for (const part of t.diff?.files ?? [{ path: t.tool.path, added, removed }]) {
      const f = files.get(part.path) ?? { path: part.path, added: 0, removed: 0 };
      f.added += part.added;
      f.removed += part.removed;
      files.set(part.path, f);
    }
  }
  return [...files.values()];
}

export function buildRows(
  items: readonly ChatItem[],
  phase: AgentPhase,
  pending: readonly Pending[] = [],
): Row[] {
  const results = new Map<string, ChatItem>();
  for (const it of items) if (it.role === "result" && it.result?.call) results.set(it.result.call, it);
  // The stop marker counts here: unfinished tools before it are not running.
  let lastUser = -1;
  for (let i = 0; i < items.length; i++) if (items[i].role === "user" || items[i].role === "command") lastUser = i;
  // Whether the last loaded turn is still being worked on. A message queued to
  // a working agent does not end it.
  const live = (phase === "working" || phase === "waiting") && !pending.some((p) => p.idle && !isCommand(p.text));

  const rows: Row[] = [];
  let run: ToolRow[] = [];
  let turn: { user: ChatItem; tools: ToolRow[]; lastTs: number } | null = null;
  const flush = (): void => {
    if (run.length) rows.push({ type: "tools", key: run[0].item.id, tools: run });
    run = [];
  };
  const endTurn = (current: boolean): void => {
    flush();
    if (turn && !(current && live)) {
      const ms = turn.lastTs > turn.user.ts_ms && turn.user.ts_ms > 0 ? turn.lastTs - turn.user.ts_ms : 0;
      const files = changedFiles(turn.tools);
      if (files.length > 0 || ms >= 1000) rows.push({ type: "footer", key: `f:${turn.user.id}`, ms, files });
    }
    turn = null;
  };

  items.forEach((item, i) => {
    const aside = item.role === "command" || item.role === "output" || item.role === "compact";
    if (turn && !aside && item.role !== "user" && item.ts_ms > turn.lastTs) turn.lastTs = item.ts_ms;
    if (item.role === "command") {
      // It may start work of its own (`/init`, a skill).
      endTurn(false);
      rows.push({ type: "command", key: item.id, item, outputs: [] });
      turn = { user: item, tools: [], lastTs: 0 };
    } else if (item.role === "output") {
      flush();
      const last = rows[rows.length - 1];
      if (last?.type === "command") last.outputs.push(item);
      else rows.push({ type: "output", key: item.id, item });
    } else if (item.role === "compact") {
      // Also in the middle of a turn, which goes on.
      flush();
      rows.push({ type: "compact", key: item.id, item });
    } else if (isInterrupt(item)) {
      flush();
      rows.push({ type: "stopped", key: item.id, item });
    } else if (item.role === "user") {
      endTurn(false);
      rows.push({ type: "user", key: item.id, item });
      turn = { user: item, tools: [], lastTs: 0 };
    } else if (item.role === "assistant") {
      flush();
      rows.push({ type: "assistant", key: item.id, item });
    } else if (item.role === "tool" && item.tool) {
      const tool = item.tool;
      const resultItem = tool.call ? results.get(tool.call) : undefined;
      const result = resultItem?.result;
      const state: ToolState = result
        ? result.ok
          ? "ok"
          : "failed"
        : tool.call && live && i > lastUser
          ? "running"
          : "done";
      const row: ToolRow = { item, tool, result, resultItem, state, diff: result?.diff ?? tool.diff };
      run.push(row);
      turn?.tools.push(row);
    } else if (item.role === "tool" && item.images?.length) {
      flush();
      rows.push({ type: "pictures", key: item.id, item });
    }
    // Results are drawn inside their call; one without it waits for older paging.
  });
  endTurn(true);
  const busy = phase === "working" || phase === "waiting";
  for (const p of pending) {
    const stale = !busy && items.some((i) => p.after === "" || compareIds(i.id, p.after) > 0);
    rows.push({ type: "pending", key: `p:${p.id}`, pending: p, stale });
  }
  return rows;
}

/// The newest plan in the loaded conversation, or null.
export function latestTodos(items: readonly ChatItem[]): ChatTodo[] | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const todos = items[i].tool?.todos;
    if (todos) return todos.length ? todos : null;
  }
  return null;
}

/// The assistant text after the last user message, newest first.
export function lastAnswer(items: readonly ChatItem[]): ChatItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    if (isUserTurn(items[i])) return null;
    if (items[i].role === "assistant" && items[i].text) return items[i];
  }
  return null;
}

/// 367000 -> "367k", 1500000 -> "1.5M".
export function tokenCount(n: number): string {
  if (n < 1000) return String(Math.trunc(n));
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${Math.round(n / 100_000) / 10}M`;
}

/// `1m 05s`, `42s`, `2h 03m`.
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number): string => String(n).padStart(2, "0");
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
}
