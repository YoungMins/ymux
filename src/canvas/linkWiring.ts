// Glue between pane events, the pure LinkRouter and the prompt queue.
// Deliveries are queued prompts (never "user input"); every router call is
// followed by a sweep that drops queued link prompts of chains that ended.
import type { AgentLink, LastAnswerReply, Uuid } from "../types";
import type { PaneEventBus } from "./events";
import { LinkLog } from "./linkLog";
import { outgoing } from "./linkModel";
import { LinkRouter, type LinkState } from "./linkRouter";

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
}

export const POLL_INTERVAL_MS = 300;
export const POLL_TOTAL_MS = 3000;
/** One `canvas_last_answer` call that never resolves counts as stale after this long. */
export const FETCH_TIMEOUT_MS = 10_000;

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
  dispose(): void;
}

export function wireLinks(
  host: LinkHost,
  bus: PaneEventBus,
  router: LinkRouter = new LinkRouter(() => crypto.randomUUID()),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  log: LinkLog = new LinkLog(),
): LinkControl {
  const sweep = (dropped: readonly string[] = []): void => {
    host.dropTaggedPrompts((t) => LinkRouter.isLinkTag(t) && (dropped.includes(t) || !router.liveTag(t)));
  };
  // Panes whose answer is being read, and those whose turn ended meanwhile.
  const reading = new Set<Uuid>();
  const again = new Set<Uuid>();
  // Where each running chain logs: the workspace at start, and the starter's frozen label.
  const logOf = new Map<string, { ws: number; startLabel: string }>();

  const handleTurn = async (paneId: Uuid): Promise<void> => {
    const plan = router.turnEnded(paneId, host.linksOfPane(paneId));
    if (!plan.read) return;
    const reply = await pollAnswer(() => withTimeout(host.fetchAnswer(paneId, plan.sinceMs), FETCH_TIMEOUT_MS), sleep);
    const out = router.answer(paneId, reply, host.linksOfPane(paneId), host.titleOf);
    if (out.kind === "deliver") {
      for (const d of out.deliveries) {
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
          sweep(router.endChainOf(paneId, "stopped", "queue-refused"));
          break;
        }
      }
    } else if (out.reason === "no-answer" || out.reason === "unbound") {
      // The chain lives on: only a stop entry says the answer was not found.
      const chain = router.chainIdOf(paneId);
      const where = chain === undefined ? undefined : logOf.get(chain);
      if (chain !== undefined && where) {
        log.add(where.ws, { chain, kind: "stop", fromTitle: where.startLabel, text: "", reason: out.reason });
      }
    }
    sweep();
  };

  const onTurnEnded = async (paneId: Uuid): Promise<void> => {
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
          await handleTurn(paneId);
        } catch (e) {
          console.error("link turn handling failed", e);
          break;
        }
      } while (again.has(paneId));
    } finally {
      reading.delete(paneId);
      again.delete(paneId);
      host.readEnded(paneId);
    }
  };

  const unsubs = [
    bus.subscribe("agent-turn-ended", (e) => void onTurnEnded(e.paneId)),
    bus.subscribe("user-input", (e) => sweep(router.humanInput(e.paneId))),
    bus.subscribe("tagged-prompt-delivered", (e) => {
      if (!LinkRouter.isLinkTag(e.tag)) return;
      log.markDelivered(e.tag, e.sent);
      sweep(router.delivered(e.tag, e.sent, e.at));
    }),
    router.onChainEnded(({ chain, reason }) => {
      const where = logOf.get(chain);
      if (where) log.add(where.ws, { chain, kind: "stop", fromTitle: where.startLabel, text: "", reason });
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

  return {
    router,
    log,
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
      sweep(router.stopChainsOf(paneId, "stopped"));
      return was;
    },
    stopAll() {
      const had = router.hasChains();
      router.stopAll();
      host.dropTaggedPrompts(LinkRouter.isLinkTag);
      return had;
    },
    endChainOf(paneId, state) {
      sweep(router.endChainOf(paneId, state));
    },
    dispose() {
      for (const u of unsubs) u();
    },
  };
}
