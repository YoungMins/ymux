import { describe, expect, it } from "vitest";
import { buildRows } from "./chatModel";
import type { ChatItem } from "./host";
import { dayLabel, governing, neighbour, ownPrompts, rowItemId, stampLabel, withDays } from "./promptNav";

const item = (id: string, over: Partial<ChatItem> = {}): ChatItem => ({ id, role: "user", text: "hi", ts_ms: 0, ...over });
const at = (day: number, hour = 12): number => new Date(2027, 0, day, hour).getTime();
const keys = (items: ChatItem[]): string[] => withDays(buildRows(items, "ready")).map((r) => r.key);

describe("own prompts", () => {
  const items = [
    item("0.0", { text: "first" }),
    item("10.0", { role: "assistant" }),
    item("20.0", { text: '[ymux-msg from="a" round=1 link=l]\nbody\n[/ymux-msg]' }),
    item("30.0", { text: "  [ymux-setup] Your label is \"a\"." }),
    item("40.0", { text: "[Request interrupted by user]" }),
    item("50.0", { text: "second" }),
  ];
  const prompts = ownPrompts(items);

  it("leaves out linked messages, setup texts and interrupts", () => {
    expect(prompts.map((p) => p.id)).toEqual(["0.0", "50.0"]);
  });

  it("counts a command only when the agent worked on it", () => {
    const command = (id: string, text: string): ChatItem => item(id, { role: "command", text });
    const got = ownPrompts([
      command("0.0", "/model opus"),
      item("10.0", { role: "output" }),
      command("20.0", "/autopilot build X"),
      item("30.0", { role: "output" }),
      item("40.0", { role: "tool" }),
      item("50.0", { role: "assistant" }),
      command("60.0", "/init"),
      item("70.0", { role: "assistant" }),
      command("80.0", "/clear"),
    ]);
    expect(got.map((p) => p.id)).toEqual(["20.0", "60.0"]);
  });

  it("finds the governing prompt and its neighbours", () => {
    expect(governing(prompts, "45.1")?.id).toBe("0.0");
    expect(governing(prompts, "50.0")?.id).toBe("50.0");
    expect(governing(prompts.slice(1), "10.0")).toBeNull();
    expect(governing([], "10.0")).toBeNull();
    expect(neighbour(prompts, "50.0", -1)?.id).toBe("0.0");
    expect(neighbour(prompts, "0.0", 1)?.id).toBe("50.0");
    expect(neighbour(prompts, "0.0", -1)).toBeNull();
    expect(governing(prompts, rowItemId("f:0.0"))?.id).toBe("0.0");
    expect(governing(prompts, rowItemId("p:1"))?.id).toBe("50.0");
  });
});

describe("day separators", () => {
  const older = [item("0.0", { ts_ms: at(1, 23) })];
  const newer = [item("10.0", { ts_ms: at(2, 1) }), item("20.0", { role: "assistant", ts_ms: at(2, 2) })];

  it("stand before the first row of each day, also across a prepend", () => {
    expect(keys(newer)).toEqual(["d:10.0", "10.0", "20.0", "f:10.0"]);
    expect(keys([...older, ...newer])).toEqual(["d:0.0", "0.0", "d:10.0", "10.0", "20.0", "f:10.0"]);
    // The same day before it moves the separator up.
    expect(keys([item("5.0", { ts_ms: at(2, 0) }), ...newer]).slice(0, 3)).toEqual(["d:5.0", "5.0", "10.0"]);
  });

  it("ignores an unknown time", () => {
    expect(keys([item("0.0"), item("10.0")])).toEqual(["0.0", "10.0"]);
    expect(keys([item("0.0"), ...newer]).slice(0, 2)).toEqual(["0.0", "d:10.0"]);
  });

  it("gives no duplicate keys or days when times go back", () => {
    const got = keys([
      item("0.0", { ts_ms: at(2) }),
      item("10.0", { ts_ms: at(1) }),
      item("20.0", { ts_ms: at(2) }),
    ]);
    expect(got).toEqual(["d:0.0", "0.0", "10.0", "20.0"]);
  });

  it("names today and yesterday, and the year only when it differs", () => {
    const now = at(2);
    expect(dayLabel(at(2, 1), "en", now)).toBe("Today");
    expect(stampLabel(new Date(2027, 0, 1, 14, 3).getTime(), "en", at(9))).toMatch(/^Jan 1, 2:03\sPM$/);
    expect(dayLabel(at(1, 23), "en", now)).toBe("Yesterday");
    expect(dayLabel(new Date(2027, 0, 1).getTime(), "en", at(9))).toBe("Jan 1");
    expect(dayLabel(new Date(2026, 11, 30).getTime(), "en", at(9))).toBe("Dec 30, 2026");
  });
});
