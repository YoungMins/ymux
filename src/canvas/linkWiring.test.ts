import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLink, LastAnswerReply } from "../types";
import { PaneEventBus } from "./events";
import { withLink } from "./linkModel";
import { LinkRouter } from "./linkRouter";
import { FETCH_TIMEOUT_MS, pollAnswer, wireLinks, type LinkControl, type LinkHost } from "./linkWiring";

const ANSWER_YES: LastAnswerReply = { kind: "answer", text: "ok\n[ymux-reply: yes]", at_ms: 150, id: "1", truncated: false };
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const sleep = vi.fn(async (_ms: number) => {});

let links: AgentLink[];
let host: LinkHost & { enqueued: [string, string, string][]; dropTaggedPrompts: ReturnType<typeof vi.fn>; fetchAnswer: ReturnType<typeof vi.fn>; readEnded: ReturnType<typeof vi.fn> };
let bus: PaneEventBus;
let ctl: LinkControl;

function setup(fetchAnswer: (p: string, s: number) => Promise<LastAnswerReply>, accept = true): void {
  const enqueued: [string, string, string][] = [];
  host = {
    enqueued,
    linksOfPane: () => links,
    titleOf: (id) => `T${id}`,
    workspaceOf: () => 1,
    enqueueTagged: (p, text, tag) => {
      if (accept) enqueued.push([p, text, tag]);
      return accept;
    },
    dropTaggedPrompts: vi.fn(),
    fetchAnswer: vi.fn(fetchAnswer),
    readEnded: vi.fn(),
  };
  bus = new PaneEventBus();
  ctl = wireLinks(host, bus, new LinkRouter(() => "c1"), sleep);
}
const startA = () => {
  ctl.start("A", "Discuss");
  bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: host.enqueued[0][2], sent: true, at: 100 });
};
const turnA = () => bus.emit({ kind: "agent-turn-ended", paneId: "A", agent: "claude", at: 200 });

beforeEach(() => {
  links = withLink([], "A", "B", "L1");
  sleep.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("pollAnswer", () => {
  it("poll_retries_every_300ms_for_3s", async () => {
    const fetch = vi.fn(async () => ({ kind: "stale" }) as const);
    expect(await pollAnswer(fetch, sleep)).toEqual({ kind: "stale" });
    expect(fetch).toHaveBeenCalledTimes(11);
    expect(sleep.mock.calls.every(([ms]) => ms === 300)).toBe(true);
  });
  it("poll_starts_no_fetch_after_the_total_elapsed", async () => {
    let t = 0;
    const fetch = vi.fn(async () => {
      t += 1600;
      return { kind: "stale" } as const;
    });
    expect(await pollAnswer(fetch, sleep, () => t)).toEqual({ kind: "stale" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("poll_allows_the_attempt_at_exactly_the_total", async () => {
    let t = 0;
    const fetch = vi.fn(async () => {
      t += 1500;
      return { kind: "stale" } as const;
    });
    await pollAnswer(fetch, sleep, () => t);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("poll_returns_the_first_real_answer", async () => {
    const replies: LastAnswerReply[] = [{ kind: "stale" }, { kind: "stale" }, ANSWER_YES];
    expect(await pollAnswer(async () => replies.shift()!, sleep)).toBe(ANSWER_YES);
  });
  it("a_rejected_fetch_counts_as_stale", async () => {
    const fetch = vi.fn(async (): Promise<LastAnswerReply> => {
      throw new Error("x");
    });
    expect(await pollAnswer(fetch, sleep)).toEqual({ kind: "stale" });
  });
});

describe("wireLinks", () => {
  it("waits for the agy process scan on a first turn and delivers the reply", async () => {
    setup(async () => ANSWER_YES);
    host.fetchAnswer.mockResolvedValueOnce({ kind: "unbound" });
    startA();
    bus.emit({ kind: "agent-turn-ended", paneId: "A", agent: "agy", at: 200 });
    await flush();
    expect(host.enqueued[1]?.[0]).toBe("B");
  });
  it("deliveries_go_through_the_queue", async () => {
    setup(async () => ANSWER_YES);
    startA();
    turnA();
    await flush();
    expect(host.enqueued[1][0]).toBe("B");
    expect(host.enqueued[1][1]).toContain("[ymux-msg from=");
    expect(host.fetchAnswer).toHaveBeenCalledWith("A", 100);
  });
  it("user_input_during_the_read_forwards_nothing", async () => {
    let release!: (r: LastAnswerReply) => void;
    setup(() => new Promise((r) => (release = r)));
    startA();
    turnA();
    await flush();
    bus.emit({ kind: "user-input", paneId: "A", at: 150 });
    release(ANSWER_YES);
    await flush();
    expect(host.enqueued.filter(([p]) => p === "B")).toEqual([]);
  });
  it("a_pane_is_reading_until_its_answer_is_in_then_the_host_is_told", async () => {
    let release!: (r: LastAnswerReply) => void;
    setup(() => new Promise((r) => (release = r)));
    startA();
    expect(ctl.isReading("A")).toBe(false);
    turnA();
    await flush();
    expect(ctl.isReading("A")).toBe(true);
    expect(host.readEnded).not.toHaveBeenCalled();
    release(ANSWER_YES);
    await flush();
    expect(ctl.isReading("A")).toBe(false);
    expect(host.readEnded).toHaveBeenCalledWith("A");
  });
  it("the_read_gate_is_released_when_handling_throws", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    setup(async () => ANSWER_YES);
    startA();
    host.linksOfPane = () => {
      throw new Error("boom");
    };
    turnA();
    await flush();
    expect(ctl.isReading("A")).toBe(false);
    expect(host.readEnded).toHaveBeenCalledWith("A");
    err.mockRestore();
  });
  it("stop_all_drops_queued_link_prompts_only", () => {
    setup(async () => ANSWER_YES);
    ctl.stopAll();
    const pred = host.dropTaggedPrompts.mock.calls.at(-1)![0];
    expect(pred("link:c:L1:B")).toBe(true);
    expect(pred("handoff")).toBe(false);
  });
  it("every_router_call_sweeps_dead_link_tags_only", () => {
    setup(async () => ANSWER_YES);
    startA();
    const pred = host.dropTaggedPrompts.mock.calls.at(-1)![0];
    expect(pred("handoff")).toBe(false);
    expect(pred(host.enqueued[0][2])).toBe(false); // live chain
    expect(pred("link:gone:L1:B")).toBe(true); // chain unknown to the router
  });
  it("a_refused_enqueue_ends_the_chain", () => {
    setup(async () => ANSWER_YES, false);
    expect(ctl.start("A", "Discuss")).toBe(false);
    expect(ctl.router.inChain("A")).toBe(false);
  });
  it("a_turn_end_during_the_read_is_read_again_afterwards", async () => {
    const releases: ((r: LastAnswerReply) => void)[] = [];
    setup(() => new Promise((r) => releases.push(r)));
    startA();
    turnA();
    await flush();
    turnA(); // arrives while the first read is in flight
    releases[0]({ kind: "answer", text: "no\n[ymux-reply: no]", at_ms: 150, id: "1", truncated: false });
    await flush();
    // the chain ended on "no", so the re-check reads nothing more, but it did look
    expect(host.fetchAnswer).toHaveBeenCalledTimes(1);
    expect(ctl.router.inChain("A")).toBe(false);
  });
  it("a_turn_end_during_a_stale_read_triggers_another_read", async () => {
    const releases: ((r: LastAnswerReply) => void)[] = [];
    setup(() => new Promise((r) => releases.push(r)));
    startA();
    turnA();
    await flush();
    turnA();
    // first read: every poll stale -> resolve each fetch as stale
    for (let i = 0; i < 11; i++) {
      releases[i]({ kind: "stale" });
      await flush();
    }
    await flush();
    expect(releases.length).toBe(12); // a second read began
    releases[11](ANSWER_YES);
    await flush();
    expect(host.enqueued.some(([p]) => p === "B")).toBe(true);
  });
  it("a_read_that_never_resolves_times_out_as_stale", async () => {
    vi.useFakeTimers();
    setup(() => new Promise(() => {}));
    startA();
    turnA();
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS * 2);
    expect(host.fetchAnswer).toHaveBeenCalledTimes(1);
    expect(ctl.router.view("L1").state).toBe("no-answer");
    expect(host.enqueued.filter(([p]) => p === "B")).toEqual([]);
  });
  it("log_records_start_hop_and_delivery", async () => {
    setup(async () => ANSWER_YES);
    startA();
    turnA();
    await flush();
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "B", tag: host.enqueued[1][2], sent: true, at: 300 });
    const es = ctl.log.entries(1);
    expect(es.map((e) => e.kind)).toEqual(["start", "hop"]);
    expect(es.map((e) => e.status)).toEqual(["sent", "sent"]);
    expect(es[0].text).toBe("Discuss");
    expect(es[1].text).toBe("ok");
    expect(es[1]).toMatchObject({ linkId: "L1", round: 1, fromTitle: "TA", toTitle: "TB" });
  });
  it("stop_all_logs_stopped_and_settles_queued", async () => {
    setup(async () => ANSWER_YES);
    startA();
    turnA();
    await flush();
    expect(ctl.log.entries(1)[1].status).toBe("queued");
    ctl.stopAll();
    const es = ctl.log.entries(1);
    expect(es.at(-1)).toMatchObject({ kind: "stop", reason: "stopped" });
    expect(es[1].status).toBe("not-sent");
  });
  it("queue_refusal_is_logged", () => {
    setup(async () => ANSWER_YES, false);
    expect(ctl.start("A", "Discuss")).toBe(false);
    const es = ctl.log.entries(1);
    expect(es.map((e) => e.kind)).toEqual(["start", "stop"]);
    expect(es[0].status).toBe("refused");
    expect(es[1].reason).toBe("queue-refused");
  });
  it("no_answer_logs_a_stop_and_keeps_the_chain", async () => {
    setup(async () => ({ kind: "none" }));
    startA();
    turnA();
    await flush();
    const es = ctl.log.entries(1);
    expect(es.at(-1)).toMatchObject({ kind: "stop", reason: "no-answer" });
    expect(ctl.router.inChain("A")).toBe(true);
  });
  it("try_start_reports_none_busy_full_and_started", async () => {
    setup(async () => ANSWER_YES);
    links = [];
    expect(ctl.tryStart("A", "x")).toBe("none");
    links = withLink([], "A", "B", "L1");
    startA();
    turnA();
    await flush(); // the hop to B is queued, not delivered
    expect(ctl.tryStart("A", "x")).toBe("busy");
    expect(ctl.tryStart("B", "x")).toBe("busy");
    expect(ctl.busy("B")).toBe(true);

    setup(async () => ANSWER_YES, false);
    expect(ctl.tryStart("A", "x")).toBe("full");

    setup(async () => ANSWER_YES);
    expect(ctl.tryStart("A", "x")).toBe("started");
    expect(ctl.log.entries(1)[0]).toMatchObject({ kind: "start", text: "x" });
    // Without a peer the new chain is already the link's latest conversation, not the previous one.
    expect(ctl.log.conversation(1, "L1")).toMatchObject({ active: true, entries: [{ text: "x" }] });
  });
  it("try_start_with_a_peer_needs_both_idle_and_a_link_to_the_peer", async () => {
    setup(async () => ANSWER_YES);
    expect(ctl.tryStart("A", "x", "C")).toBe("none");
    links = [{ ...links[0], enabled: false }];
    expect(ctl.tryStart("A", "x", "B")).toBe("none");
    links = withLink([], "A", "B", "L1");
    startA();
    expect(ctl.tryStart("C", "x", "A")).toBe("busy");
    expect(ctl.tryStart("A", "x", "B")).toBe("busy");

    setup(async () => ANSWER_YES);
    expect(ctl.tryStart("A", "x", "B")).toBe("started");
    expect(ctl.log.entries(1)[0]).toMatchObject({ kind: "start", linkId: "L1" });
  });
  it("stop_chains_of_reports_and_logs", () => {
    setup(async () => ANSWER_YES);
    startA();
    expect(ctl.stopChainsOf("A")).toBe(true);
    expect(ctl.log.entries(1).at(-1)).toMatchObject({ kind: "stop", reason: "stopped" });
    expect(ctl.stopChainsOf("A")).toBe(false);
  });
  it("nothing_is_logged_for_a_pane_in_no_workspace", () => {
    setup(async () => ANSWER_YES);
    host.workspaceOf = () => null;
    startA();
    ctl.stopAll();
    expect(ctl.log.entries(1)).toEqual([]);
  });
});
