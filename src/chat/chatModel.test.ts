import { describe, expect, it } from "vitest";
import type { ChatItem } from "./host";
import {
  applyPage,
  buildRows, lastAnswer,
  compareIds,
  duration,
  emptyConversation,
  latestTodos,
  reconcile,
  trimOldest,
  type Conversation,
  type Pending,
  type Row,
  type ToolRow,
} from "./chatModel";
import { page } from "./fakeHost";

const user = (id: string, text = "hi", ts = 1000): ChatItem => ({ id, role: "user", text, ts_ms: ts });
const say = (id: string, text = "ok", ts = 2000): ChatItem => ({ id, role: "assistant", text, ts_ms: ts });
const call = (id: string, c: string, path?: string): ChatItem => ({
  id,
  role: "tool",
  text: "edit",
  ts_ms: 1500,
  tool: { call: c, name: "Edit", kind: "edit", path, more: false },
});
const result = (id: string, c: string, ok = true, added = 2): ChatItem => ({
  id,
  role: "result",
  text: "",
  ts_ms: 4000,
  result: { call: c, ok, preview: "done", lines: 1, more: false, diff: { hunks: [], added, removed: 1, truncated: false } },
});

const tools = (rows: Row[]): ToolRow[] => rows.flatMap((r) => (r.type === "tools" ? r.tools : []));

function loaded(items: ChatItem[], over = {}): Conversation {
  return applyPage(emptyConversation(), page(items, over), {}).next;
}

describe("chat model", () => {
  it("orders ids by both numbers", () => {
    expect(compareIds("5.10", "5.9")).toBeGreaterThan(0);
    expect(compareIds("10.0", "9.5")).toBeGreaterThan(0);
  });

  it("appends and prepends only when the cursor was honoured", () => {
    const c = loaded([user("100.0")], { start: 100, end: 200, older: true });
    const after = applyPage(c, page([say("200.0")], { start: 200, end: 300 }), { after: 200 });
    expect(after.effect).toBe("append");
    expect(after.next.items.map((i) => i.id)).toEqual(["100.0", "200.0"]);
    expect([after.next.start, after.next.end, after.next.older]).toEqual([100, 300, true]);
    const before = applyPage(c, page([user("0.0")], { start: 0, end: 100, older: false }), { before: 100 });
    expect(before.effect).toBe("prepend");
    expect([before.next.start, before.next.end, before.next.older]).toEqual([0, 200, false]);
    const newest = applyPage(c, page([say("900.0")], { start: 900, end: 950 }), { after: 200 });
    expect(newest.effect).toBe("replace");
    expect(newest.next.items.map((i) => i.id)).toEqual(["900.0"]);
  });

  it("takes the cursor of an empty page and starts over for another conversation", () => {
    const c = loaded([user("0.0")]);
    expect(applyPage(c, page([], { start: 100, end: 5000 }), { after: 100 }).next.end).toBe(5000);
    const other = applyPage(c, page([say("0.0")], { conv: "c2" }), { after: 100 });
    expect(other.effect).toBe("reset");
    expect(other.next.items).toHaveLength(1);
    expect(other.next.items[0].role).toBe("assistant");
  });

  it("trims whole lines and says there is older", () => {
    const c = loaded([user("0.0"), call("10.0", "a"), call("10.1", "b"), say("20.0")]);
    const cut = trimOldest(c, 3, 2);
    expect(cut.items.map((i) => i.id)).toEqual(["10.0", "10.1", "20.0"]);
    expect([cut.start, cut.older]).toEqual([10, true]);
    expect(trimOldest(c)).toBe(c);
  });

  it("pairs a result that came before its call, and marks states", () => {
    const early = tools(buildRows([result("1.40", "a"), call("2.0", "a")], "ready"));
    expect(early[0].state).toBe("ok");
    expect(early[0].diff?.added).toBe(2);
    const items = [call("1.0", "old"), user("2.0"), call("3.0", "now"), call("4.0", "")];
    expect(tools(buildRows(items, "working")).map((t) => t.state)).toEqual(["done", "running", "done"]);
    expect(tools(buildRows(items, "ready")).map((t) => t.state)).toEqual(["done", "done", "done"]);
    expect(tools(buildRows([call("1.0", "a"), result("2.40", "a", false)], "working"))[0].state).toBe("failed");
  });

  it("groups consecutive calls and sums a finished turn", () => {
    const items = [
      user("1.0", "go", 1000),
      call("2.0", "a", "/x/a.ts"),
      call("3.0", "b", "/x/a.ts"),
      result("3.40", "a"),
      result("3.41", "b"),
      say("4.0", "done", 5000),
    ];
    const rows = buildRows(items, "ready");
    expect(rows.map((r) => r.type)).toEqual(["user", "tools", "assistant", "footer"]);
    const footer = rows[3] as Extract<Row, { type: "footer" }>;
    expect(footer.ms).toBe(4000);
    expect(footer.files).toEqual([{ path: "/x/a.ts", added: 4, removed: 2 }]);
    expect(buildRows(items, "working").some((r) => r.type === "footer")).toBe(false);
  });

  it("counts a change of several files per file", () => {
    const c = call("2.0", "", "/x/a.ts");
    const files = [{ path: "/x/a.ts", added: 1, removed: 0 }, { path: "/x/b.ts", added: 3, removed: 2 }];
    c.tool!.diff = { hunks: [], added: 4, removed: 2, truncated: false, files };
    const footer = buildRows([user("1.0", "go", 1000), c], "ready").at(-1) as Extract<Row, { type: "footer" }>;
    expect(footer.files).toEqual(files);
  });

  it("keeps a finished turn finished while a message to a resting agent is on its way", () => {
    const items = [user("1.0", "go", 1000), call("2.0", "a", "/x/a.ts"), say("3.0", "done", 5000)];
    const bubble = (idle: boolean): Pending => ({ id: 1, text: "next", attachments: 0, at: 0, after: "3.0", idle });
    for (const phase of ["ready", "working"] as const) {
      const rows = buildRows(items, phase, [bubble(true)]);
      expect(rows.some((r) => r.type === "footer")).toBe(true);
      expect(tools(rows)[0].state).toBe("done");
    }
    // Queued behind a working agent: the turn still runs.
    const queued = buildRows(items, "working", [bubble(false)]);
    expect(queued.some((r) => r.type === "footer")).toBe(false);
    expect(tools(queued)[0].state).toBe("running");
  });

  it("matches optimistic bubbles first come first served, only against newer items", () => {
    const p = (id: number, text: string): Pending => ({ id, text, attachments: 0, at: 1000, after: "5.0", idle: true });
    const pending = [p(1, "again"), p(2, "again")];
    expect(reconcile(pending, [user("5.0", "again")], 2000)).toHaveLength(2);
    expect(reconcile(pending, [user("6.0", "/a.png  again")], 2000).map((x) => x.id)).toEqual([2]);
    expect(reconcile([p(3, "a long message")], [{ ...user("6.0", "a long"), more: true }], 2000)).toEqual([]);
    expect(reconcile(pending, [], 100_000)).toEqual([]);
  });

  it("keeps a bubble while the agent is busy, and counts from when it last was", () => {
    const p: Pending = { id: 1, text: "later", attachments: 0, at: 0, after: "", idle: false };
    expect(reconcile([p], [], 600_000, 600_000)).toHaveLength(1);
    expect(reconcile([p], [], 659_000, 600_000)).toHaveLength(1);
    expect(reconcile([p], [], 660_000, 600_000)).toEqual([]);
  });

  it("clears the bubbles a joined item holds, one occurrence each, also on later looks", () => {
    const p = (id: number, text: string): Pending => ({ id, text, attachments: 0, at: 0, after: "", idle: false });
    const left = (pending: Pending[], ...items: ChatItem[]) => reconcile(pending, items, 1).map((x) => x.id);
    expect(left([p(1, "fix it"), p(2, "then test")], user("1.0", "fix it\nthen test"))).toEqual([]);
    expect(left([p(1, "go"), p(2, "go")], user("1.0", "go\ngo"))).toEqual([]);
    const withPicture = { ...p(2, "second"), attachments: 1 };
    expect(left([p(1, "first"), withPicture], user("1.0", 'first\n"/a.png" second'))).toEqual([]);
    // Only part of a line is not another message.
    expect(left([p(1, "run"), p(2, "it")], user("1.0", "run it"))).toEqual([2]);
    const items = [user("1.0", "again")];
    const once = reconcile([p(1, "again"), p(2, "again")], items, 1);
    expect(reconcile(once, items, 2).map((x) => x.id)).toEqual([2]);
    expect(reconcile(once, [...items, user("2.0", "again")], 2)).toEqual([]);
  });

  it("finds the newest plan and formats durations", () => {
    const todo = (id: string, text: string): ChatItem => ({
      ...call(id, ""),
      tool: { call: "", name: "TodoWrite", kind: "todo", more: false, todos: [{ text, status: "pending" }] },
    });
    expect(latestTodos([todo("1.0", "a"), todo("2.0", "b")])?.[0].text).toBe("b");
    expect([duration(42_000), duration(65_000), duration(7_380_000)]).toEqual(["42s", "1m 05s", "2h 03m"]);
  });
});

describe("a stopped turn", () => {
  it("is a note of its own, not a message of the user's", () => {
    const items = [user("0.0"), say("1.0"), user("2.0", "[Request interrupted by user for tool use]"), user("3.0", "[Request interrupted by user] why?")];
    const rows = buildRows(items, "ready");
    expect(rows.filter((r) => r.type !== "footer").map((r) => r.type)).toEqual(["user", "assistant", "stopped", "user"]);
    expect(lastAnswer(items.slice(0, 3))!.id).toBe("1.0");
    expect(buildRows([user("0.0", "[Request interrupted by user]")], "ready").map((r) => r.type)).toEqual(["stopped"]);
  });
});
