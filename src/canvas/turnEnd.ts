// Turn-end detection for linked agents. Claude: the hook lead leaves
// `working` for `done`/`idle`. Codex has no hooks: its exact turn end comes
// from the rollout (`codex-turn-ended`, see codexTurns.ts); the pane status
// going running -> done (a process-scan lead) is only the quiet-decay fallback.
// agy (Antigravity CLI) has no exact signal at all: that same quiet-decay
// transition is its only turn end.

import type { Agent, AgentSnapshot, Uuid } from "../types";
import type { PaneStatus } from "../terminal/paneStatus";
import { turnTransitions } from "../workspace/agentTiming";

export function claudeTurnEnds(prev: AgentSnapshot, next: AgentSnapshot): { paneId: Uuid; agent: string }[] {
  const out: { paneId: Uuid; agent: string }[] = [];
  for (const t of turnTransitions(prev, next)) {
    if (t.before !== "working" || (t.after !== "done" && t.after !== "idle")) continue;
    const a = prev[t.id]?.lead;
    const b = next[t.id]?.lead;
    if (a?.source !== "hook" || b?.source !== "hook" || !b) continue;
    out.push({ paneId: t.id, agent: b.kind });
  }
  return out;
}

/// `attention` counts as done for a process lead (like remoteModel's
/// reportedStatus); `dialog` (an approval prompt on screen) is not a turn end.
function processTurnEnded(kind: string, prev: PaneStatus, next: PaneStatus, lead: Agent | null | undefined, dialog: boolean): boolean {
  if (dialog || !lead || lead.kind !== kind || lead.source !== "process") return false;
  return prev === "running" && (next === "done" || next === "attention");
}

export function codexTurnEnded(prev: PaneStatus, next: PaneStatus, lead: Agent | null | undefined, dialog: boolean): boolean {
  return processTurnEnded("codex", prev, next, lead, dialog);
}

/// agy (Antigravity CLI) has no exact turn signal: this transition is its only turn end.
export function agyTurnEnded(prev: PaneStatus, next: PaneStatus, lead: Agent | null | undefined, dialog: boolean): boolean {
  return processTurnEnded("agy", prev, next, lead, dialog);
}
