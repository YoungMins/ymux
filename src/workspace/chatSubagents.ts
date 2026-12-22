// The chat view's subagent list (experimental), pure: what the desktop read
// from the transcripts, corrected by the live hook snapshot.

import type { ChatSubagent } from "../chat/host";
import type { AgentStatus, Subagent } from "../types";

const statusOf = (s: AgentStatus): ChatSubagent["status"] => (s === "working" || s === "waiting" ? s : "done");

const STALE_MS = 30_000;

const running = (s: ChatSubagent): boolean => s.status !== "done";

/// Running first, oldest first; then finished, latest first. An unknown time
/// (0) goes last in its group.
function order(a: ChatSubagent, b: ChatSubagent): number {
  if (running(a) !== running(b)) return running(a) ? -1 : 1;
  return running(a)
    ? (a.started_ms || Infinity) - (b.started_ms || Infinity) || 0
    : b.ended_ms - a.ended_ms;
}

const fromSnapshot = (s: Subagent): ChatSubagent => ({
  id: s.id,
  name: s.agent_type,
  task: "",
  model: "",
  status: statusOf(s.status),
  started_ms: 0,
  ended_ms: 0,
});

/// `listed` is null when the desktop could not read the list. `live` are the
/// pane's subagents in the hook snapshot (Claude only). Where it has one, it
/// decides the status. A listed one it lacks keeps the desktop's: the snapshot
/// is emptied by every new prompt while a background agent or teammate runs
/// on, and only comes back with that agent's next tool call.
/// `stopped`: the lead was stopped with Escape, which fires no `SubagentStop`,
/// so a "working" in the snapshot is no evidence any more.
export function mergeSubagents(
  listed: readonly ChatSubagent[] | null,
  leadKind: string | null,
  snapshot: readonly Subagent[],
  stopped = false,
  now = Date.now(),
): ChatSubagent[] {
  const live = stopped ? snapshot.filter((s) => s.status !== "working") : snapshot;
  if (listed === null) return live.map(fromSnapshot).sort(order);
  if (leadKind !== "claude") return [...listed].sort(order);
  const byId = new Map(live.map((s) => [s.id, s]));
  const out = listed.map((s) => {
    const hit = byId.get(s.id);
    if (!hit) return s;
    byId.delete(s.id);
    const status = statusOf(hit.status);
    // Killed with no `SubagentStop`: the file has been finished for a while. A
    // resumed one is written at once, so it is only briefly behind.
    if (status === "working" && s.status === "done" && s.ended_ms > 0 && now - s.ended_ms > STALE_MS) return s;
    return { ...s, status, ended_ms: status === "done" ? s.ended_ms : 0 };
  });
  return [...out, ...[...byId.values()].map(fromSnapshot)].sort(order);
}
