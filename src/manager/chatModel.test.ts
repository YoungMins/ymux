import { describe, it, expect } from "vitest";
import { appendPage, emptyChat, merge, MAX_ENTRIES, type ChatReply } from "./chatModel";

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
