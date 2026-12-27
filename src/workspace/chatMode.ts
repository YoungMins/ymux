// The chat view's decisions (experimental), pure: which view a panel shows,
// and what a send from it came to. WorkspaceManager does the wiring.

import type { SendOutcome } from "../chat/host";
import type { DetectedAgent } from "../types";
import type { ShellFamily } from "../terminal/shellQuote";
import { launchableAgents } from "./agentLaunch";
import { fileOpenTarget } from "../files/fileOpenTarget";
import { isProbeable, type ProbeResult } from "../terminal/pathProbe";
import type { PromptResult } from "../remote/remoteModel";

/// Agents whose transcript the desktop can show as a chat.
export const CHAT_AGENTS = ["claude", "codex", "agy"] as const;

export function isChatAgent(kind: string | null | undefined): boolean {
  return !!kind && (CHAT_AGENTS as readonly string[]).includes(kind);
}

export interface ChatModeInput {
  /// `Config.chat_ui`.
  switchOn: boolean;
  /// The pane's saved `view_mode` ("" = default).
  viewMode: string;
  defaultAgents: readonly string[];
  /// The pane's lead agent kind, null when it has none.
  lead: string | null;
  isManager: boolean;
  /// The lead has been seen with no dialog on screen (`ChatReadyLatch`).
  ready: boolean;
}

/// The panel can be switched to chat at all (button, menu, palette).
export function chatAvailable(o: Pick<ChatModeInput, "switchOn" | "lead" | "isManager">): boolean {
  return o.switchOn && !o.isManager && isChatAgent(o.lead);
}

export function effectiveMode(o: ChatModeInput): "chat" | "terminal" {
  if (!chatAvailable(o) || !o.ready) return "terminal";
  if (o.viewMode === "chat") return "chat";
  if (o.viewMode === "" && o.defaultAgents.includes(o.lead as string)) return "chat";
  return "terminal";
}

/// Labels of the "Show as chat" choices of a plain terminal, in menu order.
const CHAT_LABELS: Record<(typeof CHAT_AGENTS)[number], string> = {
  claude: "Claude",
  codex: "GPT (Codex)",
  agy: "Antigravity",
};

export interface StartChatInput {
  switchOn: boolean;
  isTerminal: boolean;
  isManager: boolean;
  /// The pane's lead agent kind, null when it has none.
  lead: string | null;
  /// A shell is running in the pane.
  running: boolean;
  /// A command or a dialog has the shell.
  busy: boolean;
  /// `shellPrompt`: is the shell provably at an empty prompt?
  prompt: "free" | "taken" | "unknown";
  /// The last detection, null while none has finished.
  detected: readonly DetectedAgent[] | null;
  /// The pane's own shell.
  family: ShellFamily;
}

export type StartChatReason = "otherAgent" | "notRunning" | "busy" | "noPrompt" | "notAtPrompt" | "wait" | "noAgent";

/// "Show as chat" on a terminal with no chat agent: start one there. `command`
/// is the line the "+" launcher types.
export type StartChatRow =
  | { kind: "hidden" }
  | { kind: "disabled"; reason: StartChatReason }
  | { kind: "agents"; agents: { id: string; label: string; command: string }[] };

/// How long a sent message waits for a model change being typed (x 100 ms).
export const MODEL_WAIT_STEPS = 100;

export function startChatRow(o: StartChatInput): StartChatRow {
  // A chat agent has the toggle instead.
  if (!o.switchOn || !o.isTerminal || o.isManager || isChatAgent(o.lead)) return { kind: "hidden" };
  const off = (reason: StartChatReason): StartChatRow => ({ kind: "disabled", reason });
  if (o.lead) return off("otherAgent");
  if (!o.running) return off("notRunning");
  if (o.busy) return off("busy");
  if (o.prompt !== "free") return off(o.prompt === "unknown" ? "noPrompt" : "notAtPrompt");
  if (!o.detected) return off("wait");
  const found = launchableAgents(o.detected, o.family);
  const agents = CHAT_AGENTS.flatMap((id) => {
    const hit = found.find((f) => f.agent.id === id);
    return hit ? [{ id, label: CHAT_LABELS[id], command: hit.command }] : [];
  });
  return agents.length > 0 ? { kind: "agents", agents } : off("noAgent");
}

/// What the toggle saves: the opposite of what the panel shows now.
export function toggledViewMode(effective: "chat" | "terminal"): "chat" | "terminal" {
  return effective === "chat" ? "terminal" : "chat";
}

/// Holds the first switch to chat back while an agent starts (trust screen,
/// login). Once its screen was seen clear it stays open, so a permission menu
/// later never throws the user out; it resets when the agent goes or changes.
export class ChatReadyLatch {
  private seen = new Map<string, string>();

  /// `blocked` is only asked while the latch is closed.
  observe(paneId: string, lead: string | null, blocked: () => boolean): boolean {
    if (!lead) {
      this.seen.delete(paneId);
      return false;
    }
    if (this.seen.get(paneId) === lead) return true;
    this.seen.delete(paneId);
    if (blocked()) return false;
    this.seen.set(paneId, lead);
    return true;
  }

  /// The user asked for the chat: a dialog on screen is theirs to see there.
  open(paneId: string, lead: string): void {
    this.seen.set(paneId, lead);
  }

  forget(paneId: string): void {
    this.seen.delete(paneId);
  }
}

/// Whether a press on `el` inside a panel gives its terminal the focus. Text
/// inputs keep their own, and the chat view decides for itself on click: focus
/// moved before the click would close its popovers and end a text selection.
export function pressFocusesPane(el: Element): boolean {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return false;
  return !el.closest(".pane__chat");
}

/// How long a chat outlives its agent.
export const LEAD_GRACE_MS = 9000;

/// The agent a panel counts as having. `/clear` and `/resume` end the hook
/// session, and the same process is only listed again some 6 s later
/// (`ENDED_GRACE_SCANS`): a panel showing the chat keeps it that long.
export class LeadGrace {
  private last = new Map<string, { lead: string; until: number }>();

  observe(paneId: string, lead: string | null, chatOn: boolean, now: number): string | null {
    if (lead) {
      this.last.set(paneId, { lead, until: 0 });
      return lead;
    }
    const kept = this.last.get(paneId);
    if (kept && chatOn) {
      if (kept.until === 0) kept.until = now + LEAD_GRACE_MS;
      if (now < kept.until) return kept.lead;
    }
    this.last.delete(paneId);
    return null;
  }

  forget(paneId: string): void {
    this.last.delete(paneId);
  }
}

/// The chat view's outcome of a prompt. `raw` is what `sendToPane` answered,
/// when it was reached (the protocol result has no value for "pasted").
/// `waiting` (held back and not queueable, e.g. attachments behind queued
/// prompts) is `blocked`: the text stays in the composer.
export function chatSendOutcome(result: PromptResult, raw: string | null): SendOutcome {
  if (raw === "pasted") return "typed";
  switch (result) {
    case "sent":
      return "sent";
    case "queued":
      return "queued";
    case "waiting":
    case "blocked":
      return "blocked";
    case "gone":
      return "no-agent";
    default:
      return "failed";
  }
}

/// The phone's prompt takes at most four pictures and four files; the page
/// types both lists alike, so the composer's chips are split across them.
/// Null when there are more than that.
export function splitAttachments(paths: readonly string[]): [string[], string[]] | null {
  if (paths.length > 8) return null;
  return [paths.slice(0, 4), paths.slice(4)];
}

/// Where a path from the agent's text goes. The text is untrusted: it is only
/// ever shown in ymux (editor, HTML as source; image panel) or revealed, never
/// handed to the OS default program.
export type ChatOpen =
  | { kind: "missing" }
  | { kind: "reveal" | "editor" | "image"; path: string };

/// `probe` is `resolve_paths` (the terminal links' rules: relative to the
/// pane's folder, no network share or device). Its `null`, and text it must
/// not even be asked about, is "missing".
export async function chatOpenTarget(
  text: string,
  probe: (text: string) => Promise<ProbeResult | undefined>,
): Promise<ChatOpen> {
  const found = isProbeable(text) ? await probe(text).catch(() => null) : null;
  if (!found) return { kind: "missing" };
  const path = found.absolute;
  if (found.is_dir) return { kind: "reveal", path };
  return { kind: fileOpenTarget(path) === "image" ? "image" : "editor", path };
}
