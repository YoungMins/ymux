// Which agent status changes are worth saying aloud.

import type { AgentSnapshot } from "../types";
import { turnTransitions } from "../workspace/agentTiming";

export interface StatusAnnouncement {
  paneId: string;
  kind: "waiting" | "done";
}

/// A lead agent that started waiting for the user, or finished a turn it was
/// working on. Starting to work, going idle and appearing or vanishing say
/// nothing: the user caused those or already knows.
export function statusAnnouncements(prev: AgentSnapshot, next: AgentSnapshot): StatusAnnouncement[] {
  const out: StatusAnnouncement[] = [];
  for (const tr of turnTransitions(prev, next)) {
    if (tr.after === "waiting" && tr.before !== undefined) out.push({ paneId: tr.id, kind: "waiting" });
    else if (tr.after === "done" && tr.before === "working") out.push({ paneId: tr.id, kind: "done" });
  }
  return out;
}
