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
}

export function emptyChat(): ChatState {
  return { conv: "", entries: [], start: 0, end: 0, older: false, logSeq: 0 };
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

/// Fold one `manager_chat` answer into `state`. A changed conversation starts
/// over. `dir` says where the page sits: "tail" (newer, from the poll) or
/// "before" (older, from scrolling up); the 400-entry cap drops the far end.
export function appendPage(
  state: ChatState,
  reply: ChatReply,
  dir: "tail" | "before" = "tail",
): ChatState {
  const page = reply.chat;
  const conv = page.conv;
  let base = state;
  if (conv !== state.conv) base = { ...emptyChat(), conv, logSeq: state.logSeq };
  const items = "items" in page ? page.items : [];

  const seenItems = new Set<string>();
  const seenActions = new Set<number>();
  for (const e of base.entries) {
    if (e.kind === "action") seenActions.add(e.seq);
    else seenItems.add(e.id);
  }
  const fresh: Entry[] = [];
  for (const i of items) {
    if (!seenItems.has(i.id)) {
      seenItems.add(i.id);
      fresh.push(toEntry(i));
    }
  }
  for (const a of reply.actions) {
    if (!seenActions.has(a.seq)) {
      seenActions.add(a.seq);
      fresh.push({ kind: "action", ...a });
    }
  }
  let entries = [...base.entries, ...fresh].sort(compare);

  let start = base.entries.length === 0 ? ("start" in page ? page.start : 0) : base.start;
  let end = base.end;
  let older = base.older;
  if ("items" in page) {
    if (dir === "before") {
      start = Math.min(start, page.start);
      older = page.older;
    } else {
      end = Math.max(end, page.end);
      if (base.entries.length === 0) older = page.older;
    }
  }

  if (entries.length > MAX_ENTRIES) {
    if (dir === "before") {
      entries = entries.slice(0, MAX_ENTRIES);
    } else {
      entries = entries.slice(entries.length - MAX_ENTRIES);
      const first = entries.find((e) => e.kind !== "action");
      if (first) start = idKey(first.id)[0];
      older = true;
    }
  }
  const logSeq = Math.max(base.logSeq, reply.log_seq, ...reply.actions.map((a) => a.seq));
  return { conv, entries, start, end, older, logSeq };
}
