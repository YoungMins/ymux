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
  it("start_keeps_the_rounds_of_a_link_in_another_running_chain", () => {
    const two = withLink(withLink(withLink([], "A", "B", "L1"), "B", "A", "L2"), "C", "D", "L3");
    aToB(two); // chain c1 runs A<->B, L1 has 1 round
    expect(r.view("L1").rounds).toBe(1);
    r.start("C", "Go", two);
    expect(r.view("L1").rounds).toBe(1);
    expect(r.view("L3")).toEqual({ rounds: 0, state: "idle" });
  });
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
    expect(r.view("L1")).toEqual({ rounds: 0, state: "stopped", reason: "took-over" });
    expect(r.turnEnded("B", links)).toEqual({ read: false });
  });
  it("a_takeover_shows_stopped_with_a_reason_and_later_typing_is_silent", () => {
    aToB();
    r.humanInput("B");
    expect(r.view("L1").reason).toBe("took-over");
    let k = 0;
    r.onChange(() => k++);
    r.humanInput("B");
    expect(k).toBe(0);
    expect(r.view("L1")).toEqual({ rounds: 0, state: "stopped", reason: "took-over" });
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
  it("typing_in_a_pane_outside_every_chain_is_a_silent_no_op", () => {
    let k = 0;
    r.onChange(() => k++);
    expect(r.humanInput("A")).toEqual([]);
    expect(k).toBe(0);
    r.start("A", "Go", links);
    k = 0;
    expect(r.humanInput("Z")).toEqual([]);
    expect(k).toBe(0);
    r.humanInput("A");
    expect(k).toBe(1);
  });
  it("typing_in_a_pane_two_hops_ahead_still_keeps_the_chain_out_of_it", () => {
    const l = withLink(withLink([], "A", "B", "L1"), "B", "C", "L2");
    const s = r.start("A", "Go", l);
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", l);
    const d = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), l, () => "A"))[0];
    r.delivered(d.tag, true, 200);
    r.humanInput("C"); // C is neither a member nor a target yet
    expect(r.turnEnded("B", l)).toEqual({ read: true, sinceMs: 200 });
    expect(r.answer("B", ans("y\n[ymux-reply: yes]", 250), l, () => "B")).toEqual({ kind: "stop", reason: "left" });
  });
  it("repeated_typing_is_silent_once_the_pane_is_marked_left", () => {
    const l = withLink(withLink([], "A", "B", "L1"), "B", "C", "L2");
    r.start("A", "Go", l);
    let k = 0;
    r.onChange(() => k++);
    r.humanInput("C");
    expect(k).toBe(1);
    r.humanInput("C");
    expect(k).toBe(1);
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

  describe("fix round 1", () => {
    const yes = (at: number) => ans("x\n[ymux-reply: yes]", at);
    for (const how of ["stopAll", "humanInput"] as const) {
      it(`late_answer_after_${how}_and_restart_delivers_nothing`, () => {
        const s = r.start("A", "Go", links);
        r.delivered(s.tag, true, 100);
        expect(r.turnEnded("A", links)).toEqual({ read: true, sinceMs: 100 });
        if (how === "stopAll") r.stopAll(); else r.humanInput("A");
        const s2 = r.start("A", "New", links);
        r.delivered(s2.tag, true, 120);
        expect(r.answer("A", yes(150), links, () => "A")).toEqual({ kind: "stop", reason: "left" });
        expect(r.view("L1")).toEqual({ rounds: 0, state: "idle" });
        expect(r.turnEnded("A", links)).toEqual({ read: true, sinceMs: 120 });
      });
    }
    it("fan_in_delivery_during_a_read_does_not_lose_the_next_reply", () => {
      const four = withLink(withLink(withLink(withLink([], "A", "B", "L1"), "A", "C", "L2"), "B", "A", "L3"), "C", "A", "L4");
      const s = r.start("A", "Go", four);
      r.delivered(s.tag, true, 100);
      r.turnEnded("A", four);
      const ds = deliveries(r.answer("A", yes(150), four, () => "A"));
      expect(ds.map((d) => d.to).sort()).toEqual(["B", "C"]);
      for (const d of ds) r.delivered(d.tag, true, 160);
      r.turnEnded("B", four);
      r.delivered(deliveries(r.answer("B", yes(180), four, () => "B"))[0].tag, true, 200);
      expect(r.turnEnded("A", four)).toEqual({ read: true, sinceMs: 200 }); // A's read is now in flight
      r.turnEnded("C", four);
      r.delivered(deliveries(r.answer("C", yes(240), four, () => "C"))[0].tag, true, 250); // lands during A's read
      r.answer("A", yes(260), four, () => "A");
      expect(r.turnEnded("A", four)).toEqual({ read: true, sinceMs: 250 });
    });
    it("delivery_in_flight_to_a_pane_the_human_took_over_is_refused", () => {
      const s = r.start("A", "Go", links);
      r.delivered(s.tag, true, 100);
      r.turnEnded("A", links);
      const d = deliveries(r.answer("A", yes(150), links, () => "A"))[0];
      expect(r.humanInput("B")).toEqual([d.tag]);
      expect(r.liveTag(d.tag)).toBe(false);
      r.delivered(d.tag, true, 200);
      expect(r.inChain("B")).toBe(false);
      expect(r.turnEnded("B", links)).toEqual({ read: false });
      expect(r.view("L1")).toEqual({ rounds: 0, state: "stopped", reason: "took-over" });
    });
    it("answer_is_not_delivered_to_a_pane_the_human_took_over", () => {
      aToB();
      r.turnEnded("B", links);
      r.humanInput("A");
      expect(r.answer("B", yes(250), links, () => "B")).toEqual({ kind: "stop", reason: "left" });
      expect(r.inChain("B")).toBe(false);
    });
    it("in_flight_links_stop_when_the_chain_ends_and_empty_chain_is_deleted", () => {
      const s = r.start("A", "Go", links);
      r.delivered(s.tag, true, 100);
      r.turnEnded("A", links);
      const d = deliveries(r.answer("A", yes(150), links, () => "A"))[0];
      expect(r.endChainOf("A")).toEqual([d.tag]);
      expect(r.view("L1").state).toBe("stopped");
      expect(r.liveTag(d.tag)).toBe(false);
      const s2 = r.start("A", "Go", links);
      r.humanInput("A");
      expect(r.liveTag(s2.tag)).toBe(false);
    });
    it("a_link_deleted_between_read_and_answer_reports_left_not_capped", () => {
      const s = r.start("A", "Go", links);
      r.delivered(s.tag, true, 100);
      r.turnEnded("A", links);
      expect(r.answer("A", yes(150), [], () => "A")).toEqual({ kind: "stop", reason: "left" });
      expect(r.inChain("A")).toBe(false);
    });
    it("fan_out_cap_applies_per_link", () => {
      const fan = patchLink(withLink(withLink(withLink([], "A", "B", "L1"), "A", "C", "L2"), "B", "A", "L3"), "L2", { max_rounds: 1 });
      const s = r.start("A", "Go", fan);
      r.delivered(s.tag, true, 100);
      r.turnEnded("A", fan);
      const ds = deliveries(r.answer("A", yes(150), fan, () => "A"));
      for (const d of ds) r.delivered(d.tag, true, 200);
      r.turnEnded("B", fan);
      const back = deliveries(r.answer("B", yes(250), fan, () => "B"))[0];
      r.delivered(back.tag, true, 300);
      r.turnEnded("A", fan);
      const second = deliveries(r.answer("A", yes(350), fan, () => "A"));
      expect(second.map((d) => d.linkId)).toEqual(["L1"]);
      expect(r.view("L2")).toEqual({ rounds: 1, state: "capped" });
    });
    it("endChainOf_applies_the_state_resetRounds_and_forgetPane", () => {
      const s = r.start("A", "Go", links);
      r.delivered(s.tag, true, 100);
      r.turnEnded("A", links);
      r.answer("A", yes(150), links, () => "A");
      r.endChainOf("A", "stopped");
      expect(r.inChain("A")).toBe(false);
      expect(r.view("L1")).toEqual({ rounds: 1, state: "stopped" });
      r.resetRounds("L1");
      expect(r.view("L1")).toEqual({ rounds: 0, state: "idle" });
      aToB();
      r.forgetPane("B");
      expect(r.inChain("B")).toBe(false);
      expect(r.turnEnded("B", links)).toEqual({ read: false });
    });
  });
  describe("every dropped hop is returned", () => {
    const yesA = (l: readonly AgentLink[], from: string, at: number) => {
      r.turnEnded(from, l);
      return deliveries(r.answer(from, ans("x\n[ymux-reply: yes]", at), l, () => from));
    };
    it("start_returns_the_hops_of_the_chain_it_replaces", () => {
      const s = r.start("A", "Go", links);
      r.delivered(s.tag, true, 100);
      const d = yesA(links, "A", 150)[0];
      expect(r.start("A", "Again", links).dropped).toEqual([d.tag]);
      expect(r.start("A", "Third", links).dropped).toEqual([]);
    });
    it("human_input_returns_the_hops_of_a_chain_it_empties", () => {
      const s = r.start("A", "Go", links);
      r.delivered(s.tag, true, 100);
      const d = yesA(links, "A", 150)[0];
      expect(r.humanInput("A")).toEqual([d.tag]);
    });
    it("a_delivery_that_steals_a_member_returns_the_stolen_chains_hops", () => {
      const l = withLink(withLink(withLink([], "A", "B", "L1"), "A", "C", "L3"), "D", "B", "L4");
      const s = r.start("A", "Go", l);
      r.delivered(s.tag, true, 100);
      const [tB, tC] = yesA(l, "A", 150).map((d) => d.tag);
      r.delivered(tB, true, 200);
      const s2 = r.start("D", "Go", l);
      r.delivered(s2.tag, true, 210);
      const dB = yesA(l, "D", 250)[0];
      expect(r.delivered(dB.tag, true, 300)).toEqual([tC]);
      expect(r.liveTag(tC)).toBe(false);
    });
    it("a_failed_start_paste_returns_the_chains_hops", () => {
      const s = r.start("A", "Go", links);
      expect(r.delivered(s.tag, false, 1)).toEqual([]);
    });
  });
  it("a_delivery_carries_its_own_links_instruction_only", () => {
    const two = patchLink(withLink(withLink([], "A", "B", "L1"), "A", "C", "L3"), "L1", { instruction: "Be terse" });
    const s = r.start("A", "Go", two);
    expect(s.text).not.toContain("Instruction");
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", two);
    const ds = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), two, () => "A"));
    expect(ds.find((d) => d.linkId === "L1")!.text).toContain("Instruction for this link: Be terse");
    expect(ds.find((d) => d.linkId === "L3")!.text).not.toContain("Instruction");
  });
});
