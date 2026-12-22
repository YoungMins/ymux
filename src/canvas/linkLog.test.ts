import { describe, expect, it, vi } from "vitest";
import { LinkLog, entryHead } from "./linkLog";

describe("LinkLog", () => {
  it("ring_buffer_keeps_300_per_workspace_and_clips_text", () => {
    const log = new LinkLog(() => 5);
    for (let i = 0; i < 305; i++) log.add(1, { chain: "c", kind: "hop", fromTitle: "A", text: String(i), status: "queued" });
    log.add(2, { chain: "d", kind: "start", fromTitle: "B", text: "x".repeat(5000), status: "queued" });
    expect(log.entries(1).length).toBe(300);
    expect(log.entries(1)[0].text).toBe("5");
    expect(log.entries(2)[0].text.length).toBe(4000);
    expect(log.entries(2)[0].at).toBe(5);
  });
  it("clips_by_code_point_not_utf16_unit", () => {
    const log = new LinkLog();
    log.add(1, { chain: "c", kind: "start", fromTitle: "A", text: "😀".repeat(4001), status: "queued" });
    expect(Array.from(log.entries(1)[0].text).length).toBe(4000);
  });
  it("delivery_flips_by_tag_and_settle_ends_queued", () => {
    const log = new LinkLog();
    log.add(1, { chain: "c", kind: "hop", fromTitle: "A", toTitle: "B", text: "t", status: "queued", tag: "T1" });
    log.add(1, { chain: "c", kind: "hop", fromTitle: "A", toTitle: "C", text: "t", status: "queued", tag: "T2" });
    log.add(1, { chain: "c", kind: "hop", fromTitle: "A", toTitle: "D", text: "t", status: "refused", tag: "T3" });
    log.markDelivered("T1", true);
    log.settleChain("c");
    expect(log.entries(1).map((e) => e.status)).toEqual(["sent", "not-sent", "refused"]);
    log.markDelivered("T2", true); // a delivery that was mid-paste still wins
    log.markDelivered("T3", true);
    expect(log.entries(1).map((e) => e.status)).toEqual(["sent", "sent", "refused"]);
  });
  it("set_status_targets_the_newest_entry_with_the_tag", () => {
    const log = new LinkLog();
    log.add(1, { chain: "c", kind: "hop", fromTitle: "A", text: "1", status: "queued", tag: "T" });
    log.add(2, { chain: "c", kind: "hop", fromTitle: "A", text: "2", status: "queued", tag: "T" });
    log.setStatus("T", "refused");
    expect(log.entries(1)[0].status).toBe("queued");
    expect(log.entries(2)[0].status).toBe("refused");
  });
  it("filter_by_chain_and_last_chain_of_link", () => {
    const log = new LinkLog();
    log.add(1, { chain: "c1", kind: "hop", linkId: "L1", fromTitle: "A", text: "a", status: "sent" });
    log.add(1, { chain: "c2", kind: "hop", linkId: "L2", fromTitle: "A", text: "b", status: "sent" });
    log.add(1, { chain: "c2", kind: "hop", linkId: "L1", fromTitle: "A", text: "c", status: "sent" });
    log.add(1, { chain: "c1", kind: "stop", fromTitle: "A", text: "", reason: "no" });
    expect(log.lastChainOfLink(1, "L1")).toBe("c2");
    expect(log.lastChainOfLink(1, "L2")).toBe("c2");
    expect(log.lastChainOfLink(1, "nope")).toBeNull();
    expect(log.lastChainOfLink(2, "L1")).toBeNull();
    expect(log.entries(1, "c1").map((e) => e.text)).toEqual(["a", ""]);
    expect(log.entries(1, "c2").map((e) => e.text)).toEqual(["b", "c"]);
    expect(log.entries(1, "zzz")).toEqual([]);
    expect(log.entries(1).length).toBe(4);
  });
  it("onChange_fires_after_each_mutation_and_unsubscribes", () => {
    const log = new LinkLog();
    const cb = vi.fn();
    const off = log.onChange(cb);
    log.add(1, { chain: "c", kind: "hop", fromTitle: "A", text: "t", status: "queued", tag: "T" });
    log.markDelivered("T", true);
    log.setStatus("T", "refused");
    expect(cb).toHaveBeenCalledTimes(3);
    off();
    log.settleChain("c");
    log.add(1, { chain: "c", kind: "stop", fromTitle: "A", text: "", reason: "no" });
    expect(cb).toHaveBeenCalledTimes(3);
  });
  it("entry_head", () => {
    const tr = (k: string) => (k === "links.log.round" ? "round {n}" : k);
    expect(entryHead({ at: 0, chain: "c", kind: "hop", fromTitle: "A", toTitle: "B", round: 2, text: "", status: "not-sent" }, tr)).toBe("A → B · round 2 · links.log.notSent");
    expect(entryHead({ at: 0, chain: "c", kind: "stop", fromTitle: "A", text: "", reason: "unknown-recipient" }, tr)).toBe("links.log.stop · links.reason.unknownRecipient");
    expect(entryHead({ at: 0, chain: "c", kind: "start", fromTitle: "A", text: "", status: "sent" }, tr)).toBe("A · links.log.start · links.log.sent");
    expect(entryHead({ at: 0, chain: "c", kind: "stop", fromTitle: "A", text: "", reason: "took-over" }, tr)).toBe("links.log.stop · links.reason.tookOver");
  });
  it("conversation_of_a_link_lists_the_newest_chain_and_why_it_ended", () => {
    const log = new LinkLog();
    expect(log.conversation(1, "L1")).toEqual({ active: false, end: null, entries: [] });
    log.add(1, { chain: "c", kind: "start", linkId: "L1", fromTitle: "A", text: "go", status: "sent" });
    log.add(1, { chain: "c", kind: "stop", fromTitle: "A", text: "", reason: "no-answer" });
    expect(log.conversation(1, "L1")).toMatchObject({ active: true, end: "no-answer" });
    for (let i = 1; i <= 21; i++) {
      log.add(1, { chain: "c", kind: "hop", linkId: "L1", fromTitle: "A", toTitle: "B", round: i, text: `t${i}`, status: "sent" });
    }
    const live = log.conversation(1, "L1");
    expect(live).toMatchObject({ active: true, end: null });
    expect(live.entries).toHaveLength(20);
    expect(live.entries[0]).toEqual({ kind: "hop", from: "A", to: "B", round: 2, status: "sent", text: "t2" });
    log.add(1, { chain: "c", kind: "stop", fromTitle: "A", text: "", reason: "no" });
    expect(log.conversation(1, "L1")).toMatchObject({ active: false, end: "no" });
    expect(log.conversation(1, "L1").entries.map((e) => e.kind)).not.toContain("stop");
    log.add(1, { chain: "d", kind: "start", linkId: "L1", fromTitle: "A", text: "again", status: "queued" });
    expect(log.conversation(1, "L1")).toEqual({
      active: true,
      end: null,
      entries: [{ kind: "start", from: "A", to: null, round: null, status: "queued", text: "again" }],
    });
  });
});
