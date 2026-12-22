// The chat view's decisions (experimental), pure: which view a panel shows,
// and what a send from it came to. WorkspaceManager does the wiring.

import type { SendOutcome } from "../chat/host";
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
/// `waiting` (a working agent cannot queue attachments) is `blocked`: the
/// text stays in the composer.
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
