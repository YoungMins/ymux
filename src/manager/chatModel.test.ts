import { describe, it, expect } from "vitest";
import { appendPage, emptyChat, merge, MAX_ENTRIES, parseReply, type ChatReply } from "./chatModel";

const item = (off: number, role: "user" | "assistant" | "tool", ts: number) => ({
  id: `${off}.0`,
  role,
  text: `t${off}`,
  ts_ms: ts,
});
const act = (seq: number, at: number) => ({ seq, at_ms: at, tool: "panel_list", target: "", result: "ok" });
const reply = (
  conv: string,
  items: ReturnType<typeof item>[],
  actions: ReturnType<typeof act>[] = [],
  extra: Record<string, unknown> = {},
): ChatReply => ({
  running: true,
  pane: "p",
  chat: { conv, agent: "claude", items, start: 0, end: 100, older: false, newer: false, ...extra },
  actions,
  log_seq: 5,
});

describe("chat model", () => {
  it("merges by time, transcript first on ties", () => {
    const out = merge([item(10, "user", 1000), item(20, "assistant", 3000)], [act(1, 1000), act(2, 2000)]);
    expect(out.map((e) => (e.kind === "action" ? `a${e.seq}` : e.kind))).toEqual([
      "user",
      "a1",
      "a2",
      "assistant",
    ]);
  });

  it("resets when the conversation changes", () => {
    let s = appendPage(emptyChat(), reply("c1", [item(10, "user", 1)]));
    expect(s.entries).toHaveLength(1);
    s = appendPage(s, reply("c2", [item(5, "assistant", 2)]));
    expect(s.conv).toBe("c2");
    expect(s.entries.map((e) => e.kind)).toEqual(["assistant"]);
  });

  it("keeps the same entries when a page repeats", () => {
    let s = appendPage(emptyChat(), reply("c1", [item(10, "user", 1)], [act(1, 2)]));
    s = appendPage(s, reply("c1", [item(10, "user", 1)], [act(1, 2)]));
    expect(s.entries).toHaveLength(2);
  });

  it("a tail page at the cap still ends on the new entry and bumps rev", () => {
    const items = Array.from({ length: 400 }, (_, i) => item(i * 10, "assistant", i));
    let s = appendPage(emptyChat(), reply("c1", items, [], { end: 4000 }));
    const rev = s.rev;
    s = appendPage(s, reply("c1", [item(5000, "user", 9999)], [], { end: 5100 }));
    expect(s.entries).toHaveLength(MAX_ENTRIES);
    expect(s.entries[s.entries.length - 1]).toMatchObject({ id: "5000.0" });
    expect(s.rev).toBeGreaterThan(rev);
  });

  it("a repeated page does not bump rev", () => {
    let s = appendPage(emptyChat(), reply("c1", [item(10, "user", 1)]));
    const rev = s.rev;
    s = appendPage(s, reply("c1", [item(10, "user", 1)]));
    expect(s.rev).toBe(rev);
  });

  it("a before page loads older entries and moves start", () => {
    let s = appendPage(emptyChat(), reply("c1", [item(100, "user", 10)], [], { start: 100, older: true }));
    s = appendPage(s, reply("c1", [item(50, "assistant", 5)], [], { start: 50, end: 100, older: false }), "before");
    expect(s.entries.map((e) => (e.kind === "action" ? "a" : e.id))).toEqual(["50.0", "100.0"]);
    expect(s.start).toBe(50);
    expect(s.older).toBe(false);
    expect(s.detached).toBe(false);
  });

  it("a before page past the cap drops the newest, lowers end and detaches", () => {
    const items = Array.from({ length: 400 }, (_, i) => item(1000 + i * 10, "assistant", 1000 + i));
    let s = appendPage(emptyChat(), reply("c1", items, [], { start: 1000, end: 5000, older: true }));
    const older = Array.from({ length: 10 }, (_, i) => item(i * 10, "assistant", i));
    s = appendPage(s, reply("c1", older, [], { start: 0, older: false }), "before");
    expect(s.entries).toHaveLength(MAX_ENTRIES);
    expect(s.entries[0]).toMatchObject({ id: "0.0" });
    const last = s.entries[s.entries.length - 1];
    expect(last).toMatchObject({ id: "4890.0" });
    expect(s.end).toBe(4890);
    expect(s.detached).toBe(true);
  });

  it("carries the action cursor across a conversation reset", () => {
    let s = appendPage(emptyChat(), reply("c1", [item(10, "user", 1)], [act(7, 2)], {}));
    expect(s.logSeq).toBe(7);
    s = appendPage(s, { ...reply("c2", []), log_seq: 0 });
    expect(s.conv).toBe("c2");
    expect(s.entries).toHaveLength(0);
    expect(s.logSeq).toBe(7);
  });

  it("parseReply defaults missing arrays and drops malformed rows", () => {
    expect(parseReply(null)).toMatchObject({ running: false, chat: { conv: "" }, actions: [], log_seq: 0 });
    const r = parseReply({
      running: true,
      chat: { conv: "c", items: [{ id: "1.0", role: "user", text: "hi", ts_ms: 1 }, { id: 5 }, null] },
      actions: [{ seq: 1, at_ms: 2, tool: "x", target: "", result: "ok" }, { tool: "no seq" }],
    });
    expect(r.running).toBe(true);
    expect(r.actions).toHaveLength(1);
    expect("items" in r.chat && r.chat.items).toHaveLength(1);
    expect(() => appendPage(emptyChat(), parseReply({ chat: { conv: "c" } }))).not.toThrow();
  });

  it("keeps at most 400 entries, newest", () => {
    const items = Array.from({ length: 450 }, (_, i) => item(i * 10, "assistant", i));
    const s = appendPage(emptyChat(), reply("c1", items, [], { end: 4500 }));
    expect(s.entries).toHaveLength(MAX_ENTRIES);
    expect(MAX_ENTRIES).toBe(400);
    expect(s.entries[s.entries.length - 1]).toMatchObject({ id: "4490.0" });
    expect(s.end).toBe(4500);
    expect(s.older).toBe(true);
  });
});
