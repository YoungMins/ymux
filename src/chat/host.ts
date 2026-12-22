// The contract of the chat view (experimental): what the backend answers
// (`agent_chat*`, src-tauri/src/agent_chat.rs) and what the app offers the
// view. The view never touches WorkspaceManager or the IPC bridge directly.
import type { Uuid } from "../types";
import type { AgentPhase } from "../workspace/promptQueue";
import type { PeekReply } from "../remote/remoteOps";
import type { AnswerResult } from "../remote/remoteModel";
import type { FillResult } from "../remote/remoteOps";

export type ToolKind = "shell" | "edit" | "write" | "read" | "search" | "todo" | "agent" | "question" | "other";

export interface DiffHunk {
  /// Its file, when the change covers several.
  path?: string;
  /// 0 = unknown (worked out from the call alone).
  old_start: number;
  new_start: number;
  /// Each line starts with " ", "+" or "-" (unified diff body).
  lines: string[];
}

export interface ChatDiff {
  hunks: DiffHunk[];
  added: number;
  removed: number;
  /// Per file, only when the change covers several.
  files?: { path: string; added: number; removed: number }[];
  /// Lines were left out: `detail` has all of them.
  truncated: boolean;
}

export interface ChatTodo {
  text: string;
  status: "pending" | "in_progress" | "completed";
}

/// A tool call. `call` pairs it with its result ("" when the agent records no
/// id: agy; such a call has no result item).
export interface ChatTool {
  call: string;
  name: string;
  kind: ToolKind;
  /// The file it works on, as the agent wrote it.
  path?: string;
  diff?: ChatDiff;
  todos?: ChatTodo[];
  /// `detail(id)` has more than what is here.
  more: boolean;
}

export interface ChatResult {
  call: string;
  ok: boolean;
  /// First lines of the output.
  preview: string;
  /// Lines of the whole output.
  lines: number;
  /// The change as it was applied; better than the call's own diff.
  diff?: ChatDiff;
  more: boolean;
}

export interface ChatImage {
  id: string;
  type: "png" | "jpeg" | "gif" | "webp";
  size: number;
}

export interface ChatItem {
  /// `<line offset>.<n>`; stable while the conversation only grows.
  id: string;
  role: "user" | "assistant" | "tool" | "result";
  /// The message; for a tool its one-line summary; "" for a result.
  text: string;
  ts_ms: number;
  /// `text` was cut: `detail(id)` has the whole message.
  more?: boolean;
  images?: ChatImage[];
  tool?: ChatTool;
  result?: ChatResult;
}

export interface ChatPage {
  /// Identity of the conversation. Another value = another conversation
  /// (`/clear`, a resume): start over.
  conv: string;
  agent: string;
  items: ChatItem[];
  start: number;
  end: number;
  older: boolean;
  newer: boolean;
}

/// `unbound`: no conversation is tied to the pane (yet). `error`: there is
/// one, but it could not be read this time.
export type ChatReply = { state: "ok"; page: ChatPage } | { state: "unbound" } | { state: "error" };

export type ChatDetail =
  | { result: "ok"; text: string; diff?: ChatDiff; truncated: boolean }
  | { result: "gone" };

export type ChatPicture = { result: "ok"; type: ChatImage["type"]; data: string } | { result: "gone" };

/// `typed`: the text is in the agent's input but Enter was not pressed. It
/// must not be sent again; the user finishes it in the terminal.
export type SendOutcome = "sent" | "queued" | "typed" | "blocked" | "no-agent" | "failed";

export interface ChatHost {
  read(pos: { conv: string; after?: number; before?: number }): Promise<ChatReply>;
  detail(conv: string, id: string): Promise<ChatDetail>;
  picture(conv: string, id: string): Promise<ChatPicture>;

  /// The pane's agent now ("claude" | "codex" | "agy" | other), null = none.
  agent(): string | null;
  phase(): AgentPhase;
  /// The screen as a phone sees it: menu, question, blocked, form steps, and
  /// the last screen lines (the live preview while the agent works).
  peek(lines: number): PeekReply;
  answer(n: number, label: string, menuId: string): AnswerResult;
  formStep(action: "next" | "back", menuId: string): AnswerResult;
  fill(text: string, menuId: string): Promise<FillResult>;
  interrupt(): void;

  /// Sends now, or queues when the agent works. `attachments`: absolute paths.
  send(text: string, attachments: readonly string[]): Promise<SendOutcome>;
  queue(): readonly string[];
  unqueue(index: number): void;
  /// Saves the clipboard's picture and gives its path; null = none there.
  pasteImage(): Promise<string | null>;
  pickFiles(): Promise<string[]>;

  /// Switch this panel back to the terminal and focus it.
  showTerminal(): void;
  openFile(path: string): void;
  openUrl(url: string): void;
  copy(text: string): Promise<void>;
  /// Something about the agent, its phase, menu or queue may have changed, or
  /// a turn ended. Returns the unsubscribe function.
  onChange(cb: () => void): () => void;
}

export interface ChatViewHandle {
  readonly element: HTMLElement;
  /// Focus the composer.
  focus(): void;
  /// Shown or hidden: polling runs only while shown.
  setShown(shown: boolean): void;
  /// Font size in px, canvas zoom already applied.
  setFontSize(px: number): void;
  /// Files dropped on the panel.
  attach(paths: readonly string[]): void;
  openSearch(): void;
  /// The selected text inside the view, "" when none.
  selection(): string;
  dispose(): void;
}
/// Implemented by `ChatView.ts`: `createChatView(paneId, host)`.
export type CreateChatView = (paneId: Uuid, host: ChatHost) => ChatViewHandle;
