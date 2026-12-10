// Decides which Codex turn-end signal becomes an `agent-turn-ended` event.
// The exact one (rollout `task_complete`, from the backend) wins; the quiet
// decay of the pane status is the fallback and is held back once a pane has
// shown an exact signal.

import type { Uuid } from "../types";

export const FALLBACK_SHADOW_MS = 10_000;
export const SEEN_TURNS_MAX = 64;

interface PaneTurns {
  session: string | null;
  seen: string[];
  exactSeen: boolean;
  fallbackAt: number | null;
}

export class CodexTurnGate {
  private panes = new Map<Uuid, PaneTurns>();

  private of(paneId: Uuid): PaneTurns {
    let p = this.panes.get(paneId);
    if (!p) {
      p = { session: null, seen: [], exactSeen: false, fallbackAt: null };
      this.panes.set(paneId, p);
    }
    return p;
  }

  /// True when an exact turn end should be emitted.
  exact(paneId: Uuid, sessionId: string, turnId: string, now: number): boolean {
    const p = this.of(paneId);
    if (p.session !== sessionId) p.seen = [];
    p.session = sessionId;
    if (turnId !== "") {
      if (p.seen.includes(turnId)) return false;
      p.seen.push(turnId);
      if (p.seen.length > SEEN_TURNS_MAX) p.seen.splice(0, p.seen.length - SEEN_TURNS_MAX);
    }
    p.exactSeen = true;
    const shadowed = p.fallbackAt !== null && now - p.fallbackAt <= FALLBACK_SHADOW_MS;
    p.fallbackAt = null;
    return !shadowed;
  }

  /// True when the quiet-decay fallback should be emitted.
  fallback(paneId: Uuid, now: number): boolean {
    const p = this.of(paneId);
    if (p.exactSeen) return false;
    p.fallbackAt = now;
    return true;
  }

  reset(paneId: Uuid): void {
    this.panes.delete(paneId);
  }
}
