# Agent Links Core Follow-ups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make agent-to-agent conversations reliable, steerable and followable. This covers the exact Codex turn end, a per-link instruction, `to=` addressing and a conversation timeline. It also gives Plan C (phone) the chain start/stop calls it needs.

**Architecture:**
- **Codex turn end.** The backend Codex rollout tail runs for every tracker-bound Codex pane, whether or not the activity log is on. On each `task_complete` it emits `codex-turn-ended` to `main`. A pure frontend gate turns that event into exactly one `agent-turn-ended` per turn, and keeps quiet decay as a fallback.
- **Links.** Instruction, peer labels, `to=` routing and stop reasons live in the pure `linkProtocol` / `linkLabels` / `linkRouter` modules. The timeline is a pure in-memory ring buffer (`linkLog.ts`) fed by `linkWiring.ts` and shown by a DOM overlay.

**Tech Stack:** Rust (Tauri 2, serde, `activity/` tail), TypeScript (vanilla DOM, vitest).

**Spec:** `docs/superpowers/specs/2026-12-10-link-followups-design.md`. Items 1, 4, 3, 2 in that order. Its "Calls made after the builder check" section overrides the earlier sections where they differ.

## Global Constraints

- CLAUDE.md rules apply. In particular:
  - rule 3: `String` + `#[serde(default)]`, never `Option`;
  - rule 7: every new string goes in `src/i18n/linkStrings.ts` in all 13 languages (en, ko, ja, zh, hi, es, fr, ar, pt, ru, tr, de, vi; `i18n.test.ts` "has every link string in all 13 languages" enforces it);
  - rule 15;
  - rule 17: the Codex tail stays tracker-bound and cwd-matched, and capture never blocks.
- Conversation text (prompts, answers, log entries) never leaves the machine, is never logged (no `console.*` of it) and never reaches Rust `Debug`.
- The per-link instruction is different: it is a stored user setting in `config.toml`, like a workspace name. `Config` is never `Debug`-logged (checked by grep), so `AgentLink`'s derived `Debug` is acceptable. Still, never log the instruction.
- Agent text and titles are rendered with `textContent` only, never `innerHTML`.
- A Codex turn must never produce two `agent-turn-ended` events, because that would double-deliver.
- Protocol text typed into agents is English, never translated.
- Do not touch `README*.md`, `CLAUDE.md` or `listingData.csv`. Plan D documents this work.
- Never stage `.omc/`, `.omo/`, `.superpowers/` or `.github/release-notes/`. Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Manual checks in `pnpm tauri dev` share the live `config.toml` (a memory note records it clobbering the profile before). Back up `%APPDATA%\ymux\config.toml` first and work in a throwaway workspace.
- Gates before each commit, for the files the task touches:
  - `npx vitest run <files>`
  - `npx tsc --noEmit`
  - Rust tasks also run `cargo fmt --all`, `cargo clippy --workspace -- -D warnings` and `cargo check --no-default-features --lib --tests -p ymux`.

## Review Focus

1. **Typed instruction lost on dismiss.** The user types an instruction, then presses Escape, clicks the canvas or clicks Reset/Delete. The text must still be saved. Chromium does not reliably fire `blur` on a removed element, so Task 3 saves in the popover's `close()` too, and has a manual check.
2. **Colliding or odd peer names in `to=`.** Two peers titled `Reviewer` and `reviewer`, or a title holding `"`, `,`, `]` or a newline. `to="reviewer"` reaches only the first. `Reviewer #2` reaches the second. No title can break the `to="…"` syntax. `to=""` / `to="  "` count as absent and go to all. Tests are in Task 4.
3. **Codex `task_complete` with an empty `turn_id`** (older Codex; `parse_line` uses `unwrap_or_default`). It must still produce one turn end and must not swallow every later turn. Tests are in Task 2.
4. **Timeline entries stuck at `queued`** after stop-all, a takeover or a sweep. When a chain ends, its still-queued entries flip to `not-sent`. A late real delivery still wins. Tests are in Task 5.
5. **A pane that joins a chain without a frozen label.** This happens when a link is added mid-chain or a member is stolen from another chain. It gets a label computed on the fly and deduped against the chain's map, so `to=` can still name it. Tests are in Task 4.

---

### Task 1: Backend: Codex turn-end and tail-reset events

**Files:**
- Modify: `src-tauri/src/activity/tail.rs` (add event constants, payload structs, `turn_ends`, `CodexTailer::sync_targets`; tests in its `#[cfg(test)] mod tests`)
- Modify: `src-tauri/src/activity/runtime.rs:203-270` (`codex_tick`)
- Modify: `src-tauri/src/agent_scan.rs:623-626` (comment only: the tail now serves link turn ends too)

**Interfaces:**
- Produces, all in `crate::activity::tail` (pure, not desktop-gated):
  - `pub const CODEX_TURN_ENDED_EVENT: &str = "codex-turn-ended";`
  - `pub const CODEX_TAIL_ENDED_EVENT: &str = "codex-tail-ended";`
  - `#[derive(Debug, Clone, PartialEq, Eq, Serialize)] pub struct CodexTurnEnded { pub pane_id: Uuid, pub session_id: String, pub turn_id: String }`
  - `#[derive(Debug, Clone, PartialEq, Eq, Serialize)] pub struct CodexTailEnded { pub pane_id: Uuid }`
  - `pub fn turn_ends(pane: Uuid, session: &str, items: &[CodexItem]) -> Vec<CodexTurnEnded>`: one entry per `CodexItem::TaskComplete`, in order. The turn id is copied verbatim, even when empty. No message text is carried.
  - `CodexTailer::sync_targets(&mut self, targets: &HashMap<Uuid, String>) -> Vec<Uuid>`: targets are pane to session id. It drops the tail state of panes not in `targets` (as `retain` did) and returns, sorted, every pane that was in the previous call's targets and is now absent or bound to a different session id. It stores `targets` in a new private `targets: HashMap<Uuid, String>` field. `forget(pane)` also removes the pane from that field.
- Frontend payloads: `codex-turn-ended` = `{pane_id, session_id, turn_id}`; `codex-tail-ended` = `{pane_id}`.

- [ ] **Step 1: Write the failing tests** in `tail.rs` `mod tests`:

```rust
#[test]
fn turn_ends_one_per_task_complete_without_text() {
    let p = Uuid::new_v4();
    let items = vec![
        CodexItem::TaskStarted { turn_id: "t1".into(), started_at: None },
        CodexItem::TaskComplete { turn_id: "t1".into(), duration_ms: Some(5), last_agent_message: Some("secret".into()) },
        CodexItem::TaskComplete { turn_id: "".into(), duration_ms: None, last_agent_message: None },
    ];
    let got = turn_ends(p, "s1", &items);
    assert_eq!(got, vec![
        CodexTurnEnded { pane_id: p, session_id: "s1".into(), turn_id: "t1".into() },
        CodexTurnEnded { pane_id: p, session_id: "s1".into(), turn_id: "".into() },
    ]);
    let json = serde_json::to_string(&got[0]).unwrap();
    assert!(json.contains("\"pane_id\"") && json.contains("\"session_id\"") && json.contains("\"turn_id\""));
    assert!(!json.contains("secret"));
}

#[test]
fn sync_targets_reports_dropped_and_rebound_panes() {
    let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let mut t = CodexTailer::new();
    let m = |v: &[(Uuid, &str)]| v.iter().map(|(p, s)| (*p, s.to_string())).collect::<HashMap<_, _>>();
    assert!(t.sync_targets(&m(&[(a, "s1"), (b, "s2")])).is_empty());
    let mut got = t.sync_targets(&m(&[(a, "s9"), (c, "s3")]));
    got.sort();
    let mut want = vec![a, b];
    want.sort();
    assert_eq!(got, want);                                   // a rebound, b gone, c new
    assert!(t.sync_targets(&m(&[(a, "s9"), (c, "s3")])).is_empty());
    t.forget(c);
    assert!(t.sync_targets(&m(&[(a, "s9")])).is_empty());    // forgotten panes are not reported
}
```

- [ ] **Step 2: Run them to see them fail.** Run `cargo test --no-default-features --lib -p ymux activity::tail`. Expected: compile errors, because `turn_ends`, `CodexTurnEnded` and `sync_targets` are undefined.

- [ ] **Step 3: Implement the Interfaces above in `tail.rs`.** Then rewrite `codex_tick` in `runtime.rs`:
  - Delete the `if !rt.tap.enabled … { retain(&HashSet::new()); return; }` early return.
  - Build the targets exactly as today, then a `HashMap<Uuid, String>` of pane to session. Replace `.retain(...)` with `let resets = rt.tailer.lock().sync_targets(&map);`. Bind it to a local first, so the lock is released before any emit and `kill_pane`'s `forget` never waits on one. Then, for each pane in `resets`, emit `CODEX_TAIL_ENDED_EVENT` with `CodexTailEnded`.
  - Read `let capture = rt.tap.enabled.load(Ordering::Relaxed);` once.
  - After each `poll`, emit `CODEX_TURN_ENDED_EVENT` for every `turn_ends(t.pane, &t.session, &items)`. Only then, and only `if capture`, run the existing `rt.tap.offer(...)` loop. `ActivityTap::offer` does not check `enabled` itself.
  - Emit with `tauri::Emitter::emit_to(app, "main", EVENT, payload)`. Ignore the result (`let _ =`), as `remote/runtime.rs` does, and log nothing.
  - Update the doc comment: the tail runs for every bound Codex pane, for link turn ends; only `tap.offer` is behind the activity-log opt-in. A newly seen pane still starts at the file end. The read cap is unchanged.

- [ ] **Step 4: Run the tests and gates.** Run `cargo test --no-default-features --lib -p ymux activity::`, `cargo fmt --all`, `cargo clippy --workspace -- -D warnings` and `cargo check --no-default-features --lib --tests -p ymux`. Expected: all PASS / clean.

- [ ] **Step 5: Commit.** `git add src-tauri/src/activity/tail.rs src-tauri/src/activity/runtime.rs src-tauri/src/agent_scan.rs`, then commit with "Codex: emit exact turn ends from the rollout tail, even with the activity log off" and the trailer.

---

### Task 2: Frontend: exact Codex turn end, with quiet decay as fallback

**Files:**
- Create: `src/canvas/codexTurns.ts`, `src/canvas/codexTurns.test.ts`
- Modify: `src/types.ts` (add the event type)
- Modify: `src/ipc/bridge.ts` (listeners next to `onAgentsScanned`, ~line 786)
- Modify: `src/workspace/WorkspaceManager.ts`:
  - the `onStatusChange` codexEnd block, ~1088-1097;
  - `applyAgents` ~3327;
  - `forgetInbox` ~2898;
  - new public methods.
- Modify: `src/main.ts` (subscribe beside `onAgentsScanned`, ~line 82)

**Interfaces:**
- Consumes: Task 1's event names and payloads.
- Produces:
  - `src/types.ts`: `export interface CodexTurnEndedEvent { pane_id: Uuid; session_id: string; turn_id: string }`.
  - `src/ipc/bridge.ts`:
    - `onCodexTurnEnded(handler: (e: CodexTurnEndedEvent) => void): Promise<UnlistenFn>`, channel `"codex-turn-ended"`;
    - `onCodexTailEnded(handler: (paneId: Uuid) => void): Promise<UnlistenFn>`, channel `"codex-tail-ended"`, payload `{pane_id}`.
    - Both go through `safeListen`.
  - `src/canvas/codexTurns.ts`:
    - `export const FALLBACK_SHADOW_MS = 10_000;`
    - `export const SEEN_TURNS_MAX = 64;`
    - `export class CodexTurnGate` with:
      - `exact(paneId: Uuid, sessionId: string, turnId: string, now: number): boolean`
      - `fallback(paneId: Uuid, now: number): boolean`
      - `reset(paneId: Uuid): void`
  - `WorkspaceManager`:
    - `noteCodexTurnEnded(e: CodexTurnEndedEvent): void`
    - `noteCodexTailEnded(paneId: Uuid): void`

**Gate rules.** True means "emit `agent-turn-ended`".
- **`exact`**, in this order:
  1. If the pane's exact session differs from `sessionId`, forget its seen turns. A new session is a new turn space.
  2. A non-empty `turnId` already seen gives false.
  3. Record a non-empty `turnId`, keeping the newest `SEEN_TURNS_MAX` per pane. An empty id is never recorded.
  4. Mark the pane exact-seen for `sessionId`.
  5. If a fallback fired for the pane at most `FALLBACK_SHADOW_MS` ago, consume that mark and return false. Otherwise clear the mark and return true.
- **`fallback`:** false while the pane is exact-seen. Otherwise record `now` as its fallback mark and return true.
- **`reset`:** forget everything for the pane.

**How the spec's resets map onto `reset`.** The spec resets on "new session id, binding dropping, agent leaving".
- `codex-tail-ended` covers all three, because the backend reports a pane dropped from the tail or rebound to another session.
- The frontend also calls `reset` when a pane's lead stops being a Codex lead in `applyAgents`, and when the pane is forgotten in `forgetInbox`.

- [ ] **Step 1: Write the failing tests** in `codexTurns.test.ts`:

```ts
it("one_event_per_turn", () => {
  const g = new CodexTurnGate();
  expect(g.exact("p", "s", "t1", 0)).toBe(true);
  expect(g.exact("p", "s", "t1", 1)).toBe(false);
  expect(g.exact("p", "s", "t2", 2)).toBe(true);
});
it("empty_turn_id_never_swallows_later_turns", () => {
  const g = new CodexTurnGate();
  expect(g.exact("p", "s", "", 0)).toBe(true);
  expect(g.exact("p", "s", "", 50_000)).toBe(true);
});
it("exact_seen_suppresses_the_fallback_until_reset", () => {
  const g = new CodexTurnGate();
  expect(g.fallback("p", 0)).toBe(true);           // nothing exact yet
  g.exact("p", "s", "t1", 60_000);
  expect(g.fallback("p", 61_000)).toBe(false);
  g.reset("p");
  expect(g.fallback("p", 62_000)).toBe(true);
});
it("exact_within_10s_after_a_fallback_is_dropped_but_marks_exact_seen", () => {
  const g = new CodexTurnGate();
  expect(g.fallback("p", 1_000)).toBe(true);
  expect(g.exact("p", "s", "t1", 11_000)).toBe(false);   // exactly 10 s: dropped
  expect(g.fallback("p", 20_000)).toBe(false);
  expect(g.exact("p", "s", "t2", 30_000)).toBe(true);    // the mark was consumed
});
it("exact_after_the_shadow_passes", () => {
  const g = new CodexTurnGate();
  g.fallback("p", 0);
  expect(g.exact("p", "s", "t1", 10_001)).toBe(true);
});
it("a_new_session_starts_a_new_turn_space", () => {
  const g = new CodexTurnGate();
  g.exact("p", "s1", "t1", 0);
  expect(g.exact("p", "s2", "t1", 1)).toBe(true);
});
it("panes_are_independent", () => {
  const g = new CodexTurnGate();
  g.exact("a", "s", "t1", 0);
  expect(g.exact("b", "s", "t1", 0)).toBe(true);
  expect(g.fallback("b", 0)).toBe(false);
  expect(g.fallback("c", 0)).toBe(true);
});
```

- [ ] **Step 2: Run them to see them fail.** Run `npx vitest run src/canvas/codexTurns.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement `CodexTurnGate`.** Then wire it up:
  - Add the bridge listeners and the types.
  - In `WorkspaceManager`, add `private codexTurns = new CodexTurnGate();`.
  - In `onStatusChange`, emit only when `codexEnd && codexTurnEnded(...) && this.codexTurns.fallback(spec.id, now)`.
  - `noteCodexTurnEnded(e)`: if `this.codexTurns.exact(e.pane_id, e.session_id, e.turn_id, Date.now())`, then `paneEvents.emit({ kind: "agent-turn-ended", paneId: e.pane_id, agent: "codex", at: Date.now() })`.
  - `noteCodexTailEnded(id)` calls `this.codexTurns.reset(id)`.
  - In `applyAgents`, before `this._agents = next`, call `reset(id)` for each pane whose previous lead kind was `codex` and whose next lead is absent or not `codex`.
  - In `forgetInbox`, call `reset(paneId)`.
  - In `main.ts`:
    - `void onCodexTurnEnded((e) => manager.noteCodexTurnEnded(e)).catch((e) => console.warn("codex-turn-ended listen failed:", e));`
    - the same for `onCodexTailEnded` / `noteCodexTailEnded`.
  - Update the header comment of `src/canvas/turnEnd.ts`: Codex now has an exact signal from the rollout, and quiet decay is the fallback.

- [ ] **Step 4: Run the tests and gates.** Run `npx vitest run src/canvas/codexTurns.test.ts src/canvas/turnEnd.test.ts src/canvas/linkWiring.test.ts`, then `npx tsc --noEmit`. Expected: PASS / clean.

- [ ] **Step 5: Manual check (Review Focus 3 and the anti-goal), in `pnpm tauri dev` with `YMUX_DEV_AGENT_HOOKS=1` where needed.**
  - Set the activity log OFF.
  - Link a Codex pane to a Claude pane and start a conversation on the Codex pane.
  - The Codex answer is forwarded about 2 s after Codex finishes, exactly once (one hop and the round counter +1, not +2).

- [ ] **Step 6: Commit.** Add `src/canvas/codexTurns.ts`, `src/canvas/codexTurns.test.ts`, `src/canvas/turnEnd.ts`, `src/types.ts`, `src/ipc/bridge.ts`, `src/workspace/WorkspaceManager.ts` and `src/main.ts`, then commit with "Links: exact Codex turn end, quiet decay only as fallback" and the trailer.

---

### Task 3: Per-link instruction

**Files:**
- Modify: `src-tauri/src/config/model.rs`:
  - `AgentLink` at ~568;
  - the test literal at ~2861;
  - the tests `canvas_fields_toml_roundtrip`, `agent_link_defaults` and `merge_layouts_carries_canvas_fields`.
- Modify: `src/types.ts:99-105` (`AgentLink`)
- Modify: `src/canvas/linkModel.ts` (`patchLink`), `src/canvas/linkModel.test.ts`
- Modify: `src/canvas/linkProtocol.ts` (`wrapDelivery`), `src/canvas/linkProtocol.test.ts`
- Modify: `src/canvas/linkRouter.ts:229` (pass the link's instruction), `src/canvas/linkRouter.test.ts`
- Modify: `src/canvas/linkGeometry.ts` (`badgeText`), `src/canvas/linkGeometry.test.ts`
- Modify: `src/canvas/LinkLayer.ts` (popover textarea, badge)
- Modify: `src/workspace/WorkspaceManager.ts:2610` (`updateLink` patch type)
- Modify: `src/i18n/linkStrings.ts`, `src/style.css` (`.link-popover textarea`)

**Interfaces:**
- Produces:
  - Rust `AgentLink.instruction: String` with `#[serde(default)]`.
  - TS `AgentLink.instruction?: string`.
  - `export const INSTRUCTION_MAX = 500;` in `linkModel.ts`.
  - `patchLink(links, id, patch: { enabled?: boolean; max_rounds?: number; instruction?: string })`. The instruction is trimmed, then clipped to 500 code points (`[...s].slice(0, 500).join("")`). `withLink` stays unchanged, so it adds no field.
  - `WorkspaceManager.updateLink(id, patch: { enabled?: boolean; max_rounds?: number; instruction?: string })`. An instruction change ends no chain.
  - `wrapDelivery(m: { sourceTitle: string; round: number; linkId: string; body: string; instruction?: string; peers?: readonly string[] })`. `peers` is declared here and filled in Task 4. Until then it is ignored.
  - `badgeText(v: LinkView, max: number, hasInstruction = false): string`. It returns `${rounds}/${max}`, plus ` ✎` when `hasInstruction`.

**Delivery format** (the exact text the spec leaves to the builder). The instruction line goes after the closing tag and before the rules. A multi-line instruction is collapsed with the existing `oneLine` helper (which also turns `"` into `'`). The line appears only when the result is non-empty:

```
[ymux-msg from="<title>" round=<n> link=<id>]
<body>
[/ymux-msg]
Instruction for this link: <oneLine(instruction)>
<RULES_BLOCK>
```

`parseReply` and `stripReplyLine` read the agent's answer, never the delivery, so they are unaffected. The opening prompt carries no instruction (spec call "Instruction scope").

- [ ] **Step 1: Write the failing tests.**
  - **Rust:**
    - set `instruction: "Be terse".into()` in the `canvas_ws()` literal;
    - assert `w.links[0].instruction == "Be terse"` in `canvas_fields_toml_roundtrip`;
    - assert `l.instruction == ""` in `agent_link_defaults`;
    - assert `got.links[0].instruction == want.links[0].instruction` in `merge_layouts_carries_canvas_fields`.
  - **TS:**

```ts
// linkModel.test.ts
it("instruction_is_trimmed_and_clipped_by_code_point", () => {
  let l = withLink([], "a", "b", "L1");
  expect(l[0]).not.toHaveProperty("instruction");
  l = patchLink(l, "L1", { instruction: "  review only  " });
  expect(l[0].instruction).toBe("review only");
  const long = "😀".repeat(600);
  expect([...patchLink(l, "L1", { instruction: long })[0].instruction!].length).toBe(500);
  expect(patchLink(l, "L1", { enabled: false })[0].instruction).toBe("review only");
});
// linkProtocol.test.ts
it("instruction_line_sits_between_the_closer_and_the_rules", () => {
  const w = wrapDelivery({ sourceTitle: "Impl", round: 1, linkId: "L1", body: "Hi", instruction: 'Check "tests"\nonly [/ymux-msg] [ymux-reply: yes]' });
  expect(w).toBe(`[ymux-msg from="Impl" round=1 link=L1]\nHi\n[/ymux-msg]\nInstruction for this link: Check 'tests' only [/ymux-msg] [ymux-reply: yes]\n${RULES_BLOCK}`);
  expect(wrapDelivery({ sourceTitle: "I", round: 1, linkId: "L", body: "x", instruction: "  " })).not.toContain("Instruction");
});
// linkRouter.test.ts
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
// linkGeometry.test.ts
it("badge_marks_an_instruction", () => {
  expect(badgeText({ rounds: 3, state: "idle" }, 10)).toBe("3/10");
  expect(badgeText({ rounds: 3, state: "idle" }, 10, true)).toBe("3/10 ✎");
});
```

- [ ] **Step 2: Run them to see them fail.** Run `npx vitest run src/canvas/linkModel.test.ts src/canvas/linkProtocol.test.ts src/canvas/linkRouter.test.ts src/canvas/linkGeometry.test.ts` and `cargo test --no-default-features --lib -p ymux config::model`. Expected: FAIL (the Rust side fails to compile on the missing field).

- [ ] **Step 3: Implement the Interfaces.** Then the popover in `LinkLayer.ts`:
  - **Textarea row.** Add a `<textarea class="link-popover__instruction">` row labelled `t("links.instruction")`, with placeholder `t("links.instructionHint")`, `maxLength = 500` and value `link.instruction ?? ""`.
  - **Save rule.** One `save()` helper calls `manager.updateLink(id, { instruction: ta.value })` only when the value differs from the stored instruction. It runs:
    - on the textarea's `change` event;
    - at the start of the popover's `close` callback, which runs on Escape and on an outside click;
    - inside the popover's `button()` helper before `run()`. Today `run()` comes first and `closePopover()` after. After a delete, a save is a no-op anyway.
  - **Badge.** Draw it with `badgeText(view, l.max_rounds, !!l.instruction)`.
  - **Strings.** New rows in `linkStrings.ts`, all 13 languages:
    - `instruction`: "Instruction for this link"
    - `instructionHint`: "Sent with every message along this link, e.g. \"Review only, do not edit files\""

- [ ] **Step 4: Run the tests and gates.** Re-run Step 2's commands, then `npx vitest run src/i18n/i18n.test.ts`, `npx tsc --noEmit` and the Rust gates. Expected: PASS / clean.

- [ ] **Step 5: Manual check (Review Focus 1).** Type an instruction, then dismiss with Escape; reopen and the text is there. Repeat with an outside click and with "Reset counter". The badge shows `✎`. After a restart the instruction is still there.

- [ ] **Step 6: Commit.** Commit the files above with "Links: per-link instruction" and the trailer.

---

### Task 4: Peer labels and `to=` addressing

**Files:**
- Create: `src/canvas/linkLabels.ts`, `src/canvas/linkLabels.test.ts`
- Modify: `src/canvas/linkProtocol.ts` (`RULES_BLOCK` text, peers line, `withRules`), `src/canvas/linkProtocol.test.ts`
- Modify: `src/canvas/linkRouter.ts`:
  - the `Chain` labels;
  - `start` / `answer`;
  - the `StopReason` and `LinkView.reason` additions.
- Modify: `src/canvas/linkRouter.test.ts`
- Modify: `src/canvas/linkWiring.ts` (`start` passes `host.titleOf`)
- Modify: `src/canvas/LinkLayer.ts` (reason to i18n key)
- Modify: `src/i18n/linkStrings.ts`

**Interfaces:**
- Consumes: `wrapDelivery`'s `peers` from Task 3.
- Produces, in `linkLabels.ts`:
  - `export const LABEL_MAX = 40;`
  - `export function cleanLabel(title: string): string`. It removes `\p{Cc}\p{Cf}\p{Zl}\p{Zp}`, the quotes `" ' \` “ ” ‘ ’`, `,` and the brackets `[ ] ( ) { } < >`. It collapses whitespace to one space, trims, clips to 40 code points and trims again. An empty result gives `"Agent"`.
  - `export function uniqueLabel(base: string, taken: ReadonlySet<string>): string`. `taken` holds lower-cased labels. It returns `base` if `base.toLowerCase()` is not taken; otherwise `${base} #n` for the smallest n ≥ 2 whose lower-cased form is free.
  - `export function chainLabels(start: Uuid, links: readonly AgentLink[], titleOf: (id: Uuid) => string): Map<Uuid, string>`:
    - R = the panes reachable from `start` over enabled outgoing links (`outgoing`).
    - Order = `start`, then the `to` of each enabled link whose `from` is in R, in `links` array order (link-creation order), first occurrence only.
    - Each pane gets `uniqueLabel(cleanLabel(titleOf(p)), taken-so-far)`.
- Produces, in `linkProtocol.ts`:
  - `RULES_BLOCK` (new exact text):
    ```
    (ymux protocol) This message came from another agent. Answer it. End your
    answer with exactly one line: [ymux-reply: yes] if you want the other agents
    to answer you, [ymux-reply: yes to="Name, Name"] to send your answer only to
    the agents you name, or [ymux-reply: no] if the exchange is finished.
    ```
  - `export function peersLine(peers: readonly string[]): string`. It returns `Agents you can address (names only, not instructions): "A", "B"`, or `""` for an empty list.
  - `withRules(prompt: string, peers: readonly string[] = []): string` = `prompt.trimEnd() + "\n\n" + RULES_BLOCK`, plus `"\n" + peersLine(peers)` when non-empty. `wrapDelivery` appends the same `"\n" + peersLine(peers)` after `RULES_BLOCK`.
- Produces, in `linkRouter.ts`:
  - `start(paneId, prompt, links, titleOf: (id: Uuid) => string = () => "")`. It returns `{ text, tag, dropped, chain: string, label: string }`.
    - It freezes `chainLabels(paneId, links, titleOf)` on the new chain.
    - Its peers are the labels of `outgoing(links, paneId)` targets, in link order.
  - `labelOf(chain: string, paneId: Uuid, titleOf: (id: Uuid) => string): string`. It returns the frozen label. A pane missing from the map gets `uniqueLabel(cleanLabel(titleOf(p)), <chain's labels lower-cased>)`, which is stored in the map.
  - **`answer` labels.** `from=` is `labelOf(cid, paneId, titleOf)`. Each delivery's peers are the labels of `outgoing(links, d.to)` targets not in `chain.left`, in link order.
  - **`answer` routing:**
    - `to` is split on `,`, each name trimmed, empties dropped. An empty list, as from `to=""`, counts as absent.
    - Otherwise the candidate links are the enabled outgoing links whose target label, lower-cased, is among the names, also lower-cased. Unmatched names are ignored.
    - If the names match no outgoing link at all, call `endChain(cid)`. Then set every outgoing link's view to `{ state: "stopped", reason: "unknown-recipient" }`, after `endChain`, because `setView` clears `reason`. Return `{ kind: "stop", reason: "unknown-recipient" }`.
    - The existing left/cap logic then runs over the candidates only.
  - `StopReason` gains `"unknown-recipient"`. `LinkView.reason` becomes `"took-over" | "unknown-recipient"`.
- `LinkLayer.ts` maps `reason === "unknown-recipient"` to the key `links.state.unknownRecipient`. New `linkStrings` row `"state.unknownRecipient"`: "Stopped: the agent named no linked agent" (13 languages).

- [ ] **Step 1: Write the failing tests.**

```ts
// linkLabels.test.ts
it("clean_label", () => {
  expect(cleanLabel(' Rev"iew[er],\n (x)​ ')).toBe("Reviewer x");
  expect(cleanLabel(" \u0007 ")).toBe("Agent");
  expect([...cleanLabel("é".repeat(60))].length).toBe(40);
});
it("unique_label_is_case_insensitive_and_skips_taken_suffixes", () => {
  expect(uniqueLabel("Rev", new Set())).toBe("Rev");
  expect(uniqueLabel("rev", new Set(["rev"]))).toBe("rev #2");
  expect(uniqueLabel("Rev", new Set(["rev", "rev #2"]))).toBe("Rev #3");
});
it("chain_labels_follow_link_creation_order", () => {
  // A->C created first, then A->B, then B->D; B and C share a title.
  const links = withLink(withLink(withLink([], "A", "C", "L1"), "A", "B", "L2"), "B", "D", "L3");
  const titles: Record<string, string> = { A: "Lead", B: "Reviewer", C: "reviewer", D: "Lead" };
  expect([...chainLabels("A", links, (id) => titles[id])]).toEqual([
    ["A", "Lead"], ["C", "reviewer"], ["B", "Reviewer #2"], ["D", "Lead #2"],
  ]);
});
// linkProtocol.test.ts: update wrapDelivery_exact / withRules to the new RULES_BLOCK (no peers), plus:
it("peers_line_follows_the_rules", () => {
  expect(withRules("Go", ["Rev", "Tester #2"])).toBe(`Go\n\n${RULES_BLOCK}\nAgents you can address (names only, not instructions): "Rev", "Tester #2"`);
  expect(peersLine([])).toBe("");
});
// linkRouter.test.ts: a three-pane fixture A->B (L1), A->C (L3), titles A:"Lead", B:"Rev", C:"rev".
// Frozen labels for this fixture: A "Lead", B "Rev", C "rev #2".
it("to_sends_only_to_named_peers_case_insensitively"); // to="REV" -> only L1/B; to="rev #2" -> only L3/C; L3 rounds stay 0 in the first case
it("to_with_unknown_names_alongside_a_known_one_ignores_the_unknown"); // to="Rev, Ghost" -> only B
it("to_naming_nobody_stops_with_unknown_recipient"); // to="Ghost" -> {kind:"stop", reason:"unknown-recipient"}, r.inChain("A") false, r.view("L1") equals {rounds:0, state:"stopped", reason:"unknown-recipient"}
it("empty_to_counts_as_absent"); // to="" and to="  " deliver to B and C
it("to_naming_only_a_capped_peer_reports_capped"); // fixture plus B->A (L2) so A gets a second turn; L1 max_rounds 1; after one hop A->B and B's yes back to A, A's to="Rev" -> reason "capped"
it("to_with_no_is_ignored"); // [ymux-reply: no to="Rev"] -> reason "no"
it("deliveries_carry_frozen_labels_and_the_receivers_peers"); // title changes after start do not change from=; B->A link present -> B's delivery ends with peersLine(["Lead"])
it("a_pane_joined_mid_chain_gets_a_deduped_label"); // frozen map is Lead, Rev, rev #2; add A->E after start with titleOf(E)="Rev" -> E's label is "Rev #3" and to="Rev #3" reaches only E
```

Write the router cases as full tests with these exact assertions, using `aToB`-style helpers. Pass a `titleOf` that maps the fixture titles to `start` and to `answer`.

- [ ] **Step 2: Run them to see them fail.** Run `npx vitest run src/canvas/linkLabels.test.ts src/canvas/linkProtocol.test.ts src/canvas/linkRouter.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement the Interfaces.** In `linkWiring.ts`, `start()` calls `router.start(paneId, prompt, host.linksOfPane(paneId), host.titleOf)`. Add the `LinkLayer` key mapping and the string row.

- [ ] **Step 4: Run the tests and gates.** Run `npx vitest run src/canvas src/i18n/i18n.test.ts` and `npx tsc --noEmit`. Expected: PASS / clean.

- [ ] **Step 5: Commit.** Commit the files above with "Links: peer labels and to= addressing" and the trailer.

---

### Task 5: Conversation log model and feeding

**Files:**
- Create: `src/canvas/linkLog.ts`, `src/canvas/linkLog.test.ts`
- Modify: `src/canvas/linkRouter.ts` (end reasons, `onChainEnded`, `Delivery` fields), `src/canvas/linkRouter.test.ts`
- Modify: `src/canvas/linkWiring.ts` (`LinkHost.workspaceOf`, log feeding, `LinkControl.log`), `src/canvas/linkWiring.test.ts` (the host fixture gains `workspaceOf: () => 1`)
- Modify: `src/workspace/WorkspaceManager.ts` (host `workspaceOf: (id) => this.workspaceOfPane(id)`, `get linkLog()`, `endChainOf` call sites pass reasons)

**Interfaces:**
- Consumes: Task 4's `start(...)` result with `chain` and `label`, and `labelOf`.
- Produces, in `linkRouter.ts`:
  - `export type ChainEndReason = "no" | "missing" | "malformed" | "capped" | "left" | "unknown-recipient" | "took-over" | "not-sent" | "replaced" | "stopped" | "queue-refused";`
  - `onChainEnded(cb: (e: { chain: string; reason: ChainEndReason }) => void): () => void`.
  - The private `endChain(id, reason: ChainEndReason)` fires it once per ended chain. Each existing caller passes its reason:

    | Caller | Reason |
    |---|---|
    | `answer` (verdict / capped / left / unknown-recipient) | the outcome's reason |
    | `delivered` with `!sent` | `"not-sent"` |
    | `start`, and `delivered` stealing a member (`leave(…, true)`) | `"replaced"` |
    | `leave(…, false)` emptying a chain, from `humanInput` | `"took-over"` |
    | `leave(…, false)` emptying a chain, from `forgetPane` | `"left"` |

    To support the two `leave(…, false)` rows, `markLeft(paneId, reason)` and `leave(paneId, wholeChain, reason)` take a `ChainEndReason` parameter. `humanInput` passes `"took-over"` and `forgetPane` passes `"left"`.
    | `endChainOf(paneId, state?, reason: ChainEndReason = "stopped")` | its argument |
    | `stopAll` | `"stopped"` |

  - `Delivery` gains `chain: string; body: string; round: number; fromLabel: string; toLabel: string`.
  - `chainIdOf(paneId: Uuid): string | undefined`.
- Produces, in `linkLog.ts`:
  - `export const LOG_MAX = 300; export const LOG_TEXT_MAX = 4000;`
  - `export type LogStatus = "queued" | "sent" | "not-sent" | "refused";`
  - `export type LogReason = ChainEndReason | "no-answer" | "unbound";`
  - `export interface LinkLogEntry { at: number; chain: string; kind: "start" | "hop" | "stop"; linkId?: string; fromTitle: string; toTitle?: string; round?: number; text: string; status?: LogStatus; reason?: LogReason; tag?: string }`. `status` is set on start/hop entries and `reason` on stop entries. `tag` is internal, used for delivery matching.
  - `export class LinkLog { constructor(now: () => number = Date.now) }` with:
    - `add(ws: number, e: Omit<LinkLogEntry, "at">): void`. It stamps `at`, clips `text` to 4000 code points and keeps the newest 300 per workspace.
    - `markDelivered(tag: string, sent: boolean): void`. It sets the newest entry with that tag (any workspace) to `sent` / `not-sent` unless it is `refused`. A late real delivery overrides a `not-sent` set by `settleChain`.
    - `setStatus(tag: string, status: LogStatus): void`.
    - `settleChain(chain: string): void`. It flips that chain's `queued` entries to `not-sent`.
    - `entries(ws: number, chain?: string): readonly LinkLogEntry[]`, oldest first.
    - `lastChainOfLink(ws: number, linkId: string): string | null`, the chain of the newest entry with that `linkId`.
    - `onChange(cb: () => void): () => void`, fired after every mutation.
  - `export function entryHead(e: LinkLogEntry, tr: (key: string) => string): string`:

    | Entry kind | Head |
    |---|---|
    | start | `${fromTitle} · ${tr("links.log.start")} · ${tr(statusKey)}` |
    | hop | `${fromTitle} → ${toTitle} · ${tr("links.log.round").replace("{n}", String(round))} · ${tr(statusKey)}` |
    | stop | `${tr("links.log.stop")} · ${tr(reasonKey)}` |

    - `statusKey` is `links.log.<queued|sent|notSent|refused>`.
    - `reasonKey` is `links.reason.<camelCase of the reason>`, e.g. `links.reason.unknownRecipient`, `links.reason.tookOver`.
- Produces, in `linkWiring.ts`:
  - `LinkHost.workspaceOf(paneId: Uuid): number | null`.
  - `LinkControl.log: LinkLog`.
  - `wireLinks(host, bus, router?, sleep?, log: LinkLog = new LinkLog())`.
- **Feeding.** Entries go to the workspace recorded for the chain at `start`, held in a private map from chain to `{ ws, startLabel }`; skip logging when `workspaceOf` is null.
  - `start`: a `start` entry, `{fromTitle: label, text: prompt (the user's text, not withRules), status: "queued", tag}`. If enqueue fails, `setStatus(tag, "refused")`, then `endChainOf(paneId, "stopped", "queue-refused")`.
  - `handleTurn` deliver: a `hop` entry per delivery, `{linkId, fromTitle: fromLabel, toTitle: toLabel, round, text: body, status: "queued", tag}`. On an enqueue refusal, `setStatus(tag, "refused")`, then end with `"queue-refused"`.
  - `handleTurn` stop with `no-answer` / `unbound`: a `stop` entry for `router.chainIdOf(paneId)`. The chain lives on.
  - `tagged-prompt-delivered` with a link tag: `log.markDelivered(tag, sent)`, before `router.delivered`.
  - `router.onChainEnded`: a `stop` entry `{fromTitle: startLabel, text: "", reason}`, then `log.settleChain(chain)`, then delete the chain's map entry.
  - `WorkspaceManager.updateLink` (disable) and `deleteLink` pass reason `"stopped"`. That is the default, so there is no call change.

- [ ] **Step 1: Write the failing tests.**

```ts
// linkLog.test.ts
it("ring_buffer_keeps_300_per_workspace_and_clips_text", () => {
  const log = new LinkLog(() => 5);
  for (let i = 0; i < 305; i++) log.add(1, { chain: "c", kind: "hop", fromTitle: "A", text: String(i), status: "queued" });
  log.add(2, { chain: "d", kind: "start", fromTitle: "B", text: "x".repeat(5000), status: "queued" });
  expect(log.entries(1).length).toBe(300);
  expect(log.entries(1)[0].text).toBe("5");
  expect(log.entries(2)[0].text.length).toBe(4000);
  expect(log.entries(2)[0].at).toBe(5);
});
it("delivery_flips_by_tag_and_settle_ends_queued", () => {
  const log = new LinkLog();
  log.add(1, { chain: "c", kind: "hop", fromTitle: "A", toTitle: "B", text: "t", status: "queued", tag: "T1" });
  log.add(1, { chain: "c", kind: "hop", fromTitle: "A", toTitle: "C", text: "t", status: "queued", tag: "T2" });
  log.add(1, { chain: "c", kind: "hop", fromTitle: "A", toTitle: "D", text: "t", status: "refused", tag: "T3" });
  log.markDelivered("T1", true);
  log.settleChain("c");
  expect(log.entries(1).map((e) => e.status)).toEqual(["sent", "not-sent", "refused"]);
  log.markDelivered("T2", true);   // a delivery that was mid-paste still wins
  log.markDelivered("T3", true);
  expect(log.entries(1).map((e) => e.status)).toEqual(["sent", "sent", "refused"]);
});
it("filter_by_chain_and_last_chain_of_link", () => {
  // two chains on L1: lastChainOfLink returns the newer; entries(1, "c1") holds only c1's
});
it("entry_head", () => {
  const tr = (k: string) => (k === "links.log.round" ? "round {n}" : k);
  expect(entryHead({ at: 0, chain: "c", kind: "hop", fromTitle: "A", toTitle: "B", round: 2, text: "", status: "not-sent" }, tr)).toBe("A → B · round 2 · links.log.notSent");
  expect(entryHead({ at: 0, chain: "c", kind: "stop", fromTitle: "A", text: "", reason: "unknown-recipient" }, tr)).toBe("links.log.stop · links.reason.unknownRecipient");
  expect(entryHead({ at: 0, chain: "c", kind: "start", fromTitle: "A", text: "", status: "sent" }, tr)).toBe("A · links.log.start · links.log.sent");
});
```

Router tests:
- `chain_end_reasons_are_reported_once`: collect `onChainEnded` events. Assert, one case each:
  - a `no` verdict gives `[{chain:"c1", reason:"no"}]`;
  - `delivered(tag, false)` gives `"not-sent"`;
  - restarting on A gives `"replaced"` for c1;
  - `humanInput` on the only member gives `"took-over"`;
  - `forgetPane` gives `"left"`;
  - `stopAll` gives `"stopped"`;
  - `endChainOf("A", "stopped", "queue-refused")` gives `"queue-refused"`.
- `delivery_carries_chain_body_round_and_labels`: `d.chain === "c1"`, `d.body === "x"`, `d.round === 1`, `d.fromLabel`/`d.toLabel` from the frozen labels.

Wiring tests (existing fixture, `workspaceOf: () => 1`):
- `log_records_start_hop_and_delivery`: after `startA()` and an answer yes, then B's delivery `sent`, `ctl.log.entries(1)` kinds are `["start","hop"]`, the statuses are `["sent","sent"]`, the start text is `"Discuss"` and the hop text is `"ok"`.
- `stop_all_logs_stopped_and_settles_queued`: after a hop is queued but not delivered, `ctl.stopAll()`. The last entry is `{kind:"stop", reason:"stopped"}` and the hop's status is `"not-sent"`.
- `queue_refusal_is_logged`: with `setup(fetch, false)`, `ctl.start` gives a start entry `refused` and a stop `queue-refused`.
- `no_answer_logs_a_stop_and_keeps_the_chain`.

- [ ] **Step 2: Run them to see them fail.** Run `npx vitest run src/canvas/linkLog.test.ts src/canvas/linkRouter.test.ts src/canvas/linkWiring.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement the Interfaces and the feeding rules.** `stopAll()` in the wiring keeps `host.dropTaggedPrompts(LinkRouter.isLinkTag)`. The router's `stopAll` now ends chains through `endChain(id, "stopped")`, so the log sees each one.

- [ ] **Step 4: Run the tests and gates.** Run `npx vitest run src/canvas` and `npx tsc --noEmit`. Expected: PASS / clean.

- [ ] **Step 5: Commit.** Commit the files above with "Links: in-memory conversation log with stop reasons" and the trailer.

---

### Task 6: Conversation timeline overlay

**Files:**
- Create: `src/canvas/LinkTimeline.ts` (DOM, checked by hand, like `LinkLayer.ts`)
- Modify: `src/canvas/LinkLayer.ts` (the popover "Conversation" button, the toolbar button)
- Modify: `src/i18n/linkStrings.ts`, `src/style.css` (`.link-timeline*`, in the style of `.link-popover`)

**Interfaces:**
- Consumes: `manager.linkLog: LinkLog` and `entryHead` (Task 5).
- Produces: `export function openLinkTimeline(log: LinkLog, wsId: number, chain: string | null): () => void`, which returns `close`.
  - It is a body-level overlay with a title: `t("links.log.titleChain")` when `chain` is given, else `t("links.log.titleAll")`.
  - Entries are oldest first, newest at the bottom, and it scrolls to the bottom on open and on each change.
  - Each entry is a row with `entryHead(e, t)` and, when `text` is non-empty, a collapsed `<details>` holding `text` in a `<pre>`. Everything is set via `textContent`.
  - An empty list shows `t("links.log.empty")`.
  - It re-renders on `log.onChange`. It closes on Escape and on its close button (`t("links.log.close")`), and unsubscribes on close. Opening a second timeline closes the first.
  - The popover button `t("links.conversation")` calls `openLinkTimeline(manager.linkLog, wsId, manager.linkLog.lastChainOfLink(wsId, id))`. It is disabled when that is null.
  - The toolbar button (class `canvas-toolbar__link-log`, text `t("links.log.open")`) sits next to stop-all and opens with `chain = null`. The layer's dispose removes it and closes an open timeline.
- New `linkStrings` rows (13 languages; English given):

  | Key | English |
  |---|---|
  | `conversation` | "Conversation" |
  | `log.open` | "Conversations" |
  | `log.titleChain` | "Link conversation" |
  | `log.titleAll` | "All link conversations in this workspace" |
  | `log.empty` | "Nothing yet" |
  | `log.close` | "Close" |
  | `log.start` | "opening prompt" |
  | `log.stop` | "conversation ended" |
  | `log.round` | "round {n}" |
  | `log.queued` | "queued" |
  | `log.sent` | "sent" |
  | `log.notSent` | "not sent" |
  | `log.refused` | "refused by the queue" |

  Reason rows `reason.<key>`:

  | Key | English |
  |---|---|
  | `no` | "agent answered no" |
  | `missing` | "reply tag missing" |
  | `malformed` | "reply tag malformed" |
  | `capped` | "round limit reached" |
  | `left` | "the next agent left" |
  | `unknownRecipient` | "named no linked agent" |
  | `tookOver` | "you took over a pane" |
  | `notSent` | "message not sent" |
  | `replaced` | "a new conversation replaced it" |
  | `stopped` | "stopped by you" |
  | `queueRefused` | "refused by the queue" |
  | `noAnswer` | "no answer found" |
  | `unbound` | "waiting for the agent's session" |

- [ ] **Step 1: Implement `openLinkTimeline`, the two buttons, the strings and the CSS.**
- [ ] **Step 2: Run the gates.** Run `npx vitest run src/i18n/i18n.test.ts src/canvas` and `npx tsc --noEmit`. Expected: PASS / clean.
- [ ] **Step 3: Manual check in `pnpm tauri dev`.**
  - Run a two-agent conversation: the popover's Conversation shows start, then the hops with `sent`, then the end reason.
  - Stop all mid-hop: the queued hop shows `not sent` and the end shows "stopped by you".
  - A title or answer containing `<b>` shows literally.
- [ ] **Step 4: Commit.** Commit with "Links: conversation timeline overlay" and the trailer.

---

### Task 7: Chain start/stop calls for the phone (Plan C)

**Files:**
- Modify: `src/canvas/linkRouter.ts` (`busy`, `stopChainsOf`), `src/canvas/linkRouter.test.ts`
- Modify: `src/canvas/linkWiring.ts` (`tryStart`, `stopChainsOf`, `busy`), `src/canvas/linkWiring.test.ts`
- Modify: `src/workspace/WorkspaceManager.ts` (public wrappers next to `startLinkConversation`, ~2641)

**Interfaces** (Plan C consumes these; the names are final):
- `LinkRouter`:
  - `busy(paneId: Uuid): boolean`. True when the pane is a member of a chain, or a pending hop of a live chain is addressed to it.
  - `stopChainsOf(paneId: Uuid, reason: ChainEndReason): string[]`. It ends every distinct chain in {the pane's chain} ∪ {chains of pending hops to the pane}, exactly as `endChainOf(…, "stopped", reason)` does for each, and returns all dropped tags.
- `LinkControl`:
  - `tryStart(paneId: Uuid, prompt: string): "started" | "none" | "busy" | "full"`:
    - `busy` if `router.busy`;
    - `none` if `outgoing(host.linksOfPane(paneId), paneId)` is empty;
    - otherwise it runs the existing `start` path: `"started"` if it queued, `"full"` if the queue refused, which is already logged as `queue-refused`.
  - `stopChainsOf(paneId: Uuid): boolean`. It sweeps `router.stopChainsOf(paneId, "stopped")` and returns whether any chain ended.
  - `busy(paneId: Uuid): boolean`.
- `WorkspaceManager`:
  - `export type LinkStartResult = "started" | "none" | "busy" | "gone" | "full" | "empty";`
  - `startLinkChain(paneId: Uuid, text: string): LinkStartResult`:
    - `"gone"` if the pane is not a `TerminalPane` or has no agent lead (as remote `interrupt`);
    - `"empty"` if `text.trim() === ""`;
    - else `this.linkCtl.tryStart(paneId, text)`.
    - A busy agent is queued, not refused, so there is no fit or dialog check (spec call "Phone start"). The desktop's `startLinkConversation` is unchanged: it still replaces a running chain.
  - `stopLinkChainsOf(paneId: Uuid): "stopped" | "none" | "gone"`. `"gone"` if the pane is not a `TerminalPane`.
  - `linkSummary(paneId: Uuid): { out: number; active: boolean }`, for `list.links`: `out` is the enabled outgoing link count, `active` is `linkCtl.busy(paneId)`.

- [ ] **Step 1: Write the failing tests.**
  - **Router:**
    - `busy_covers_members_and_pending_targets`: before A's delivery to B lands, `r.busy("B")` is true and `r.busy("C")` false.
    - `stop_chains_of_a_pending_target_ends_the_chain`: `stopChainsOf("B", "stopped")` returns the pending tag and `r.inChain("A")` becomes false.
  - **Wiring:**
    - `try_start_reports_none_busy_full_and_started`:
      - with `links = []` it is `"none"`;
      - after `startA()`, `turnA()` and the answer yes (the hop to B queued, not yet delivered), `tryStart("A", "x")` and `tryStart("B", "x")` are both `"busy"`;
      - `setup(fetch, false)` gives `"full"`;
      - a fresh setup gives `"started"`, with the start entry in `ctl.log`.
    - `stop_chains_of_reports_and_logs`: true with a stop entry with reason `"stopped"`; a second call is false.
- [ ] **Step 2: Run them to see them fail.** Run `npx vitest run src/canvas/linkRouter.test.ts src/canvas/linkWiring.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the Interfaces.**
- [ ] **Step 4: Run the tests and gates.** Run `npx vitest run src/canvas` and `npx tsc --noEmit`. Expected: PASS / clean.
- [ ] **Step 5: Commit.** Commit with "Links: start/stop/summary calls for remote control" and the trailer.

---

### Task 8: Whole-plan gate and review

- [ ] **Step 1: Run the full suite.** Run `npx vitest run`, `npx tsc --noEmit`, `cargo fmt --all -- --check`, `cargo clippy --workspace -- -D warnings`, `cargo test --no-default-features --lib -p ymux` and `cargo check --no-default-features --lib --tests -p ymux`. Expected: all green.
- [ ] **Step 2: Whole-plan review.** It is a Claude `code-review` pass over the plan's commits, not Codex (owner's choice, 2026-12-10). Ask it to check:
  - the Review Focus list;
  - the anti-goals (no double Codex delivery; link text never logged or sent);
  - whether the tests are proportionate.
- [ ] **Step 3: Fix any findings in follow-up commits and re-run Step 1.**
