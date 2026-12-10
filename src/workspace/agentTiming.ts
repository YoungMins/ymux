// Pure model behind the elapsed time, last tool and "stuck" badge on the
// workspace panel's agent rows, the stuck rule and its thresholds (they live
// here only), the per-pane status/tool clocks, and the status transitions
// between two agent snapshots.

import type { AgentSnapshot, AgentStatus, Uuid } from "../types";

/// After this long without output a working agent looks stuck.
export const SILENT_MS = 2 * 60 * 1000;
/// After this long on one tool call a working agent looks stuck.
export const LONG_TOOL_MS = 5 * 60 * 1000;

export type Stuck = "silent" | "tool";

/// Why a working agent looks stuck, or null: no terminal output for a while
/// (`outputAt`), or one tool call running long (`toolSince`, with a tool).
export function stuckReason(a: { working: boolean; tool: string | null; outputAt: number | null; toolSince: number | null; now: number }): Stuck | null {
  if (!a.working) return null;
  if (a.outputAt !== null && a.outputAt > 0 && a.now - a.outputAt >= SILENT_MS) return "silent";
  if (a.tool && a.toolSince !== null && a.now - a.toolSince >= LONG_TOOL_MS) return "tool";
  return null;
}

/// When each pane's agent entered its current status and started its current
/// tool, as epoch ms.
export class AgentClocks {
  private statuses = new Map<Uuid, { status: string; at: number }>();
  private tools = new Map<Uuid, { tool: string | null; at: number }>();

  constructor(private now: () => number = Date.now) {}

  /// The agent in `paneId` is in `status` with `tool`: remembered with the
  /// time each last changed. Null status: no agent there any more.
  track(paneId: Uuid, status: string | null, tool: string | null): void {
    if (status === null) {
      this.statuses.delete(paneId);
      this.tools.delete(paneId);
      return;
    }
    if (this.statuses.get(paneId)?.status !== status) {
      this.statuses.set(paneId, { status, at: this.now() });
    }
    const t = this.tools.get(paneId);
    if (!t || t.tool !== tool) {
      this.tools.set(paneId, { tool, at: this.now() });
    }
  }

  /// When the agent in `paneId` entered its current status, or null.
  statusSince(paneId: Uuid): number | null {
    return this.statuses.get(paneId)?.at ?? null;
  }

  /// When the agent in `paneId` started on its current tool, or null.
  toolSince(paneId: Uuid): number | null {
    return this.tools.get(paneId)?.at ?? null;
  }
}

export interface TurnTransition {
  id: Uuid;
  before: AgentStatus | undefined;
  after: AgentStatus | undefined;
}

/// One entry per pane in either snapshot whose lead agent's status differs
/// (a pane or agent appearing or vanishing counts, as undefined).
export function turnTransitions(prev: AgentSnapshot, next: AgentSnapshot): TurnTransition[] {
  const out: TurnTransition[] = [];
  for (const id of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    const before = prev[id]?.lead?.status;
    const after = next[id]?.lead?.status;
    if (before !== after) out.push({ id, before, after });
  }
  return out;
}

/// Compact elapsed time: "45s", "12m", "1h03m". Never negative.
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

/// What the manager knows about one pane's lead agent, as epoch ms.
export interface AgentClock {
  /// When the agent entered its current status.
  since: number | null;
  /// Last terminal output in the pane.
  outputAt: number | null;
  /// When the current tool call started.
  toolSince: number | null;
}

export interface AgentBadges {
  /// null when the start of the status is unknown.
  elapsed: string | null;
  tool: string | null;
  stuck: Stuck | null;
}

export function agentBadges(
  status: AgentStatus,
  tool: string | null,
  clock: AgentClock,
  now: number,
): AgentBadges {
  return {
    elapsed: clock.since === null ? null : elapsedText(now - clock.since),
    tool,
    stuck: stuckReason({
      working: status === "working",
      tool,
      outputAt: clock.outputAt,
      toolSince: clock.toolSince,
      now,
    }),
  };
}
