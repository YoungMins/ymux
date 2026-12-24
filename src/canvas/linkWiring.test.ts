import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLink, LastAnswerReply } from "../types";
import { PaneEventBus } from "./events";
import { withLink } from "./linkModel";
import { LinkRouter } from "./linkRouter";
import { ANSWER_GRACE_MS, FETCH_TIMEOUT_MS, pollAnswer, wireLinks, type LinkControl, type LinkHost } from "./linkWiring";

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
    hasAgent: () => true,
    working: () => false,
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
    // the chain ended on "no"; the re-check looks outside the chain (for a send tag)
    expect(host.fetchAnswer).toHaveBeenCalledTimes(2);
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
  it("an_answer_with_nobody_to_send_it_to_finishes_the_conversation", async () => {
    setup(async () => ANSWER_YES);
    startA();
    turnA();
    await flush();
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "B", tag: host.enqueued[1][2], sent: true, at: 300 });
    bus.emit({ kind: "agent-turn-ended", paneId: "B", agent: "claude", at: 400 });
    await flush();
    expect(ctl.log.entries(1).at(-1)).toMatchObject({ kind: "stop", reason: "done" });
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

describe("agent-opened sends", () => {
  let at = 0;
  const reply = (text: string, t = (at += 10)): LastAnswerReply => ({ kind: "answer", text, at_ms: Date.now() + t, id: `${t}.0`, truncated: false });
  const send = () => reply('Look at this\n[ymux-send to="TB"]');
  const end = async (paneId: string) => {
    bus.emit({ kind: "agent-turn-ended", paneId, agent: "claude", at: 0 });
    for (let i = 0; i < 4; i++) await flush();
  };
  const deliver = async (i: number, t = 100) => {
    const [paneId, , tag] = host.enqueued[i];
    bus.emit({ kind: "tagged-prompt-delivered", paneId, tag, sent: true, at: t });
    await flush();
  };
  const to = (p: string) => host.enqueued.filter(([q]) => q === p);

  it("opens a chain, logs who sent what, and the reply comes back", async () => {
    links = withLink(links, "B", "A", "L2");
    setup(async (p) => (p === "A" ? send() : reply("done\n[ymux-reply: yes]")));
    await end("A");
    expect(to("B")[0][1]).toContain("Look at this");
    expect(to("B")[0][1]).not.toContain("[ymux-send to=\"TB\"]");
    expect(ctl.log.entries(1).map((e) => [e.kind, e.fromTitle, e.text])).toEqual([["start", "TA", "Look at this"], ["hop", "TA", "Look at this"]]);
    expect(ctl.log.conversation(1, "L1").active).toBe(true);
    await deliver(0);
    await end("B");
    expect(to("A")[0][1]).toContain("done");
  });
  it("an ordinary turn, or a habitual reply tag, touches nothing", async () => {
    for (const text of ["just done", "done\n[ymux-reply: yes]"]) {
      setup(async () => reply(text));
      await end("A");
      expect(host.enqueued).toEqual([]);
      expect(ctl.log.entries(1)).toEqual([]);
      expect(ctl.router.view("L1")).toEqual({ rounds: 0, state: "idle" });
    }
    for (const kind of ["stale", "none", "unbound"] as const) {
      setup(async () => ({ kind }));
      await end("A");
      expect(ctl.log.entries(1)).toEqual([]);
      expect(ctl.router.view("L1").state).toBe("idle");
    }
  });
  it("a double turn end sends once, also after the chain is over", async () => {
    const same = send();
    setup(async () => same);
    await end("A");
    await end("A");
    await deliver(0);
    await end("B");
    await end("A");
    expect(to("B")).toHaveLength(1);
  });
  it("the setup acknowledgement opens nothing; the next real send goes out", async () => {
    setup(async () => send());
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: "setup:A", sent: true, at: 1 });
    await end("A");
    expect(host.enqueued).toEqual([]);
    host.fetchAnswer.mockResolvedValue(send());
    await end("A");
    expect(to("B")).toHaveLength(1);
  });
  it("typing in either pane while the send is queued does not lose it", async () => {
    for (const typist of ["A", "B"]) {
      setup(async () => send());
      await end("A");
      bus.emit({ kind: "user-input", paneId: typist, at: 1 });
      await flush();
      expect(ctl.router.liveTag(to("B")[0][2])).toBe(true);
      await deliver(0);
      await end("B");
      host.fetchAnswer.mockResolvedValue(send());
      await end("A");
      expect(to("B")).toHaveLength(2);
    }
  });
  it("the peer's reply arrives after the owner typed in the sender", async () => {
    links = withLink(links, "B", "A", "L2");
    setup(async () => send());
    await end("A");
    await deliver(0);
    bus.emit({ kind: "user-input", paneId: "A", at: 1 });
    host.fetchAnswer.mockResolvedValue(reply("for the owner\n[ymux-reply: yes]"));
    await end("A");
    expect(to("B")).toHaveLength(1);
    host.fetchAnswer.mockResolvedValue(reply("answer\n[ymux-reply: yes]"));
    await end("B");
    expect(to("A")[0][1]).toContain("answer");
  });
  it("an owing pane the owner took over does not forward its reply tag", async () => {
    links = withLink(links, "B", "A", "L2");
    setup(async () => send());
    await end("A");
    await deliver(0);
    bus.emit({ kind: "user-input", paneId: "B", at: 1 });
    host.fetchAnswer.mockResolvedValue(reply("for the owner\n[ymux-reply: yes]"));
    await end("B");
    expect(to("A")).toEqual([]);
  });
  it("a send from a member that owes nothing is delivered once, after the chain ends", async () => {
    links = withLink(links, "B", "A", "L2");
    setup(async () => send());
    await end("A");
    await deliver(0);
    const also = reply('also\n[ymux-send]');
    host.fetchAnswer.mockResolvedValue(also);
    await end("A");
    await end("A");
    expect(to("B")).toHaveLength(1);
    // The reply hop lands in A, A answers it and ends the conversation.
    host.fetchAnswer.mockResolvedValue(reply("answer\n[ymux-reply: yes]"));
    await end("B");
    await deliver(1);
    host.fetchAnswer.mockResolvedValue(reply("thanks\n[ymux-reply: no]"));
    await end("A");
    expect(to("B")).toHaveLength(2);
    expect(to("B")[1][1]).toContain("also");
    expect(to("A")).toHaveLength(1);
  });
  it("stop all drops such a send", async () => {
    setup(async () => send());
    await end("A");
    host.fetchAnswer.mockResolvedValue(reply("also\n[ymux-send]"));
    await end("A");
    expect(ctl.router.hasHeld()).toBe(true);
    ctl.stopAll();
    await flush();
    expect(ctl.router.hasHeld()).toBe(false);
    expect(to("B")).toHaveLength(1);
  });
  it("waits for a transcript that still shows the previous answer", async () => {
    const old = reply("old");
    setup(async () => old);
    await end("A");
    host.fetchAnswer.mockResolvedValueOnce(old).mockResolvedValue(send());
    await end("A");
    expect(to("B")).toHaveLength(1);
  });
  it("an answer used inside a chain is not sent again", async () => {
    const same = reply('x\n[ymux-send]');
    setup(async () => same);
    startA();
    await end("A");
    await deliver(1);
    await end("B");
    await end("A");
    expect(to("B")).toHaveLength(1);
  });
  it("crossing sends both arrive", async () => {
    links = withLink(links, "B", "A", "L2");
    const a = reply('from a\n[ymux-send]');
    const b = reply('from b\n[ymux-send]');
    setup(async (p) => (p === "A" ? a : b));
    await end("A");
    await end("B");
    expect(to("A")).toEqual([]);
    await deliver(0);
    host.fetchAnswer.mockResolvedValue(reply("ok\n[ymux-reply: no]"));
    await end("B");
    expect(to("A")[0][1]).toContain("from b");
    expect(to("B")).toHaveLength(1);
  });
  it("stop all, a disabled link and a closed pane forget a held send", async () => {
    for (const forget of [
      () => ctl.stopAll(),
      () => ctl.dropLink("L1"),
      () => ctl.forgetPane("A"),
    ]) {
      links = withLink(withLink([], "A", "B", "L1"), "C", "B", "L3");
      const a = send();
      setup(async () => a);
      ctl.start("C", "hold B");
      await deliver(0);
      await end("C");
      await end("A");
      const before = to("B").length;
      expect(ctl.router.hasHeld()).toBe(true);
      forget();
      await flush();
      expect(ctl.router.hasHeld()).toBe(false);
      expect(to("B")).toHaveLength(before);
    }
  });
  it("stop all during the read opens nothing", async () => {
    let release!: (r: LastAnswerReply) => void;
    setup(() => new Promise((r) => (release = r)));
    await end("A");
    ctl.stopAll();
    release(send());
    await flush();
    expect(host.enqueued).toEqual([]);
  });
  it("a turn that was running when the user stopped all does not reopen", async () => {
    links = withLink(links, "B", "A", "L2");
    setup(async () => send());
    startA();
    ctl.stopAll();
    await end("A");
    expect(to("B")).toEqual([]);
  });
  it("an unknown name with several links is shown and logged", async () => {
    links = withLink(links, "A", "C", "L3");
    setup(async () => reply('x\n[ymux-send to="Zed"]'));
    await end("A");
    expect(host.enqueued).toEqual([]);
    expect(ctl.router.view("L1")).toMatchObject({ state: "stopped", reason: "unknown-recipient" });
    expect(ctl.log.conversation(1, "L3")).toMatchObject({ active: false, end: "unknown-recipient" });
  });

  const settle = async () => {
    for (let i = 0; i < 20; i++) await flush();
  };

  it("holds a send for a peer with no agent until one shows up", async () => {
    setup(async () => send());
    let there = false;
    host.hasAgent = (p) => p !== "B" || there;
    await end("A");
    expect(host.enqueued).toEqual([]);
    expect(ctl.busy("A")).toBe(false);
    there = true;
    ctl.agentsChanged();
    await settle();
    expect(to("B")).toHaveLength(1);
  });
  it("gives up on a peer whose answer cannot be read, after a grace", async () => {
    vi.useFakeTimers();
    links = withLink(links, "B", "A", "L2");
    for (const kind of ["none", "unbound"] as const) {
      setup(async (p) => (p === "A" ? send() : { kind }));
      await end("A");
      await deliver(0);
      await end("B");
      await settle();
      expect(ctl.busy("A")).toBe(true);
      host.working = () => true;
      await vi.advanceTimersByTimeAsync(ANSWER_GRACE_MS);
      await settle();
      expect(ctl.busy("A")).toBe(true);
      host.working = () => false;
      await vi.advanceTimersByTimeAsync(ANSWER_GRACE_MS);
      await settle();
      expect(ctl.busy("A") || ctl.busy("B")).toBe(false);
      expect(ctl.log.conversation(1, "L1")).toMatchObject({ active: false, end: kind === "none" ? "no-answer" : "unbound" });
      ctl.dispose();
    }
  });
  it("a late answer inside the grace is forwarded; Stop clears the timer", async () => {
    vi.useFakeTimers();
    links = withLink(links, "B", "A", "L2");
    setup(async (p) => (p === "A" ? send() : { kind: "none" }));
    await end("A");
    await deliver(0);
    await end("B");
    await settle();
    host.fetchAnswer.mockResolvedValue(reply("late\n[ymux-reply: yes]"));
    await vi.advanceTimersByTimeAsync(ANSWER_GRACE_MS);
    await settle();
    expect(to("A")[0][1]).toContain("late");
    host.fetchAnswer.mockResolvedValue({ kind: "none" });
    await deliver(1);
    await end("A");
    await settle();
    ctl.stopAll();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("reads nothing older than the pane's last input, ignoring typing during a turn", async () => {
    setup(async () => reply("x"));
    const since = () => host.fetchAnswer.mock.calls.at(-1)![1] as number;
    const at = Date.now() + 1000;
    bus.emit({ kind: "user-input", paneId: "A", at });
    host.working = () => true;
    bus.emit({ kind: "user-input", paneId: "A", at: at + 5000 });
    await end("A");
    expect(since()).toBe(at);
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: "setup:A", sent: true, at: at + 9000 });
    await end("A");
    expect(since()).toBe(at + 9000);
  });
  it("a peer whose agent exits after the hop landed does not keep the sender busy", async () => {
    vi.useFakeTimers();
    links = withLink(links, "B", "A", "L2");
    setup(async (p) => (p === "A" ? send() : { kind: "none" }));
    await end("A");
    await deliver(0);
    host.hasAgent = (p) => p !== "B";
    ctl.agentsChanged();
    await vi.advanceTimersByTimeAsync(ANSWER_GRACE_MS / 2);
    ctl.agentsChanged(); // a later snapshot does not restart the wait
    await vi.advanceTimersByTimeAsync(ANSWER_GRACE_MS / 2);
    await settle();
    expect(ctl.busy("A") || ctl.busy("B")).toBe(false);
  });
  it("one branch that names nobody leaves the conversation active", async () => {
    links = withLink(withLink(links, "A", "C", "L2"), "B", "A", "L3");
    setup(async (p) => (p === "A" ? reply("all\n[ymux-send]") : reply('x\n[ymux-reply: yes to="Nobody"]')));
    await end("A");
    await deliver(0);
    await end("B");
    expect(ctl.log.conversation(1, "L1")).toMatchObject({ active: true, end: "unknown-recipient" });
    await deliver(1);
    expect(ctl.log.conversation(1, "L2").active).toBe(true);
  });
  it("a delivered queued prompt is the floor too", async () => {
    setup(async () => reply("x"));
    const at = Date.now() + 1000;
    ctl.prompted("A", at);
    await end("A");
    expect(host.fetchAnswer.mock.calls.at(-1)![1]).toBe(at);
  });
  it("a hop queued to a peer that stays without an agent goes back to waiting", async () => {
    vi.useFakeTimers();
    setup(async () => send());
    await end("A");
    const gone = async (ms: number) => {
      host.hasAgent = (p) => p !== "B";
      ctl.agentsChanged();
      await vi.advanceTimersByTimeAsync(ms);
    };
    // A short gap, as /clear makes, changes nothing.
    await gone(6_000);
    host.hasAgent = () => true;
    ctl.agentsChanged();
    await vi.advanceTimersByTimeAsync(ANSWER_GRACE_MS);
    expect(ctl.busy("A")).toBe(true);
    await gone(ANSWER_GRACE_MS);
    await settle();
    expect(ctl.busy("A") || ctl.busy("B")).toBe(false);
    expect(ctl.router.view("L1").rounds).toBe(0);
    host.hasAgent = () => true;
    ctl.agentsChanged();
    await settle();
    expect(to("B")).toHaveLength(2);
    expect(ctl.router.view("L1").rounds).toBe(1);
  });
  it("a delivered message's names replace older ones when the group has grown", async () => {
    links = withLink(withLink([], "Z", "B", "L1"), "B", "Z", "L2");
    setup(async (p) => (p === "A" ? reply("hi\n[ymux-send]") : reply("ok\n[ymux-reply: no]")));
    host.titleOf = () => "claude";
    ctl.teacher.teach("Z"); // "claude" is B here
    links = withLink(withLink(links, "A", "Z", "L3"), "Z", "A", "L4");
    await end("A"); // now "claude" is A
    await deliver(host.enqueued.length - 1);
    await end("Z");
    host.fetchAnswer.mockResolvedValue(reply('more\n[ymux-send to="claude"]'));
    await end("Z");
    expect(host.enqueued.at(-1)![0]).toBe("A");
  });
  it("a key that submits nothing does not move the floor, an Enter does", async () => {
    setup(async () => reply("x"));
    const since = () => host.fetchAnswer.mock.calls.at(-1)![1] as number;
    const at = Date.now() + 1000;
    bus.emit({ kind: "user-input", paneId: "A", at, submit: true });
    await end("A");
    bus.emit({ kind: "user-input", paneId: "A", at: at + 100, submit: false });
    await end("A");
    expect(since()).toBe(at);
    // A process-led pane already counts as working when its Enter is reported.
    host.working = () => true;
    bus.emit({ kind: "user-input", paneId: "A", at: at + 200, submit: true });
    await end("A");
    expect(since()).toBe(at + 200);
  });
});

describe("a removed link and the names a start showed", () => {
  const to = (p: string) => host.enqueued.filter(([q]) => q === p);
  it("drops the hop queued along it, though the recipient's own chain goes on", async () => {
    links = withLink(links, "B", "A", "L2");
    const answers = async () => ({ ...ANSWER_YES });
    setup(answers);
    const dropped = vi.mocked(host.dropTaggedPrompts);
    startA();
    turnA();
    await flush();
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "B", tag: to("B")[0][2], sent: true, at: 210 });
    bus.emit({ kind: "agent-turn-ended", paneId: "B", agent: "claude", at: 300 });
    await flush();
    const tag = to("A")[1][2];
    // The owner types in B: B leaves, the hop to A stays queued.
    bus.emit({ kind: "user-input", paneId: "B", at: 310, submit: true });
    expect(ctl.router.liveTag(tag)).toBe(true);
    dropped.mockClear();
    ctl.dropLink("L2");
    expect(dropped.mock.calls.some(([pred]) => pred(tag))).toBe(true);
    expect(ctl.router.view("L2").rounds).toBe(0);
    expect(ctl.router.busy("A")).toBe(false);
  });
  it("teaches the names the start prompt showed", async () => {
    setup(async () => ANSWER_YES);
    startA();
    expect([...(ctl.teacher.taughtBy("A") ?? [])]).toEqual([["tb", "B"]]);
  });
});

describe("a recipe role's setup ahead of a chain start", () => {
  it("its acknowledgement is not taken as the chain's first answer", async () => {
    let answer: LastAnswerReply = { kind: "answer", text: "Understood.\n[ymux-reply: yes]", at_ms: 150, id: "ack", truncated: false };
    setup(async () => answer);
    // The queue holds: setup:role:A, then the chain's start prompt.
    expect(ctl.tryStart("A", "Do the task")).toBe("started");
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: "setup:role:A", sent: true, at: 100 });
    turnA();
    expect(ctl.isReading("A")).toBe(true); // the start is held back until the read ends
    await flush();
    expect(host.enqueued).toHaveLength(1);
    expect(ctl.busy("A")).toBe(true);
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: host.enqueued[0][2], sent: true, at: 300 });
    answer = { kind: "answer", text: "Plan.\n[ymux-reply: yes]", at_ms: 400, id: "2", truncated: false };
    turnA();
    await flush();
    expect(host.enqueued).toHaveLength(2);
    expect(host.enqueued[1][0]).toBe("B");
    expect(host.enqueued[1][1]).toContain("Plan.");
  });

  it("an acknowledgement nobody could read does not swallow the next prompt's answer", async () => {
    let answer: LastAnswerReply = { kind: "unbound" } as LastAnswerReply;
    setup(async () => answer);
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: "setup:role:A", sent: true, at: 100 });
    turnA();
    for (let i = 0; i < 20 && (i === 0 || ctl.isReading("A")); i++) await flush();
    expect(ctl.isReading("A")).toBe(false);
    ctl.prompted("A", 300);
    answer = { kind: "answer", text: 'Look.\n[ymux-send to="tb"]', at_ms: 400, id: "2", truncated: false };
    turnA();
    await flush();
    expect(host.enqueued.map((e) => e[0])).toEqual(["B"]);
  });

  it("a role setup that was not sent does not make the teacher forget the link setup", async () => {
    setup(async () => ANSWER_YES);
    const notSent = vi.spyOn(ctl.teacher, "notSent");
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: "setup:role:A", sent: false, at: 1 });
    expect(notSent).not.toHaveBeenCalled();
    bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: "setup:A", sent: false, at: 2 });
    expect(notSent).toHaveBeenCalledWith("A");
  });
});
