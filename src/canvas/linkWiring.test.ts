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
});
