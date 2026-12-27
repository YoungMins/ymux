import { beforeEach, describe, it, expect, vi } from "vitest";
import { newPane } from "../layout/LayoutTree";
import type { AgentSnapshot, PaneSpec, RemotePane } from "../types";
import type { PaneStatus } from "../terminal/paneStatus";
import type { AgentPhase } from "../workspace/promptQueue";
import {
  buildPaneList, buildTerminalList,
  countdown,
  errorKey,
  labelMatches,
  isVersion,
  mapSendResult,
  answerNotesSubmit,
  queuePhase,
  remotePhase,
  reportedStatus,
  serverVersionToShow,
  shouldPublish,
  statusLine,
  type RemoteListInput,
} from "./remoteModel";
import { bumpInput, inputGeneration } from "./inputGen";
import { MenuIds, agentKey } from "./menuId";
import { fill, handleRequest, type RemoteHost, type RemoteTerminal } from "./remoteOps";
import type { ModelState } from "../chat/host";
import { commandString } from "../i18n/chatCommandStrings";
import { arrowKeyBytes } from "../terminal/arrowKey";
import { createPublisher } from "./remotePublisher";
import { DialogDebounce, screenShowsDialog } from "./dialogState";
import { StatusClock } from "./statusClock";
import { phaseOf } from "../workspace/promptQueue";

function term(id: string): PaneSpec {
  return { ...newPane("bash"), id };
}

function input(over: Partial<RemoteListInput> & { specs: PaneSpec[]; agents?: AgentSnapshot }): RemoteListInput {
  return {
    workspaces: [{ label: "1: build", panes: over.specs }],
    agents: over.agents ?? {},
    paneStatus: over.paneStatus ?? (() => undefined),
    title: over.title ?? ((id) => `t-${id}`),
    since: over.since ?? (() => null),
    dialog: over.dialog ?? (() => false),
    queued: over.queued ?? (() => 0),
    account: over.account,
    live: over.live ?? (() => true),
  };
}

const claude = (status: "working" | "waiting" | "done" | "idle", source: "hook" | "process" = "hook") => ({
  lead: { kind: "claude", status, source, tool: null },
  subagents: [],
});

describe("buildPaneList", () => {
  it("adds links only when the input supplies them", () => {
    const plain = buildPaneList(input({ specs: [term("a")], agents: { a: claude("idle") } }));
    expect("links" in plain[0]).toBe(false);
    const withLinks = buildPaneList({
      ...input({ specs: [term("a"), term("b")], agents: { a: claude("idle"), b: claude("idle") } }),
      links: (id) => (id === "a" ? { out: 2, active: true } : null),
    });
    expect(withLinks[0].links).toEqual({ out: 2, active: true });
    expect("links" in withLinks[1]).toBe(false);
  });

  it("reports the account badge only for a Claude/Codex agent pane", () => {
    const other = (kind: string) => ({
      lead: { kind, status: "idle" as const, source: "process" as const, tool: null },
      subagents: [],
    });
    const codex = other("codex");
    const gemini = other("gemini");
    const list = buildPaneList(
      input({
        specs: [term("a"), term("b"), term("c"), term("d"), term("e")],
        agents: { a: claude("idle"), b: codex, c: gemini, d: claude("idle") },
        account: (id) =>
          id === "d" ? { id: "x", name: "Plain", color: "" } : { id: "w", name: "Work", color: "#e5873b" },
      }) as RemoteListInput,
    );
    expect(list.map((p) => [p.account, p.account_color])).toEqual([
      ["Work", "#e5873b"],
      ["Work", "#e5873b"],
      [undefined, undefined],
      ["Plain", undefined],
      [undefined, undefined],
    ]);
    const none = buildPaneList(input({ specs: [term("a")], agents: { a: claude("idle") }, account: () => null }));
    expect("account" in none[0]).toBe(false);
  });

  it("reports each lead's status, kind, since and queue length", () => {
    const list = buildPaneList(
      input({
        specs: [term("a"), term("b"), term("c")],
        agents: { a: claude("working"), b: claude("done") },
        since: (id) => (id === "a" ? 1234 : null),
        queued: (id) => (id === "b" ? 2 : 0),
      }),
    );
    expect(list).toEqual<RemotePane[]>([
      { pane: "a", ws: "1: build", title: "t-a", kind: "claude", status: "working", since_ms: 1234, queued: 0 },
      { pane: "b", ws: "1: build", title: "t-b", kind: "claude", status: "done", since_ms: 0, queued: 2 },
      { pane: "c", ws: "1: build", title: "t-c", kind: "", status: "none", since_ms: 0, queued: 0 },
    ]);
  });

  it("reports the agent's real status: a pane flagged attention is not waiting, a process lead follows the pane", () => {
    const ps: Record<string, PaneStatus> = { a: "attention", b: "running", c: "done" };
    const list = buildPaneList(
      input({
        specs: [term("a"), term("b"), term("c")],
        agents: { a: claude("working"), b: claude("idle", "process"), c: claude("idle", "process") },
        paneStatus: (id) => ps[id],
      }),
    );
    expect(list.map((p) => p.status)).toEqual(["working", "working", "done"]);
  });

  it("reports waiting when the agent is waiting, whatever the pane's flag", () => {
    const list = buildPaneList(
      input({
        specs: [term("a"), term("b")],
        agents: { a: claude("waiting"), b: claude("done") },
        paneStatus: (id) => (id === "a" ? "idle" : "attention"),
      }),
    );
    expect(list.map((p) => p.status)).toEqual(["waiting", "done"]);
  });

  it("reports waiting for a working agent with a dialog on screen, and reads the screen only for working", () => {
    const asked: string[] = [];
    const list = buildPaneList(
      input({
        specs: [term("a"), term("b"), term("c"), term("d")],
        agents: { a: claude("working"), b: claude("working"), c: claude("done"), d: claude("waiting") },
        dialog: (id) => {
          asked.push(id);
          return id !== "b";
        },
      }),
    );
    expect(list.map((p) => p.status)).toEqual(["waiting", "working", "done", "waiting"]);
    expect(asked).toEqual(["a", "b"]);
  });

  it("is none for a pane with no agent, dialog or not", () => {
    const list = buildPaneList(input({ specs: [term("a")], dialog: () => true }));
    expect(list[0].status).toBe("none");
  });

  it("asks for the since of the reported status", () => {
    const list = buildPaneList(
      input({
        specs: [term("a")],
        agents: { a: claude("working") },
        dialog: () => true,
        since: (_id, status) => (status === "waiting" ? 77 : 1),
      }),
    );
    expect(list[0]).toMatchObject({ status: "waiting", since_ms: 77 });
  });

  it("leaves out non-terminal panes and unhydrated terminals without an agent", () => {
    const browser: PaneSpec = { ...term("br"), pane_kind: "browser" };
    const list = buildPaneList(
      input({
        specs: [term("a"), browser, term("cold"), term("coldAgent")],
        agents: { coldAgent: claude("idle") },
        live: (id) => id === "a",
      }),
    );
    expect(list.map((p) => p.pane)).toEqual(["a", "coldAgent"]);
  });
});

describe("reportedStatus / remotePhase", () => {
  const hook = (status: "working" | "waiting" | "done" | "idle") => ({ source: "hook" as const, status });
  const proc = { source: "process" as const, status: "idle" as const };
  const panes: PaneStatus[] = ["running", "done", "idle", "attention"];

  it("hook leads: the backend's status; the screen only matters for working", () => {
    for (const ps of panes) {
      for (const status of ["working", "waiting", "done", "idle"] as const) {
        expect(reportedStatus(hook(status), ps, () => false)).toBe(status);
        const asked: boolean[] = [];
        const got = reportedStatus(hook(status), ps, () => (asked.push(true), true));
        expect(got).toBe(status === "working" || status === "waiting" ? "waiting" : status);
        expect(asked.length).toBe(status === "working" ? 1 : 0);
      }
    }
  });

  it("process leads without a dialog: running is working, done/idle as is, attention counts as done", () => {
    expect(reportedStatus(proc, "running", () => false)).toBe("working");
    expect(reportedStatus(proc, "done", () => false)).toBe("done");
    expect(reportedStatus(proc, "idle", () => false)).toBe("idle");
    expect(reportedStatus(proc, "attention", () => false)).toBe("done");
  });

  it("process leads with a dialog: waiting whatever the pane's status", () => {
    for (const ps of panes) expect(reportedStatus(proc, ps, () => true)).toBe("waiting");
  });

  it("derives the prompt phase from the same status", () => {
    expect(remotePhase(null, "idle", () => false)).toBe("none");
    expect(remotePhase(proc, "attention", () => false)).toBe("ready");
    expect(remotePhase(proc, "attention", () => true)).toBe("waiting");
    expect(remotePhase(proc, "done", () => true)).toBe("waiting");
    expect(remotePhase(proc, "running", () => false)).toBe("working");
    expect(remotePhase(hook("working"), "attention", () => false)).toBe("working");
    expect(remotePhase(hook("working"), "idle", () => true)).toBe("waiting");
    expect(remotePhase(hook("waiting"), "idle", () => false)).toBe("waiting");
    expect(remotePhase(hook("done"), "attention", () => true)).toBe("ready");
  });

  it("the queue pump: a process lead's attention is ready unless a dialog shows; hook leads keep phaseOf", () => {
    const hk = (status: "working" | "waiting" | "done" | "idle") => ({ source: "hook" as const, status });
    expect(queuePhase(null, "idle", () => false)).toBe("none");
    expect(queuePhase(proc, "attention", () => false)).toBe("ready");
    expect(queuePhase(proc, "attention", () => true)).toBe("waiting");
    expect(queuePhase(proc, "done", () => true)).toBe("waiting");
    expect(queuePhase(proc, "running", () => false)).toBe("working");
    // Hook leads: exactly phaseOf, whatever the pane and the screen say.
    for (const ps of panes) {
      for (const status of ["working", "waiting", "done", "idle"] as const) {
        for (const d of [false, true]) {
          expect(queuePhase(hk(status), ps, () => d)).toBe(phaseOf(hk(status), ps));
        }
      }
    }
  });

  it("only a process lead's answer is told to the pane's status machine", () => {
    expect(answerNotesSubmit(proc)).toBe(true);
    expect(answerNotesSubmit(hook("waiting"))).toBe(false);
    expect(answerNotesSubmit(null)).toBe(false);
  });

  it("lists a process lead blocked on an approval as waiting even though its pane went done", () => {
    const list = buildPaneList(
      input({
        specs: [term("a")],
        agents: { a: claude("idle", "process") },
        paneStatus: () => "done",
        dialog: () => true,
      }),
    );
    expect(list[0].status).toBe("waiting");
  });
});

describe("evaluating the list over time (screen + debounce + clock)", () => {
  const MENU3 = ["Do you want to proceed?", "❯ 1. Yes", "  2. Yes, and don't ask again", "  3. No"];

  function rig(agents: AgentSnapshot, ps: PaneStatus) {
    const t = { now: 100_000, screen: [] as string[], prompt: undefined as string | undefined };
    const clock = new StatusClock(() => t.now);
    const deb = new DialogDebounce();
    const tick = (ms = 2000): RemotePane => {
      t.now += ms;
      const asked = new Set<string>();
      const list = buildPaneList(
        input({
          specs: [term("a")],
          agents,
          paneStatus: () => ps,
          dialog: (id) => {
            asked.add(id);
            deb.observe(id, screenShowsDialog(t.screen, t.prompt), t.now);
            return deb.stable(id);
          },
          since: (id, status) => clock.observe(id, status, null),
        }),
      );
      clock.retainOnly(list.map((p) => p.pane));
      return list[0];
    };
    return { t, tick };
  }

  it("a numbered prompt echo is never waiting", () => {
    const r = rig({ a: claude("idle", "process") }, "done");
    r.t.screen = ["› 1. do x", "  thinking"];
    r.t.prompt = "1. do x";
    for (let i = 0; i < 4; i++) expect(r.tick().status).toBe("done");
    r.t.prompt = undefined;
    r.t.screen = ["❯ 1. fix the bug"];
    for (let i = 0; i < 4; i++) expect(r.tick().status).toBe("done");
  });

  it("a real 3-option menu is waiting from the second tick on, and gone after two more", () => {
    const r = rig({ a: claude("working") }, "running");
    r.t.screen = MENU3;
    expect(r.tick().status).toBe("working");
    const w = r.tick();
    expect(w.status).toBe("waiting");
    expect(r.tick().status).toBe("waiting");
    r.t.screen = ["working..."];
    expect(r.tick().status).toBe("waiting");
    expect(r.tick().status).toBe("working");
  });

  it("two evaluations closer than 1.5 s do not count as two", () => {
    const r = rig({ a: claude("working") }, "running");
    r.t.screen = MENU3;
    r.tick();
    expect(r.tick(500).status).toBe("working");
    expect(r.tick(1000).status).toBe("waiting");
  });

  it("flapping input moves neither the status nor since_ms", () => {
    const r = rig({ a: claude("working") }, "running");
    const first = r.tick();
    for (let i = 0; i < 10; i++) {
      r.t.screen = i % 2 === 0 ? MENU3 : ["working..."];
      const p = r.tick();
      expect(p.status).toBe("working");
      expect(p.since_ms).toBe(first.since_ms);
    }
  });

  it("a hook-reported waiting is immediate, and its since moves only with the status", () => {
    const r = rig({ a: claude("waiting") }, "attention");
    const p = r.tick();
    expect(p.status).toBe("waiting");
    expect(r.tick().since_ms).toBe(p.since_ms);
  });
});

describe("result tables", () => {
  it("maps sendToPane results onto the protocol's", () => {
    expect(mapSendResult("sent")).toBe("sent");
    expect(mapSendResult("waiting")).toBe("blocked");
    expect(mapSendResult("gone")).toBe("gone");
    expect(mapSendResult("pasted")).toBe("failed");
    expect(mapSendResult("no-paste")).toBe("failed");
    expect(mapSendResult("failed")).toBe("failed");
  });

  it("matches a clipped label only as a prefix of a long one", () => {
    expect(labelMatches("Yes", "Yes")).toBe(true);
    expect(labelMatches("Yes, and don't ask again", "Yes")).toBe(false);
    const long = "Yes, allow this command to run in the sandbox for the rest of the session";
    expect(labelMatches(long, `${long.slice(0, 40)}…`)).toBe(true);
    expect(labelMatches(long, "Yes…")).toBe(false);
  });
});

describe("server version", () => {
  it("accepts 1-32 chars of [0-9A-Za-z.+-] and nothing else", () => {
    for (const ok of ["0.19.0", "1.2.3-rc.1+b5", "a", "9".repeat(32)]) expect(isVersion(ok)).toBe(true);
    for (const bad of ["", " 1", "1 ", "1_0", "é", "<b>", "9".repeat(33), 7, null, undefined]) {
      expect(isVersion(bad)).toBe(false);
    }
  });

  it("is shown only while online", () => {
    expect(serverVersionToShow({ state: "online", server_version: "0.19.0" })).toBe("0.19.0");
    expect(serverVersionToShow({ state: "online", server_version: "" })).toBeNull();
    expect(serverVersionToShow({ state: "connecting", server_version: "0.19.0" })).toBeNull();
    expect(serverVersionToShow({ state: "off", server_version: "0.19.0" })).toBeNull();
  });
});

describe("status line", () => {
  it("maps error codes to message keys", () => {
    for (const c of ["bad_token", "key_mismatch", "version", "bad_sig", "limit", "origin_mismatch", "secret_store"]) {
      expect(errorKey(c)).toBe(`err.${c}`);
    }
    expect(statusLine({ state: "error", error: "origin_mismatch" })).toMatchObject({
      key: "err.origin_mismatch",
      tone: "error",
    });
    expect(errorKey("dns failure")).toBe("err.other");
    expect(errorKey("")).toBe("err.other");
  });

  it("picks key and tone per state", () => {
    expect(statusLine({ state: "off", error: "" })).toMatchObject({ key: "state.off", tone: "" });
    expect(statusLine({ state: "connecting", error: "" }).key).toBe("state.connecting");
    expect(statusLine({ state: "online", error: "" })).toMatchObject({ key: "state.online", tone: "ok" });
    expect(statusLine({ state: "error", error: "bad_token" })).toMatchObject({ key: "err.bad_token", tone: "error" });
    expect(statusLine({ state: "error", error: " boom " })).toMatchObject({ key: "err.other", detail: "boom" });
    expect(statusLine({ state: "unavailable", error: "" }).key).toBe("state.unavailable");
  });

  it("publishes only while a server is, or is about to be, there", () => {
    expect(shouldPublish("online")).toBe(true);
    expect(shouldPublish("connecting")).toBe(true);
    for (const s of ["off", "error", "unavailable", undefined] as const) expect(shouldPublish(s)).toBe(false);
  });

  it("formats the pairing countdown", () => {
    expect(countdown(125_000, 0)).toBe("2:05");
    expect(countdown(1000, 5000)).toBe("0:00");
  });
});

// ── Ops ────────────────────────────────────────────────────────────────────

const MENU = ["Do you want to proceed?", "❯ 1. Yes", "  2. Yes, and don't ask again", "  3. No, and tell Claude what to do differently"];

/// A terminal whose `typeText` behaves like the real one: it goes through
/// `api.writePane`, which advances the pane's input generation first.
function fakeTerm(
  lines: string[],
  block: string | null = null,
  logical?: string[],
  onType?: (s: string) => void,
): RemoteTerminal & { typed: string[]; lines: string[] } {
  const typed: string[] = [];
  const t = {
    typed,
    lines,
    screenText: () => t.lines,
    screenLogicalText: () => logical ?? t.lines,
    screenBlock: () => block,
    typeText: (s: string) => {
      onType?.(s);
      bumpInput("a");
      typed.push(s);
    },
    // Like TerminalPane.typeKey: the arrow in the cursor-keys mode, one write.
    typeKey: (k: "left" | "right") => t.typeText(arrowKeyBytes(k, appCursor)),
    typeDowns: (n: number) => t.typeText(arrowKeyBytes("down", appCursor).repeat(n)),
  };
  return t;
}

let appCursor = false;
let mintCount = 0;
const mint = () => `id${++mintCount}`;

/// The agent state the fake host reports (the raw lead status and tool).
interface FakeAgent {
  status: "working" | "waiting" | "done" | "idle";
  tool: string | null;
}

function fakeHost(opts: {
  terminals?: Record<string, RemoteTerminal>;
  phase?: AgentPhase;
  userQueued?: number;
  delivering?: () => boolean;
  enqueueOk?: boolean;
  send?: "sent" | "pasted" | "waiting" | "no-paste" | "gone" | "failed";
  status?: "working" | "waiting" | "done" | "idle";
  menus?: MenuIds;
  /// Live agent state, changed by a test between calls.
  agent?: FakeAgent;
  /// The generations cannot be read.
  noGens?: boolean;
  /// The pane's lead agent kind (default "claude").
  kind?: string | null;
  linkStart?: "started" | "none" | "busy" | "failed";
  linkStop?: "stopped" | "none";
  managerStart?: "starting" | "already" | "tracking" | "no_root";
  managerStop?: "stopped" | "none" | "failed";
  modelState?: ModelState | null;
  restored?: boolean;
}): RemoteHost & { sent: string[]; enqueued: string[]; acked: string[]; linkCalls: string[] } {
  const linkCalls: string[] = [];
  const sent: string[] = [];
  const enqueued: string[] = [];
  const acked: string[] = [];
  const agent = (): FakeAgent => opts.agent ?? { status: opts.status ?? "waiting", tool: null };
  return {
    sent,
    enqueued,
    acked,
    linkCalls,
    linkStart: (id, text) => {
      linkCalls.push(`start:${id}:${text}`);
      return opts.linkStart ?? "started";
    },
    linkStop: (id) => {
      linkCalls.push(`stop:${id}`);
      return opts.linkStop ?? "stopped";
    },
    managerState: () => ({ state: "off", pane: "", agent: "claude", error: "" }),
    managerStart: async (resume) => {
      linkCalls.push(`manager-start:${resume}`);
      return opts.managerStart ?? "starting";
    },
    managerStop: async () => {
      linkCalls.push("manager-stop");
      return opts.managerStop ?? "stopped";
    },
    managerStopAll: () => {
      linkCalls.push("manager-stop-all");
      return "stopped";
    },
    models: async () => opts.modelState ?? null,
    setModel: async (id, change) => {
      linkCalls.push(`set:${id}:${change.what}:${change.id}:${change.effort}`);
      return "sent";
    },
    subagents: async () => [],
    usage: async () => ({ ready: false, at_ms: 0, accounts: [] }),
    commands: async () => {
      linkCalls.push("own-commands");
      return [{ name: "/deploy", description: "Ship it", args: "", source: "user" }];
    },
    restoredPrompt: async () => opts.restored === true,
    terminals: () => [],
    startable: () => [],
    startAgent: async (id, agent) => {
      linkCalls.push(`start-agent:${id}:${agent}`);
      return "sent";
    },
    answered: (id) => void acked.push(id),
    menus: opts.menus ?? new MenuIds(mint),
    inputGen: (id) => (opts.noGens ? null : inputGeneration(id)),
    agentKey: () =>
      opts.noGens
        ? null
        : agentKey({ kind: "claude", status: agent().status, source: "hook", tool: agent().tool }),
    agentKind: () => (opts.kind === undefined ? "claude" : opts.kind),
    listInput: () => input({ specs: [term("a")], agents: { a: claude(agent().status) } }),
    observe: () => buildPaneList(input({ specs: [term("a")], agents: { a: claude(agent().status) } })),
    terminal: (id) => opts.terminals?.[id] ?? null,
    phase: () => opts.phase ?? "ready",
    userQueued: () => opts.userQueued ?? 0,
    delivering: () => opts.delivering?.() ?? false,
    enqueue: (_id, text) => {
      if (opts.enqueueOk === false) return false;
      enqueued.push(text);
      return true;
    },
    send: async (_id, text, notAfterMs, images) => {
      sent.push(text);
      deadlines.push(notAfterMs);
      imagesSent.push(images);
      return opts.send ?? "sent";
    },
  };
}
const deadlines: (number | undefined)[] = [];
const imagesSent: (readonly string[] | undefined)[] = [];

const req = (r: Record<string, unknown>) => ({ id: 1, ...r }) as never;

/// What a phone does first: peek, and take the menu id from the reply.
async function menuIdOf(host: RemoteHost): Promise<string> {
  const r = (await handleRequest(host, req({ op: "peek", pane: "a" }))) as { menu_id: string };
  return r.menu_id;
}

const ans = (host: RemoteHost, menu_id: string, n: number, label: string) =>
  handleRequest(host, req({ op: "answer", pane: "a", n, label, menu_id }));

describe("answer", () => {
  it("types the option number when that option is still up and the menu id is current", async () => {
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    expect(id).not.toBe("");
    expect(await ans(host, id, 2, "Yes, and don't ask again")).toEqual({ result: "sent" });
    expect(t.typed).toEqual(["2"]);
  });

  it("is stale when the label or number moved, nothing typed", async () => {
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    expect(await ans(host, id, 2, "No")).toEqual({ result: "stale" });
    expect(await ans(host, id, 9, "Yes")).toEqual({ result: "stale" });
    expect(t.typed).toEqual([]);
  });

  it("is stale for a missing, empty or wrong menu id", async () => {
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t } });
    await menuIdOf(host);
    expect(await handleRequest(host, req({ op: "answer", pane: "a", n: 1, label: "Yes" }))).toEqual({ result: "stale" });
    expect(await ans(host, "", 1, "Yes")).toEqual({ result: "stale" });
    expect(await ans(host, "not-the-id", 1, "Yes")).toEqual({ result: "stale" });
    expect(t.typed).toEqual([]);
  });

  it("is stale for an id minted for an earlier menu with the same options and wording", async () => {
    // The reviews' top finding: a held "1 / Yes" arriving at a later question.
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t }, status: "waiting" });
    const held = await menuIdOf(host);
    // The agent works on, then asks the very same question again.
    t.lines = ["working..."];
    expect(await menuIdOf(host)).toBe("");
    t.lines = MENU;
    const fresh = await menuIdOf(host);
    expect(fresh).not.toBe(held);
    expect(await ans(host, held, 1, "Yes")).toEqual({ result: "stale" });
    expect(t.typed).toEqual([]);
    expect(await ans(host, fresh, 1, "Yes")).toEqual({ result: "sent" });
  });

  it("is stale for an id from before the agent's status moved, even for an identical menu", async () => {
    const t = fakeTerm(MENU);
    const menus = new MenuIds(mint);
    const agent: FakeAgent = { status: "waiting", tool: null };
    const host = fakeHost({ terminals: { a: t }, menus, agent });
    const held = await menuIdOf(host);
    // The snapshot feed sees the lead go to working and back to waiting; nobody
    // peeks in between, and the menu text on screen is the same again.
    menus.observeAgents({ a: claude("working") });
    menus.observeAgents({ a: claude("waiting") });
    expect(await ans(host, held, 1, "Yes")).toEqual({ result: "stale" });
    expect(t.typed).toEqual([]);
  });

  it("is stale when the status or the tool changed since the peek, with no feed at all", async () => {
    for (const change of [
      (a: FakeAgent) => (a.status = "working"),
      (a: FakeAgent) => (a.tool = "Bash"),
    ]) {
      const t = fakeTerm(MENU);
      const agent: FakeAgent = { status: "waiting", tool: null };
      const host = fakeHost({ terminals: { a: t }, agent });
      const held = await menuIdOf(host);
      change(agent);
      expect(await ans(host, held, 1, "Yes")).toEqual({ result: "stale" });
      expect(t.typed).toEqual([]);
    }
  });

  it("is stale for an id from before anything was written to the pane", async () => {
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t } });
    const held = await menuIdOf(host);
    // The user types, pastes, the queue pumps or another device answers: any
    // write through the one choke point advances the generation.
    bumpInput("a");
    expect(await ans(host, held, 1, "Yes")).toEqual({ result: "stale" });
    expect(t.typed).toEqual([]);
    // A fresh peek binds a new id to the new generation.
    const fresh = await menuIdOf(host);
    expect(fresh).not.toBe(held);
    expect(await ans(host, fresh, 1, "Yes")).toEqual({ result: "sent" });
  });

  it("mints a new id when only the input generation moved", async () => {
    const host = fakeHost({ terminals: { a: fakeTerm(MENU) } });
    const first = await menuIdOf(host);
    expect(await menuIdOf(host)).toBe(first);
    bumpInput("a");
    expect(await menuIdOf(host)).not.toBe(first);
  });

  it("binds the id to the whole menu block, not to its last three lines", async () => {
    // Two questions with the same options and the same lines right above them,
    // told apart only by the command named further up.
    const screen = (cmd: string) => [
      `● Bash(${cmd})`,
      "  Run the build step",
      "  in the project root",
      "  Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
    ];
    const t = fakeTerm(screen("rm -rf build"));
    const host = fakeHost({ terminals: { a: t } });
    const first = await menuIdOf(host);
    expect(await menuIdOf(host)).toBe(first);
    t.lines = screen("ls");
    const second = await menuIdOf(host);
    expect(second).not.toBe(first);
    // The held id for the first question cannot answer the second.
    expect(await ans(host, first, 1, "Yes")).toEqual({ result: "stale" });
    expect(t.typed).toEqual([]);
    expect(await ans(host, second, 1, "Yes")).toEqual({ result: "sent" });
  });

  it("retires the id before the key is typed", async () => {
    const menus = new MenuIds(mint);
    const seenAtType: string[] = [];
    const t = fakeTerm(MENU, null, undefined, () => seenAtType.push(menus.current("a")));
    const host = fakeHost({ terminals: { a: t }, menus });
    const id = await menuIdOf(host);
    expect(menus.current("a")).toBe(id);
    expect(await ans(host, id, 1, "Yes")).toEqual({ result: "sent" });
    expect(seenAtType).toEqual([""]);
  });

  it("fails closed: no menu, no generations, a terminal that is not up", async () => {
    // No menu on screen at all.
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t } });
    const held = await menuIdOf(host);
    t.lines = ["$ ls"];
    expect(await ans(host, held, 1, "Yes")).toEqual({ result: "stale" });
    // The generations cannot be read: the menu shows, but with no id, and an
    // answer is stale whatever it carries.
    const t2 = fakeTerm(MENU);
    const blind = fakeHost({ terminals: { a: t2 }, noGens: true });
    const peeked = (await handleRequest(blind, req({ op: "peek", pane: "a" }))) as {
      menu: unknown[];
      menu_id: string;
    };
    expect(peeked.menu).toHaveLength(3);
    expect(peeked.menu_id).toBe("");
    expect(await ans(blind, "anything", 1, "Yes")).toEqual({ result: "stale" });
    expect(await ans(blind, held, 1, "Yes")).toEqual({ result: "stale" });
    // The pane is listed (an agent runs there) but its terminal is not up yet.
    const cold = fakeHost({});
    expect(await ans(cold, "x", 1, "Yes")).toEqual({ result: "stale" });
    expect(t.typed).toEqual([]);
    expect(t2.typed).toEqual([]);
  });

  it("retires the id after a sent answer: a second answer with it is stale", async () => {
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    expect(await ans(host, id, 1, "Yes")).toEqual({ result: "sent" });
    expect(host.acked).toEqual(["a"]);
    expect(await ans(host, id, 1, "Yes")).toEqual({ result: "stale" });
    // A stale answer acknowledges nothing more.
    expect(host.acked).toEqual(["a"]);
    // The menu is still painted for a moment: a peek must not hand out a fresh
    // id for it, or the same click could be typed twice.
    expect(await menuIdOf(host)).toBe("");
    expect(t.typed).toEqual(["1"]);
  });

  it("refuses options above 9 and unknown numbers without typing", async () => {
    const lines = ["Pick one", "❯ 1. one", ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => `  ${n}. choice ${n}`)];
    const t = fakeTerm(lines);
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    expect(await ans(host, id, 10, "choice 10")).toEqual({ result: "failed" });
    expect(await ans(host, id, 11, "choice 11")).toEqual({ result: "failed" });
    expect(await ans(host, id, 0, "x")).toEqual({ result: "failed" });
    expect(await ans(host, id, 1.5, "x")).toEqual({ result: "failed" });
    expect(t.typed).toEqual([]);
    // 9 is fine.
    expect(await ans(host, id, 9, "choice 9")).toEqual({ result: "sent" });
    expect(t.typed).toEqual(["9"]);
  });

  // The agreed rule (PROTOCOL.md 5.2): the phone echoes the label as the desktop
  // sent it (redacted, then clipped to 120 chars = 119 + "…"). Unchanged and
  // clipped copies match the screen; a redaction-altered one is stale.
  it("matches an unchanged, a 120-char clipped and a redacted label as sent/sent/stale", async () => {
    const long = `Yes, and allow \`npm run build -- --token ${"ghp_" + "a1B2c3D4e5F6g7H8i9J0".repeat(2)}\` for this session ${"x".repeat(100)}`;
    const clipped = `${[...long].slice(0, 119).join("")}…`;
    expect([...clipped].length).toBe(120);
    const screen = ["Do you want to proceed?", "❯ 1. Yes", `  2. ${long}`];
    const t = fakeTerm(screen);
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    // unchanged short label
    expect(await ans(host, id, 1, "Yes")).toEqual({ result: "sent" });
    // the clip the desktop produces when nothing was redacted inside the first 119 chars
    const plain = `Yes, and allow this exact command for the rest of the session ${"y".repeat(100)}`;
    const t2 = fakeTerm(["Do you want to proceed?", "❯ 1. Yes", `  2. ${plain}`]);
    const clip2 = `${[...plain].slice(0, 119).join("")}…`;
    const host2 = fakeHost({ terminals: { a: t2 } });
    expect(await ans(host2, await menuIdOf(host2), 2, clip2)).toEqual({ result: "sent" });
    expect(t2.typed).toEqual(["2"]);
    // the secret in the screen label was replaced on the way out: the echo no longer matches
    const redacted = `${[...long.replace(/ghp_[A-Za-z0-9]+/, "[REDACTED]")].slice(0, 119).join("")}…`;
    const t3 = fakeTerm(screen);
    const host3 = fakeHost({ terminals: { a: t3 } });
    expect(await ans(host3, await menuIdOf(host3), 2, redacted)).toEqual({ result: "stale" });
    expect(t3.typed).toEqual([]);
    expect(t.typed).toEqual(["1"]);
  });

  it("refuses options that open a text field", async () => {
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t } });
    const r = await ans(host, await menuIdOf(host), 3, "No, and tell Claude what to do differently");
    expect(r).toEqual({ result: "failed" });
    expect(t.typed).toEqual([]);
  });

  it("is gone for a pane nobody knows", async () => {
    const r = await handleRequest(
      fakeHost({}),
      req({ op: "answer", pane: "zz", n: 1, label: "Yes", menu_id: "x" }),
    );
    expect(r).toEqual({ result: "gone" });
  });
});

describe("interrupt / peek / list", () => {
  it("sends exactly one Escape", async () => {
    const t = fakeTerm([]);
    const host = fakeHost({ terminals: { a: t } });
    expect(await handleRequest(host, req({ op: "interrupt", pane: "a" }))).toEqual({ result: "sent" });
    expect(t.typed).toEqual(["\x1b"]);
    expect(await handleRequest(host, req({ op: "interrupt", pane: "zz" }))).toEqual({ result: "gone" });
  });

  it("sends no Escape to a pane that has no agent", async () => {
    const t = fakeTerm(["~/proj $ "]);
    const shell = fakeHost({ terminals: { a: t }, phase: "none" });
    expect(await handleRequest(shell, req({ op: "interrupt", pane: "a" }))).toEqual({ result: "gone" });
    expect(t.typed).toEqual([]);
    // A working agent is interrupted.
    const working = fakeHost({ terminals: { a: t }, phase: "working" });
    expect(await handleRequest(working, req({ op: "interrupt", pane: "a" }))).toEqual({ result: "sent" });
    expect(t.typed).toEqual(["\x1b"]);
  });

  it("peeks lines, menu and status; an absent pane is empty", async () => {
    const lines = ["a", "b", ...MENU];
    const host = fakeHost({ terminals: { a: fakeTerm(lines, "trust") } });
    const r = (await handleRequest(host, req({ op: "peek", pane: "a", lines: 3 }))) as {
      lines: string[];
      menu: { n: number; label: string }[];
      menu_id: string;
      blocked: string | null;
      status: string;
    };
    expect(r.lines).toEqual(lines.slice(-3));
    expect(r.menu_id).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    expect(r.menu.map((o) => o.n)).toEqual([1, 2, 3]);
    expect(r.blocked).toBe("trust");
    expect(r.status).toBe("waiting");
    expect(await handleRequest(host, req({ op: "peek", pane: "zz" }))).toMatchObject({
      lines: [],
      menu: [],
      status: "none",
    });
  });

  it("sends logical lines, but finds the menu on terminal rows", async () => {
    // A long line the terminal wrapped into two rows; the secret straddles the wrap.
    const rows = ["token sk-ant-api03-abc", "defghijkl done", ...MENU];
    const logical = ["token sk-ant-api03-abcdefghijkl done", ...MENU];
    const host = fakeHost({ terminals: { a: fakeTerm(rows, null, logical) } });
    const r = (await handleRequest(host, req({ op: "peek", pane: "a", lines: 80 }))) as {
      lines: string[];
      menu: { n: number }[];
    };
    expect(r.lines).toEqual(logical);
    expect(r.menu.map((o) => o.n)).toEqual([1, 2, 3]);
    // `lines` counts logical lines, from the end.
    const two = (await handleRequest(host, req({ op: "peek", pane: "a", lines: 2 }))) as { lines: string[] };
    expect(two.lines).toEqual(logical.slice(-2));
  });

  it("has an empty menu id when no menu is on screen", async () => {
    const host = fakeHost({ terminals: { a: fakeTerm(["$ ls", "file.txt"]) } });
    const r = (await handleRequest(host, req({ op: "peek", pane: "a" }))) as { menu: unknown[]; menu_id: string };
    expect(r.menu).toEqual([]);
    expect(r.menu_id).toBe("");
  });

  it("keeps the id while the menu is unchanged and replaces it when the text changes", async () => {
    const t = fakeTerm(MENU);
    const host = fakeHost({ terminals: { a: t } });
    const first = await menuIdOf(host);
    expect(await menuIdOf(host)).toBe(first);
    t.lines = ["Allow this other thing?", "❯ 1. Yes", "  2. No"];
    const second = await menuIdOf(host);
    expect(second).not.toBe("");
    expect(second).not.toBe(first);
    // A changed option label is a different menu, too.
    t.lines = ["Allow this other thing?", "❯ 1. Yes", "  2. Nope"];
    expect(await menuIdOf(host)).not.toBe(second);
  });

  it("lists, and answers the failure shape when the host throws", async () => {
    const host = fakeHost({});
    const ok = (await handleRequest(host, req({ op: "list" }))) as { panes: unknown[] };
    expect(ok.panes).toHaveLength(1);
    const bad: RemoteHost = {
      ...host,
      terminal: () => {
        throw new Error("boom");
      },
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await handleRequest(bad, req({ op: "interrupt", pane: "a" }))).toEqual({ result: "failed" });
    expect(await handleRequest(bad, req({ op: "peek", pane: "a" }))).toMatchObject({ lines: [], status: "none" });
  });
});

describe("prompt", () => {
  const T = () => ({ a: fakeTerm([]) });
  const p = (host: RemoteHost, queue = false, text = "do it") =>
    handleRequest(host, req({ op: "prompt", pane: "a", text, queue }));

  it("sends to a ready agent", async () => {
    const host = fakeHost({ terminals: T() });
    expect(await p(host)).toEqual({ result: "sent" });
    expect(host.sent).toEqual(["do it"]);
  });

  it("hands the request's deadline to the send, so Enter is never pressed after it", async () => {
    deadlines.length = 0;
    const host = fakeHost({ terminals: T() });
    const future = Date.now() + 5000;
    expect(
      await handleRequest(host, req({ op: "prompt", pane: "a", text: "go", queue: false, deadline_ms: future })),
    ).toEqual({ result: "sent" });
    expect(deadlines).toEqual([future]);
    // A request with no deadline (an older backend) sends with none.
    await p(host);
    expect(deadlines).toEqual([future, undefined]);
  });

  it("types nothing at all when the deadline has already passed", async () => {
    const host = fakeHost({ terminals: T() });
    const past = Date.now() - 1;
    expect(
      await handleRequest(host, req({ op: "prompt", pane: "a", text: "go", queue: false, deadline_ms: past })),
    ).toEqual({ result: "failed" });
    expect(host.sent).toEqual([]);
  });

  it("maps the delivery result", async () => {
    expect(await p(fakeHost({ terminals: T(), send: "waiting" }))).toEqual({ result: "blocked" });
    expect(await p(fakeHost({ terminals: T(), send: "pasted" }))).toEqual({ result: "failed" });
  });

  it("sends straight into a working agent, whatever `queue` says", async () => {
    const host = fakeHost({ terminals: T(), phase: "working" });
    expect(await p(host, true)).toEqual({ result: "sent" });
    expect(await p(host, false)).toEqual({ result: "sent" });
    expect(host.sent).toEqual(["do it", "do it"]);
    expect(host.enqueued).toEqual([]);
  });

  it("queues a slash command for a working agent only when asked", async () => {
    const host = fakeHost({ terminals: T(), phase: "working" });
    expect(await p(host, true, "  /clear")).toEqual({ result: "queued" });
    expect(host.enqueued).toEqual(["  /clear"]);
    expect(await p(host, false, "/clear")).toEqual({ result: "waiting" });
    expect(host.sent).toEqual([]);
    expect(await p(fakeHost({ terminals: T(), phase: "working", enqueueOk: false }), true, "/clear")).toEqual({ result: "failed" });
    // A resting agent takes it at once.
    expect(await p(fakeHost({ terminals: T() }), true, "/clear")).toEqual({ result: "sent" });
  });

  it("keeps order behind the user's queued prompts, not behind link hops and setups", async () => {
    for (const phase of ["ready", "working"] as const) {
      const behind = fakeHost({ terminals: T(), phase, userQueued: 1 });
      expect(await p(behind, true)).toEqual({ result: "queued" });
      expect(await p(behind, false)).toEqual({ result: "waiting" });
      expect(behind.sent).toEqual([]);
      expect(await p(fakeHost({ terminals: T(), phase }), true)).toEqual({ result: "sent" });
    }
  });

  it("waits for another write into the pane, and queues only when it lasts", async () => {
    let looks = 0;
    const brief = fakeHost({ terminals: T(), phase: "working", delivering: () => ++looks < 3 });
    expect(await p(brief, true)).toEqual({ result: "sent" });
    expect(looks).toBe(3);
    const stuck = fakeHost({ terminals: T(), delivering: () => true });
    const go = (queue: boolean) =>
      handleRequest(stuck, req({ op: "prompt", pane: "a", text: "go", queue, deadline_ms: Date.now() + 250 }));
    expect(await go(true)).toEqual({ result: "queued" });
    expect(await go(false)).toEqual({ result: "waiting" });
    expect(stuck.sent).toEqual([]);
  });

  it("is blocked by a dialog or a permission prompt, gone without a pane or agent", async () => {
    expect(await p(fakeHost({ terminals: { a: fakeTerm([], "trust") } }))).toEqual({ result: "blocked" });
    expect(await p(fakeHost({ terminals: T(), phase: "waiting" }))).toEqual({ result: "blocked" });
    expect(await p(fakeHost({}))).toEqual({ result: "gone" });
    expect(await p(fakeHost({ terminals: T(), phase: "none" }))).toEqual({ result: "gone" });
  });

  describe("with pictures", () => {
    const PICS = ["C:\\cache\\ymux\\paste-images\\remote-1-aa.png", "C:\\cache\\ymux\\paste-images\\remote-2-bb.jpg"];
    const withPics = (host: RemoteHost, over: Record<string, unknown> = {}) =>
      handleRequest(host, req({ op: "prompt", pane: "a", text: "look", queue: false, images: PICS, ...over }));

    it("hands the paths to the send and lets the text be empty", async () => {
      imagesSent.length = 0;
      const host = fakeHost({ terminals: T() });
      expect(await withPics(host)).toEqual({ result: "sent" });
      expect(imagesSent).toEqual([PICS]);
      expect(await withPics(host, { text: "" })).toEqual({ result: "sent" });
      expect(host.sent).toEqual(["look", ""]);
      // No pictures: still no empty prompt, and nothing passed along.
      imagesSent.length = 0;
      expect(await p(host, false, "")).toEqual({ result: "failed" });
      expect(await p(host)).toEqual({ result: "sent" });
      expect(imagesSent).toEqual([undefined]);
    });

    it("goes to a working agent, and is never queued when held back", async () => {
      expect(await withPics(fakeHost({ terminals: T(), phase: "working" }))).toEqual({ result: "sent" });
      const behind = fakeHost({ terminals: T(), userQueued: 2 });
      expect(await withPics(behind, { queue: true })).toEqual({ result: "waiting" });
      expect(behind.enqueued).toEqual([]);
      expect(behind.sent).toEqual([]);
    });

    it("runs the same pre-checks first: gone, blocked, past deadline", async () => {
      expect(await withPics(fakeHost({}))).toEqual({ result: "gone" });
      expect(await withPics(fakeHost({ terminals: T(), phase: "none" }))).toEqual({ result: "gone" });
      expect(await withPics(fakeHost({ terminals: { a: fakeTerm([], "trust") } }))).toEqual({ result: "blocked" });
      const host = fakeHost({ terminals: T() });
      expect(await withPics(host, { deadline_ms: Date.now() - 1 })).toEqual({ result: "failed" });
      expect(host.sent).toEqual([]);
    });

    it("refuses malformed picture lists", async () => {
      const host = fakeHost({ terminals: T() });
      expect(await withPics(host, { images: ["a", "b", "c", "d", "e"] })).toEqual({ result: "failed" });
      expect(await withPics(host, { images: [""] })).toEqual({ result: "failed" });
      expect(await withPics(host, { images: [5] })).toEqual({ result: "failed" });
      expect(host.sent).toEqual([]);
    });
  });

  describe("with files", () => {
    const PIC = "C:\\cache\\ymux\\paste-images\\remote-1-aa.png";
    const FILES = ["C:\\cache\\ymux\\remote-files\\1-aa\\clip.mp4", "C:\\cache\\ymux\\remote-files\\2-bb\\notes.txt"];
    const withFiles = (host: RemoteHost, over: Record<string, unknown> = {}) =>
      handleRequest(host, req({ op: "prompt", pane: "a", text: "see", queue: false, files: FILES, ...over }));

    it("types the pictures first, then the files, and lets the text be empty", async () => {
      imagesSent.length = 0;
      const host = fakeHost({ terminals: T() });
      expect(await withFiles(host, { images: [PIC] })).toEqual({ result: "sent" });
      expect(imagesSent).toEqual([[PIC, ...FILES]]);
      expect(await withFiles(host, { text: "" })).toEqual({ result: "sent" });
      expect(imagesSent[1]).toEqual(FILES);
      expect(host.sent).toEqual(["see", ""]);
    });

    it("is never queued when held back, and nothing is typed", async () => {
      const host = fakeHost({ terminals: T(), userQueued: 1 });
      expect(await withFiles(host, { queue: true })).toEqual({ result: "waiting" });
      expect(host.sent).toEqual([]);
      expect(host.enqueued).toEqual([]);
    });

    it("runs the same pre-checks and refuses malformed file lists", async () => {
      expect(await withFiles(fakeHost({}))).toEqual({ result: "gone" });
      expect(await withFiles(fakeHost({ terminals: { a: fakeTerm([], "trust") } }))).toEqual({ result: "blocked" });
      const host = fakeHost({ terminals: T() });
      expect(await withFiles(host, { files: ["a", "b", "c", "d", "e"] })).toEqual({ result: "failed" });
      expect(await withFiles(host, { files: [""] })).toEqual({ result: "failed" });
      expect(await withFiles(host, { files: [5] })).toEqual({ result: "failed" });
      expect(await withFiles(host, { deadline_ms: Date.now() - 1 })).toEqual({ result: "failed" });
      expect(host.sent).toEqual([]);
    });
  });

  it("rejects empty and oversized text", async () => {
    const host = fakeHost({ terminals: T() });
    expect(await p(host, false, "  ")).toEqual({ result: "failed" });
    expect(await p(host, false, "x".repeat(16001))).toEqual({ result: "failed" });
    expect(host.sent).toEqual([]);
  });
});

// ── Publisher ──────────────────────────────────────────────────────────────

describe("publisher", () => {
  function rig(active = true) {
    let fn: (() => void) | null = null;
    let panes: RemotePane[] = [];
    const sent: RemotePane[][] = [];
    const state = { active };
    const pub = createPublisher({
      compute: () => panes,
      send: async (p) => void sent.push(p),
      active: () => state.active,
      setTimer: (f) => {
        fn = f;
        return 1;
      },
      clearTimer: () => {
        fn = null;
      },
    });
    const flush = (): void => {
      const f = fn;
      fn = null;
      f?.();
    };
    return {
      pub,
      sent,
      state,
      flush,
      set: (p: RemotePane[]) => (panes = p),
      pending: () => fn !== null,
    };
  }
  const row = (status: RemotePane["status"]): RemotePane => ({
    pane: "a",
    ws: "1",
    title: "t",
    kind: "claude",
    status,
    since_ms: 0,
    queued: 0,
  });

  it("coalesces pokes into one send and skips an identical list", () => {
    const r = rig();
    r.set([row("working")]);
    r.pub.poke();
    r.pub.poke();
    r.pub.poke();
    r.flush();
    expect(r.sent).toHaveLength(1);
    r.pub.poke();
    r.flush();
    expect(r.sent).toHaveLength(1);
    r.set([row("done")]);
    r.pub.poke();
    r.flush();
    expect(r.sent).toHaveLength(2);
  });

  it("publishes the manager state beside the panes: a change in it alone is sent", () => {
    let fn: (() => void) | null = null;
    const value = { panes: [row("idle")], manager: { state: "off" } };
    const sent: (typeof value)[] = [];
    const pub = createPublisher({
      compute: () => value,
      send: async (v) => void sent.push(JSON.parse(JSON.stringify(v))),
      active: () => true,
      setTimer: (f) => {
        fn = f;
        return 1;
      },
      clearTimer: () => {
        fn = null;
      },
    });
    const fire = (): void => {
      const f = fn;
      fn = null;
      f?.();
    };
    pub.poke();
    fire();
    pub.poke();
    fire();
    expect(sent).toHaveLength(1);
    value.manager = { state: "starting" };
    pub.poke();
    fire();
    expect(sent).toHaveLength(2);
    expect(sent[1].manager).toEqual({ state: "starting" });
    expect(sent[1].panes).toEqual(sent[0].panes);
  });

  it("sends nothing while inactive, and resends after invalidate", () => {
    const r = rig(false);
    r.set([row("idle")]);
    r.pub.poke();
    r.flush();
    expect(r.sent).toHaveLength(0);
    r.state.active = true;
    r.pub.poke();
    r.flush();
    expect(r.sent).toHaveLength(1);
    r.pub.invalidate();
    r.flush();
    expect(r.sent).toHaveLength(2);
  });

  it("stops after dispose", () => {
    const r = rig();
    r.pub.dispose();
    r.pub.poke();
    expect(r.pending()).toBe(false);
    r.pub.pokeNow();
    expect(r.sent).toHaveLength(0);
  });

  describe("pokeNow", () => {
    function timed() {
      const clock = { t: 10_000 };
      let fn: (() => void) | null = null;
      let panes: RemotePane[] = [row("working")];
      const sent: RemotePane[][] = [];
      const pub = createPublisher({
        compute: () => panes,
        send: async (p) => void sent.push(p),
        active: () => true,
        now: () => clock.t,
        setTimer: (f) => {
          fn = f;
          return 1;
        },
        clearTimer: () => {
          fn = null;
        },
      });
      return { clock, pub, sent, set: (p: RemotePane[]) => (panes = p), pending: () => fn !== null };
    }

    it("publishes at once, with no timer, when the window is open", () => {
      const r = timed();
      r.pub.pokeNow();
      expect(r.sent).toHaveLength(1);
      expect(r.pending()).toBe(false);
    });

    it("inside the window it only arms the timer, and an identical list is not resent", () => {
      const r = timed();
      r.pub.pokeNow();
      r.clock.t += 100;
      r.set([row("done")]);
      r.pub.pokeNow();
      expect(r.sent).toHaveLength(1);
      expect(r.pending()).toBe(true);
      // The next heartbeat finds the window open and does not wait for the
      // (possibly throttled) timer.
      r.clock.t += 2000;
      r.pub.pokeNow();
      expect(r.sent).toHaveLength(2);
      expect(r.pending()).toBe(false);
      r.clock.t += 2000;
      r.pub.pokeNow();
      expect(r.sent).toHaveLength(2);
    });
  });
});

describe("link", () => {
  const T = () => ({ a: fakeTerm([]) });
  const L = (host: RemoteHost, r: Record<string, unknown>) => handleRequest(host, req({ op: "link", pane: "a", ...r }));

  it("starts through the host and passes its answer on", async () => {
    for (const ans of ["started", "none", "busy", "failed"] as const) {
      const host = fakeHost({ terminals: T(), linkStart: ans });
      expect(await L(host, { action: "start", text: "plan it" })).toEqual({ result: ans });
      expect(host.linkCalls).toEqual(["start:a:plan it"]);
    }
  });

  it("starts even while the agent works or shows a dialog: started means queued", async () => {
    const host = fakeHost({ terminals: T(), phase: "working", linkStart: "started" });
    expect(await L(host, { action: "start", text: "go" })).toEqual({ result: "started" });
    const blocked = fakeHost({ terminals: T(), phase: "waiting", linkStart: "started" });
    expect(await L(blocked, { action: "start", text: "go" })).toEqual({ result: "started" });
  });

  it("link start on a pane without an agent is gone and queues nothing", async () => {
    const noAgent = fakeHost({ terminals: T(), phase: "none", linkStart: "started" });
    expect(await L(noAgent, { action: "start", text: "go" })).toEqual({ result: "gone" });
    const noTerm = fakeHost({ linkStart: "started" });
    expect(await L(noTerm, { action: "start", text: "go" })).toEqual({ result: "gone" });
    expect([...noAgent.linkCalls, ...noTerm.linkCalls]).toEqual([]);
  });

  it("refuses blank, oversize or late starts without calling the host", async () => {
    const host = fakeHost({ terminals: T(), linkStart: "started" });
    expect(await L(host, { action: "start", text: "  " })).toEqual({ result: "failed" });
    expect(await L(host, { action: "start", text: "x".repeat(16001) })).toEqual({ result: "failed" });
    expect(await L(host, { action: "start", text: "go", deadline_ms: Date.now() - 1 })).toEqual({ result: "failed" });
    expect(await L(host, { action: "nope" })).toEqual({ result: "failed" });
    expect(host.linkCalls).toEqual([]);
  });

  it("stops through the host; a pane with no terminal is gone", async () => {
    expect(await L(fakeHost({ terminals: T(), linkStop: "stopped" }), { action: "stop" })).toEqual({ result: "stopped" });
    expect(await L(fakeHost({ terminals: T(), linkStop: "none" }), { action: "stop" })).toEqual({ result: "none" });
    expect(await L(fakeHost({ linkStop: "stopped" }), { action: "stop" })).toEqual({ result: "gone" });
  });

  it("answers failed when the host throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = {
      ...fakeHost({ terminals: T() }),
      linkStart: () => {
        throw new Error("boom");
      },
    };
    expect(await L(host, { action: "start", text: "go" })).toEqual({ result: "failed" });
  });
});

// ── manager ────────────────────────────────────────────────────────────────

describe("manager", () => {
  const M = (host: RemoteHost, r: Record<string, unknown>) => handleRequest(host, req({ op: "manager", ...r }));

  it("starts through the host with the resume flag and passes its answer on", async () => {
    for (const ans of ["starting", "already", "tracking", "no_root"] as const) {
      const host = fakeHost({ managerStart: ans });
      expect(await M(host, { action: "start", resume: ans === "starting" })).toEqual({ result: ans });
      expect(host.linkCalls).toEqual([`manager-start:${ans === "starting"}`]);
    }
  });

  it("never starts without a boolean resume or with an unknown action", async () => {
    const host = fakeHost({});
    for (const r of [
      { action: "start" },
      { action: "start", resume: "true" },
      { action: "start", resume: 1 },
      { action: "restart", resume: true },
      { action: undefined },
    ]) {
      expect(await M(host, r)).toEqual({ result: "failed" });
    }
    expect(host.linkCalls).toEqual([]);
  });

  it("stops and stops everything through the host", async () => {
    const host = fakeHost({ managerStop: "none" });
    expect(await M(host, { action: "stop" })).toEqual({ result: "none" });
    expect(await M(host, { action: "stop_all" })).toEqual({ result: "stopped" });
    expect(host.linkCalls).toEqual(["manager-stop", "manager-stop-all"]);
  });

  it("a stop that could not end the agent says failed", async () => {
    const host = fakeHost({ managerStop: "failed" });
    expect(await M(host, { action: "stop" })).toEqual({ result: "failed" });
  });

  it("answers failed when the host throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const host = {
      ...fakeHost({}),
      managerStart: () => {
        throw new Error("boom");
      },
    };
    expect(await M(host, { action: "start", resume: true })).toEqual({ result: "failed" });
  });

  it("the list reply carries the manager state beside the panes", async () => {
    const r = (await handleRequest(fakeHost({}), req({ op: "list" }))) as { manager: unknown };
    expect(r.manager).toEqual({ state: "off", pane: "", agent: "claude", error: "" });
  });
});

// ── form ───────────────────────────────────────────────────────────────────

const FORM = [
  "←  ☐ Colour  ☐ Size  ✔ Submit  →",
  "",
  "Which colours?",
  "",
  "❯ 1. [ ] Red",
  "  2. [ ] Green",
  "  3. [ ] Type something",
  "",
  "     Next",
];
const FORM_ON_TEXT = FORM.map((r) => r.replace("❯ 1.", "  1.").replace("  3. [ ]", "❯ 3. [ ]"));
const frm = (host: RemoteHost, menu_id: string, action: string) =>
  handleRequest(host, req({ op: "form", pane: "a", menu_id, action }));

describe("form", () => {
  beforeEach(() => {
    appCursor = false;
  });

  it("next types one Right arrow and retires the id; back types Left", async () => {
    const menus = new MenuIds(mint);
    const seenAtType: string[] = [];
    const t = fakeTerm(FORM, null, undefined, () => seenAtType.push(menus.current("a")));
    const host = fakeHost({ terminals: { a: t }, menus });
    const id = await menuIdOf(host);
    expect(await frm(host, id, "next")).toEqual({ result: "sent" });
    expect(t.typed).toEqual(["\x1b[C"]);
    expect(seenAtType).toEqual([""]);
    // The id cannot be used twice, and no `answer` ack is made for a step.
    expect(await frm(host, id, "next")).toEqual({ result: "stale" });
    expect(host.acked).toEqual([]);
    const t2 = fakeTerm(FORM);
    const host2 = fakeHost({ terminals: { a: t2 } });
    expect(await frm(host2, await menuIdOf(host2), "back")).toEqual({ result: "sent" });
    expect(t2.typed).toEqual(["\x1b[D"]);
  });

  it("uses SS3 arrows in application-cursor mode", async () => {
    appCursor = true;
    const t = fakeTerm(FORM);
    const host = fakeHost({ terminals: { a: t } });
    expect(await frm(host, await menuIdOf(host), "next")).toEqual({ result: "sent" });
    expect(t.typed).toEqual(["\x1bOC"]);
  });

  it("is stale after a write, a status change or a menu change", async () => {
    const t = fakeTerm(FORM);
    const agent: FakeAgent = { status: "waiting", tool: null };
    const host = fakeHost({ terminals: { a: t }, agent });
    let id = await menuIdOf(host);
    bumpInput("a");
    expect(await frm(host, id, "next")).toEqual({ result: "stale" });
    id = await menuIdOf(host);
    agent.status = "working";
    expect(await frm(host, id, "next")).toEqual({ result: "stale" });
    agent.status = "waiting";
    id = await menuIdOf(host);
    t.lines = FORM.map((r) => r.replace("Which colours?", "Which sizes?"));
    expect(await frm(host, id, "next")).toEqual({ result: "stale" });
    expect(await frm(host, "", "next")).toEqual({ result: "stale" });
    expect(t.typed).toEqual([]);
  });

  it("fails with no form, with the pointer on the text row, or an unknown action", async () => {
    const plain = fakeTerm(MENU);
    const h1 = fakeHost({ terminals: { a: plain } });
    expect(await frm(h1, await menuIdOf(h1), "next")).toEqual({ result: "failed" });
    const onText = fakeTerm(FORM_ON_TEXT);
    const h2 = fakeHost({ terminals: { a: onText } });
    const id = await menuIdOf(h2);
    expect(await frm(h2, id, "next")).toEqual({ result: "failed" });
    expect(await frm(h2, id, "back")).toEqual({ result: "failed" });
    expect(await frm(h2, id, "submit")).toEqual({ result: "failed" });
    expect(plain.typed).toEqual([]);
    expect(onText.typed).toEqual([]);
  });

  it("is gone for an unknown pane and stale when the terminal is not up", async () => {
    const host = fakeHost({ terminals: {} });
    expect(await handleRequest(host, req({ op: "form", pane: "zz", menu_id: "m", action: "next" }))).toEqual({
      result: "gone",
    });
    expect(await frm(host, "m", "next")).toEqual({ result: "stale" });
  });

  it("answer fails when the pointer is on a free-text row", async () => {
    const t = fakeTerm(FORM_ON_TEXT);
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    expect(await ans(host, id, 1, "[ ] Red")).toEqual({ result: "failed" });
    expect(t.typed).toEqual([]);
    // With the pointer on a real option the same answer goes out.
    const ok = fakeTerm(FORM);
    const h3 = fakeHost({ terminals: { a: ok } });
    expect(await ans(h3, await menuIdOf(h3), 1, "[ ] Red")).toEqual({ result: "sent" });
    const t2 = fakeTerm(["Q?", "  1. Red", "❯ 2. Type something."]);
    const h2 = fakeHost({ terminals: { a: t2 } });
    const id2 = await menuIdOf(h2);
    expect(await ans(h2, id2, 1, "Red")).toEqual({ result: "failed" });
    expect(t2.typed).toEqual([]);
  });

  it("a step that changed nothing gets a fresh id after 1.5 s", async () => {
    let clock = 10_000;
    const menus = new MenuIds(mint, () => clock);
    const t = fakeTerm(FORM);
    const host = fakeHost({ terminals: { a: t }, menus });
    const id = await menuIdOf(host);
    expect(await frm(host, id, "next")).toEqual({ result: "sent" });
    // The screen is unchanged: the form stays hidden for a moment only.
    expect(await menuIdOf(host)).toBe("");
    clock += 1_499;
    expect(await menuIdOf(host)).toBe("");
    clock += 2;
    const fresh = await menuIdOf(host);
    expect(fresh).not.toBe("");
    expect(fresh).not.toBe(id);
  });

  it("peek carries the form flags only while a form is up", async () => {
    const t = fakeTerm(FORM);
    const host = fakeHost({ terminals: { a: t } });
    const p = (await handleRequest(host, req({ op: "peek", pane: "a" }))) as { form?: unknown };
    expect(p.form).toEqual({ next: true, back: true });
    t.lines = FORM_ON_TEXT;
    expect(((await handleRequest(host, req({ op: "peek", pane: "a" }))) as { form?: unknown }).form).toEqual({
      next: false,
      back: false,
    });
    t.lines = MENU;
    expect("form" in ((await handleRequest(host, req({ op: "peek", pane: "a" }))) as object)).toBe(false);
  });
});
// ── fill ───────────────────────────────────────────────────────────────────

const qScreen = (pointer: number, row: string) => [
  "Which timeframe?",
  "",
  `${pointer === 1 ? "❯" : " "} 1. One day`,
  `${pointer === 2 ? "❯" : " "} 2. One week`,
  `${pointer === 3 ? "❯" : " "} 3. One month`,
  `${pointer === 4 ? "❯" : " "} 4. ${row}`,
];

/// A Claude question on screen: Down moves the pointer, text lands in row 4
/// (unless `echo` is false), a lone Enter closes the question.
function fillSim(opts: { start?: number; echo?: boolean; afterDowns?: () => void; afterText?: () => void } = {}) {
  const st = { pointer: opts.start ?? 1, row: "Type something." };
  const t = fakeTerm(qScreen(st.pointer, st.row), null, undefined, (s) => {
    if (s.startsWith("\x1b")) {
      st.pointer = Math.min(4, st.pointer + s.split(/\x1b[[O]B/).length - 1);
      opts.afterDowns?.();
    } else if (s === "\r") {
      t.lines = ["done"];
      return;
    } else {
      if (opts.echo !== false) st.row = s;
      opts.afterText?.();
    }
    t.lines = qScreen(st.pointer, st.row);
  });
  return t;
}

let clock = 10_000;
const sleep = async (ms: number) => {
  clock += ms;
};
const nowFn = () => clock;
const runFill = (host: RemoteHost, menu_id: string, text: unknown, deadline = clock + 4_000) =>
  fill(host, "a", text, menu_id, deadline, nowFn, sleep);

describe("fill", () => {
  beforeEach(() => {
    appCursor = false;
    clock = 10_000;
  });

  it("moves with Down arrows, types the text, then Enter", async () => {
    const t = fillSim();
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    expect(await runFill(host, id, "three days")).toBe("sent");
    expect(t.typed).toEqual(["\x1b[B\x1b[B\x1b[B", "three days", "\r"]);
    expect(host.acked).toEqual(["a"]);
    // The id is spent.
    expect(await runFill(host, id, "again")).toBe("stale");
  });

  it("uses SS3 arrows in application-cursor mode", async () => {
    appCursor = true;
    const t = fillSim();
    const host = fakeHost({ terminals: { a: t } });
    expect(await runFill(host, await menuIdOf(host), "three days")).toBe("sent");
    expect(t.typed[0]).toBe("\x1bOB\x1bOB\x1bOB");
  });

  it("writes no Down when the pointer is already on the row", async () => {
    const t = fillSim({ start: 4 });
    const host = fakeHost({ terminals: { a: t } });
    expect(await runFill(host, await menuIdOf(host), "three days")).toBe("sent");
    expect(t.typed).toEqual(["three days", "\r"]);
  });

  it("goes through handleRequest with the deadline of the request", async () => {
    const t = fillSim({ start: 4 });
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    const r = await handleRequest(
      host,
      req({ op: "fill", pane: "a", menu_id: id, text: "three days", deadline_ms: Date.now() + 5000 }),
    );
    expect(r).toEqual({ result: "sent" });
  });

  it("is stale and types nothing when another write follows the Downs", async () => {
    const t = fillSim({ afterDowns: () => bumpInput("a") });
    const host = fakeHost({ terminals: { a: t } });
    expect(await runFill(host, await menuIdOf(host), "three days")).toBe("stale");
    expect(t.typed).toEqual(["\x1b[B\x1b[B\x1b[B"]);
  });

  it("is stale after a write, a status change or a changed question", async () => {
    const t = fillSim();
    const agent: FakeAgent = { status: "waiting", tool: null };
    const host = fakeHost({ terminals: { a: t }, agent });
    let id = await menuIdOf(host);
    bumpInput("a");
    expect(await runFill(host, id, "x y")).toBe("stale");
    id = await menuIdOf(host);
    agent.status = "working";
    expect(await runFill(host, id, "x y")).toBe("stale");
    agent.status = "waiting";
    id = await menuIdOf(host);
    t.lines = qScreen(1, "Type something.").map((r) => r.replace("timeframe", "colour"));
    expect(await runFill(host, id, "x y")).toBe("stale");
    expect(await runFill(host, "", "x y")).toBe("stale");
    expect(t.typed).toEqual([]);
  });

  it("is stale past the deadline and with a countdown, and never types", async () => {
    const t = fillSim();
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    expect(await runFill(host, id, "x y", clock - 1)).toBe("stale");
    t.lines = [...t.lines, "Claude will auto-continue in 5s (any key to stay)"];
    expect(await runFill(host, await menuIdOf(host), "x y")).toBe("stale");
    expect(t.typed).toEqual([]);
  });

  it("is typed, with no Enter, when the row never shows the text", async () => {
    const t = fillSim({ echo: false });
    const host = fakeHost({ terminals: { a: t } });
    expect(await runFill(host, await menuIdOf(host), "three days")).toBe("typed");
    expect(t.typed).toEqual(["\x1b[B\x1b[B\x1b[B", "three days"]);
    expect(host.acked).toEqual([]);
  });

  it("stops polling by the clock when timers run a second late", async () => {
    const t = fillSim({ echo: false });
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    const deadline = clock + 5_000;
    const lateSleep = async () => {
      clock += 1_000;
    };
    expect(await fill(host, "a", "three days", id, deadline, nowFn, lateSleep)).toBe("typed");
    expect(clock).toBeLessThan(deadline);
    expect(t.typed).toEqual(["\x1b[B\x1b[B\x1b[B", "three days"]);
  });

  it("is typed when the deadline passes after the text; leftover text blocks everything", async () => {
    const t = fillSim({ afterText: () => (clock += 10_000) });
    const host = fakeHost({ terminals: { a: t } });
    expect(await runFill(host, await menuIdOf(host), "three days")).toBe("typed");
    expect(t.typed).toEqual(["\x1b[B\x1b[B\x1b[B", "three days"]);
    const p = (await handleRequest(host, req({ op: "peek", pane: "a" }))) as { fill?: true; menu_id: string };
    expect(p.fill).toBeUndefined();
    expect(p.menu_id).not.toBe("");
    expect(await ans(host, p.menu_id, 1, "One day")).toEqual({ result: "failed" });
    expect(await frm(host, p.menu_id, "next")).toEqual({ result: "failed" });
    expect(await runFill(host, p.menu_id, "more")).toBe("failed");
    expect(t.typed).toHaveLength(2);
    // The menu going away drops the note: a new question can be filled.
    t.lines = ["$ "];
    await handleRequest(host, req({ op: "peek", pane: "a" }));
    t.lines = qScreen(1, "Type something.");
    const p2 = (await handleRequest(host, req({ op: "peek", pane: "a" }))) as { fill?: true };
    expect(p2.fill).toBe(true);
  });

  it("is typed, with no Enter, when the row shows only the start of the text", async () => {
    const t = fillSim({ afterText: () => void 0 });
    const full = "three days from now";
    // The row shows a bare start (no ellipsis): not enough to submit.
    const orig = t.typeText;
    t.typeText = (s: string) => {
      orig(s);
      if (s === full) t.lines = qScreen(4, "three days");
    };
    const host = fakeHost({ terminals: { a: t } });
    expect(await runFill(host, await menuIdOf(host), full)).toBe("typed");
    expect(t.typed.at(-1)).toBe(full);
    // With an ellipsis (the 80-column cut) a start is accepted.
    const t2 = fillSim({ start: 4 });
    const o2 = t2.typeText;
    t2.typeText = (s: string) => {
      o2(s);
      if (s === full) t2.lines = qScreen(4, "three days…");
    };
    const h2 = fakeHost({ terminals: { a: t2 } });
    expect(await runFill(h2, await menuIdOf(h2), full)).toBe("sent");
  });

  it("refuses any control character and counts code points", async () => {
    const t = fillSim();
    const host = fakeHost({ terminals: { a: t } });
    const id = await menuIdOf(host);
    expect(await runFill(host, id, "a\x1bb")).toBe("failed");
    expect(await runFill(host, id, "a\x00b")).toBe("failed");
    expect(await runFill(host, id, "a\x7fb")).toBe("failed");
    expect(await runFill(host, id, "😀".repeat(501))).toBe("failed");
    expect(t.typed).toEqual([]);
  });

  it("a write that reports false ends it: stale before the text, typed after", async () => {
    const mk = (failAt: string) => {
      const t = fillSim({ start: failAt === "downs" ? 1 : 4 });
      const orig = t.typeText;
      t.typeText = (s: string) => {
        if (failAt === "downs" ? s.startsWith("\x1b") : failAt === "text" ? s === "x y" : s === "\r") return false;
        return orig(s);
      };
      t.typeDowns = (n: number) => t.typeText(arrowKeyBytes("down", false).repeat(n));
      return t;
    };
    for (const [at, want] of [["downs", "stale"], ["text", "stale"], ["enter", "typed"]] as const) {
      const t = mk(at);
      const host = fakeHost({ terminals: { a: t } });
      expect(await runFill(host, await menuIdOf(host), "x y")).toBe(want);
      expect(t.typed.includes("\r")).toBe(false);
    }
  });

  it("fails with no write for a non-Claude agent, a multi-select, a digit, or no text row", async () => {
    const run = async (lines: string[], kind: string | null, text: string) => {
      const t = fakeTerm(lines);
      const host = fakeHost({ terminals: { a: t }, kind });
      const r = await runFill(host, await menuIdOf(host), text);
      expect(t.typed).toEqual([]);
      return r;
    };
    expect(await run(qScreen(1, "Type something."), "codex", "x y")).toBe("failed");
    expect(await run(qScreen(1, "Type something."), null, "x y")).toBe("failed");
    expect(await run(FORM, "claude", "x y")).toBe("failed");
    expect(await run(qScreen(1, "Type something."), "claude", "3 days")).toBe("failed");
    expect(await run(qScreen(1, "Type something."), "claude", " 3 days")).toBe("failed");
    expect(await run(MENU, "claude", "x y")).toBe("failed");
    expect(await run(qScreen(1, "Type something."), "claude", "")).toBe("failed");
  });

  it("is gone for an unknown pane and stale when the terminal is not up", async () => {
    const host = fakeHost({ terminals: {} });
    expect(await handleRequest(host, req({ op: "fill", pane: "zz", menu_id: "m", text: "x" }))).toEqual({
      result: "gone",
    });
    expect(await runFill(host, "m", "x")).toBe("stale");
  });

  it("peek carries fill only for Claude on an empty single-select text row", async () => {
    const peekFill = async (lines: string[], kind: string | null = "claude") => {
      const host = fakeHost({ terminals: { a: fakeTerm(lines) }, kind });
      return ((await handleRequest(host, req({ op: "peek", pane: "a" }))) as { fill?: unknown }).fill;
    };
    expect(await peekFill(qScreen(1, "Type something."))).toBe(true);
    expect(await peekFill(qScreen(4, "Type something else"))).toBe(true);
    expect(await peekFill(qScreen(1, "Type something."), "codex")).toBeUndefined();
    expect(await peekFill(qScreen(1, "three days"))).toBeUndefined();
    expect(await peekFill(FORM)).toBeUndefined();
    expect(await peekFill(MENU)).toBeUndefined();
  });
});

describe("phone models, commands and interrupt", () => {
  const state: ModelState = {
    agent: "claude",
    turn: "7",
    current: { id: "opus", label: "Opus", effort: "low", source: "conversation" },
    models: [
      { id: "opus", label: "Opus", efforts: ["low", "high"], default_effort: "low" },
      { id: "haiku", label: "Haiku", efforts: [], default_effort: "" },
    ],
  };
  const setup = () => fakeHost({ terminals: { a: fakeTerm(MENU) }, modelState: state });
  const set = (host: RemoteHost, over: Record<string, unknown> = {}) =>
    handleRequest(
      host,
      req({ op: "set_model", pane: "a", agent: "claude", what: "model", model: "opus", effort: "", deadline_ms: Date.now() + 5000, ...over }),
    );

  it("types only what `models` last served, with enough time left", async () => {
    const host = setup();
    expect(await set(host)).toEqual({ result: "stale" });
    expect(await handleRequest(host, req({ op: "models", pane: "a" }))).toEqual(state);
    for (const over of [
      { model: "nope" },
      { agent: "codex" },
      { effort: "max" },
      { what: "effort" },
      { what: "effort", model: "haiku", effort: "" },
    ]) {
      expect(await set(host, over)).toEqual({ result: "stale" });
    }
    expect(await set(host, { deadline_ms: Date.now() + 3000 })).toEqual({ result: "busy" });
    expect(await set(host, { pane: "zz" })).toEqual({ result: "gone" });
    expect(host.linkCalls).toEqual([]);
    expect(await set(host, { what: "effort", effort: "high" })).toEqual({ result: "sent" });
    expect(host.linkCalls).toEqual(["set:a:effort:opus:high"]);
    // `current` only moves with a turn: a just-picked model takes a level.
    const fresh = fakeHost({ terminals: { a: fakeTerm(MENU) }, modelState: { ...state, current: null } });
    await handleRequest(fresh, req({ op: "models", pane: "a" }));
    expect(await set(fresh, { what: "effort", effort: "low" })).toEqual({ result: "sent" });
  });

  it("lists built-ins in the phone's language, the user's own only when allowed", async () => {
    const host = setup();
    const run = async (builtinOnly?: boolean) =>
      (await handleRequest(host, req({ op: "commands", pane: "a", lang: "ko", builtin_only: builtinOnly }))) as {
        commands: { name: string; desc: string; source: string; screen?: unknown }[];
        more: boolean;
      };
    const without = await run(true);
    expect(host.linkCalls).toEqual([]);
    expect(without.more).toBe(false);
    expect(without.commands.every((c) => c.source === "builtin")).toBe(true);
    expect(without.commands.find((c) => c.name === "/model")?.desc).toBe(commandString("chat.cmd.d.model", "ko"));
    expect((await run()).commands.at(-1)).toEqual({ name: "/deploy", args: "", desc: "Ship it", source: "user" });
  });

  it("starts only a known agent, with a deadline", async () => {
    const host = setup();
    const start = (over: Record<string, unknown>) =>
      handleRequest(host, req({ op: "start_agent", pane: "a", agent: "codex", deadline_ms: Date.now() + 5000, ...over }));
    expect(await start({ agent: "rm -rf" })).toEqual({ result: "failed" });
    expect(await start({ deadline_ms: undefined })).toEqual({ result: "failed" });
    expect(host.linkCalls).toEqual([]);
    expect(await start({})).toEqual({ result: "sent" });
    expect(host.linkCalls).toEqual(["start-agent:a:codex"]);
  });

  it("lists only live bare terminals, never the manager's, at most 50", () => {
    const specs = [
      term("agent"),
      term("mgr"),
      { ...term("web"), pane_kind: "browser" as const },
      term("cold"),
      ...Array.from({ length: 60 }, (_, i) => term(`t${i}`)),
    ];
    const list = buildTerminalList(
      { ...input({ specs, agents: { agent: claude("done") } }), live: (id) => id !== "cold" },
      "mgr",
      (id) => id === "t0",
    );
    expect(list).toHaveLength(50);
    expect(list[0]).toMatchObject({ pane: "t0", free: true });
    expect(list[1]).toMatchObject({ pane: "t1", free: false });
  });

  it("says when the stopped prompt came back", async () => {
    const host = fakeHost({ terminals: { a: fakeTerm(MENU) }, restored: true });
    expect(await handleRequest(host, req({ op: "interrupt", pane: "a" }))).toEqual({ result: "sent", restored: true });
  });
});
