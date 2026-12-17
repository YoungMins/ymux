// Pure model of the Manager chat view: the transcript items and the manager's
// tool-call log merged into one timeline, and the paging state behind it.

export interface ChatItem {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  ts_ms: number;
}

export interface Action {
  seq: number;
  at_ms: number;
  tool: string;
  target: string;
  result: string;
}

export type Entry =
  | { kind: "user" | "assistant" | "tool"; id: string; text: string; at_ms: number }
  | { kind: "action"; seq: number; at_ms: number; tool: string; target: string; result: string };

/// `manager_chat` answer: `chat.conv === ""` means no conversation to show.
export interface ChatPage {
  conv: string;
  agent?: string;
  items: ChatItem[];
  start: number;
  end: number;
  older: boolean;
  newer: boolean;
}

export interface ChatReply {
  running: boolean;
  pane: string | null;
  chat: ChatPage | { conv: "" };
  actions: Action[];
  log_seq: number;
}

export const MAX_ENTRIES = 400;

export interface ChatState {
  conv: string;
  entries: Entry[];
  /// Byte cursors of the loaded transcript window (`end` feeds the tail poll).
  start: number;
  end: number;
  older: boolean;
  /// Newest action sequence seen (`logSince` of the next poll).
  logSeq: number;
  /// Bumped whenever the entries change (the view re-renders on it).
  rev: number;
  /// Paged back past the cap: the newest entries were dropped, so the tail
  /// poll stays off until the view resets to the latest.
  detached: boolean;
}

export function emptyChat(): ChatState {
  return { conv: "", entries: [], start: 0, end: 0, older: false, logSeq: 0, rev: 0, detached: false };
}

function role(role: ChatItem["role"]): "user" | "assistant" | "tool" {
  return role === "user" || role === "assistant" ? role : "tool";
}

function toEntry(i: ChatItem): Entry {
  return { kind: role(i.role), id: i.id, text: i.text, at_ms: i.ts_ms };
}

/// `<offset>.<index>` as a sortable pair; unparsable ids sort first.
function idKey(id: string): [number, number] {
  const [a, b] = id.split(".");
  const x = Number(a);
  const y = Number(b);
  return [Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0];
}

function compare(a: Entry, b: Entry): number {
  if (a.at_ms !== b.at_ms) return a.at_ms - b.at_ms;
  const ra = a.kind === "action" ? 1 : 0;
  const rb = b.kind === "action" ? 1 : 0;
  if (ra !== rb) return ra - rb;
  if (a.kind === "action" && b.kind === "action") return a.seq - b.seq;
  if (a.kind !== "action" && b.kind !== "action") {
    const [ao, ai] = idKey(a.id);
    const [bo, bi] = idKey(b.id);
    return ao - bo || ai - bi;
  }
  return 0;
}

/// The timeline: sorted by time; on a tie the transcript comes first.
export function merge(items: ChatItem[], actions: Action[]): Entry[] {
  const out: Entry[] = [
    ...items.map(toEntry),
    ...actions.map((a): Entry => ({ kind: "action", ...a })),
  ];
  return out.sort(compare);
}

function asNum(v: unknown, d = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}

/// A `manager_chat` answer of unknown shape, made safe: anything missing or
/// of the wrong type is dropped or defaulted, so one malformed reply cannot
/// stop the view updating.
export function parseReply(raw: unknown): ChatReply {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const chat = (r.chat && typeof r.chat === "object" ? r.chat : {}) as Record<string, unknown>;
  const actions: Action[] = [];
  if (Array.isArray(r.actions)) {
    for (const a of r.actions as Record<string, unknown>[]) {
      if (!a || typeof a !== "object" || typeof a.seq !== "number") continue;
      actions.push({
        seq: a.seq,
        at_ms: asNum(a.at_ms),
        tool: typeof a.tool === "string" ? a.tool : "",
        target: typeof a.target === "string" ? a.target : "",
        result: typeof a.result === "string" ? a.result : "",
      });
    }
  }
  const base = { running: r.running === true, pane: typeof r.pane === "string" ? r.pane : null, actions, log_seq: asNum(r.log_seq) };
  if (typeof chat.conv !== "string" || chat.conv === "") return { ...base, chat: { conv: "" } };
  const items: ChatItem[] = [];
  if (Array.isArray(chat.items)) {
    for (const i of chat.items as Record<string, unknown>[]) {
      if (!i || typeof i !== "object" || typeof i.id !== "string" || typeof i.text !== "string") continue;
      items.push({ id: i.id, role: role(i.role as ChatItem["role"]), text: i.text, ts_ms: asNum(i.ts_ms) });
    }
  }
  return {
    ...base,
    chat: {
      conv: chat.conv,
      agent: typeof chat.agent === "string" ? chat.agent : undefined,
      items,
      start: asNum(chat.start),
      end: asNum(chat.end),
      older: chat.older === true,
      newer: chat.newer === true,
    },
  };
}

/// Fold one `manager_chat` answer into `state`. A changed conversation starts
/// over (the action cursor is kept). `dir` says where the page sits: "tail"
/// (newer, from the poll) or "before" (older, from scrolling up). The
/// 400-entry cap drops the far end; dropping the newest end (a `before` page)
/// marks the state `detached`: it no longer follows the tail until reset.
export function appendPage(
  state: ChatState,
  reply: ChatReply,
  dir: "tail" | "before" = "tail",
): ChatState {
  const page = reply.chat;
  const conv = page.conv;
  const base = conv !== state.conv ? { ...emptyChat(), conv, logSeq: state.logSeq, rev: state.rev } : state;
  const incoming = "items" in page ? page.items : [];

  const haveItems = new Set<string>();
  const haveActions = new Set<number>();
  const items: ChatItem[] = [];
  const actions: Action[] = [];
  for (const e of base.entries) {
    if (e.kind === "action") {
      haveActions.add(e.seq);
      actions.push(e);
    } else {
      haveItems.add(e.id);
      items.push({ id: e.id, role: e.kind, text: e.text, ts_ms: e.at_ms });
    }
  }
  let fresh = 0;
  for (const i of incoming) {
    if (!haveItems.has(i.id)) {
      haveItems.add(i.id);
      items.push(i);
      fresh++;
    }
  }
  for (const a of reply.actions) {
    if (!haveActions.has(a.seq)) {
      haveActions.add(a.seq);
      actions.push(a);
      fresh++;
    }
  }
  let entries = merge(items, actions);

  let start = base.entries.length === 0 && "start" in page ? page.start : base.start;
  let end = base.end;
  let older = base.older;
  let detached = base.detached;
  if ("items" in page) {
    if (dir === "before") {
      start = Math.min(start, page.start);
      older = page.older;
    } else {
      end = Math.max(end, page.end);
      if (base.entries.length === 0) older = page.older;
    }
  }
  let trimmed = false;
  if (entries.length > MAX_ENTRIES) {
    trimmed = true;
    if (dir === "before") {
      entries = entries.slice(0, MAX_ENTRIES);
      const last = [...entries].reverse().find((e) => e.kind !== "action");
      if (last) end = Math.min(end, idKey(last.id)[0]);
      detached = true;
    } else {
      entries = entries.slice(entries.length - MAX_ENTRIES);
      const first = entries.find((e) => e.kind !== "action");
      if (first) start = idKey(first.id)[0];
      older = true;
    }
  }
  const logSeq = Math.max(base.logSeq, reply.log_seq, ...reply.actions.map((a) => a.seq));
  const rev = base.rev + (fresh > 0 || trimmed || conv !== state.conv ? 1 : 0);
  return { conv, entries, start, end, older, logSeq, rev, detached };
}

/// Assistant replies in `next` that `prev` did not hold. Empty when `prev` was
/// empty: the first page of a transcript is history, not news.
export function newAssistantReplies(prev: readonly Entry[], next: readonly Entry[]): string[] {
  if (prev.length === 0) return [];
  const known = new Set(prev.map((e) => (e.kind === "action" ? `a${e.seq}` : e.id)));
  const out: string[] = [];
  for (const e of next) {
    if (e.kind === "assistant" && !known.has(e.id) && e.text.trim() !== "") out.push(e.text);
  }
  return out;
}
