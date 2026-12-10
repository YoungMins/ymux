# Agent Links Implementation Plan (plan 3 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents in linked canvas panels hold an explicitly started conversation: when a chained source agent ends a turn whose last line is `[ymux-reply: yes]`, its last answer is delivered, wrapped, to every subscriber over the arrows, up to a per-link round cap.

**Architecture:** A typed frontend event bus (`src/canvas/events.ts`) carries `agent-turn-ended` (from `applyAgents` for Claude hook leads, from the pane status machine for Codex), human input and tagged-queue deliveries. A pure `LinkRouter` decides; thin wiring reads the source's answer through a new guarded Rust command `canvas_last_answer` (a share_chat-independent reader in `remote/chat/last.rs`, reusing the chat vetting) and delivers through the existing prompt queue. Links are drawn on plan 2's `WorkspaceCanvas.overlay`.

**Tech Stack:** Rust (Tauri 2, serde_json, the existing `remote::chat` reader), vanilla TypeScript, vitest, SVG.

**Spec:** `docs/superpowers/specs/2026-12-09-canvas-agent-links-design.md` (its "Calls settled after the builder check" section and the router steps override earlier text).

## Global Constraints

- Plans 1 and 2 are merged first; this plan only adds to their result (see "Depends on").
- Rule 16: `canvas_last_answer` starts with `guard_local(&webview, &request, "canvas_last_answer")?;` and is registered in `src-tauri/src/main.rs`'s `generate_handler!` (the `ipc_guard` test then covers it).
- Rule 19: the transcript reader stays in `remote/chat` (new submodule `chat/last.rs`); it opens files only through the existing `resolve` / `open` vetting. The remote `chat` / `image` paths keep their own `share_chat` / `share_images` checks; `canvas_last_answer` never reads `RemoteConfig`.
- Rule 17 spirit: the answer text is cleaned (control/format chars) but **not** redacted, so it must never leave the machine: it goes only to the `main` page and into a local PTY. Never log it, never put it in an activity record, a webhook, a remote reply or an audit line.
- Answer size cap: 32 KiB (32 768 bytes of UTF-8) including the truncation marker.
- Retry: when the newest answer is not newer than the turn's start, the frontend asks again every 300 ms for up to 3 s, then gives up silently: the link badge says "no answer" (an unbound Codex source: "waiting for session"), the chain stays as it is and the pane's next turn end reads again. Nothing is forwarded without `yes`, so this cannot loop.
- `max_rounds` default 10; a link's counter counts deliveries on that link in the current chain (per link per chain).
- A chain starts only from "Start conversation with linked agents" (panel/terminal context menu, palette). A turn end of a pane not in a chain forwards nothing.
- Every hop needs `[ymux-reply: yes…]` on the last non-empty line; `no`, missing or malformed stops and ends the chain. `to="…"` is parsed and ignored.
- Rule 7: every user-visible string in all 13 languages, as a row table in `src/i18n/linkStrings.ts` (like `remoteStrings.ts`). The protocol copy typed into agents (wrapper, rules block) is English and is NOT translated.
- No new keybinding (rule 6 is not triggered); palette commands have no `keybinding`.
- No new dependency (npm or cargo).
- Rule 1: the new command module `src-tauri/src/links.rs` and `src-tauri/src/remote/locate.rs` are `#[cfg(feature = "desktop")]`; `chat/last.rs` is pure and runs on Linux CI.
- CLAUDE.md: add `links.rs` and `remote/locate.rs` to the structure tree and rule 1's gated list, `src/canvas/` link files to the `src/canvas/` entry, and one sentence to rule 19 saying `chat::last` serves the local canvas without `share_chat`.
- Owner rule: before each task's commit, run the `codex-review:code` skill once on the task's diff (also asking whether the tests are proportionate); end commit messages with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Depends on (plans 1 and 2, merged first)

Plan 1 (`2026-12-09-1-remove-office-view.md`):
- `src/ui/pointerDrag.ts`: `followPointer(move, end): () => void`, `swallowNextClick()`.
- `src/workspace/agentTiming.ts`: `turnTransitions(prev: AgentSnapshot, next: AgentSnapshot): TurnTransition[]` (`{ id, before, after }`, one per pane whose `lead?.status` differs) and `AgentClocks`. Plan 1's `applyAgents` calls `noteAgentTransitions(prev, next)` before `this._agents = next` and deliberately does not iterate `turnTransitions` yet; Task 2 here adds that consumer.
- `src/terminal/menuDetect.ts` (menu detection; this plan does not touch it).
- `sendToPane(..., origin?: SendOrigin, ...)` keeps `origin` (`SendOrigin { from: Uuid | null; kind: "prompt" | "review" | "commit" }`, kept alive by `void origin;`). This plan does not call `sendToPane` (deliveries go through the prompt queue, never "user input") and leaves that parameter as plan 1 left it; it neither re-adds nor removes it.

Plan 2 (`2026-12-09-2-canvas-workspaces.md`):
- `src/types.ts`: `AgentLink { id; from; to; max_rounds; enabled }`, `Workspace.links?: AgentLink[]` (read as `ws.links ?? []`; persisted and carried by `merge_layouts_from`).
- `src/canvas/panels.ts`: `removePanel(ws, id)` already drops links with `from === id || to === id`; `panelSpecs(ws)`.
- `src/canvas/WorkspaceCanvas.ts`: `overlay: SVGSVGElement` (canvas-local screen px, `pointer-events: none`), `toolbar: HTMLElement`, `panelFrame(id): HTMLElement | null`, `panelRect(id): Rect | null` (canvas-local SCREEN rect as drawn), `worldToScreen` / `screenToWorld`, `hitTestPanel(clientX, clientY): Uuid | null`, `onViewChange(cb: (v: CanvasView) => void)`, `onGeometryChange(cb)` (move, resize, add, remove, raise, fullscreen), `viewportCenterWorld()`, `ensureVisible(id)`, `fullscreenId()` / `setFullscreen(id)`, `dispose()`. `Rect` is from `src/canvas/geometry.ts`.
- `src/canvas/panelMenu.ts`: `registerPanelMenu(provider: (paneId: Uuid) => ContextMenuEntry[]): () => void`; the entries show in both the panel title menu (`showPanelFrameMenu`) and the terminal context menu (`showPaneContextMenu` already appends `panelMenuEntries(paneId)`).
- `WorkspaceManager.canvasFor(wsId): WorkspaceCanvas | undefined`, `onCanvasCreated(cb: (wsId, canvas) => void): () => void` (fires for existing canvases on subscribe).

## Review Focus

- An answer whose tag line is decorated (`` `[ymux-reply: yes]` ``, `**[ymux-reply: yes]**`) or followed by blank lines: blank lines are skipped; one pair of surrounding backticks or `**` is tolerated; anything else is "malformed" and stops (Task 1 test `decorated_tags`).
- One answer, two turn-end signals (Claude `done` then `idle`; Codex inferred `done` revoked to `running` then `done` again): it is forwarded once (Task 6 test `same_answer_is_forwarded_once`).
- Stop all / a link disabled / a panel closed while a delivery waits in the subscriber's queue: nothing is delivered afterwards and nothing throws (Task 3 test `dropTagged_skips_the_item_being_delivered`, Task 6 test `stop_all_ends_every_chain_and_ignores_late_deliveries`).
- An answer over 32 KiB with multi-byte characters at the cut: valid UTF-8, the protocol line survives so the chain can continue (Task 4 test `long_answer_keeps_its_last_line`).
- A source title containing `"` or a newline: the `[ymux-msg …]` header stays one parseable line (Task 1 test `title_is_sanitised`).

---
### Task 1: Conversation protocol (wrapper, rules, reply parser)

**Files:**
- Create: `src/canvas/linkProtocol.ts`
- Test: `src/canvas/linkProtocol.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `export const RULES_BLOCK: string`
  - `export function wrapDelivery(m: { sourceTitle: string; round: number; linkId: string; body: string }): string`
  - `export function withRules(prompt: string): string` (chain-start prompt: `prompt.trimEnd() + "\n\n" + RULES_BLOCK`)
  - `export type ReplyVerdict = { verdict: "yes" | "no"; to: string | null } | { verdict: "missing" } | { verdict: "malformed" }`
  - `export function parseReply(answer: string): ReplyVerdict`
  - `export function stripReplyLine(answer: string): string`

Exact copy (spec, verbatim; lines joined by `\n`):

```
RULES_BLOCK =
(ymux protocol) This message came from another agent. Answer it. End your
answer with exactly one line: [ymux-reply: yes] if you want the other agent
to answer you, or [ymux-reply: no] if the exchange is finished.

wrapDelivery =
[ymux-msg from="<title>" round=<n> link=<link id>]
<body>
[/ymux-msg]
<RULES_BLOCK>
```

Parser rule: take the last line whose `trim()` is non-empty; strip one surrounding pair of `` ` `` or `**`; it is a protocol line when it starts with `[ymux-reply`. Then it must match `/^\[ymux-reply:\s*(yes|no)(?:\s+to="([^"\n]*)")?\s*\]$/` (lowercase only) to be `yes`/`no`, else `malformed`. No protocol line at the end = `missing` (a tag on an earlier line counts as missing). `stripReplyLine` removes that last line only when it is a protocol line (any verdict), then `trimEnd()`s.

- [ ] **Step 1: Write the failing tests**

```ts
describe("parseReply", () => {
  it("yes_and_no", () => {
    expect(parseReply("Done.\n[ymux-reply: yes]")).toEqual({ verdict: "yes", to: null });
    expect(parseReply("Done.\n[ymux-reply: no]\n\n  ")).toEqual({ verdict: "no", to: null });
  });
  it("to_is_parsed", () => {
    expect(parseReply('x\n[ymux-reply: yes to="Reviewer"]')).toEqual({ verdict: "yes", to: "Reviewer" });
  });
  it("missing_and_not_last", () => {
    expect(parseReply("Done.")).toEqual({ verdict: "missing" });
    expect(parseReply("[ymux-reply: yes]\nmore text")).toEqual({ verdict: "missing" });
    expect(parseReply("")).toEqual({ verdict: "missing" });
  });
  it("malformed", () => {
    for (const l of ["[ymux-reply: maybe]", "[ymux-reply yes]", "[ymux-reply: YES]", "[ymux-reply: yes"])
      expect(parseReply(`a\n${l}`)).toEqual({ verdict: "malformed" });
  });
  it("decorated_tags", () => {
    expect(parseReply("a\n`[ymux-reply: yes]`")).toEqual({ verdict: "yes", to: null });
    expect(parseReply("a\n**[ymux-reply: no]**")).toEqual({ verdict: "no", to: null });
    expect(parseReply("a\n> [ymux-reply: yes]")).toEqual({ verdict: "missing" });
  });
});
it("stripReplyLine", () => {
  expect(stripReplyLine("Answer\n\n[ymux-reply: yes]\n")).toBe("Answer");
  expect(stripReplyLine("Answer\n[ymux-reply: maybe]")).toBe("Answer");
  expect(stripReplyLine("Answer only")).toBe("Answer only");
});
it("wrapDelivery_exact", () => {
  expect(wrapDelivery({ sourceTitle: "Impl", round: 2, linkId: "L1", body: "Hi" })).toBe(
    `[ymux-msg from="Impl" round=2 link=L1]\nHi\n[/ymux-msg]\n${RULES_BLOCK}`,
  );
});
it("title_is_sanitised", () => {
  const w = wrapDelivery({ sourceTitle: 'a"b\nc', round: 1, linkId: "L", body: "x" });
  expect(w.split("\n")[0]).toBe(`[ymux-msg from="a'b c" round=1 link=L]`);
});
it("withRules", () => {
  expect(withRules("Discuss X  \n")).toBe(`Discuss X\n\n${RULES_BLOCK}`);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/canvas/linkProtocol.test.ts`
Expected: FAIL, module `./linkProtocol` not found.

- [ ] **Step 3: Implement `src/canvas/linkProtocol.ts`** with the exports above. Title sanitising: `"` → `'`, any run of CR/LF → one space, trimmed.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run src/canvas/linkProtocol.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit** (after `codex-review:code`)

```bash
git add src/canvas/linkProtocol.ts src/canvas/linkProtocol.test.ts
git commit -m "Links: conversation protocol wrapper and reply parser"
```

### Task 2: Pane event bus and turn-end detection

**Files:**
- Create: `src/canvas/events.ts`, `src/canvas/turnEnd.ts`
- Modify: `src/workspace/WorkspaceManager.ts` (`applyAgents` / plan 1's `noteAgentTransitions`; the terminal options block ~:975-1015: `onUserInput`, `onUserPaste`, `onStatusChange`)
- Test: `src/canvas/events.test.ts`, `src/canvas/turnEnd.test.ts`

**Interfaces:**
- Consumes: `AgentSnapshot`, `Agent` (`src/types.ts`), `PaneStatus` (`src/terminal/paneStatus.ts`), `turnTransitions` (plan 1, `src/workspace/agentTiming.ts`).
- Produces (`src/canvas/events.ts`):
  ```ts
  export type PaneEvent =
    | { kind: "agent-turn-ended"; paneId: Uuid; agent: string; at: number }
    | { kind: "user-input"; paneId: Uuid; at: number }
    | { kind: "tagged-prompt-delivered"; paneId: Uuid; tag: string; sent: boolean; at: number };
    // future: "agent-waiting", "process-exited", "output-matched"
  export type PaneEventKind = PaneEvent["kind"];
  export class PaneEventBus {
    subscribe<K extends PaneEventKind>(kind: K, h: (e: Extract<PaneEvent, { kind: K }>) => void): () => void;
    emit(e: PaneEvent): void;   // a throwing handler is caught (console.error) and the rest still run
  }
  export const paneEvents: PaneEventBus;
  ```
- Produces (`src/canvas/turnEnd.ts`):
  - `export function claudeTurnEnds(prev: AgentSnapshot, next: AgentSnapshot): { paneId: Uuid; agent: string }[]`: built on `turnTransitions(prev, next)`: keeps entries with `before === "working"` and `after` `done` or `idle`, whose lead has `source === "hook"` in both snapshots (the detector, not a second status diff).
  - `export function codexTurnEnded(prev: PaneStatus, next: PaneStatus, lead: Agent | null | undefined, dialog: boolean): boolean`: `!dialog && lead.kind === "codex" && lead.source === "process" && prev === "running" && (next === "done" || next === "attention")` (attention counts as done for a process lead, like `remoteModel.reportedStatus`; a Codex approval prompt also goes quiet, and `dialog` keeps it from counting as a turn end). A delivery's Enter moves the pane to `running`: `submitAfterPaste` calls `noteSubmit()` → `markSubmit()` (`TerminalPane.ts:1112-1115`, :1216).

- [ ] **Step 1: Write the failing tests**

```ts
// events.test.ts
it("delivers_by_kind_and_unsubscribes", () => {
  const bus = new PaneEventBus(); const got: string[] = [];
  const off = bus.subscribe("agent-turn-ended", (e) => got.push(e.paneId));
  bus.subscribe("user-input", () => got.push("input"));
  bus.emit({ kind: "agent-turn-ended", paneId: "p", agent: "claude", at: 1 });
  off();
  bus.emit({ kind: "agent-turn-ended", paneId: "q", agent: "claude", at: 2 });
  expect(got).toEqual(["p"]);
});
it("a_throwing_handler_does_not_stop_others", () => {
  const bus = new PaneEventBus(); let ran = false;
  bus.subscribe("user-input", () => { throw new Error("x"); });
  bus.subscribe("user-input", () => { ran = true; });
  bus.emit({ kind: "user-input", paneId: "p", at: 1 });
  expect(ran).toBe(true);
});
// turnEnd.test.ts  (lead(kind, status, source) builds a PaneAgents)
it("claude_working_to_done_or_idle", () => {
  const prev = { a: lead("claude", "working", "hook"), b: lead("claude", "working", "hook"), c: lead("claude", "done", "hook") };
  const next = { a: lead("claude", "done", "hook"), b: lead("claude", "idle", "hook"), c: lead("claude", "idle", "hook") };
  expect(claudeTurnEnds(prev, next).map((x) => x.paneId).sort()).toEqual(["a", "b"]);
});
it("claude_ignores_waiting_process_leads_and_vanished_panes", () => {
  expect(claudeTurnEnds({ a: lead("claude", "working", "hook") }, { a: lead("claude", "waiting", "hook") })).toEqual([]);
  expect(claudeTurnEnds({ a: lead("codex", "working", "process") }, { a: lead("codex", "done", "process") })).toEqual([]);
  expect(claudeTurnEnds({ a: lead("claude", "working", "hook") }, {})).toEqual([]);
});
it("codex_turn_end_from_pane_status", () => {
  const cx = { kind: "codex", status: "idle", source: "process", tool: null } as const;
  expect(codexTurnEnded("running", "done", cx, false)).toBe(true);
  expect(codexTurnEnded("running", "attention", cx, false)).toBe(true);
  expect(codexTurnEnded("running", "done", cx, true)).toBe(false);   // approval prompt on screen
  expect(codexTurnEnded("done", "attention", cx, false)).toBe(false);
  expect(codexTurnEnded("running", "done", { ...cx, kind: "gemini" }, false)).toBe(false);
  expect(codexTurnEnded("running", "done", null, false)).toBe(false);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/canvas/events.test.ts src/canvas/turnEnd.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement both modules.**

- [ ] **Step 4: Wire the emit sites in `WorkspaceManager.ts`**
  - `applyAgents`: next to plan 1's `this.noteAgentTransitions(this._agents, next)` (before `this._agents = next`), `for (const e of claudeTurnEnds(this._agents, next)) paneEvents.emit({ kind: "agent-turn-ended", paneId: e.paneId, agent: e.agent, at: Date.now() })`.
  - `onStatusChange`: read the previous value with `this.paneStatus.get(spec.id) ?? "idle"` *before* the existing `this.paneStatus.set(...)`; if `codexTurnEnded(prev, status, this._agents[spec.id]?.lead, dialog)` with `dialog = this.rawDialog(spec.id, Date.now())` (the existing private raw dialog read, ~:3025, the one `remoteDialogs` is fed with; `this` is the manager, the pane is `this.findPaneById(spec.id)`) emit `agent-turn-ended` with `agent: "codex"`.
  - `onUserInput` / `onUserPaste`: keep the broadcast mirror and also `paneEvents.emit({ kind: "user-input", paneId: spec.id, at: Date.now() })`. (`pasteText`, used by the queue, does not go through either callback, so deliveries are never "user input".)

- [ ] **Step 5: Run tests and type check**

Run: `npx vitest run src/canvas/ src/workspace/ && npx tsc --noEmit`
Expected: PASS, no type errors.

- [ ] **Step 6: Commit** (after `codex-review:code`)

```bash
git add src/canvas/events.ts src/canvas/events.test.ts src/canvas/turnEnd.ts src/canvas/turnEnd.test.ts src/workspace/WorkspaceManager.ts
git commit -m "Canvas: pane event bus with agent turn-end events"
```

### Task 3: Tagged prompts in the prompt queue

Link deliveries use the existing queue (its `claim` needs phase `ready`, i.e. not `working`/`waiting`, no dialog, user not typing), not `sendToPane` (which would paste into a working agent). The router must learn when *its* prompt went in, so items can carry a tag.

**Files:**
- Modify: `src/workspace/promptQueue.ts:59-183` (`Entry.items`, `add`, `list`, `settle`, new `dropTagged`)
- Modify: `src/workspace/WorkspaceManager.ts` (`deliverQueued` ~:3123-3154; new public `enqueueTagged`, `dropTaggedPrompts`)
- Test: `src/workspace/promptQueue.test.ts` (extend)

**Interfaces:**
- Consumes: `paneEvents` (Task 2).
- Produces:
  - `PromptQueues.add(id: Uuid, text: string, tag?: string): number` (unchanged result; `list()` still returns `readonly string[]` of texts)
  - `PromptQueues.settle(id, outcome, now, sent = true): string | undefined`: the tag of the item consumed by a `delivered` outcome, else `undefined`
  - `PromptQueues.dropTagged(pred: (tag: string) => boolean): Uuid[]`: removes matching tagged items that are not mid-delivery; returns the panes changed
  - `WorkspaceManager.enqueueTagged(paneId: Uuid, text: string, tag: string): boolean` (`add` ≥ 0, then `queueChanged` + `pumpQueue`; `false` when not a terminal or the queue is full)
  - `WorkspaceManager.dropTaggedPrompts(pred: (tag: string) => boolean): void` (calls `queueChanged` for each pane returned)
  - `deliverQueued` emits `{ kind: "tagged-prompt-delivered", paneId, tag, sent: entered, at: Date.now() }` when `settle` returned a tag.
  - `applyAgents` also calls `this.promptQueues.observe(id, this.queuePhaseOf(id))` for every pane in `next` (a no-op for panes without an entry). Today `observe` runs only inside `claim`, so a subscriber whose queue was empty while it worked keeps `awaitWork` and the next hop waits `REARM_MS` (20 s).

- [ ] **Step 1: Write the failing tests**

```ts
it("settle_returns_the_tag_of_the_delivered_item", () => {
  const q = new PromptQueues();
  q.add("p", "hello", "link:c1:L1:p"); q.add("p", "plain");
  expect(q.claim("p", "ready", () => false, 0)).toBe("hello");
  expect(q.settle("p", "delivered", 1)).toBe("link:c1:L1:p");
  expect(q.list("p")).toEqual(["plain"]);
});
it("retry_returns_no_tag", () => {
  const q = new PromptQueues(); q.add("p", "x", "t");
  q.claim("p", "ready", () => false, 0);
  expect(q.settle("p", "retry", 1)).toBeUndefined();
});
it("dropTagged_skips_the_item_being_delivered", () => {
  const q = new PromptQueues();
  q.add("p", "a", "link:1"); q.add("p", "b", "link:2"); q.add("p", "c");
  q.claim("p", "ready", () => false, 0);            // "a" is pending
  expect(q.dropTagged((t) => t.startsWith("link:"))).toEqual(["p"]);
  expect(q.list("p")).toEqual(["a", "c"]);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/workspace/promptQueue.test.ts`
Expected: FAIL (`settle` returns undefined / `dropTagged` is not a function).

- [ ] **Step 3: Implement**: items become `{ text: string; tag?: string }[]` internally; `remove`, `clear`, `claim` keep their behaviour; then the two WorkspaceManager methods and the emit in `deliverQueued`'s `finally` (use the tag `settle` returns).

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/workspace/ && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit** (after `codex-review:code`)

```bash
git add src/workspace/promptQueue.ts src/workspace/promptQueue.test.ts src/workspace/WorkspaceManager.ts
git commit -m "Prompt queue: tagged items report their delivery"
```

### Task 4: `chat::last`: the last answer of the latest turn (pure Rust)

**Files:**
- Create: `src-tauri/src/remote/chat/last.rs` (declared `pub mod last;` next to `pub mod json; pub mod pics;` at `src-tauri/src/remote/chat.rs:44-45`)
- Modify: `src-tauri/src/remote/clip.rs:100` (`fn clean_chat` → `pub(crate) fn clean_chat`)
- Test: `src-tauri/src/remote/chat/last_tests.rs` (declared `#[cfg(test)] mod last_tests;` in `chat.rs` beside `mod tests;` at :1673, so the file sits in `chat/`; it starts `use super::*; use super::last::*;` and follows `chat/tests.rs`'s style: `json!` lines, `TempDir`, `SID`)

**Interfaces:**
- Consumes (private items of the parent `chat` module, visible to a child module): `resolve`, `Resolved`, `Binding`, `Src` (`new`, `raw`, `last_complete_end`), `claude_raw`, `codex_raw`, `Raw`, `json::parse_with`, `json::NODE_MAX`, `rfc3339_ms`, `MAX_LINE`, `MAX_READ`; `clip::clean_chat`.
- Produces:
  ```rust
  pub const ANSWER_MAX: usize = 32 * 1024;                       // bytes, marker included
  pub const TRUNCATED: &str = "\n[… answer truncated by ymux …]\n";
  #[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
  #[serde(tag = "kind", rename_all = "snake_case")]
  pub enum LastAnswer {
      Answer { text: String, at_ms: u64, id: String, truncated: bool },
      Stale,     // no final answer newer than since_ms yet (or a read error: the caller retries)
      None,      // located, but nothing may be read (no file, refused by the vetting)
      Unbound,   // the pane has no servable agent record (set by the command, never here)
  }
  pub fn last_answer(b: &Binding<'_>, root: &Path, pane_cwd: &str, since_ms: u64,
                     cached: &mut Option<PathBuf>) -> LastAnswer
  pub(crate) fn cap_answer(text: &str) -> (String, bool)
  ```

Algorithm (not determined by the signature):
1. `resolve(b, root, pane_cwd, cached)`: `Nothing` → `None`, `Io` → `Stale`, `Open(o)` → continue with a `Src` over the handle (never reopen by path).
2. From `last_complete_end()`, walk complete lines backwards, reading at most `MAX_READ` bytes in total. A line longer than `MAX_LINE` is not parsed and ends the walk (it is a picture or a tool payload, i.e. not assistant text).
3. Per line: parse with `json::parse_with(line, json::NODE_MAX)`; items = `claude_raw` / `codex_raw` with `images = false`, mapped to `(role, text)` where `Raw::Text(role, t, _)` → `(role, clean_chat(&t))`, `Raw::Tool(..)` / `Raw::ToolPics(..)` → `("tool", "")`; drop items whose text is blank, except tool items. A line with no items is skipped.
4. Walking items newest first: collect `assistant` items into the run; the first `user` or `tool` item stops the walk. The run (oldest first, joined by `"\n\n"`) is the answer; `at_ms` = the newest item's line `timestamp` (`rfc3339_ms`, 0 if absent); `id` = `"<line offset>.<item index within the line>"` of the newest item (same numbering as chat item ids).
5. Empty run, or `at_ms < since_ms`, or `at_ms == 0` → `Stale`. Else `Answer` with `cap_answer`.
6. `cap_answer`: unchanged when `text.len() <= ANSWER_MAX`. Otherwise keep the last non-empty line `L` (dropped if over 1024 bytes), take the longest prefix ending on a char boundary of at most `ANSWER_MAX - TRUNCATED.len() - L.len()` bytes, and return `prefix + TRUNCATED + L`, `true`. (The protocol tag lives on the last line; cutting the tail would stop every long chain.)

- [ ] **Step 1: Write the failing tests** (`last_tests.rs`; `claude_user`, `claude_assistant(text, ts)`, `claude_tool_use(ts)`, `codex_msg(role, text, ts)` are local `json!` helpers; timestamps as RFC 3339 so `ms("…")` = `rfc3339_ms`)

```rust
#[test] fn claude_last_answer_is_the_trailing_assistant_run() {
    // user, assistant "Let me look", tool_use, tool_result, assistant "Part 1", assistant "Part 2\n[ymux-reply: yes]"
    // -> Answer { text: "Part 1\n\nPart 2\n[ymux-reply: yes]", at_ms: ms(T_LAST), id: "<offset of last line>.0", truncated: false }
}
#[test] fn claude_answer_older_than_since_is_stale() {
    // same file, since_ms = ms(T_LAST) + 1 -> Stale
}
#[test] fn turn_still_running_is_stale() {
    // last item is a tool_use -> Stale
}
#[test] fn codex_rollout_last_answer() {
    // session_meta, response_item user "Q", response_item assistant output_text "A1",
    // function_call, assistant output_text "Final\n[ymux-reply: no]"
    // -> Answer { text: "Final\n[ymux-reply: no]", .. }
}
#[test] fn text_is_cleaned_not_redacted() {
    // assistant text with a value `activity::redact` masks (pick one from its tests) plus "\r\nnext\u{200b}"
    // -> the value is still there verbatim, CRLF became LF, the zero-width space is gone
}
#[test] fn unfinished_last_line_is_ignored() {
    // last line without a trailing newline is not read: the previous complete answer is returned
}
#[test] fn refused_file_is_none() {
    // Binding whose session file does not exist under root -> LastAnswer::None
}
#[test] fn long_answer_keeps_its_last_line() {
    let body = "é".repeat(20_000) + "\n[ymux-reply: yes]";   // 40 000+ bytes
    let (t, cut) = cap_answer(&body);
    assert!(cut && t.len() <= ANSWER_MAX);
    assert!(t.ends_with("\n[ymux-reply: yes]") && t.contains(TRUNCATED));
    assert!(std::str::from_utf8(t.as_bytes()).is_ok());
    assert_eq!(cap_answer("short"), ("short".to_string(), false));
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd src-tauri && cargo test --no-default-features --lib -p ymux remote::chat::last`
Expected: FAIL to compile (`last_answer` not found).

- [ ] **Step 3: Implement `last.rs`** per the algorithm. Nothing may panic: offsets saturating, no text slicing except at `is_char_boundary`.

- [ ] **Step 4: Run tests**

Run: `cd src-tauri && cargo test --no-default-features --lib -p ymux remote::chat`
Expected: PASS (the existing `chat` tests still pass).

- [ ] **Step 5: Commit** (after `codex-review:code`)

```bash
git add src-tauri/src/remote/chat.rs src-tauri/src/remote/chat/last.rs src-tauri/src/remote/chat/last_tests.rs src-tauri/src/remote/clip.rs
git commit -m "Remote chat: read a pane's last answer for the canvas, unredacted"
```

### Task 5: `canvas_last_answer` command and the shared transcript locator

**Files:**
- Create: `src-tauri/src/remote/locate.rs` (`#[cfg(feature = "desktop")] pub mod locate;` in `src-tauri/src/remote/mod.rs` next to `pub mod runtime;` at :39-40)
- Create: `src-tauri/src/links.rs` (`#[cfg(feature = "desktop")] pub mod links;` in `src-tauri/src/lib.rs`, with a comment like its neighbours)
- Modify: `src-tauri/src/remote/runtime.rs:159-232` (`struct Located`, `impl Located`, `TauriHost::locate` move out; `TauriHost::chat` / `image` call the shared function)
- Modify: `src-tauri/src/main.rs:249-283` (register `ymux_lib::links::canvas_last_answer`)
- Modify: `src/ipc/bridge.ts` (`canvasApi`), `src/types.ts` (`LastAnswerReply`)
- Modify: `CLAUDE.md` (structure tree, rule 1 list, rule 19 sentence; see Global Constraints)

**Interfaces:**
- Consumes: `chat::last::{last_answer, LastAnswer}` (Task 4).
- Produces:
  - `pub struct Located { pub id: Uuid, pub agent, pub session_id, pub record_cwd, pub source, pub root, pub pane_cwd, pub key: PathKey }` + `fn binding(&self) -> chat::Binding<'_>` (moved verbatim, fields made `pub(crate)`; `PathKey` moves with it)
  - `pub(crate) fn locate_pane(app: &AppHandle, pane: &str) -> Option<Located>`: the body of today's `TauriHost::locate` minus the `self.paths` eviction. `TauriHost::locate` becomes: call `locate_pane`; when it returns `None` and the pane id parses and `!state.pty.has(id)`, `self.paths.lock().remove(&id)`.
  - ```rust
    #[tauri::command]
    pub async fn canvas_last_answer(webview: Webview, request: Request<'_>, app: AppHandle,
                                    pane_id: String, since_ms: u64) -> YmuxResult<LastAnswer>
    ```
    `guard_local` first; then `tauri::async_runtime::spawn_blocking` (same pattern as `commands::resolve_paths`): `locate_pane` `None` → `LastAnswer::Unbound`, else `last_answer(&l.binding(), &l.root, &l.pane_cwd, since_ms, &mut None)`. A join error maps to `LastAnswer::Stale`. No `RemoteConfig` read, no logging of the text.
  - TS: `export type LastAnswerReply = { kind: "answer"; text: string; at_ms: number; id: string; truncated: boolean } | { kind: "stale" } | { kind: "none" } | { kind: "unbound" };`
  - TS: `export const canvasApi = { lastAnswer: (paneId: Uuid, sinceMs: number): Promise<LastAnswerReply> => call("canvas_last_answer", { paneId, sinceMs }) };`

- [ ] **Step 1: Refactor `locate` out of `TauriHost`** (no behaviour change) and run the remote tests

Run: `cd src-tauri && cargo test --no-default-features --lib -p ymux remote && cargo check -p ymux`
Expected: PASS; desktop build compiles.

- [ ] **Step 2: Add `links.rs` with the command, register it in `main.rs`**

- [ ] **Step 3: Run the guard test and the gates**

Run: `cd src-tauri && cargo test --no-default-features --lib -p ymux ipc_guard && cargo check --no-default-features --lib --tests -p ymux && cargo check -p ymux && cargo clippy --workspace -- -D warnings`
Expected: PASS (`every_registered_command_starts_with_a_guard` covers `canvas_last_answer`), no warnings.

- [ ] **Step 4: Add `LastAnswerReply` and `canvasApi`; type check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Update CLAUDE.md** (structure entries for `links.rs`, `remote/locate.rs`; rule 1's gated list; rule 19: "`chat::last` (`canvas_last_answer`) serves the local canvas the same vetted file, cleaned but not redacted, independent of `share_chat`; its text never leaves the machine").

- [ ] **Step 6: Commit** (after `codex-review:code`)

```bash
git add src-tauri/src/remote/locate.rs src-tauri/src/remote/mod.rs src-tauri/src/remote/runtime.rs src-tauri/src/links.rs src-tauri/src/lib.rs src-tauri/src/main.rs src/ipc/bridge.ts src/types.ts CLAUDE.md
git commit -m "Canvas: guarded canvas_last_answer command over the shared transcript locator"
```

### Task 6: Link model and router decisions (pure)

**Files:**
- Create: `src/canvas/linkModel.ts`, `src/canvas/linkRouter.ts`
- Test: `src/canvas/linkModel.test.ts`, `src/canvas/linkRouter.test.ts`

**Interfaces:**
- Consumes: `AgentLink` (plan 2, `src/types.ts`), `LastAnswerReply` (Task 5), `wrapDelivery`, `withRules`, `parseReply`, `stripReplyLine` (Task 1).
- Produces (`linkModel.ts`):
  - `export const DEFAULT_MAX_ROUNDS = 10; export const MAX_ROUNDS_LIMIT = 99;`
  - `export type LinkRefusal = "self" | "duplicate" | "not-terminal";`
  - `export function linkRefusal(links: readonly AgentLink[], from: Uuid, to: Uuid, isTerminal: (id: Uuid) => boolean): LinkRefusal | null` (the reverse direction is not a duplicate: bidirectional = two links)
  - `export function withLink(links, from, to, id: string): AgentLink[]` (`max_rounds: DEFAULT_MAX_ROUNDS, enabled: true`)
  - `export function withoutLink(links, id: string): AgentLink[]`
  - `export function patchLink(links, id: string, patch: { enabled?: boolean; max_rounds?: number }): AgentLink[]` (`max_rounds` rounded and clamped to 1..`MAX_ROUNDS_LIMIT`)
  - `export function outgoing(links, paneId: Uuid): AgentLink[]` (enabled links with `from === paneId`)
- Produces (`linkRouter.ts`):
  ```ts
  export type LinkState = "idle" | "in-flight" | "capped" | "no-answer" | "waiting-session" | "stopped";
  export interface LinkView { rounds: number; state: LinkState }
  export interface Delivery { linkId: string; to: Uuid; text: string; tag: string }
  export type TurnPlan = { read: false } | { read: true; sinceMs: number };
  export type StopReason = "no" | "missing" | "malformed" | "capped" | "no-answer" | "unbound" | "left";
  export type AnswerOutcome = { kind: "deliver"; deliveries: Delivery[] } | { kind: "stop"; reason: StopReason };
  export class LinkRouter {
    constructor(newId: () => string);
    static isLinkTag(tag: string): boolean;                 // tag.startsWith("link:")
    start(paneId: Uuid, prompt: string, links: readonly AgentLink[]): { text: string; tag: string };
    delivered(tag: string, sent: boolean, now: number): void;
    turnEnded(paneId: Uuid, links: readonly AgentLink[]): TurnPlan;
    answer(paneId: Uuid, reply: LastAnswerReply, links: readonly AgentLink[], titleOf: (id: Uuid) => string): AnswerOutcome;
    humanInput(paneId: Uuid): void;
    endChainOf(paneId: Uuid, state?: LinkState): void;      // a link stopped/deleted, a panel removed
    stopAll(): void;
    resetRounds(linkId: string): void;
    forgetPane(paneId: Uuid): void;
    inChain(paneId: Uuid): boolean;
    liveTag(tag: string): boolean;                          // the tag's chain still runs
    view(linkId: string): LinkView;                         // { rounds: 0, state: "idle" } when unknown
    onChange(cb: () => void): () => void;
  }
  ```

Decisions the tests pin (the state is: chains `{ id, members }`, per-pane `sentAt` (when its current prompt went in) and `forwardedAt`, a `reading` set, per-link `rounds` and `state`):
- Tag format `link:<chainId>:<linkId | "start">:<toPaneId>`; `newId()` never contains `:`.
- `start`: ends the pane's previous chain, opens a new one with the pane as member, resets `rounds`/`state` of every link passed (the workspace's), returns `{ text: withRules(prompt), tag }`.
- `delivered`: ignored unless the tag's chain is live. `sent === false` (pasted, Enter withheld) ends the chain. Otherwise the target joins the chain, `sentAt[to] = now`, the link's `in-flight` becomes `idle`.
- `turnEnded`: `read: true` only when the pane is in a live chain, has at least one `outgoing` link, is not already `reading`, and `sentAt > forwardedAt` (it received a prompt since it last forwarded: a second turn-end signal for the same answer reads nothing). `sinceMs = sentAt` (the time its turn's prompt went in; the transcript's final line is written before the Stop hook, so the turn-end time would make every answer stale). Marks `reading`.
- `answer`: clears `reading`. Pane no longer in a chain → `stop "left"`. `stale` / `none` → outgoing links `no-answer`, `unbound` → `waiting-session`; in both cases the chain stays, `forwardedAt` is unchanged (the next turn end reads again) and the outcome is `stop` with that reason (nothing forwarded). `answer` → `forwardedAt = sentAt` (this prompt is used up); verdict not `yes` → chain ends with that reason; else per outgoing link: `rounds >= max_rounds` → `capped`, skipped; else `rounds += 1`, `in-flight`, delivery `wrapDelivery({ sourceTitle: titleOf(pane), round: rounds, linkId, body: stripReplyLine(text) })`. No delivery at all → chain ends, `stop "capped"`.
- Ending a chain removes every member (the whole chain, not just a pair) and leaves rounds as they are (the badge keeps the final count until the next start, a reset, or human input).
- `humanInput`: removes the pane from its chain, resets `rounds` to 0 and `state` to `idle` for every link touching it.
- `stopAll`: ends every chain; links in `in-flight` become `stopped`.

- [ ] **Step 1: Write the failing tests**

```ts
// linkModel.test.ts
it("refuses_self_duplicate_and_non_terminal", () => {
  const links = withLink([], "a", "b", "L1");
  const term = (id: string) => id !== "f";
  expect(linkRefusal(links, "a", "a", term)).toBe("self");
  expect(linkRefusal(links, "a", "b", term)).toBe("duplicate");
  expect(linkRefusal(links, "b", "a", term)).toBeNull();
  expect(linkRefusal(links, "a", "f", term)).toBe("not-terminal");
});
it("defaults_and_patch", () => {
  let l = withLink(withLink([], "a", "b", "L1"), "b", "a", "L2");
  expect(l[0]).toEqual({ id: "L1", from: "a", to: "b", max_rounds: 10, enabled: true });
  l = patchLink(l, "L1", { max_rounds: 0, enabled: false });
  expect(l[0]).toMatchObject({ max_rounds: 1, enabled: false });
  expect(patchLink(l, "L1", { max_rounds: 500 })[0].max_rounds).toBe(99);
  expect(outgoing(l, "a")).toEqual([]);
});

// linkRouter.test.ts: links A->B (L1) and B->A (L2); ans(text, at) = { kind: "answer", text, at_ms: at, id: `${at}.0`, truncated: false }
it("ordinary_turn_forwards_nothing", () => {
  expect(r.turnEnded("A", links)).toEqual({ read: false });
});
it("turn_end_before_the_start_prompt_went_in_is_ignored", () => {
  r.start("A", "Discuss", links);
  expect(r.turnEnded("A", links)).toEqual({ read: false });
});
it("first_hop_needs_yes_and_wraps", () => {
  const s = r.start("A", "Discuss", links);
  r.delivered(s.tag, true, 100);
  expect(r.turnEnded("A", links)).toEqual({ read: true, sinceMs: 100 });
  const out = r.answer("A", ans("Idea\n[ymux-reply: yes]", 150), links, () => "Impl");
  expect(out).toEqual({ kind: "deliver", deliveries: [expect.objectContaining({ linkId: "L1", to: "B" })] });
  const d = (out as { deliveries: Delivery[] }).deliveries[0];
  expect(d.text.startsWith('[ymux-msg from="Impl" round=1 link=L1]\nIdea\n[/ymux-msg]\n')).toBe(true);
  expect(r.view("L1")).toEqual({ rounds: 1, state: "in-flight" });
});
it("no_missing_malformed_end_the_whole_chain", () => {
  for (const [text, reason] of [["x\n[ymux-reply: no]", "no"], ["x", "missing"], ["x\n[ymux-reply: ok]", "malformed"]] as const) {
    // start A, deliver, B joins via a forwarded hop, then A answers `text`
    expect(runHopThenAnswer(text)).toEqual({ kind: "stop", reason });
    expect(r.inChain("A") || r.inChain("B")).toBe(false);
  }
});
it("same_answer_is_forwarded_once", () => {
  const s = r.start("A", "Go", links); r.delivered(s.tag, true, 100);
  r.turnEnded("A", links); r.answer("A", ans("x\n[ymux-reply: yes]", 150), links, () => "A");
  expect(r.turnEnded("A", links)).toEqual({ read: false });   // the done -> idle flip
});
it("cap_is_per_link_per_chain", () => {
  // L1.max_rounds = 2; bounce A<->B: A->B hops 1 and 2 deliver, the third A answer gives
  expect(third).toEqual({ kind: "stop", reason: "capped" });
  expect(r.view("L1")).toEqual({ rounds: 2, state: "capped" });
  expect(r.view("L2").rounds).toBe(2);                        // B->A counted on its own
});
it("disabled_link_does_not_forward", () => {
  const off = patchLink(links, "L1", { enabled: false });
  const s = r.start("A", "Go", off); r.delivered(s.tag, true, 1);
  expect(r.turnEnded("A", off)).toEqual({ read: false });
});
it("human_input_leaves_the_chain_and_resets_rounds", () => {
  // after one A->B hop delivered to B
  r.humanInput("B");
  expect(r.inChain("B")).toBe(false);
  expect(r.view("L1")).toEqual({ rounds: 0, state: "idle" });
  expect(r.turnEnded("B", links)).toEqual({ read: false });
});
it("stale_and_unbound_set_a_badge_and_keep_the_chain", () => {
  expect(answerAfterStart({ kind: "stale" })).toEqual({ kind: "stop", reason: "no-answer" });
  expect(r.view("L1").state).toBe("no-answer");
  expect(r.inChain("A")).toBe(true);
  expect(r.turnEnded("A", links)).toEqual({ read: true, sinceMs: 100 });   // reads again
  expect(r.answer("A", { kind: "unbound" }, links, () => "A")).toEqual({ kind: "stop", reason: "unbound" });
  expect(r.view("L1").state).toBe("waiting-session");
});
it("stop_all_ends_every_chain_and_ignores_late_deliveries", () => {
  // A forwarded to B with tag T, not yet delivered
  r.stopAll();
  expect(r.liveTag(T)).toBe(false);
  r.delivered(T, true, 500);
  expect(r.inChain("B")).toBe(false);
});
it("pasted_but_not_sent_ends_the_chain", () => {
  const s = r.start("A", "Go", links); r.delivered(s.tag, false, 1);
  expect(r.inChain("A")).toBe(false);
});
```

`runHopThenAnswer`, `answerAfterStart` and `third` are small helpers inside the test file built from the calls above.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/canvas/linkModel.test.ts src/canvas/linkRouter.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement both modules.**

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/canvas/`
Expected: PASS.

- [ ] **Step 5: Commit** (after `codex-review:code`)

```bash
git add src/canvas/linkModel.ts src/canvas/linkModel.test.ts src/canvas/linkRouter.ts src/canvas/linkRouter.test.ts
git commit -m "Links: link model and conversation router decisions"
```

### Task 7: Router wiring, start/stop commands and link storage operations

**Files:**
- Create: `src/canvas/linkWiring.ts`, `src/i18n/linkStrings.ts`
- Modify: `src/i18n/i18n.ts:1-5,88-93` (import and spread `linkStrings`)
- Modify: `src/workspace/WorkspaceManager.ts` (constructor: create the wiring; `forgetInbox`; new public methods below)
- Modify: `src/palette/commands.ts` (two commands after `workspace.broadcast`, ~:86-90)
- Test: `src/canvas/linkWiring.test.ts`, `src/i18n/i18n.test.ts` (one `it` for the `links.` prefix)

**Interfaces:**
- Consumes: `PaneEventBus`/`paneEvents` (Task 2), `enqueueTagged`/`dropTaggedPrompts` (Task 3), `canvasApi.lastAnswer` (Task 5), `LinkRouter` + link model (Task 6), `askText` (`src/ui/Dialog.ts:90`), `showToast`, `registerPanelMenu` (plan 2).
- Produces (`linkWiring.ts`):
  ```ts
  export interface LinkHost {
    linksOfPane(paneId: Uuid): readonly AgentLink[];   // the links of the pane's workspace
    titleOf(paneId: Uuid): string;
    enqueueTagged(paneId: Uuid, text: string, tag: string): boolean;
    dropTaggedPrompts(pred: (tag: string) => boolean): void;
    fetchAnswer(paneId: Uuid, sinceMs: number): Promise<LastAnswerReply>;
  }
  export const POLL_INTERVAL_MS = 300; export const POLL_TOTAL_MS = 3000;
  export async function pollAnswer(fetch: () => Promise<LastAnswerReply>, sleep: (ms: number) => Promise<void>): Promise<LastAnswerReply>;
  export interface LinkControl { readonly router: LinkRouter; start(paneId: Uuid, prompt: string): boolean; stopAll(): void; endChainOf(paneId: Uuid, state?: LinkState): void; dispose(): void }
  export function wireLinks(host: LinkHost, bus: PaneEventBus, router?: LinkRouter, sleep?: (ms: number) => Promise<void>): LinkControl;
  ```
  - `pollAnswer`: first reply that is not `stale` wins; a rejected fetch counts as `stale`; at most 11 fetches with a 300 ms sleep between (3 s), then `stale`.
  - `wireLinks` subscribes `agent-turn-ended` (→ `turnEnded`, `pollAnswer`, `answer`, `enqueueTagged` each delivery; a `false` enqueue ends that target's chain), `user-input` (→ `humanInput`), `tagged-prompt-delivered` (→ `delivered` for link tags). After every router call it runs `host.dropTaggedPrompts((t) => LinkRouter.isLinkTag(t) && !router.liveTag(t))`. `stopAll` = `router.stopAll()` + `dropTaggedPrompts(LinkRouter.isLinkTag)`. `start` enqueues the start plan; a `false` enqueue ends the chain and returns `false`.
- Produces (`WorkspaceManager`, public):
  - `createLink(from: Uuid, to: Uuid): LinkRefusal | null` (same workspace only; `crypto.randomUUID()` id; `isTerminal` = `findPaneById(id) instanceof TerminalPane`)
  - `updateLink(id: string, patch: { enabled?: boolean; max_rounds?: number }): void` (disabling → `endChainOf(link.from, "stopped")`)
  - `deleteLink(id: string): void` (→ `endChainOf(link.from, "stopped")`)
  - `resetLinkRounds(id: string): void`, `linkView(id: string): LinkView`, `linksOf(wsId: number): readonly AgentLink[]`
  - `onLinksChange(cb: () => void): () => void` (fires on storage changes and `router.onChange`)
  - `canStartLinkConversation(paneId: Uuid): boolean` (has an agent lead and at least one `outgoing` link)
  - `startLinkConversation(paneId: Uuid): Promise<void>` (`askText(t("links.startPrompt"))`; blank/cancel does nothing; `start` false → toast `links.queueFull`)
  - `startLinkConversationFocused(): void`, `stopAllLinks(): void`
  - Every storage change sets `ws.links` (read as `ws.links ?? []`) through the link model and calls `persistDebounced()`.
  - Panel deletion: plan 2's `closePane` -> `removePanel(ws, id)` already deletes the panel's links; this plan does not delete them again. `forgetInbox(paneId)` (existing private, called for a pane closed for good) only gains `router.forgetPane(paneId)`, and the manager fires its `onLinksChange` listeners so the layer redraws. If plan 2's `closePane` no longer reaches `forgetInbox`, call the same two lines from `closePane` right after `removePanel`.
- i18n keys (`linkStrings.ts`, row order en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi, prefix `links.`): `start` "Start conversation with linked agents…", `startPrompt` "First message to this agent (it is told how to reply to the linked agents)", `stopAll` "Stop all links", `queueFull` "Could not queue the message for {pane}", `refused.self` "A panel cannot link to itself", `refused.duplicate` "These panels are already linked in this direction", `refused.notTerminal` "Links connect terminal panels only", `enabled` "Enabled", `maxRounds` "Max rounds", `reset` "Reset counter", `delete` "Delete link", `state.capped` "Round limit reached", `state.noAnswer` "No answer", `state.waitingSession` "Waiting for session", `state.stopped` "Stopped", `state.inFlight` "Message on its way", `connect` "Drag onto another panel to link". (English given; the other 12 languages are translated by the implementer.)

- [ ] **Step 1: Write the failing tests**

```ts
// linkWiring.test.ts: fake host records enqueued [pane, text, tag]; bus = new PaneEventBus(); sleep = vi.fn(async () => {})
it("poll_retries_every_300ms_for_3s", async () => {
  const fetch = vi.fn(async () => ({ kind: "stale" }) as const);
  expect(await pollAnswer(fetch, sleep)).toEqual({ kind: "stale" });
  expect(fetch).toHaveBeenCalledTimes(11);
  expect(sleep.mock.calls.every(([ms]) => ms === 300)).toBe(true);
});
it("poll_returns_the_first_real_answer", async () => {
  const replies = [{ kind: "stale" }, { kind: "stale" }, ANSWER_YES];
  expect(await pollAnswer(async () => replies.shift()!, sleep)).toBe(ANSWER_YES);
});
it("deliveries_go_through_the_queue", async () => {
  ctl.start("A", "Discuss");
  bus.emit({ kind: "tagged-prompt-delivered", paneId: "A", tag: host.enqueued[0][2], sent: true, at: 100 });
  bus.emit({ kind: "agent-turn-ended", paneId: "A", agent: "claude", at: 200 });
  await flush();
  expect(host.enqueued[1][0]).toBe("B");
  expect(host.enqueued[1][1]).toContain("[ymux-msg from=");
  expect(host.fetchAnswer).toHaveBeenCalledWith("A", 100);
});
it("user_input_during_the_read_forwards_nothing", async () => {
  // fetchAnswer resolves only after bus.emit({ kind: "user-input", paneId: "A", at: 150 })
  expect(host.enqueued.filter(([p]) => p === "B")).toEqual([]);
});
it("stop_all_drops_queued_link_prompts_only", () => {
  ctl.stopAll();
  const pred = host.dropTaggedPrompts.mock.calls.at(-1)![0];
  expect(pred("link:c:L1:B")).toBe(true);
  expect(pred("handoff")).toBe(false);
});
// i18n.test.ts
it("has every link string in all 13 languages", () => {
  expect(translationGaps("links.")).toEqual([]);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/canvas/linkWiring.test.ts src/i18n/i18n.test.ts`
Expected: FAIL (module missing, `links.` keys missing).

- [ ] **Step 3: Implement `linkWiring.ts` and `linkStrings.ts`; spread `linkStrings` in `i18n.ts`.**

- [ ] **Step 4: Wire `WorkspaceManager`** (methods above; the wiring is created once in the constructor with `fetchAnswer: (id, s) => canvasApi.lastAnswer(id, s)`), one `registerPanelMenu((id) => [...])` provider in the manager constructor returning `links.start` (`disabled: !canStartLinkConversation(id)`) and `links.stopAll` (plan 2 shows it in both the panel title menu and the terminal context menu, so `showPaneContextMenu` is not edited), and the palette commands `links.start` → `startLinkConversationFocused()`, `links.stopAll` → `stopAllLinks()` (no keybinding).

- [ ] **Step 5: Run tests and type check**

Run: `npx vitest run && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 6: Commit** (after `codex-review:code`)

```bash
git add src/canvas/linkWiring.ts src/canvas/linkWiring.test.ts src/i18n/linkStrings.ts src/i18n/i18n.ts src/i18n/i18n.test.ts src/workspace/WorkspaceManager.ts src/palette/commands.ts
git commit -m "Links: route agent answers over links, start and stop conversations"
```

### Task 8: Link UI on the canvas

**Files:**
- Create: `src/canvas/linkGeometry.ts`, `src/canvas/LinkLayer.ts`
- Modify: `src/canvas/WorkspaceCanvas.ts` (small addition: `onDispose(cb: () => void): () => void`, run by `dispose()`), and `src/workspace/WorkspaceManager.ts` (constructor: `this.onCanvasCreated((wsId, canvas) => { const off = mountLinkLayer(canvas, wsId, this); canvas.onDispose(off); })`)
- Modify: `src/style.css` (link classes; theme vars only)
- Modify: `CLAUDE.md` (`src/canvas/` entry: links, protocol, router, events)
- Test: `src/canvas/linkGeometry.test.ts`

**Interfaces:**
- Consumes: `WorkspaceCanvas`, `Rect` (plan 2), `followPointer` (plan 1, `src/ui/pointerDrag.ts`), `onCanvasCreated` (plan 2), Task 7's `WorkspaceManager` link methods, `LinkView`/`LinkState` (Task 6), `t()` keys from Task 7.
- Produces:
  - `export interface Pt { x: number; y: number }`
  - `export function linkAnchors(from: Rect, to: Rect): { a: Pt; b: Pt }` (inputs are `WorkspaceCanvas.panelRect` values, already canvas-local screen px; source right-edge middle → target left-edge middle)
  - `export function linkPath(a: Pt, b: Pt): string`: cubic `M a C (a.x+k,a.y) (b.x-k,b.y) b` with `k = max(40, |b.x-a.x|/2)`, numbers rounded to 0.1
  - `export function badgePoint(a: Pt, b: Pt): Pt` (the curve's t = 0.5 point; for this symmetric cubic, the midpoint of `a` and `b`)
  - `export function badgeText(v: LinkView, max: number): string` (`"3/10"`)
  - `export function mountLinkLayer(canvas: WorkspaceCanvas, wsId: number, manager: WorkspaceManager): () => void`

Behaviour of `mountLinkLayer` (DOM, checked by hand):
- Adds `<defs><marker id="ymux-link-arrow-<wsId>">` and one `<g class="canvas-links">` to `canvas.overlay`. Each link: a visible `path.canvas-link.canvas-link--<state>` (`--disabled` when `!enabled`, dashed) with `marker-end`, a transparent 12 px-wide `path.canvas-link__hit` (`pointer-events: stroke`), and a badge `<g class="canvas-link__badge">` with `badgeText` plus a `<title>` of the state's `links.state.*` text. Endpoints come straight from `canvas.panelRect(id)` (already screen px; no `worldToScreen`). `in-flight` animates `stroke-dashoffset` (CSS keyframes `canvas-link-pulse`); `prefers-reduced-motion` turns it off.
- Each terminal panel gets a `div.canvas-link-handle` appended to `canvas.panelFrame(id)` on its right edge (visible on panel hover, `title` = `links.connect`). Pointer down → `followPointer`: a temporary dashed path from the handle to the pointer (client coords minus `canvas.overlay.getBoundingClientRect()`); on release `canvas.hitTestPanel(ev.clientX, ev.clientY)` → `manager.createLink(from, to)`; a refusal shows a toast `links.refused.<self|duplicate|notTerminal>`; release outside a panel creates nothing.
- Clicking a link's hit path opens `div.link-popover` (in `document.body`, like `ContextMenu`): enabled checkbox (`updateLink`), max rounds `<input type=number min=1 max=99>` (`updateLink` on change), `links.reset` (`resetLinkRounds`), `links.delete` (`deleteLink`). Closes on outside pointerdown or Escape.
- A `button.canvas-toolbar__stop-links` (`links.stopAll`) in `canvas.toolbar`, disabled while the workspace has no links.
- Redraws (one `requestAnimationFrame` coalescing) on `canvas.onViewChange`, `canvas.onGeometryChange` (also re-attaches handles when the panel set changes) and `manager.onLinksChange`. Dispose (via `canvas.onDispose`) removes every listener, element and the marker.

- [ ] **Step 1: Write the failing tests**

```ts
it("anchors_right_middle_to_left_middle", () => {
  expect(linkAnchors({ x: 0, y: 0, w: 100, h: 50 }, { x: 300, y: 100, w: 80, h: 40 }))
    .toEqual({ a: { x: 100, y: 25 }, b: { x: 300, y: 120 } });
});
it("path_uses_a_minimum_bend", () => {
  expect(linkPath({ x: 0, y: 0 }, { x: 10, y: 0 })).toBe("M 0 0 C 40 0 -30 0 10 0");
  expect(linkPath({ x: 0, y: 0 }, { x: 200, y: 50 })).toBe("M 0 0 C 100 0 100 50 200 50");
});
it("badge_point_and_text", () => {
  expect(badgePoint({ x: 0, y: 0 }, { x: 200, y: 50 })).toEqual({ x: 100, y: 25 });
  expect(badgeText({ rounds: 3, state: "idle" }, 10)).toBe("3/10");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/canvas/linkGeometry.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `linkGeometry.ts`**, run the test to PASS, then `LinkLayer.ts`, the CSS and the mount call.

- [ ] **Step 4: Full suite**

Run: `pnpm test` (fmt + tsc + vitest + clippy + Rust tests)
Expected: all green.

- [ ] **Step 5: Manual GUI check** (`pnpm tauri dev` with `YMUX_DEV_AGENT_HOOKS=1`, agent tracking on)
  - Drag a handle from panel A onto B: arrow A→B; onto A itself or a files panel: toast, no link; a second A→B: toast.
  - B→A as well; "Start conversation with linked agents" on A (context menu and palette) with two Claude panes: messages bounce, the badge counts, the pulse shows in flight, the chain ends at `[ymux-reply: no]`.
  - Max rounds 2: the link shows "Round limit reached" after 2 hops.
  - Type into B mid-chain: B's next turn forwards nothing, counters reset.
  - "Stop all links" in the toolbar and the palette stops a running chain; a link's popover toggle and delete work; closing a panel removes its arrows (plan 2's `removePanel` drops the links).
  - A Codex pane as source: forwards after its status reaches done (a few seconds late is expected); an unbound Codex shows "Waiting for session".
  - Pan and zoom: arrows and badges follow.

- [ ] **Step 6: Update CLAUDE.md**'s `src/canvas/` entry (events bus, linkProtocol, linkRouter + linkWiring, linkModel, LinkLayer).

- [ ] **Step 7: Commit** (after `codex-review:code`)

```bash
git add src/canvas/linkGeometry.ts src/canvas/linkGeometry.test.ts src/canvas/LinkLayer.ts src/style.css CLAUDE.md
git add src/canvas/WorkspaceCanvas.ts src/workspace/WorkspaceManager.ts
git commit -m "Links: draw, create and edit agent links on the canvas"
```

## Spec coverage (self-review)

| Spec item | Task |
|---|---|
| Event bus `src/canvas/events.ts`, `agent-turn-ended`, extensible | 2 |
| Claude turn end from `applyAgents`; Codex from pane status `done` + bound rollout newer than last delivery; unbound Codex "waiting for session" | 2, 4 (`sinceMs`), 5 (`unbound`), 6 |
| Delivery format, rules block, `to=` reserved, parser of last non-empty line, strip | 1 |
| Explicit start (panel menu, terminal menu, palette, prompt box) | 7 |
| Every hop needs yes; missing/malformed stops; chain ends | 6 |
| Round cap per link per chain, capped state | 6, 8 |
| Human input leaves the chain; deliveries do not count | 2, 6 |
| Busy subscriber queued, not dropped | 3, 7 |
| Stop all (toolbar + palette), link stop | 6, 7, 8 |
| Link UI: handle drag, refusals, curves + arrowhead, pulse, badge, popover, panel delete removes links | 7, 8 |
| `canvas_last_answer`: guard, shared vetting, share_chat-independent, cleaned not redacted, 32 KiB + marker, Claude + Codex fixtures | 4, 5 |
| Retry 300 ms up to 3 s, then "no answer" | 7 |
| 13 languages | 7 |
