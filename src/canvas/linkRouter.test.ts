import { beforeEach, describe, expect, it } from "vitest";
import type { AgentLink, LastAnswerReply } from "../types";
import { LinkRouter, type AnswerOutcome, type ChainEndReason, type Delivery } from "./linkRouter";
import { patchLink, withLink } from "./linkModel";
import { RULES_BLOCK, peersLine } from "./linkProtocol";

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
  it("releases both panes when the one-way recipient finishes", () => {
    const graph = withLink([links[0]], "B", "C", "L3");
    const s = r.start("A", "Go", graph, (p) => p, "B");
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", graph);
    const [hop] = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), graph, (p) => p));
    r.delivered(hop.tag, true, 200);
    expect(r.turnEnded("B", graph)).toEqual({ read: false });
    expect(r.busy("A") || r.busy("B")).toBe(false);
  });
  it("a broadcast ends once every branch has finished, not before", () => {
    const graph = withLink(withLink([], "A", "B", "L1"), "A", "C", "L2");
    r.delivered(r.start("A", "Go", graph, (p) => p).tag, true, 100);
    r.turnEnded("A", graph);
    const [b, c] = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), graph, (p) => p));
    r.delivered(b.tag, true, 200);
    r.turnEnded("B", graph);
    expect(r.busy("A")).toBe(true);
    r.delivered(c.tag, true, 300);
    r.turnEnded("C", graph);
    expect(r.busy("A") || r.busy("B") || r.busy("C")).toBe(false);
  });
  it("a pair keeps its labels whichever side starts", () => {
    for (const [from, to] of [["A", "B"], ["B", "A"]]) {
      const s = r.start(from, "Go", links, () => "Same", to);
      expect(r.labelOf(s.chain, "A", () => "")).toBe("Same");
      expect(r.labelOf(s.chain, "B", () => "")).toBe("Same #2");
    }
  });
  it("a line start reaches only its pair, even after a new outgoing link appears", () => {
    const graph = withLink(withLink(links, "A", "C", "L3"), "B", "C", "L4");
    const s = r.start("A", "Go", graph, (p) => p, "B");
    expect(s.text).not.toContain('"C"');
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", graph);
    const hops = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), graph, (p) => p));
    expect(hops.map((h) => h.to)).toEqual(["B"]);
    r.delivered(hops[0].tag, true, 200);
    const changed = withLink(graph, "B", "D", "L5");
    r.turnEnded("B", changed);
    const replies = deliveries(r.answer("B", ans("y\n[ymux-reply: yes]", 250), changed, (p) => p));
    expect(replies.map((h) => h.to)).toEqual(["A"]);
  });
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
  it("max_rounds_0_is_never_capped", () => {
    links = patchLink(patchLink(links, "L1", { max_rounds: 0 }), "L2", { max_rounds: 0 });
    let t = 100;
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, t);
    for (let i = 0; i < 250; i++) {
      const pane = i % 2 === 0 ? "A" : "B";
      r.turnEnded(pane, links);
      t += 10;
      const o = r.answer(pane, ans("x\n[ymux-reply: yes]", t), links, () => pane);
      expect(o.kind).toBe("deliver");
      for (const d of deliveries(o)) { t += 10; r.delivered(d.tag, true, t); }
    }
    expect(r.view("L1").rounds).toBe(125);
    expect(r.view("L1").state).toBe("idle");
    // The other stop reasons still apply.
    r.turnEnded("A", links);
    expect(r.answer("A", ans("x\n[ymux-reply: no]", t + 10), links, () => "A")).toEqual({ kind: "stop", reason: "no" });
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
  it("has_chains_is_true_only_while_a_chain_runs", () => {
    expect(r.hasChains()).toBe(false);
    r.start("A", "Go", links);
    expect(r.hasChains()).toBe(true);
    r.stopAll();
    expect(r.hasChains()).toBe(false);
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

  describe("peer labels and to=", () => {
    // A->B (L1), A->C (L3); titles A "Lead", B "Rev", C "rev". Frozen labels: Lead, Rev, rev #2.
    const titles: Record<string, string> = { A: "Lead", B: "Rev", C: "rev", E: "Rev" };
    const titleOf = (id: string): string => titles[id] ?? id;
    const fan = (): AgentLink[] => withLink(withLink([], "A", "B", "L1"), "A", "C", "L3");
    const startA = (l: readonly AgentLink[]): void => {
      const s = r.start("A", "Go", l, titleOf);
      r.delivered(s.tag, true, 100);
      r.turnEnded("A", l);
    };
    const reply = (l: readonly AgentLink[], tag: string): AnswerOutcome => {
      startA(l);
      return r.answer("A", ans(`x\n[ymux-reply: ${tag}]`, 150), l, titleOf);
    };

    it("to_sends_only_to_named_peers_case_insensitively", () => {
      const l = fan();
      expect(deliveries(reply(l, 'yes to="REV"')).map((d) => [d.linkId, d.to])).toEqual([["L1", "B"]]);
      expect(r.view("L3").rounds).toBe(0);
      n = 0;
      r = new LinkRouter(() => `c${++n}`);
      expect(deliveries(reply(l, 'yes to="rev #2"')).map((d) => [d.linkId, d.to])).toEqual([["L3", "C"]]);
      expect(r.view("L1").rounds).toBe(0);
      expect(r.view("L3").rounds).toBe(1);
    });
    it("to_with_unknown_names_alongside_a_known_one_ignores_the_unknown", () => {
      expect(deliveries(reply(fan(), 'yes to="Rev, Ghost"')).map((d) => d.to)).toEqual(["B"]);
    });
    it("to_naming_nobody_stops_with_unknown_recipient", () => {
      expect(reply(fan(), 'yes to="Ghost"')).toEqual({ kind: "stop", reason: "unknown-recipient" });
      expect(r.inChain("A")).toBe(false);
      expect(r.view("L1")).toEqual({ rounds: 0, state: "stopped", reason: "unknown-recipient" });
      expect(r.view("L3")).toEqual({ rounds: 0, state: "stopped", reason: "unknown-recipient" });
    });
    it("empty_to_counts_as_absent", () => {
      for (const to of ['to=""', 'to="  "']) {
        n = 0;
        r = new LinkRouter(() => `c${++n}`);
        expect(deliveries(reply(fan(), `yes ${to}`)).map((d) => d.to).sort()).toEqual(["B", "C"]);
      }
    });
    it("to_naming_only_a_capped_peer_reports_capped", () => {
      const l = patchLink(withLink(fan(), "B", "A", "L2"), "L1", { max_rounds: 1 });
      startA(l);
      const d = deliveries(r.answer("A", ans('x\n[ymux-reply: yes to="Rev"]', 150), l, titleOf))[0];
      r.delivered(d.tag, true, 200);
      r.turnEnded("B", l);
      const back = deliveries(r.answer("B", ans("y\n[ymux-reply: yes]", 250), l, titleOf))[0];
      r.delivered(back.tag, true, 300);
      r.turnEnded("A", l);
      expect(r.answer("A", ans('z\n[ymux-reply: yes to="Rev"]', 350), l, titleOf)).toEqual({ kind: "stop", reason: "capped" });
      expect(r.view("L1")).toEqual({ rounds: 1, state: "capped" });
    });
    it("to_with_no_is_ignored", () => {
      expect(reply(fan(), 'no to="Rev"')).toEqual({ kind: "stop", reason: "no" });
    });
    it("deliveries_carry_frozen_labels_and_the_receivers_peers", () => {
      const l = withLink(fan(), "B", "A", "L2");
      startA(l);
      titles.A = "Renamed";
      const ds = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), l, titleOf));
      titles.A = "Lead";
      expect(ds.map((d) => d.text.split("\n")[0])).toEqual([
        '[ymux-msg from="Lead" round=1 link=L1]',
        '[ymux-msg from="Lead" round=1 link=L3]',
      ]);
      const toB = ds.find((d) => d.to === "B")!;
      expect(toB.text.endsWith(`\n${peersLine(["Lead"])}`)).toBe(true);
      expect(ds.find((d) => d.to === "C")!.text.endsWith(RULES_BLOCK)).toBe(true);
    });
    it("a_pane_joined_mid_chain_gets_a_deduped_label", () => {
      const l = fan();
      startA(l);
      const more = withLink(l, "A", "E", "L4");
      const ds = deliveries(r.answer("A", ans('x\n[ymux-reply: yes to="Rev #3"]', 150), more, titleOf));
      expect(ds.map((d) => [d.linkId, d.to])).toEqual([["L4", "E"]]);
      expect(r.labelOf("c1", "E", titleOf)).toBe("Rev #3");
    });
  });
});

describe("LinkRouter busy and stopChainsOf", () => {
  /** A's first hop to B is queued but has not landed yet. */
  const hopPending = (): Delivery => {
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", links);
    return deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), links, () => "A"))[0];
  };
  it("busy_covers_members_and_pending_targets", () => {
    hopPending();
    expect(r.inChain("B")).toBe(false);
    expect(r.busy("A")).toBe(true);
    expect(r.busy("B")).toBe(true);
    expect(r.busy("C")).toBe(false);
  });
  it("stop_chains_of_a_pending_target_ends_the_chain", () => {
    const d = hopPending();
    expect(r.stopChainsOf("B", "stopped")).toEqual([d.tag]);
    expect(r.inChain("A")).toBe(false);
    expect(r.busy("B")).toBe(false);
    expect(r.stopChainsOf("B", "stopped")).toEqual([]);
  });
});

describe("LinkRouter chain ends and delivery fields", () => {
  const ends = (): { chain: string; reason: ChainEndReason }[] => {
    const got: { chain: string; reason: ChainEndReason }[] = [];
    r.onChainEnded((e) => got.push(e));
    return got;
  };
  const startSent = (): void => {
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, true, 100);
  };
  it("chain_end_reasons_are_reported_once", () => {
    let got = ends();
    startSent();
    r.turnEnded("A", links);
    r.answer("A", ans("x\n[ymux-reply: no]", 150), links, () => "A");
    expect(got).toEqual([{ chain: "c1", reason: "no" }]);

    // the router is rebuilt per case so each chain is c1
    const fresh = (): void => {
      n = 0;
      r = new LinkRouter(() => `c${++n}`);
    };
    fresh();
    got = ends();
    const s = r.start("A", "Go", links);
    r.delivered(s.tag, false, 1);
    expect(got).toEqual([{ chain: "c1", reason: "not-sent" }]);

    fresh();
    got = ends();
    r.start("A", "Go", links);
    r.start("A", "Again", links);
    expect(got).toEqual([{ chain: "c1", reason: "replaced" }]);

    fresh();
    got = ends();
    startSent();
    r.humanInput("A");
    expect(got).toEqual([{ chain: "c1", reason: "took-over" }]);

    fresh();
    got = ends();
    startSent();
    r.forgetPane("A");
    expect(got).toEqual([{ chain: "c1", reason: "left" }]);

    fresh();
    got = ends();
    startSent();
    r.stopAll();
    r.stopAll();
    expect(got).toEqual([{ chain: "c1", reason: "stopped" }]);

    fresh();
    got = ends();
    startSent();
    r.endChainOf("A", "stopped", "queue-refused");
    r.endChainOf("A", "stopped", "queue-refused");
    expect(got).toEqual([{ chain: "c1", reason: "queue-refused" }]);
  });
  it("unknown_recipient_reports_its_reason", () => {
    const got = ends();
    startSent();
    r.turnEnded("A", links);
    const out = r.answer("A", ans('x\n[ymux-reply: yes to="Nobody"]', 150), links, (id) => `P${id}`);
    expect(out).toEqual({ kind: "stop", reason: "unknown-recipient" });
    expect(got).toEqual([{ chain: "c1", reason: "unknown-recipient" }]);
  });
  it("delivery_carries_chain_body_round_and_labels", () => {
    const s = r.start("A", "Go", links, (id) => `P${id}`);
    r.delivered(s.tag, true, 100);
    r.turnEnded("A", links);
    const d = deliveries(r.answer("A", ans("x\n[ymux-reply: yes]", 150), links, (id) => `P${id}`))[0];
    expect(d.chain).toBe("c1");
    expect(d.body).toBe("x");
    expect(d.round).toBe(1);
    expect(d.fromLabel).toBe("PA");
    expect(d.toLabel).toBe("PB");
    expect(r.chainIdOf("A")).toBe("c1");
    expect(r.chainIdOf("Z")).toBeUndefined();
  });
});
