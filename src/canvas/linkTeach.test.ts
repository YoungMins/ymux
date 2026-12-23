import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLink, Uuid } from "../types";
import { withLink } from "./linkModel";
import { LEAD_GRACE_MS } from "../workspace/chatMode";
import { LinkTeacher, TEACH_DEBOUNCE_MS } from "./linkTeach";

let links: AgentLink[];
let sent: [Uuid, string][];
let agents: Set<Uuid>;
let teacher: LinkTeacher;
const wait = () => vi.advanceTimersByTime(TEACH_DEBOUNCE_MS);
const panes = () => sent.map(([p]) => p).sort();
const run = (p: Uuid, restored = false) => {
  agents.add(p);
  teacher.observe(p, "claude", () => restored);
};
const exit = (p: Uuid, ms = LEAD_GRACE_MS) => {
  agents.delete(p);
  teacher.observe(p, null, () => false);
  vi.advanceTimersByTime(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
  links = [];
  sent = [];
  agents = new Set();
  teacher = new LinkTeacher({
    linksOfPane: () => links,
    titleOf: (id) => `T${id}`,
    hasAgent: (id) => agents.has(id),
    busy: () => false,
    send: (id, text) => (sent.push([id, text]), true),
  });
});
afterEach(() => vi.useRealTimers());

const draw = (from: Uuid, to: Uuid) => {
  links = withLink(links, from, to, from + to);
  teacher.linked(links[links.length - 1]);
};

describe("LinkTeacher", () => {
  it("draw then two-way sends each agent one setup, never twice", () => {
    run("A");
    run("B");
    draw("A", "B");
    vi.advanceTimersByTime(TEACH_DEBOUNCE_MS - 1);
    draw("B", "A");
    wait();
    expect(panes()).toEqual(["A", "B"]);
    expect(sent[0][1]).toContain('[ymux-send to="TB"]');
    teacher.linked(links[0]);
    wait();
    expect(sent).toHaveLength(2);
    expect(teacher.taughtBy("A")?.get("tb")).toBe("B");
  });
  it("an end with no agent is taught when it appears", () => {
    run("A");
    draw("A", "B");
    wait();
    expect(panes()).toEqual(["A"]);
    run("B", true);
    wait();
    expect(panes()).toEqual(["A", "B"]);
  });
  it("teaches a new run but not a restored or resumed one, nor a flicker", () => {
    links = withLink([], "A", "B", "AB");
    run("A", true);
    run("B", true);
    wait();
    expect(sent).toEqual([]);
    exit("A", 100);
    run("A");
    wait();
    expect(sent).toEqual([]);
    exit("A");
    run("A");
    wait();
    expect(panes()).toEqual(["A"]);
  });
  it("a restarted shell makes the next agent new, however soon", () => {
    links = withLink([], "A", "B", "AB");
    run("A", true);
    teacher.restarted("A");
    exit("A", 100);
    run("A", true);
    wait();
    expect(panes()).toEqual(["A"]);
  });
  it("a manager or recipe link teaches nobody", () => {
    links = withLink([], "A", "B", "AB");
    teacher.markQuiet("AB");
    run("A");
    run("B");
    wait();
    expect(sent).toEqual([]);
  });
  it("a deleted link re-teaches the panes that knew the peer, and keeps its name", () => {
    run("A");
    run("B");
    run("C");
    draw("A", "B");
    draw("A", "C");
    wait();
    sent = [];
    const gone = links[0];
    links = links.slice(1);
    teacher.unlinked(gone);
    wait();
    // B has no peer left, C was told nothing new about B.
    expect(panes()).toEqual(["A"]);
    expect(teacher.taughtBy("A")?.get("tb")).toBe("B");
  });
  it("a setup the queue refused is retried", () => {
    let room = false;
    teacher = new LinkTeacher({
      linksOfPane: () => links,
      titleOf: (id) => `T${id}`,
      hasAgent: () => true,
      busy: () => false,
      send: (id, text) => (room ? (sent.push([id, text]), true) : false),
    });
    links = withLink([], "A", "B", "AB");
    teacher.teach("A");
    wait();
    room = true;
    wait();
    expect(panes()).toEqual(["A"]);
    wait();
    expect(panes()).toEqual(["A"]);
  });
  it("closing a peer's panel tells the others again", () => {
    run("A");
    run("B");
    run("C");
    draw("A", "B");
    draw("A", "C");
    wait();
    sent = [];
    links = links.filter((l) => l.to !== "B");
    teacher.forget("B");
    wait();
    expect(panes()).toEqual(["A"]);
  });
});
