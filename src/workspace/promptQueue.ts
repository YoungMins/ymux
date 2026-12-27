// Per-pane prompt queue: text lined up for an agent that is still working.
// Pure state + decision; WorkspaceManager owns the wiring (paste, Enter,
// toasts). Runtime-only: nothing here is persisted.
//
// Delivery rule: exactly one prompt per turn end, into a pane whose lead
// agent is "ready" (its status is `done` or `idle`, i.e. the Stop hook has
// fired or the agent sits at its prompt), the screen shows no dialog, and no
// delivery is in flight. A pane with no agent never receives anything: the
// prompts wait until an agent shows up.

import type { AgentSource, AgentStatus, Uuid } from "../types";
import type { PaneStatus } from "../terminal/paneStatus";
import { effectiveLeadStatus } from "./agentTree";

/// What the pane's lead agent is doing, for the delivery decision.
export type AgentPhase = "none" | "working" | "waiting" | "ready";

/// A process-scan lead (Codex, or Claude with agent tracking off) carries no
/// real status from the backend (always "idle"), so its phase comes from the
/// pane's own status: only a pane that is quiet (`idle`) or finished (`done`)
/// is "ready"; `running` is "working", `attention` is "waiting".
export function phaseOf(
  lead: { status: AgentStatus; source: AgentSource } | null | undefined,
  paneStatus: PaneStatus,
): AgentPhase {
  if (!lead) return "none";
  const status = effectiveLeadStatus(lead, paneStatus);
  if (status === "working") return "working";
  if (status === "waiting") return "waiting";
  return "ready";
}

/// The user typed into the focused target pane this recently: a delivery
/// would land in the middle of their sentence.
export const TYPING_QUIET_MS = 4_000;

/// What the caller knows about the user's own input in the target pane.
export interface UserInput {
  /// The pane has keyboard focus.
  focused: boolean;
  /// When the user last typed into it (epoch ms), null = never.
  inputAt: number | null;
}

/// After a delivery the next one waits for the agent to be seen working again
/// (the turn the prompt started). If that never shows (a slash command that
/// finishes at once, a snapshot that missed a short turn) this long after the
/// delivery counts as the turn having ended.
export const REARM_MS = 20_000;
/// A refused delivery (no bracketed paste yet, a dialog) is retried no sooner.
export const RETRY_MS = 3_000;
/// Most prompts one pane holds.
export const MAX_QUEUED = 50;
/// How often WorkspaceManager re-checks a non-empty queue (a refused delivery
/// and the re-arm have no other trigger).
export const QUEUE_TICK_MS = 2_500;
/// After a direct send to a working agent, how long after its turn ends the
/// queue waits for the CLI to start on that message.
export const DIRECT_HOLD_MS = 3_000;

interface Item {
  text: string;
  /// Set by a router that wants to know when this prompt went in.
  tag?: string;
}

interface Entry {
  items: Item[];
  /// A delivery is being written; nothing else may start.
  pending: boolean;
  /// Delivered, and the agent has not been seen working since.
  awaitWork: boolean;
  deliveredAt: number;
  retryAt: number;
  /// A paste went in but its Enter was withheld (or the paste tore): the text
  /// sits unsent in the agent's input box. Nothing else is pasted on top
  /// until the user acts on the pane, the agent is seen working, or the
  /// agent is gone. Epoch ms of the paste, 0 = none.
  unsentAt: number;
}

export type SettleOutcome = "delivered" | "retry";

export class PromptQueues {
  private panes = new Map<Uuid, Entry>();
  /// Panes given a direct send while working: when that turn was seen to have
  /// ended (epoch ms), 0 = not yet.
  private direct = new Map<Uuid, number>();

  directSent(id: Uuid): void {
    this.direct.set(id, 0);
  }

  /// Queue `text` (trailing whitespace and leading blank lines trimmed; blank
  /// is ignored) at the back. Returns the new length, or -1 when nothing was
  /// added (blank, or the queue is full).
  add(id: Uuid, text: string, tag?: string): number {
    const body = text.replace(/\s+$/, "").replace(/^\s*\n/, "");
    if (body.trim() === "") return -1;
    let e = this.panes.get(id);
    if (!e) {
      e = { items: [], pending: false, awaitWork: false, deliveredAt: 0, retryAt: 0, unsentAt: 0 };
      this.panes.set(id, e);
    }
    if (e.items.length >= MAX_QUEUED) return -1;
    e.items.push(tag === undefined ? { text: body } : { text: body, tag });
    return e.items.length;
  }

  /// The tag of the prompt that would be delivered next, when it is tagged and
  /// not already mid-delivery.
  headTag(id: Uuid): string | undefined {
    const e = this.panes.get(id);
    return e && !e.pending ? e.items[0]?.tag : undefined;
  }

  list(id: Uuid): readonly string[] {
    return (this.panes.get(id)?.items ?? []).map((i) => i.text);
  }

  count(id: Uuid): number {
    return this.panes.get(id)?.items.length ?? 0;
  }

  /// The user's own queued prompts: the untagged ones.
  userCount(id: Uuid): number {
    return this.panes.get(id)?.items.filter((i) => i.tag === undefined).length ?? 0;
  }

  /// What keeps anything else out of `id`'s input: a delivery being written,
  /// or a paste left unsent that the user has not acted on since (`inputAt`).
  holds(id: Uuid, inputAt: number | null): "pending" | "unsent" | null {
    const e = this.panes.get(id);
    if (e?.pending) return "pending";
    return e && e.unsentAt > 0 && !(inputAt !== null && inputAt > e.unsentAt) ? "unsent" : null;
  }

  /// Ids of the panes holding at least one prompt.
  queuedPanes(): Uuid[] {
    return [...this.panes].filter(([, e]) => e.items.length > 0).map(([id]) => id);
  }

  /// Drop the prompt at `index`. A prompt being delivered right now (index 0
  /// while pending) can no longer be taken back. Returns null when nothing
  /// was dropped, else the dropped prompt's tags (empty when untagged).
  remove(id: Uuid, index: number): string[] | null {
    const e = this.panes.get(id);
    if (!e || index < 0 || index >= e.items.length) return null;
    if (e.pending && index === 0) return null;
    const [it] = e.items.splice(index, 1);
    return it.tag === undefined ? [] : [it.tag];
  }

  /// Drop every prompt that is not mid-delivery. Returns the dropped tags.
  clear(id: Uuid): string[] {
    const e = this.panes.get(id);
    if (!e) return [];
    const keep = e.pending ? 1 : 0;
    const gone = e.items.slice(keep);
    e.items = e.items.slice(0, keep);
    return gone.flatMap((i) => (i.tag === undefined ? [] : [i.tag]));
  }

  /// Drop every tagged prompt whose tag `pred` accepts, except one that is
  /// mid-delivery. Returns the panes that changed.
  dropTagged(pred: (tag: string) => boolean): Uuid[] {
    const changed: Uuid[] = [];
    for (const [id, e] of this.panes) {
      const before = e.items.length;
      e.items = e.items.filter((it, i) => (e.pending && i === 0) || it.tag === undefined || !pred(it.tag));
      if (e.items.length !== before) changed.push(id);
    }
    return changed;
  }

  /// The pane is gone: forget everything, delivery state included.
  forget(id: Uuid): void {
    this.panes.delete(id);
    this.direct.delete(id);
  }

  /// Note the agent's phase. Seeing it work is what re-arms delivery.
  observe(id: Uuid, phase: AgentPhase, now: number = Date.now()): void {
    const ended = this.direct.get(id);
    if (ended !== undefined) {
      if (phase === "none" || (phase === "working" && ended > 0)) this.direct.delete(id);
      else if (phase === "ready" && ended === 0) this.direct.set(id, now);
    }
    const e = this.panes.get(id);
    if (!e) return;
    if (phase === "working") {
      e.awaitWork = false;
      e.unsentAt = 0;
    } else if (phase === "none") {
      e.unsentAt = 0;
    }
  }

  /// The next prompt to deliver to `id`, or null. A non-null result starts a
  /// delivery (`pending`): the caller must `settle` it. `blocked` is only
  /// asked when everything else allows a delivery.
  claim(
    id: Uuid,
    phase: AgentPhase,
    blocked: () => boolean,
    now: number,
    user: UserInput = { focused: false, inputAt: null },
  ): string | null {
    this.observe(id, phase, now);
    const e = this.panes.get(id);
    if (!e || e.items.length === 0 || e.pending) return null;
    if (phase !== "ready") return null;
    const ended = this.direct.get(id);
    if (ended !== undefined) {
      if (now - ended < DIRECT_HOLD_MS) return null;
      this.direct.delete(id);
    }
    if (now < e.retryAt) return null;
    // The user acted on the pane since the unsent paste: it is theirs now.
    if (e.unsentAt > 0 && user.inputAt !== null && user.inputAt > e.unsentAt) e.unsentAt = 0;
    if (e.unsentAt > 0) return null;
    if (user.focused && user.inputAt !== null && now - user.inputAt < TYPING_QUIET_MS) return null;
    if (e.awaitWork && now - e.deliveredAt < REARM_MS) return null;
    if (blocked()) return null;
    e.pending = true;
    return e.items[0].text;
  }

  /// The unsent paste was taken out of the input box again.
  cleared(id: Uuid): void {
    const e = this.panes.get(id);
    if (e) e.unsentAt = 0;
  }

  /// End a delivery started by `claim`. `delivered` consumes the prompt and
  /// waits for the next turn; `retry` keeps it and tries again later. A pane
  /// forgotten meanwhile is ignored. `sent` = false: the text was pasted but
  /// not submitted (it now sits in the input box, see `unsentAt`). Returns the
  /// tag of the consumed prompt (`delivered` only).
  settle(id: Uuid, outcome: SettleOutcome, now: number, sent = true): string | undefined {
    const e = this.panes.get(id);
    if (!e || !e.pending) return undefined;
    e.pending = false;
    if (outcome === "delivered") {
      const tag = e.items.shift()?.tag;
      e.awaitWork = true;
      e.deliveredAt = now;
      if (!sent) e.unsentAt = now;
      return tag;
    }
    e.retryAt = now + RETRY_MS;
    return undefined;
  }
}

/// Run one claimed delivery. `attempt` reports progress through `mark`; the
/// settle, the tagged-delivery announcement and `changed` run in a `finally`,
/// so a throw after the paste went in still consumes the prompt and still
/// tells the router (sent: false). Returns the outcome (the error, if any,
/// propagates after that).
export async function runDelivery(d: {
  queues: PromptQueues;
  paneId: Uuid;
  now: () => number;
  attempt: (mark: { delivered(): void; entered(): void }) => Promise<void>;
  announce: (tag: string, sent: boolean) => void;
  changed: () => void;
}): Promise<{ outcome: SettleOutcome; entered: boolean }> {
  let outcome: SettleOutcome = "retry";
  let entered = false;
  try {
    await d.attempt({
      delivered: () => {
        outcome = "delivered";
      },
      entered: () => {
        entered = true;
      },
    });
  } finally {
    const tag = d.queues.settle(d.paneId, outcome, d.now(), entered);
    try {
      if (tag !== undefined) d.announce(tag, entered);
    } finally {
      d.changed();
    }
  }
  return { outcome, entered };
}

/// Suffix for a tab label: "" or " ▸2".
export function queueSuffix(n: number): string {
  return n > 0 ? ` ▸${n}` : "";
}
