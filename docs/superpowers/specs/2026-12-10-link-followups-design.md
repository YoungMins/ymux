# Agent links follow-ups: design

Date: 2026-12-10. Builds on `2026-12-09-canvas-agent-links-design.md` (canvas workspaces + agent links, merged to `main` at 490d560).

## Why

The canvas and agent links have landed on `main`. The owner asked to carry out every follow-up proposed after the merge ("위의 내용들 모두 진행해줘"):

1. Exact Codex turn end.
2. A conversation timeline.
3. `to=` addressing.
4. A per-link role or instruction.
5. Start and stop from the phone.
6. Canvas snapping and a minimap.
7. Docs and Store text.

The aim is to make agent-to-agent conversations reliable (1), followable (2), steerable (3, 4) and reachable away from the desk (5), and to make the canvas easier to arrange (6).

## Goals / non-goals / anti-goals

- **Goals:** the seven items below, each shippable on its own, with tests on the pure parts.
- **Non-goals:**
  - group nodes, or workspaces inside the canvas (the owner decided on 2026-12-10 to keep workspaces as they are);
  - links across workspaces;
  - persisting conversation history to disk;
  - deploying the server or PWA (the owner deploys to the NAS).
- **Anti-goals:**
  - Anything that weakens rule 19's model: the desktop stays the only authoriser, there is no plaintext command, and the relay never reads a body.
  - Link text leaving the machine, being logged, or reaching `Debug`.
  - A Codex turn signal that fires twice for one turn, which would double-deliver.
  - Snapping that fights the user. It must be easy to disable mid-drag.

## Constraints

CLAUDE.md rules apply, especially:

- **Rule 2:** `AgentLink` is not `PaneSpec`, but the Rust/TS sync discipline is the same.
- **Rule 6:** shortcuts.
- **Rule 7:** i18n, 13 languages.
- **Rule 14:** refit on re-show.
- **Rule 16:** guards.
- **Rule 17:** the Codex tail is bound to the tracker and matched by cwd, and capture never blocks.
- **Rule 19:** remote.

Workspaces are carried wholesale in `merge_layouts_from`, so a new `AgentLink` field persists with only `#[serde(default)]`.

## Approaches considered

### 1. Codex turn end

- **(a) Chosen: the backend reads the rollout's `task_complete`.**
  - Generalise `activity::runtime::codex_tick` so it tails tracker-bound Codex panes whether or not the activity log is on. It already only runs for those panes.
  - Only `tap.offer` stays behind the opt-in.
  - On `CodexItem::TaskComplete`, emit the Tauri event `codex-turn-ended {pane_id, turn_id}` to `main`.
- **(b) Rejected: a better quiet heuristic.** It is still a guess.
- **(c) Rejected: parse Codex's TUI screen.** It is brittle across versions.

### 2. Timeline

- **(a) Chosen: an in-memory log in the frontend, fed by the wiring.**
- **(b) Rejected: re-read both transcripts on demand.** The cost is high, and it cannot show queued, sent or not-sent.

### 3. `to=`

- **(a) Chosen: peer names in the protocol; `to=` filters fan-out by name.**
- **(b) Rejected: address peers by link id.** Agents handle ids badly, and names are what the user sees.

### 4. Instruction

- **(a) Chosen: a free-text field on the link, sent with each delivery along it.**
- **(b) Rejected: role presets.** They are premature, and can be added later on top of (a).

### 5. Phone

- **(a) Chosen: a new sealed op, `link`, and link state in `list`. Desktop and PWA only.** The relay forwards sealed bodies without reading them, so the server code is unchanged.
- **(b) Rejected: reuse `prompt` with a magic prefix.** It hides a control action inside text and bypasses capability reasoning.

### 6. Canvas

- **(a) Chosen: grid snap plus edge-alignment snap, both in pure geometry, with Alt to bypass, and a toggleable minimap overlay.**
- **(b) Rejected: grid only.** Aligning panels is what users actually want.

## Design

### 1. Exact Codex turn end

**Backend** (`src-tauri/src/activity/runtime.rs`, `agent_scan.rs` loop):

- `codex_tick` always computes targets and polls tailers. Targets are the same as today: tracker-bound, active Codex sessions whose rollout `session_meta.cwd` matches the pane cwd (rule 17).
- `rt.tap.offer` is called only when `tap.enabled`.
- A newly seen pane starts at the file end. This is the same no-backfill rule as enabling the log today.
- For each `TaskComplete` or `TurnAborted` (rollout `turn_aborted`, written on interrupt), emit `codex-turn-ended` with `{pane_id, turn_id}`.
- No text is carried. `last_agent_message` is not sent, because the answer is still read through `canvas_last_answer`.
- The read cap per poll stays as it is.
- Latency is one scan tick (about 2 s). That is acceptable.

**Frontend:**

- A listener turns `codex-turn-ended` into `paneEvents` `agent-turn-ended {agent:"codex"}`.
- In `WorkspaceManager`, the quiet-decay path (`running → done` on a Codex process lead) stays only as a fallback, for panes whose Codex has never produced an exact event this run.
- Once a pane has had an exact event, quiet decay is delayed, not disabled: it starts a 15 s timer for the pane, an exact event for that pane cancels it, and when it fires it emits only if the pane's status is still done/idle. This covers a turn that ends with no exact line (missed line). Reset (new session id, tail ended, agent leaving) cancels a pending timer.
- Duplicates are suppressed by (pane, `turn_id`) only; an empty `turn_id` never swallows later turns. An exact event is always emitted, even right after an early fallback (the router already skips a second read after a forwarded answer and re-reads after a no-answer).
- This also retires the docs-note item ("Codex turn end = quiet decay"): the docs now describe the exact signal plus its fallback.

### 2. Conversation timeline

**Model:** `src/canvas/linkLog.ts` (pure).

- One ring buffer per workspace, at most 300 entries, memory only, this run only.
- Each entry is `{at, chain, kind: "start"|"hop"|"stop", linkId?, fromTitle, toTitle?, round?, text, status: "queued"|"sent"|"not-sent"|"refused", reason?}`.
- `text` is clipped to 4000 chars for display.
- The log is never persisted, never logged, and never sent anywhere (rule 19's `chat::last` note applies).

**Feeding** (`linkWiring.ts`):

- `start` writes the opening prompt.
- `handleTurn` writes one `hop` per `Delivery`, as `queued`.
- `tagged-prompt-delivered` flips the entry to `sent` or `not-sent` by tag.
- Chain end or stop writes `stop` with the reason (capped, no/missing/malformed, took-over, stopped by user, refused by queue, unknown recipient).

**UI:**

- A "Conversation" button in the link popover opens the timeline filtered to that link's chain.
- A toolbar button next to stop-all opens the whole workspace's log.
- The view is a body-level overlay: newest at the bottom, each hop as "from → to · round n · status" with the text collapsible.
- Strings go in `src/i18n/linkStrings.ts`, in 13 languages.

### 3. `to=` addressing

**Peers:**

- Every text that reaches an agent in a chain carries the list of that agent's outgoing peers. That text is the start prompt via `withRules`, and each delivery via `wrapDelivery`.
- The list is made of peer labels.
- A label is the target pane's title. When two outgoing peers share a title, they get ` #2`, ` #3` and so on, in link-creation order.
- `RULES_BLOCK` explains `[ymux-reply: yes to="A, B"]`: send only to the named peers. Leaving out `to=` sends to all, as today.

**Routing** (`linkRouter.answer`):

- `to` is split on commas, trimmed, and matched case-insensitively against the labels.
- Matched peers get the delivery.
- If none matches, the chain stops with reason `unknown-recipient`, which is visible like `took-over`.
- Names that do not match are ignored when at least one name matches.
- `to=` with `no` is ignored.

### 4. Per-link instruction

**Model:**

- Rust `AgentLink.instruction: String`, with `#[serde(default)]` (rule 3: String, not Option).
- TS `instruction?: string`.
- `patchLink` trims the text and clips it to 500 chars.
- Round-trip tests go next to the existing ones.

**Delivery:** `wrapDelivery` takes an optional instruction and, when it is non-empty, adds one marked line inside the wrapper. For example: `Instruction for this link: <text>`. The builder picks the exact framing. It must be placed so that `parseReply` and `stripReplyLine` are unaffected.

**UI:** a textarea in the link popover, saved on blur via `manager.updateLink`. The link badge shows a small marker when an instruction is set.

### 5. Start and stop from the phone

**Protocol:**

- New sealed op `link`, with fields `{pane, action: "start"|"stop", text?}`.
- `start` requires capability `prompt`. Its `text` is the opening prompt: `clip::clean_prompt`, the `!` refusal (in Rust, same as `prompt`), and the same length limits as `prompt`.
- `stop` requires `respond`. It stops every chain the pane is in.
- `stop_all` is out of scope. The builder may add it as `action:"stop_all"` with `{pane}` naming any pane of the workspace, if it is trivial.
- Results:
  - `started`
  - `stopped`
  - `none`, meaning the pane has no outgoing links for `start`, or is in no chain for `stop`
  - `busy`, meaning the pane is already in a chain for `start`
  - `gone`
  - `refused`, which only Rust may answer, like `prompt`
- Everything goes through `authorise`. A pasted prompt in `start` follows `sendToPane`'s pre-checks, exactly as `remoteOps.prompt` does: deadline, fit and dialog checks.
- Audit: an individual line per accepted `link` write. That is a write, as with `prompt`.

**`list`:** each pane gains `links: {out: number, active: boolean}`. It is rebuilt field by field in `clip::reply_data`, with numbers and booleans only.

**Code:**

- `proto.rs`: `Op`, `Request`, `parse_request`, and fixing the stale "seven ops" comment.
- `engine.rs`: the capability rule.
- `src/remote/remoteOps.ts`: the case plus the `FAILURE` entry.
- `src/types.ts`.
- `yMux-Server/PROTOCOL.md` (sibling repo at `D:\Git\yMux-Server`).
- `yMux-Server/web`: a "Start conversation" button (asks for the text) and a "Stop" button on a pane whose `links.out > 0` / `links.active`.

The server's Rust code is unchanged, because it relays sealed bodies. If the server validates op names anywhere, the builder adds `link` there. Copied fixtures change only if a vector is added. Deploying the server or PWA is the owner's step.

### 6. Canvas snapping and minimap

**Snapping:** pure helpers in `src/canvas/geometry.ts`.

- `snapMove(rect, others, zoom)` and `snapResize(rect, edge, others, zoom)`.
- An edge snaps to another panel's left, right, top or bottom edge or centre line when it is within 6 screen px (`6/zoom` world units).
- Failing that, it snaps to an 8-world-px grid.
- Hooked in `WorkspaceCanvas.startMove` / `startResize`.
- Holding Alt disables snapping for that frame.
- While a snap to another panel is active, a thin guide line is drawn in the overlay.
- `MIN_W` / `MIN_H` still win.

**Minimap:**

- A small overlay in the canvas's bottom-right corner.
- It shows every panel rect, scaled, with the agent-status colour where known, plus the current viewport rect.
- Clicking or dragging pans the view.
- A toolbar toggle controls it. The on/off state is a user setting, `canvas_minimap: bool`, default true. The setting is copied in `merge_layouts_from` (memory note: a setting missing there reverts on restart).
- It is hidden while a panel is fullscreen.

### 7. Docs and Store text

**README.md / README.ko.md / README.ja.md:**

- canvas section: snapping (Alt), minimap;
- agent links section: protocol tag, `to=`, instruction, timeline, round cap, stop, phone start/stop;
- removal of any leftover Office-view text.

**CLAUDE.md:** structure entries (`linkLog.ts`, the Codex turn-end event), rule 17 (the Codex tail now runs for turn ends even when the activity log is off; only capture is opt-in), and rule 19 (op `link`, `list.links`).

**`listingData.csv`:** replace the `OFFICE VIEW` paragraph in `Description` (line ~35) and the `Feature12` row (~876) with canvas + agent-links text, in every language column.

## Order and packaging

Work goes on a new branch from `main`, as four plans in this order:

- **A, link core:** items 1, 4, 3, 2. Item 4 comes before 3 because both change `wrapDelivery`. The timeline comes last, to log the new stop reasons.
- **B, canvas:** item 6.
- **C, phone:** item 5, ymux plus `yMux-Server`.
- **D, docs and Store:** item 7.

Each plan ends with a Claude `code-review` pass (the owner chose this over Codex on 2026-12-10).

## Calls made after the builder check

Marked as the designer's calls; the owner may overrule any.

- **Peer labels (item 3):** cleaned before use. Control/format characters, quotes, commas and brackets are removed, whitespace collapsed, clipped to 40 chars, empty → `Agent`. Labels are frozen per chain at `start`, a map paneId → label over every pane reachable in the chain, deduped with ` #2`… in link-creation order. Later title changes don't break `to=` mid-chain. Labels are presented as quoted data in the rules text, never as instructions.
- **Phone `start` (item 5):** the same as the desktop's start. `text` becomes the opening prompt to that pane through `router.start` and the prompt queue. A busy agent is queued, not refused, so the page applies no fit or dialog pre-check; the result `started` means queued. `busy` = the pane is in any running chain, whatever its position. `none` = no outgoing enabled links. Rust still applies `clean_prompt` and the `!` refusal.
- **Codex exact-seen state (item 1):** the event carries `{pane_id, session_id, turn_id}`. "Exact seen" is kept per (pane, Codex session id). A new session id, the pane's binding dropping, or the agent leaving resets it, and the quiet-decay fallback is immediate again. A turn that completed before the tail started is not replayed; the fallback doesn't cover it either. Accepted: a conversation hop is only expected after a turn the user started via a link, by which time the tail exists. Duplicate rule: one `agent-turn-ended` per (pane, turn). Exact events are always emitted (dedupe by (pane, turn) only); once exact has been seen, the fallback is delayed 15 s and cancelled by an exact event, and fires only if the pane is still done/idle.
- **Minimap setting (item 6):** toolbar toggle only, no Settings row. It saves through the normal config save at once and is copied in `merge_layouts_from`.
- **Store text (item 7):** every language column already in `listingData.csv` is rewritten; the builder translates, as the existing columns were. Release notes are not touched.
- **yMux-Server (item 5):** work on a new branch `feat/link-op` in `D:\Git\yMux-Server`, committed, not pushed or deployed. The PWA hides the link buttons unless the pane entry has `links`, so an older desktop without the op shows nothing new. An `unknown_op` reply shows a short "desktop too old" note.
- **Instruction scope (item 4):** an instruction belongs to the link's receiver and rides only on deliveries along that link. The opening prompt is not on a link and carries none.

## Left to the builder

- The exact text of `RULES_BLOCK` and the instruction line.
- The duplicate-suppression rule for Codex turn ends, which must be tested.
- The timeline's visual layout, within the existing link popover and overlay styles.
- Snap thresholds may be tuned, if 6 px or 8 px feels wrong in tests.
- Whether `stop_all` fits trivially into op `link`.

## 8. Antigravity CLI (`agy`) support (added 2026-12-10, owner approved scope)

Facts checked on this machine: `agy.exe` at `%LOCALAPPDATA%\agy\bin\agy.exe` (native exe). Flags: `--dangerously-skip-permissions` (auto-approve), `-c`/`--continue` (latest conversation), `--conversation <id>` (resume by id). Data under `~/.gemini/antigravity-cli/` (the older `~/.gemini/antigravity/` belongs to the IDE and old conversations): `conversations/<uuid>.db` (SQLite) and `brain/<uuid>/.system_generated/logs/transcript_full.jsonl` (JSONL; `transcript.jsonl` beside it truncates long answers; lines have `step_index`, `source` (`SYSTEM`/`MODEL`/…), `type` (e.g. `PLANNER_RESPONSE`), `status`, `created_at`, `content`). Hooks exist (`Stop` etc.) but are command-only, which does not fit ymux's http-only hook design (rule 13), so they are out of scope.

In scope:
1. **Launcher:** `agy` row in the "+" launcher (`agent_launch.rs`), bypass flag `--dangerously-skip-permissions`, PATH detection including `%LOCALAPPDATA%\agy\bin` (Windows) and `~/.local/bin` (macOS) in known dirs.
2. **Detection:** `agy` in the process-scan matcher (`agent_scan.rs`), so it shows in the agent tree and drives pane status like Gemini (process lead).
3. **Links:** an `agy` process lead can take part in link conversations.
   - Turn end: quiet decay (process lead `running → done`), like Codex's fallback, no exact signal.
   - Answer: `canvas_last_answer` reads the bound conversation's `transcript_full.jsonl`; the answer is the newest run of `MODEL` `PLANNER_RESPONSE` `content` after the newest user/system input line newer than the hop. Same vetting style as `remote::chat` (canonicalise, inside `~/.gemini/antigravity-cli/brain`, the file must be that conversation's, regular file, one hard link, no links followed). Text cleaned, not redacted, never logged (as `chat::last`).
   - Binding (fail closed, like Codex's disk guess, rule 17): a pane's `agy` is bound to a conversation only when exactly one `brain/<uuid>/…/transcript_full.jsonl` was created after that `agy` process started and no other `agy` process has been seen in the same cwd; `--conversation <id>` / `-c` in argv binds exactly / not at all respectively. Ambiguity → unbound → no answer read (the link shows "no answer").
4. **Resume:** a bound agy session is resumed on restart with `agy --conversation <id>` (plus the pane's startup flags), using the existing resume machinery (`agent_sessions.rs` `AgentKind` gains `Agy`).

Out of scope: exact turn end via `Stop` hook; per-account config dirs (no documented env var); phone `chat`/`image` for agy; fan-out lanes and the token monitor.
