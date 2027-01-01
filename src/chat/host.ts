// The contract of the chat view (experimental): what the backend answers
// (`agent_chat*`, src-tauri/src/agent_chat.rs) and what the app offers the
// view. The view never touches WorkspaceManager or the IPC bridge directly.
import type { SharedHotKey } from "../library/hotkeys";
import type { HotKeyDef, Uuid } from "../types";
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
  /// Claude's `ExitPlanMode`: the plan as markdown. With `more`, `detail(id)`
  /// gives the whole of it as `text`.
  plan?: string;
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
  /// "command", "output" and "compact" only come from the local chat's reader.
  role: "user" | "assistant" | "tool" | "result" | "command" | "output" | "compact";
  /// The message; for a tool its one-line summary; "" for a result and a
  /// compaction; "/name args" for a command; a command's output.
  text: string;
  ts_ms: number;
  /// `text` was cut: `detail(id)` has the whole message.
  more?: boolean;
  images?: ChatImage[];
  tool?: ChatTool;
  result?: ChatResult;
  command?: { name: string; args: string };
  /// 0 = not known.
  compact?: { trigger: "auto" | "manual" | ""; before: number; after: number };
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
/// `stopped`: a Stop cancelled the send before it was submitted; keep the text,
/// show no note.
export type SendOutcome = "sent" | "queued" | "typed" | "blocked" | "stopped" | "no-agent" | "failed";

/// A model the agent's CLI offers. `id` is what its `/model` takes; for agy
/// the id without its effort suffix (`gemini-4-neon`, not `...-high`).
export interface ChatModel {
  id: string;
  label: string;
  /// In rising order, as the CLI spells them; empty = effort cannot be set.
  efforts: string[];
  /// "" = not known.
  default_effort: string;
  /// An earlier version than the family's newest.
  older?: boolean;
}

/// What `agent_chat_models` answers.
export interface ModelState {
  agent: string;
  /// Empty when the CLI's list could not be read.
  models: ChatModel[];
  /// What the agent runs now. `id` is one of `models` where it matches, else
  /// the CLI's own name; `effort` "" = not known. `config`: no turn yet, so it
  /// is only the CLI's saved default. Null = not known at all.
  current: { id: string; label: string; effort: string; source: "conversation" | "config" } | null;
  /// Changes with every turn that records a model: until it does, a choice
  /// made meanwhile is newer than `current`.
  turn: string;
}

export interface ModelChange {
  what: "model" | "effort";
  id: string;
  /// "" when the model has no levels or the level is not known.
  effort: string;
}

/// `linked`: the panel is in a running conversation between agents, which the
/// command's output would disturb.
export type ModelOutcome = "sent" | "busy" | "linked" | "blocked" | "no-agent" | "failed";

/// An agent the pane's agent started for a part of its work.
export interface ChatSubagent {
  id: string;
  /// Its own name or nickname, else its type (`Explore`).
  name: string;
  /// The task in a few words, "" when not recorded.
  task: string;
  /// The CLI's model name, "" when not known.
  model: string;
  status: "working" | "waiting" | "done";
  /// 0 = not known. `ended_ms` only for `done`.
  started_ms: number;
  ended_ms: number;
}

/// A command of the user's own: a command file, skill or plugin command found
/// on disk. The CLIs' built-in ones are in `commandTable.ts`.
export interface ChatCommand {
  /// As it is typed, with its leading character: "/deploy", "/plugin:name",
  /// "$skill" (codex).
  name: string;
  /// In its author's words, "" when it has none.
  description: string;
  /// Argument hint of its front matter ("[file] [mode]"), "" when none.
  args: string;
  source: "user" | "project" | "plugin" | "skill";
}

/// The phone's peek, plus what only the chat shows.
export type ChatPeek = Omit<PeekReply, "menu"> & {
  /// `detail`: the description rows under the option, joined.
  menu: (PeekReply["menu"][number] & { detail?: string })[];
  /// The dialog's rows as on screen, question to footer (at most 14, no blank
  /// ones): a dialog with no numbered options, or one the agent waits on whose
  /// menu was not found. Empty or absent = none; never beside a `menu`.
  dialog?: string[];
};

/// A past conversation of the pane's folder, for `/resume`.
export interface ChatSession {
  id: string;
  title: string;
  at_ms: number;
  current: boolean;
}

export interface ChatHost {
  /// Newest first; rejects when the list cannot be read.
  sessions(): Promise<ChatSession[]>;
  /// The user's own commands for the pane's agent and folder.
  commands(): Promise<ChatCommand[]>;
  /// The shared hotkeys and this panel's own.
  hotkeys(): { shared: SharedHotKey[]; own: HotKeyDef[] };
  manageHotkeys(): void;
  /// Of the present conversation: running ones first (oldest first), then
  /// finished ones, latest first. Empty when there are none or the agent
  /// records none.
  subagents(): Promise<ChatSubagent[]>;
  /// Null = this agent's model cannot be read or set.
  models(): Promise<ModelState | null>;
  /// Types the CLI's own command. Never queued: `busy` while the agent works.
  setModel(change: ModelChange): Promise<ModelOutcome>;

  /// `sub`: a `ChatSubagent.id`, to read that subagent's own conversation
  /// (read-only) instead of the pane's.
  read(pos: { conv: string; after?: number; before?: number }, sub?: string): Promise<ChatReply>;
  detail(conv: string, id: string, sub?: string): Promise<ChatDetail>;
  picture(conv: string, id: string, sub?: string): Promise<ChatPicture>;

  /// The pane's agent now ("claude" | "codex" | "agy" | other), null = none.
  agent(): string | null;
  phase(): AgentPhase;
  /// When (epoch ms) the pane's `working` status was first seen in this run;
  /// null when it is not working or not observed yet.
  workingSince?(): number | null;
  /// The screen as a phone sees it: menu, question, blocked, form steps, and
  /// the last screen lines (the live preview while the agent works).
  peek(lines: number): ChatPeek;
  answer(n: number, label: string, menuId: string): AnswerResult;
  formStep(action: "next" | "back", menuId: string): AnswerResult;
  fill(text: string, menuId: string): Promise<FillResult>;
  /// Escape. `restored`: the stopped prompt, when the agent put it back into
  /// its input box (watched for about 1.5 s); null otherwise. The next send
  /// clears that copy itself before pasting.
  /// A send still on its way when this is called is cancelled: it resolves
  /// "stopped" (the composer keeps its text, so do not add `restored` to a
  /// composer already holding it) and `restored`
  /// is that text, possibly before the send's own outcome arrives.
  interrupt(): void | Promise<{ restored: string | null }>;

  /// Sends now, also to a working agent (its CLI queues it); a slash command
  /// for one, or a message behind queued ones, is queued here instead.
  /// `attachments`: absolute paths.
  send(text: string, attachments: readonly string[]): Promise<SendOutcome>;
  queue(): readonly string[];
  unqueue(index: number): void;
  /// The last queued prompt that was delivered to the agent; `n` rises with
  /// each. A prompt that left `queue()` without showing up here was removed.
  queueDelivered?(): { n: number; text: string } | null;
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
