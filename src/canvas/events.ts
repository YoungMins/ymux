// Typed bus for pane events the canvas links react to. Producers
// (WorkspaceManager) emit; consumers subscribe by kind.

import type { Uuid } from "../types";

export type PaneEvent =
  | { kind: "agent-turn-ended"; paneId: Uuid; agent: string; at: number }
  /** `submit: false`: keys or a paste that started no turn. Unset counts as a submit. */
  | { kind: "user-input"; paneId: Uuid; at: number; submit?: boolean }
  | { kind: "tagged-prompt-delivered"; paneId: Uuid; tag: string; sent: boolean; at: number };
// future: "agent-waiting", "process-exited", "output-matched"

export type PaneEventKind = PaneEvent["kind"];

type Handler<K extends PaneEventKind> = (e: Extract<PaneEvent, { kind: K }>) => void;

export class PaneEventBus {
  private handlers = new Map<PaneEventKind, Set<Handler<PaneEventKind>>>();

  subscribe<K extends PaneEventKind>(kind: K, h: Handler<K>): () => void {
    let set = this.handlers.get(kind);
    if (!set) this.handlers.set(kind, (set = new Set()));
    const entry = h as unknown as Handler<PaneEventKind>;
    set.add(entry);
    return () => {
      set.delete(entry);
    };
  }

  /// A throwing handler is logged and the rest still run.
  emit(e: PaneEvent): void {
    const set = this.handlers.get(e.kind);
    if (!set) return;
    for (const h of [...set]) {
      try {
        h(e as never);
      } catch (err) {
        console.error("pane event handler failed", e.kind, err);
      }
    }
  }
}

export const paneEvents = new PaneEventBus();
