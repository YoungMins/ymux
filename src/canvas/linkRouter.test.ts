import { beforeEach, describe, expect, it } from "vitest";
import type { AgentLink, LastAnswerReply } from "../types";
import { LinkRouter, type AnswerOutcome, type Delivery } from "./linkRouter";
import { patchLink, withLink } from "./linkModel";

const ans = (text: string, at: number): LastAnswerReply => ({ kind: "answer", text, at_ms: at, id: `${at}.0`, truncated: false });
const mk = (): AgentLink[] => withLink(withLink([], "A", "B", "L1"), "B", "A", "L2");
const deliveries = (o: AnswerOutcome): Delivery[] => {
  if (o.kind !== "deliver") throw new Error("expected deliver, got " + JSON.stringify(o));
  return o.deliveries;
};

let r: LinkRouter;
let links: AgentLink[];
let n: number;
beforeEach(() => {
  n = 0;
  r = new LinkRouter(() => `c${++n}`);
  links = mk();
});

/** Start on A, A's prompt goes in at 100, A answers yes at 150; the delivery to B lands at 200. */
function aToB(l: readonly AgentLink[] = links): Delivery {
  const s = r.start("A", "Go", l);
  r.delivered(s.tag, true, 100);
  r.turnEnded("A", l);
  const d = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), l, () => "A"))[0];
  r.delivered(d.tag, true, 200);
  return d;
}

describe("LinkRouter", () => {
  it("ordinary_turn_forwards_nothing", () => {
    expect(r.turnEnded("A", links)).toEqual({ read: false });
  });
  it("turn_end_before_the_start_prompt_went_in_is_ignored", () => {
    r.start("A", "Discuss", links);
    expect(r.turnEnded("A", links)).toEqual({ read: false });
  });
  it("start_adds_rules_and_a_tag", () => {
    const s = r.start("A", "Discuss", links);
    expect(s.text.startsWith("Discuss\n\n(ymux protocol)")).toBe(true);
    expect(s.tag).toBe("link:c1:start:A");
    expect(LinkRouter.isLinkTag(s.tag)).toBe(true);
    expect(LinkRouter.isLinkTag("other")).toBe(false);
  });
  it("first_hop_needs_yes_and_wraps", () => {
    const s = r.start("A", "Discuss", links);
    r.delivered(s.tag, true, 100);
    expect(r.turnEnded("A", links)).toEqual({ read: true, sinceMs: 100 });
    const out = r.answer("A", ans("Idea\n[ymux-reply: yes]", 150), links, () => "Impl");
    expect(out).toEqual({ kind: "deliver", deliveries: [expect.objectContaining({ linkId: "L1", to: "B" })] });
    const d = deliveries(out)[0];
    expect(d.text.startsWith('[ymux-msg from="Impl" round=1 link=L1]\nIdea\n[/ymux-msg]\n')).toBe(true);
    expect(r.view("L1")).toEqual({ rounds: 1, state: "in-flight" });
  });
  it("delivery_joins_the_target_and_settles_the_link", () => {
    aToB();
    expect(r.inChain("B")).toBe(true);
    expect(r.view("L1")).toEqual({ rounds: 1, state: "idle" });
    expect(r.turnEnded("B", links)).toEqual({ read: true, sinceMs: 200 });
  });

  describe("no_missing_malformed_end_the_whole_chain", () => {
    const cases = [
      ["x\n[ymux-reply: no]", "no"],
      ["x", "missing"],
      ["x\n[ymux-reply: ok]", "malformed"],
    ] as const;
    for (const [text, reason] of cases) {
      it(reason, () => {
        aToB();
        expect(r.turnEnded("B", links)).toEqual({ read: true, sinceMs: 200 });
        expect(r.answer("B", ans(text, 250), links, () => "B")).toEqual({ kind: "stop", reason });
        expect(r.inChain("A")).toBe(false);
        expect(r.inChain("B")).toBe(false);
        expect(r.turnEnded("A", links)).toEqual({ read: false });
        expect(r.turnEnded("B", links)).toEqual({ read: false });
        expect(r.view("L2").rounds).toBe(0);
      });
    }
  });

  it("same_answer_is_forwarded_once", () => {
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", links);
    r.answer("A", ans("x\n[ymux-reply: yes]", 150), links, () => "A");
    expect(r.turnEnded("A", links)).toEqual({ read: false });
  });
  it("a_second_turn_end_while_reading_reads_nothing", () => {
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, 100);
    expect(r.turnEnded("A", links)).toEqual({ read: true, sinceMs: 100 });
    expect(r.turnEnded("A", links)).toEqual({ read: false });
  });
  it("cap_is_per_link_per_chain", () => {
    links = patchLink(links, "L1", { max_rounds: 2 });
    let t = 100;
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, t);
    const hop = (pane: string): AnswerOutcome => {
      r.turnEnded(pane, links);
      t += 10;
      const o = r.answer(pane, ans("x\n[ymux-reply: yes]", t), links, () => pane);
      if (o.kind === "deliver") for (const d of o.deliveries) { t += 10; r.delivered(d.tag, true, t); }
      return o;
    };
    expect(hop("A").kind).toBe("deliver");
    expect(hop("B").kind).toBe("deliver");
    expect(hop("A").kind).toBe("deliver");
    expect(hop("B").kind).toBe("deliver");
    expect(hop("A")).toEqual({ kind: "stop", reason: "capped" });
    expect(r.view("L1")).toEqual({ rounds: 2, state: "capped" });
    expect(r.view("L2").rounds).toBe(2);
    expect(r.inChain("A") || r.inChain("B")).toBe(false);
  });
  it("disabled_link_does_not_forward", () => {
    const off = patchLink(links, "L1", { enabled: false });
    const s = r.start("A", "Go", off);
    r.delivered(s.tag, true, 1);
    expect(r.turnEnded("A", off)).toEqual({ read: false });
  });
  it("human_input_leaves_the_chain_and_resets_rounds", () => {
    aToB();
    r.humanInput("B");
    expect(r.inChain("B")).toBe(false);
    expect(r.view("L1")).toEqual({ rounds: 0, state: "idle" });
    expect(r.turnEnded("B", links)).toEqual({ read: false });
  });
  it("stale_and_unbound_set_a_badge_and_keep_the_chain", () => {
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", links);
    expect(r.answer("A", { kind: "stale" }, links, () => "A")).toEqual({ kind: "stop", reason: "no-answer" });
    expect(r.view("L1").state).toBe("no-answer");
    expect(r.inChain("A")).toBe(true);
    expect(r.turnEnded("A", links)).toEqual({ read: true, sinceMs: 100 });
    expect(r.answer("A", { kind: "unbound" }, links, () => "A")).toEqual({ kind: "stop", reason: "unbound" });
    expect(r.view("L1").state).toBe("waiting-session");
    expect(r.inChain("A")).toBe(true);
  });
  it("stop_all_ends_every_chain_and_ignores_late_deliveries", () => {
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", links);
    const T = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), links, () => "A"))[0].tag;
    r.stopAll();
    expect(r.view("L1").state).toBe("stopped");
    expect(r.liveTag(T)).toBe(false);
    r.delivered(T, true, 500);
    expect(r.inChain("B")).toBe(false);
    expect(r.inChain("A")).toBe(false);
  });
  it("pasted_but_not_sent_ends_the_chain", () => {
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, false, 1);
    expect(r.inChain("A")).toBe(false);
  });
  it("answer_for_a_pane_that_left_is_dropped", () => {
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", links);
    r.humanInput("A");
    expect(r.answer("A", ans("x\n[ymux-reply: yes]", 150), links, () => "A")).toEqual({ kind: "stop", reason: "left" });
  });
  it("view_is_idle_for_unknown_and_onChange_fires", () => {
    expect(r.view("zz")).toEqual({ rounds: 0, state: "idle" });
    let k = 0;
    const off = r.onChange(() => k++);
    r.start("A", "Go", links);
    expect(k).toBeGreaterThan(0);
    off();
    const before = k;
    r.stopAll();
    expect(k).toBe(before);
  });
});
