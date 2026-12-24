// Glue between pane events, the pure LinkRouter and the prompt queue.
// Deliveries are queued prompts (never "user input"); every router call is
// followed by a sweep that drops queued link prompts of chains that ended.
import type { AgentLink, LastAnswerReply, Uuid } from "../types";
import type { PaneEventBus } from "./events";
import { LinkLog } from "./linkLog";
import { outgoing } from "./linkModel";
import { parseSend, stripReplyLine } from "./linkProtocol";
import { LinkRouter, type Delivery, type LinkState, type OpenOutcome } from "./linkRouter";
import { isSetupTag, LinkTeacher, SETUP_TAG } from "./linkTeach";

export interface LinkHost {
  /** The links of the pane's workspace. */
  linksOfPane(paneId: Uuid): readonly AgentLink[];
  titleOf(paneId: Uuid): string;
  /** The workspace the pane lives in; null when it is in none (nothing is logged then). */
  workspaceOf(paneId: Uuid): number | null;
  enqueueTagged(paneId: Uuid, text: string, tag: string): boolean;
  dropTaggedPrompts(pred: (tag: string) => boolean): void;
  fetchAnswer(paneId: Uuid, sinceMs: number): Promise<LastAnswerReply>;
  /** The read of `paneId`'s answer is over: queued link prompts may be delivered to it again. */
  readEnded(paneId: Uuid): void;
  /** An agent leads the pane right now. */
  hasAgent(paneId: Uuid): boolean;
  /** A turn is running in the pane, or it waits at a dialog. */
  working(paneId: Uuid): boolean;
}

export const POLL_INTERVAL_MS = 300;
export const POLL_TOTAL_MS = 3000;
/** One `canvas_last_answer` call that never resolves counts as stale after this long. */
export const FETCH_TIMEOUT_MS = 10_000;

/** How long an agent-started chain waits after an answer that could not be read. */
export const ANSWER_GRACE_MS = 60_000;

const STALE: LastAnswerReply = { kind: "stale" };

/** Allow a first prompt to finish before the next process scan finds its session. */
export async function pollAnswer(
  fetch: () => Promise<LastAnswerReply>,
  sleep: (ms: number) => Promise<void>,
  now: () => number = Date.now,
): Promise<LastAnswerReply> {
  const tries = POLL_TOTAL_MS / POLL_INTERVAL_MS + 1;
  const t0 = now();
  let last: LastAnswerReply = STALE;
  for (let i = 0; i < tries; i++) {
    if (i > 0) {
      await sleep(POLL_INTERVAL_MS);
      // A slow fetch must not stretch the whole poll: no new fetch past the total.
      if (now() - t0 > POLL_TOTAL_MS) break;
    }
    let reply: LastAnswerReply;
    try {
      reply = await fetch();
    } catch {
      reply = STALE;
    }
    if (reply.kind !== "stale" && reply.kind !== "unbound") return reply;
    last = reply;
  }
  return last;
}

export function withTimeout(p: Promise<LastAnswerReply>, ms: number): Promise<LastAnswerReply> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(STALE), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export interface LinkControl {
  readonly router: LinkRouter;
  readonly log: LinkLog;
  /** Its answer is being read: a new hop pasted in now would make the read stale, so none may be. */
  isReading(paneId: Uuid): boolean;
  start(paneId: Uuid, prompt: string, peer?: Uuid): boolean;
  /** Phone and manager start: never replaces a running chain. With `peer`, only that pair talks.
   * "full" means the prompt queue refused (already logged). */
  tryStart(paneId: Uuid, prompt: string, peer?: Uuid): "started" | "none" | "busy" | "full";
  /** Ends the pane's chain and chains with a hop queued to it; true when any ended. */
  stopChainsOf(paneId: Uuid): boolean;
  /** In a chain, or a hop of a live chain is queued to it. */
  busy(paneId: Uuid): boolean;
  /// True when a chain was running.
  stopAll(): boolean;
  endChainOf(paneId: Uuid, state?: LinkState): void;
  /** The link was disabled or deleted: nothing waiting on it is sent. */
  dropLink(linkId: string): void;
  /** An agent appeared or left somewhere: a send may be waiting for one. */
  agentsChanged(): void;
  /** A queued prompt was submitted: the next answer is newer than this. */
  prompted(paneId: Uuid, at: number): void;
  forgetPane(paneId: Uuid): void;
  /** Who gets the setup message, and when (linkTeach.ts). */
  readonly teacher: LinkTeacher;
  dispose(): void;
}

export function wireLinks(
  host: LinkHost,
  bus: PaneEventBus,
  router: LinkRouter = new LinkRouter(() => crypto.randomUUID()),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  log: LinkLog = new LinkLog(),
  now: () => number = Date.now,
): LinkControl {
  const sweep = (dropped: readonly string[] = []): void => {
    host.dropTaggedPrompts((t) => LinkRouter.isLinkTag(t) && (dropped.includes(t) || !router.liveTag(t)));
  };
  router.hasAgent = (id) => host.hasAgent(id);
  const teacher = new LinkTeacher({
    linksOfPane: (id) => host.linksOfPane(id),
    titleOf: (id) => host.titleOf(id),
    hasAgent: (id) => host.hasAgent(id),
    busy: (id) => router.busy(id),
    send: (id, text, tag) => {
      host.dropTaggedPrompts((t) => t === tag);
      return host.enqueueTagged(id, text, tag);
    },
  });
  // The last answer read per pane: it is acted on once, and nothing older is.
  const consumed = new Map<Uuid, { at: number; id: string }>();
  const wiredAt = now();
  // Panes whose next answer is consumed without acting: a setup acknowledgement,
  // or a turn that was running when the user stopped its conversation.
  const muted = new Set<Uuid>();
  // Nothing older than the pane's last prompt is its answer to it. `submitted`:
  // the floor already moved for the turn that has not ended yet.
  const floor = new Map<Uuid, number>();
  const submitted = new Set<Uuid>();
  // Agent-opened chains only: panes whose answer could not be read yet.
  const graces = new Map<Uuid, { chain: string; sentAt: number; timer: ReturnType<typeof setTimeout> }>();
  // Both move on a stop by the user, so a read begun before it opens nothing:
  // `stops` on stop-all, `stopped` for the panes one stop touches.
  let stops = 0;
  const stopped = new Map<Uuid, number>();
  const stamp = (paneId: Uuid): string => `${stops}:${stopped.get(paneId) ?? 0}`;
  // Panes whose answer is being read, and those whose turn ended meanwhile.
  const reading = new Set<Uuid>();
  const again = new Set<Uuid>();
  // Where each running chain logs: the workspace at start, and the starter's frozen label.
  const logOf = new Map<string, { ws: number; startLabel: string }>();

  const note = (paneId: Uuid, reply: LastAnswerReply): void => {
    if (reply.kind === "answer") consumed.set(paneId, { at: reply.at_ms, id: reply.id });
  };

  /** Queues and logs a chain's deliveries; a refusal ends the sender's chain. */
  const dispatch = (sender: Uuid, deliveries: readonly Delivery[]): void => {
    for (const d of deliveries) {
      const where = logOf.get(d.chain);
      if (where) {
        log.add(where.ws, {
          chain: d.chain,
          kind: "hop",
          linkId: d.linkId,
          fromTitle: d.fromLabel,
          toTitle: d.toLabel,
          round: d.round,
          text: d.body,
          status: "queued",
          tag: d.tag,
        });
      }
      if (!host.enqueueTagged(d.to, d.text, d.tag)) {
        log.setStatus(d.tag, "refused");
        sweep(router.endChainOf(sender, "stopped", "queue-refused"));
        break;
      }
    }
  };

  const opened = (o: OpenOutcome): void => {
    if (o.kind === "none") return;
    const ws = host.workspaceOf(o.sender);
    if (ws !== null) {
      const entry = { chain: o.chain, fromTitle: o.label };
      log.add(ws, { ...entry, kind: "start", linkIds: o.linkIds, text: o.body, status: o.kind === "open" ? "sent" : "refused" });
      if (o.kind === "open") logOf.set(o.chain, { ws, startLabel: o.label });
      else log.add(ws, { ...entry, kind: "stop", linkIds: o.linkIds, text: "", reason: o.reason });
    }
    if (o.kind === "open") dispatch(o.sender, o.deliveries);
  };

  // Not from inside a router call: a chain ends in the middle of several of them.
  let flushQueued = false;
  const flushSoon = (): void => {
    if (flushQueued || !router.hasHeld()) return;
    flushQueued = true;
    queueMicrotask(() => {
      flushQueued = false;
      for (const o of router.flushHeld((id) => host.linksOfPane(id), host.titleOf)) opened(o);
      sweep();
    });
  };

  /** A turn that answers no chain: only a send tag (or a muted answer) matters. */
  const handleOwnTurn = async (paneId: Uuid): Promise<void> => {
    const mute = muted.has(paneId);
    if (!mute && outgoing(host.linksOfPane(paneId), paneId).length === 0) return;
    const last = consumed.get(paneId);
    const since = Math.max(last?.at ?? wiredAt, floor.get(paneId) ?? 0);
    const seen = stamp(paneId);
    const reply = await pollAnswer(async () => {
      const r = await withTimeout(host.fetchAnswer(paneId, since), FETCH_TIMEOUT_MS);
      // The transcript may not hold the new turn yet: keep polling past the old answer.
      const old = r.kind === "answer" && last && (r.at_ms < last.at || (r.at_ms === last.at && r.id === last.id));
      return old ? STALE : r;
    }, sleep);
    if (reply.kind !== "answer") return;
    note(paneId, reply);
    if (mute) {
      muted.delete(paneId);
      return;
    }
    const send = parseSend(reply.text);
    if (!send || seen !== stamp(paneId)) return;
    const body = stripReplyLine(reply.text);
    opened(router.open(paneId, { to: send.to, body }, host.linksOfPane(paneId), host.titleOf, teacher.taughtBy(paneId)));
    sweep();
  };

  // Queued hops whose target has had no agent since the timer began.
  const parks = new Map<Uuid, ReturnType<typeof setTimeout>>();
  /** Longer than the gap a `/clear` leaves in the process scan. */
  const parkStranded = (): void => {
    for (const [p, timer] of parks) {
      if (!host.hasAgent(p)) continue;
      clearTimeout(timer);
      parks.delete(p);
    }
    for (const p of router.queuedTargets()) {
      if (host.hasAgent(p) || parks.has(p)) continue;
      parks.set(
        p,
        setTimeout(() => {
          parks.delete(p);
          if (host.hasAgent(p)) return;
          const dropped = router.park(p);
          for (const tag of dropped) log.setStatus(tag, "not-sent");
          sweep(dropped);
        }, ANSWER_GRACE_MS),
      );
    }
  };

  const unwatch = (paneId: Uuid): void => {
    const g = graces.get(paneId);
    if (g) clearTimeout(g.timer);
    graces.delete(paneId);
  };

  /** agy and Codex can report a turn end mid-turn, so the real answer may still come. */
  const watch = (paneId: Uuid, reason: "no-answer" | "unbound"): void => {
    const owed = router.owed(paneId);
    if (!owed) return;
    unwatch(paneId);
    const timer = setTimeout(() => {
      graces.delete(paneId);
      const now = router.owed(paneId);
      if (!now || now.chain !== owed.chain || now.sentAt !== owed.sentAt) return;
      if (reading.has(paneId) || host.working(paneId)) watch(paneId, reason);
      // One last read: without it "it produced nothing" is not known.
      else void onTurnEnded(paneId, true);
    }, ANSWER_GRACE_MS);
    graces.set(paneId, { ...owed, timer });
  };

  const handleTurn = async (paneId: Uuid, last: boolean): Promise<void> => {
    const plan = router.turnEnded(paneId, host.linksOfPane(paneId));
    if (!plan.read) return handleOwnTurn(paneId);
    muted.delete(paneId);
    const reply = await pollAnswer(() => withTimeout(host.fetchAnswer(paneId, plan.sinceMs), FETCH_TIMEOUT_MS), sleep);
    note(paneId, reply);
    const out = router.answer(paneId, reply, host.linksOfPane(paneId), host.titleOf, teacher.taughtBy(paneId));
    const unread = out.kind === "stop" && (out.reason === "no-answer" || out.reason === "unbound") ? out.reason : null;
    if (!unread) unwatch(paneId);
    if (out.kind === "deliver") {
      dispatch(paneId, out.deliveries);
    } else if (unread || out.reason === "unknown-recipient") {
      // The chain lives on: only a stop entry says what happened to this answer.
      const chain = router.chainIdOf(paneId);
      const where = chain === undefined ? undefined : logOf.get(chain);
      if (chain !== undefined && where) {
        log.add(where.ws, { chain, kind: "stop", fromTitle: where.startLabel, text: "", reason: out.reason, ended: false });
      }
      if (unread && last) sweep(router.giveUp(paneId, unread));
      else if (unread) watch(paneId, unread);
    }
    sweep();
  };

  /** `last`: the grace is over, an unreadable answer gives up. */
  const onTurnEnded = async (paneId: Uuid, last = false): Promise<void> => {
    if (reading.has(paneId)) {
      // The turn ended while the previous read was in flight: read again after it.
      again.add(paneId);
      return;
    }
    reading.add(paneId);
    try {
      do {
        again.delete(paneId);
        try {
          await handleTurn(paneId, last);
        } catch (e) {
          console.error("link turn handling failed", e);
          break;
        }
        last = false;
      } while (again.has(paneId));
    } finally {
      reading.delete(paneId);
      again.delete(paneId);
      host.readEnded(paneId);
    }
  };

  const unsubs = [
    bus.subscribe("agent-turn-ended", (e) => {
      submitted.delete(e.paneId);
      void onTurnEnded(e.paneId);
    }),
    bus.subscribe("user-input", (e) => {
      muted.delete(e.paneId);
      // Only a submit starts a turn. A submit during a turn must not hide its
      // answer (agy stamps the turn's start); but a process-led pane already
      // counts as working when its Enter is reported, hence `submitted`.
      if (e.submit !== false && (!submitted.has(e.paneId) || !host.working(e.paneId))) {
        floor.set(e.paneId, e.at);
        submitted.add(e.paneId);
      }
      sweep(router.humanInput(e.paneId));
    }),
    router.onChange(flushSoon),
    bus.subscribe("tagged-prompt-delivered", (e) => {
      if (e.sent && (isSetupTag(e.tag) || LinkRouter.isLinkTag(e.tag))) floor.set(e.paneId, e.at);
      if (isSetupTag(e.tag)) {
        if (e.sent) muted.add(e.paneId);
        // Only the link setup is the teacher's; a recipe role's is not.
        else if (e.tag === SETUP_TAG + e.paneId) teacher.notSent(e.paneId);
      }
      if (!LinkRouter.isLinkTag(e.tag)) return;
      if (e.sent) muted.delete(e.paneId);
      const names = e.sent ? router.namesOf(e.tag) : undefined;
      if (names) teacher.learn(e.paneId, names);
      log.markDelivered(e.tag, e.sent);
      sweep(router.delivered(e.tag, e.sent, e.at));
    }),
    router.onChainEnded(({ chain, reason }) => {
      const where = logOf.get(chain);
      if (where) log.add(where.ws, { chain, kind: "stop", fromTitle: where.startLabel, text: "", reason, ended: true });
      for (const [pane, g] of graces) if (g.chain === chain) unwatch(pane);
      log.settleChain(chain);
      logOf.delete(chain);
    }),
  ];

  const start = (paneId: Uuid, prompt: string, peer?: Uuid): boolean => {
    const s = router.start(paneId, prompt, host.linksOfPane(paneId), host.titleOf, peer);
    sweep(s.dropped);
    const ws = host.workspaceOf(paneId);
    if (ws !== null) {
      logOf.set(s.chain, { ws, startLabel: s.label });
      const linkId = peer === undefined ? undefined : host.linksOfPane(paneId).find((l) => l.from === paneId && l.to === peer)?.id;
      const linkIds = peer === undefined ? outgoing(host.linksOfPane(paneId), paneId).map((l) => l.id) : undefined;
      log.add(ws, { chain: s.chain, kind: "start", linkId, linkIds, fromTitle: s.label, text: prompt, status: "queued", tag: s.tag });
    }
    if (!host.enqueueTagged(paneId, s.text, s.tag)) {
      log.setStatus(s.tag, "refused");
      sweep(router.endChainOf(paneId, "stopped", "queue-refused"));
      return false;
    }
    return true;
  };

  const muteOwing = (panes: readonly Uuid[]): void => {
    for (const p of panes) muted.add(p);
  };

  return {
    router,
    log,
    teacher,
    dropLink(linkId) {
      const dropped = router.dropLink(linkId);
      for (const tag of dropped) log.setStatus(tag, "not-sent");
      sweep(dropped);
    },
    agentsChanged() {
      // An agent that left without ending its turn would keep its sender waiting.
      for (const p of router.owing()) if (!host.hasAgent(p) && !graces.has(p)) watch(p, "no-answer");
      parkStranded();
      flushSoon();
    },
    prompted(paneId, at) {
      floor.set(paneId, at);
      submitted.add(paneId);
      // An acknowledgement that could not be read must not swallow this answer.
      muted.delete(paneId);
    },
    forgetPane(paneId) {
      consumed.delete(paneId);
      muted.delete(paneId);
      floor.delete(paneId);
      submitted.delete(paneId);
      unwatch(paneId);
      teacher.forget(paneId);
      sweep(router.forgetPane(paneId));
    },
    isReading: (paneId) => reading.has(paneId),
    start,
    tryStart(paneId, prompt, peer) {
      if (router.busy(paneId) || (peer !== undefined && router.busy(peer))) return "busy";
      const out = outgoing(host.linksOfPane(paneId), paneId);
      if (!out.some((l) => peer === undefined || l.to === peer)) return "none";
      return start(paneId, prompt, peer) ? "started" : "full";
    },
    busy: (paneId) => router.busy(paneId),
    stopChainsOf(paneId) {
      const was = router.busy(paneId);
      const chain = router.chainIdOf(paneId);
      const mates = chain === undefined ? [] : router.owing().filter((p) => router.chainIdOf(p) === chain);
      muteOwing(mates);
      // The pane, and whoever may be about to send to it.
      for (const p of [...reading]) {
        const mate = chain !== undefined && router.chainIdOf(p) === chain;
        if (mate || p === paneId || outgoing(host.linksOfPane(p), p).some((l) => l.to === paneId)) stopped.set(p, (stopped.get(p) ?? 0) + 1);
      }
      sweep(router.stopChainsOf(paneId, "stopped"));
      return was;
    },
    stopAll() {
      const had = router.hasChains() || router.hasHeld();
      stops++;
      muteOwing(router.owing());
      router.stopAll();
      host.dropTaggedPrompts(LinkRouter.isLinkTag);
      return had;
    },
    endChainOf(paneId, state) {
      sweep(router.endChainOf(paneId, state));
    },
    dispose() {
      for (const u of unsubs) u();
      for (const pane of [...graces.keys()]) unwatch(pane);
      for (const timer of parks.values()) clearTimeout(timer);
      parks.clear();
      teacher.dispose();
    },
  };
}
