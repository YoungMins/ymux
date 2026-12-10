// Turn-end detection for linked agents. Claude: the hook lead leaves
// `working` for `done`/`idle`. Codex has no hooks: its exact turn end comes
// from the rollout (`codex-turn-ended`, see codexTurns.ts); the pane status
// going running -> done (a process-scan lead) is only the quiet-decay fallback.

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
export function codexTurnEnded(prev: PaneStatus, next: PaneStatus, lead: Agent | null | undefined, dialog: boolean): boolean {
  if (dialog || !lead || lead.kind !== "codex" || lead.source !== "process") return false;
  return prev === "running" && (next === "done" || next === "attention");
}
