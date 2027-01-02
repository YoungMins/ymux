// A ChatHost with a scripted conversation, for the tests and the dev demo
// (demo.html). Not imported by the app.

import type { SharedHotKey } from "../library/hotkeys";
import type { ChatCommand, ChatHost, ChatItem, ChatPage, ChatReply, ChatSession, ChatSubagent, ModelChange, ModelOutcome, ModelState, SendOutcome } from "./host";
import type { PeekReply } from "../remote/remoteOps";
import type { HotKeyDef } from "../types";
import type { AgentPhase } from "../workspace/promptQueue";

export function peekReply(over: Partial<PeekReply> = {}): PeekReply {
  return { lines: [], menu: [], menu_id: "", question: [], blocked: null, status: "idle", ...over };
}

export function page(items: ChatItem[], over: Partial<ChatPage> = {}): ChatPage {
  return { conv: "c1", agent: "claude", items, start: 0, end: 100, older: false, newer: false, ...over };
}

export class FakeHost implements ChatHost {
  reads: { conv: string; after?: number; before?: number }[] = [];
  /// Replies handed out in order; then `idle`.
  replies: Array<ChatReply | Promise<ChatReply>> = [];
  idle: ((pos: { conv: string; after?: number; before?: number }) => ChatReply) | null = null;
  agentName: string | null = "claude";
  phaseNow: AgentPhase = "ready";
  peekNow: PeekReply = peekReply();
  outcome: SendOutcome | Promise<SendOutcome> = "sent";
  queued: string[] = [];
  calls: unknown[][] = [];
  listeners = new Set<() => void>();
  detailReply: Awaited<ReturnType<ChatHost["detail"]>> = { result: "gone" };
  pictureReply: Awaited<ReturnType<ChatHost["picture"]>> = { result: "gone" };

  sessionList: ChatSession[] = [];
  /// Answers `sessions` instead of the list, when set.
  sessionReply: Promise<ChatSession[]> | null = null;
  async sessions() {
    return this.sessionReply ?? this.sessionList;
  }

  commandList: ChatCommand[] = [];
  async commands() {
    return this.commandList;
  }
  hotkeyList: { shared: SharedHotKey[]; own: HotKeyDef[] } = { shared: [], own: [] };
  hotkeys() {
    return this.hotkeyList;
  }
  manageHotkeys() {
    this.calls.push(["manageHotkeys"]);
  }
  subagentList: ChatSubagent[] = [];
  async subagents() {
    this.subagentReads++;
    return this.subagentList;
  }
  modelState: ModelState | null = null;
  /// Replies handed out in order; then `modelState`.
  modelReplies: Array<Promise<ModelState | null>> = [];
  modelReads = 0;
  modelOutcome: ModelOutcome | Promise<ModelOutcome> = "sent";

  async models(): Promise<ModelState | null> {
    this.modelReads++;
    return this.modelReplies.shift() ?? this.modelState;
  }
  async setModel(change: ModelChange): Promise<ModelOutcome> {
    this.calls.push(["setModel", change]);
    return this.modelOutcome;
  }

  /// Answers reads of a subagent's conversation.
  subRead: ((pos: { conv: string; after?: number }, sub: string) => ChatReply | Promise<ChatReply>) | null = null;
  subReads: string[] = [];
  subagentReads = 0;

  async read(pos: { conv: string; after?: number; before?: number }, sub?: string): Promise<ChatReply> {
    if (sub !== undefined) {
      this.subReads.push(sub);
      return this.subRead?.(pos, sub) ?? { state: "unbound" };
    }
    this.reads.push(pos);
    const next = this.replies.shift();
    if (next) return next;
    if (this.idle) return this.idle(pos);
    if (pos.before !== undefined) {
      return { state: "ok", page: page([], { conv: pos.conv, start: 0, end: pos.before }) };
    }
    const at = pos.after ?? 100;
    return { state: "ok", page: page([], { conv: pos.conv || "c1", start: at, end: at }) };
  }
  async detail(conv: string, id: string, sub?: string) {
    this.calls.push(["detail", conv, id, ...(sub ? [sub] : [])]);
    return this.detailReply;
  }
  async picture(conv: string, id: string, sub?: string) {
    this.calls.push(["picture", conv, id, ...(sub ? [sub] : [])]);
    return this.pictureReply;
  }
  agent() {
    return this.agentName;
  }
  phase() {
    return this.phaseNow;
  }
  peek() {
    return this.peekNow;
  }
  answer(n: number, label: string, menuId: string) {
    this.calls.push(["answer", n, label, menuId]);
    return "sent" as const;
  }
  formStep(action: "next" | "back", menuId: string) {
    this.calls.push(["formStep", action, menuId]);
    return "sent" as const;
  }
  async fill(text: string, menuId: string) {
    this.calls.push(["fill", text, menuId]);
    return "sent" as const;
  }
  restored: string | null = null;
  async interrupt() {
    this.calls.push(["interrupt"]);
    return { restored: this.restored };
  }
  async send(text: string, attachments: readonly string[]) {
    this.calls.push(["send", text, [...attachments]]);
    return this.outcome;
  }
  since: number | null = null;
  workingSince() {
    return this.since;
  }
  delivered: { n: number; text: string } | null = null;
  queueDelivered() {
    return this.delivered;
  }
  queue() {
    return this.queued;
  }
  unqueue(index: number) {
    this.calls.push(["unqueue", index]);
    this.queued = this.queued.filter((_, i) => i !== index);
  }
  async pasteImage() {
    return "/tmp/pasted.png";
  }
  async pickFiles() {
    return ["/tmp/picked.txt"];
  }
  showTerminal() {
    this.calls.push(["showTerminal"]);
  }
  openFile(path: string) {
    this.calls.push(["openFile", path]);
  }
  openUrl(url: string) {
    this.calls.push(["openUrl", url]);
  }
  async copy(text: string) {
    this.calls.push(["copy", text]);
  }
  onChange(cb: () => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  change() {
    for (const cb of this.listeners) cb();
  }
}
