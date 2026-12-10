// Decides which Codex turn-end signal becomes an `agent-turn-ended` event.
// The exact one (rollout `task_complete` / `turn_aborted`, from the backend)
// is always emitted, once per (pane, turn). The quiet decay of the pane
// status is the fallback: immediate before a pane has shown an exact signal,
// delayed (and cancelled by an exact one) after it.

import type { PaneStatus } from "../terminal/paneStatus";
import type { Uuid } from "../types";

export const FALLBACK_DELAY_MS = 15_000;
export const SEEN_TURNS_MAX = 64;

interface PaneTurns {
  session: string | null;
  seen: string[];
  exactSeen: boolean;
  /// An exact end arrived since the pane last went working.
  exactThisTurn: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface CodexTurnGateHooks {
  /// The pane's current status, when the delayed fallback fires.
  statusOf: (paneId: Uuid) => PaneStatus | undefined;
  /// A delayed fallback survived: emit the turn end.
  delayedEnd: (paneId: Uuid) => void;
}

export class CodexTurnGate {
  private panes = new Map<Uuid, PaneTurns>();

  constructor(private hooks: CodexTurnGateHooks) {}

  private of(paneId: Uuid): PaneTurns {
    let p = this.panes.get(paneId);
    if (!p) {
      p = { session: null, seen: [], exactSeen: false, exactThisTurn: false, timer: null };
      this.panes.set(paneId, p);
    }
    return p;
  }

  private cancel(p: PaneTurns): void {
    if (p.timer !== null) clearTimeout(p.timer);
    p.timer = null;
  }

  /// True when an exact turn end should be emitted.
  exact(paneId: Uuid, sessionId: string, turnId: string): boolean {
    const p = this.of(paneId);
    if (p.session !== sessionId) p.seen = [];
    p.session = sessionId;
    this.cancel(p);
    if (turnId !== "") {
      if (p.seen.includes(turnId)) return false;
      p.seen.push(turnId);
      if (p.seen.length > SEEN_TURNS_MAX) p.seen.splice(0, p.seen.length - SEEN_TURNS_MAX);
    }
    p.exactSeen = true;
    p.exactThisTurn = true;
    return true;
  }

  /// True when the quiet-decay fallback should be emitted now. After an exact
  /// signal it is delayed instead: false here, `delayedEnd` later.
  fallback(paneId: Uuid): boolean {
    const p = this.of(paneId);
    if (!p.exactSeen) return true;
    if (p.exactThisTurn) return false;
    this.cancel(p);
    p.timer = setTimeout(() => {
      p.timer = null;
      const s = this.hooks.statusOf(paneId);
      if (s === "done" || s === "attention" || s === "idle") this.hooks.delayedEnd(paneId);
    }, FALLBACK_DELAY_MS);
    return false;
  }

  /// The pane went back to working: a new turn, which has no exact end yet.
  working(paneId: Uuid): void {
    const p = this.panes.get(paneId);
    if (p) p.exactThisTurn = false;
  }

  reset(paneId: Uuid): void {
    const p = this.panes.get(paneId);
    if (p) {
      this.cancel(p);
      p.exactThisTurn = false;
    }
    this.panes.delete(paneId);
  }
}
