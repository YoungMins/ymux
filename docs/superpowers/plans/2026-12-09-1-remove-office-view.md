# Remove the Office View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete the Office view (`src/office/`, its games, heroes, strings, CSS, shortcut, button and docs) while keeping every non-office behaviour that today rides on office modules.

**Architecture:** First move the pure pieces other code depends on out of `src/office/` (menu detection, pointer drag, the stuck rule, the agent status/tool clocks), with their tests. Then cut the office consumers out of `WorkspaceManager`, `main.ts`, the top bar, the palette, the shortcut list, `TerminalPane` and `quitGuard`. Then delete `src/office/`, `funStrings.ts`, the office i18n keys and CSS, and finally the docs. Every task leaves `npx tsc --noEmit` and `npx vitest run` green.

**Tech Stack:** TypeScript (vanilla, xterm.js), vitest, Tauri 2 / Rust (comment-only change).

**Spec:** `docs/superpowers/specs/2026-12-09-canvas-agent-links-design.md`, section "Office removal".

## Global Constraints

- Paths fixed for later plans: menu detection lives in `src/terminal/menuDetect.ts` (+ `src/terminal/menuDetect.test.ts`), pointer drag in `src/ui/pointerDrag.ts` (+ `src/ui/pointerDrag.test.ts`).
- `WorkspaceManager.sendToPane` keeps its `origin` parameter (5th, same position, same name) and the `applyAgents` status-transition detection; the agent-links plan builds on both.
- `answerNotesSubmit` behaviour for Office keys goes; the phone path (`noteAnswer` from remote ops) keeps it.
- Office localStorage keys are left as they are (spec: harmless). No code to clear them.
- Moved code is moved verbatim (logic and regexes unchanged): remote menu ids fingerprint on `menuOptions`/`findMenu` output (rule 19).
- Rule 6: removing Ctrl+Shift+O touches main.ts, the TerminalPane block list, `shortcutList.ts`, palette `commands.ts`, i18n, and the three README shortcut tables. All six.
- Rule 7: no new user-visible strings are added; removed keys go from all 13 languages at once (they are one object per key).
- No backend behaviour changes. `cargo check --no-default-features --lib --tests -p ymux` must still pass (rule 1).
- Verification set: `npx tsc --noEmit`, `npx vitest run`, `cargo check --no-default-features --lib --tests -p ymux`, `cargo test --no-default-features --lib -p ymux`, `cargo clippy --workspace -- -D warnings`.

## Review Focus

1. Workspace panel stuck badge "tool" (one tool call running ≥ 5 min) must still appear: it read `officeLog.toolSince`, which is being replaced. Pinned by the `AgentClocks` tests in Task 3 and the `agentClock` wiring in Task 4.
2. Phone `since_ms` for a hook agent must still start at the time the agent entered its status, not "now" at first sighting (rule 19, `remoteClock.observe` third argument). Pinned by `AgentClocks.statusSince` tests (Task 3) and Task 4 step that rewires `inputOf`.
3. Remote `answer`/`peek` menu detection and `dialogState` must behave byte-identically after the move. Pinned by the moved `menuDetect.test.ts` plus the untouched `src/remote/*.test.ts` suites (Task 1).
4. A quit (tray "Quit") must still flush drafts, layout and scrollback after `flushFun` goes. Pinned by the remaining `quitGuard.test.ts` cases (Task 4).
5. Ctrl+Shift+O must reach the shell / xterm again (no longer swallowed) and Ctrl+Shift+H/V/W/T/Y/K/B must no longer be blocked by a stale office-full guard. Pinned by `shortcutList.test.ts` (Task 4) and the Task 4 grep for `isOfficeFull`.

---

## File map

| File | Fate |
|------|------|
| `src/terminal/menuDetect.ts` | Create: `MenuOption`, `isInputOption`, `menuOptions`, `findMenu`, `sameOption`, `menuQuestion` moved verbatim from `src/office/peekKeys.ts` (with private `unframe`, `INPUT_OPTION`, `OPTION`, `MENU_ROWS`) |
| `src/terminal/menuDetect.test.ts` | Create: the `menuOptions`, `isInputOption`, `menuQuestion`, `sameOption` describe blocks from `src/office/peekKeys.test.ts` |
| `src/ui/pointerDrag.ts` (+ `.test.ts`) | Create: `git mv` of `src/office/pointerDrag.ts` (+ test) |
| `src/workspace/agentTiming.ts` (+ test) | Modify: gains `SILENT_MS`, `LONG_TOOL_MS`, `Stuck`, `stuckReason` (from `officeQueue.ts`), new `AgentClocks` class, new `turnTransitions` |
| `src/remote/dialogState.ts`, `menuId.ts`, `remoteOps.ts` | Modify: import from `../terminal/menuDetect` |
| `src/workspace/WorkspaceManager.ts` | Modify: office block and hooks out, `AgentClocks` in |
| `src/workspace/WorkspaceBar.ts`, `src/main.ts`, `src/palette/commands.ts`, `src/settings/shortcutList.ts`, `src/terminal/TerminalPane.ts`, `src/tray/quitGuard.ts` (+ test), `src/remote/inputGen.test.ts`, `src/diff/DiffReview.ts`, `src/fanout/FanoutCompare.ts` | Modify |
| `src/office/` (whole folder), `src/i18n/funStrings.ts` | Delete |
| `src/i18n/i18n.ts`, `src/style.css` | Modify: office keys / office CSS out |
| `README.md`, `README.ko.md`, `README.ja.md`, `CLAUDE.md`, `src-tauri/src/token_usage/background.rs`, comments in `src/remote/{inputGen,statusClock,remoteOps}.ts` | Modify: docs/comments |

---

### Task 1: Move menu detection to `src/terminal/menuDetect.ts`

**Files:**
- Create: `src/terminal/menuDetect.ts`, `src/terminal/menuDetect.test.ts`
- Modify: `src/office/peekKeys.ts` (keeps only `PeekKey`, `PEEK_KEYS`, `keyBytes`, `directKey`; re-imports `MenuOption`/`isInputOption` from the new file if it still needs them), `src/office/peekKeys.test.ts` (keeps `keyBytes`, `peekBox`, `directKey` blocks), `src/office/officeQueue.ts` and any other `src/office/*` file importing the moved names (repoint to `../terminal/menuDetect`), `src/remote/dialogState.ts:7`, `src/remote/menuId.ts:21`, `src/remote/remoteOps.ts:9`

**Interfaces:**
- Produces (exact, unchanged signatures):
  - `export interface MenuOption { n: string; label: string; selected: boolean; input: boolean }` (reword the `input` doc: no "peek")
  - `export function isInputOption(label: string): boolean`
  - `export function menuOptions(lines: readonly string[]): MenuOption[]`
  - `export function findMenu(lines: readonly string[]): { options: MenuOption[]; end: number; pointer: string }`
  - `export function sameOption(lines: readonly string[] | null, o: MenuOption): MenuOption | null`
  - `export function menuQuestion(lines: readonly string[], max = 3): string[]`

- [ ] **Step 1: Create `src/terminal/menuDetect.test.ts`** by moving the `menuOptions`, `isInputOption`, `menuQuestion` and `sameOption` describe blocks out of `src/office/peekKeys.test.ts` verbatim, importing from `./menuDetect`. Header comment: what menu detection is for (remote answer/peek, dialog check).
- [ ] **Step 2: Run** `npx vitest run src/terminal/menuDetect.test.ts` — Expected: FAIL, cannot resolve `./menuDetect`.
- [ ] **Step 3: Create `src/terminal/menuDetect.ts`** by moving the six exports above and their private helpers verbatim from `src/office/peekKeys.ts`. Rewrite only the file header comment (no "office peek" wording). Repoint every importer listed under Files.
- [ ] **Step 4: Run** `npx vitest run src/terminal/menuDetect.test.ts src/remote src/office/peekKeys.test.ts` and `npx tsc --noEmit` — Expected: all PASS, tsc clean.
- [ ] **Step 5: Commit**

```bash
git add src/terminal/menuDetect.ts src/terminal/menuDetect.test.ts src/office src/remote
git commit -m "refactor: move menu detection out of the office into terminal/menuDetect"
```

### Task 2: Move pointer drag to `src/ui/pointerDrag.ts`

**Files:**
- Move: `src/office/pointerDrag.ts` → `src/ui/pointerDrag.ts`, `src/office/pointerDrag.test.ts` → `src/ui/pointerDrag.test.ts` (`git mv`)
- Modify: every `src/office/*` importer of `./pointerDrag` (grep) → `../ui/pointerDrag`

**Interfaces:**
- Produces (unchanged): `export function followPointer(move: (ev: PointerEvent) => void, end: (ev: PointerEvent | null) => void): () => void`, `export function swallowNextClick(): void`

- [ ] **Step 1: `git mv` both files**; fix the header comment so it does not say the drags are the office's (it is now a shared UI primitive, consumed later by the canvas).
- [ ] **Step 2: Repoint importers.** `grep -rn "pointerDrag" src` must show only `src/ui/pointerDrag*.ts` and `../ui/pointerDrag` imports.
- [ ] **Step 3: Run** `npx vitest run src/ui/pointerDrag.test.ts` and `npx tsc --noEmit` — Expected: PASS, clean.
- [ ] **Step 4: Commit**

```bash
git add -A src/ui src/office
git commit -m "refactor: move pointerDrag to ui/"
```

### Task 3: Stuck rule, agent clocks and turn transitions into `agentTiming.ts`

The workspace panel's elapsed/stuck badges and the phone's `since_ms` read status/tool start times from `officeLog` today (`officeLog.track` / `statusSince` / `toolSince`). Those three survive as `AgentClocks`; the mail, board notes and tool-call counter go with the office.

**Files:**
- Modify: `src/workspace/agentTiming.ts`, `src/workspace/agentTiming.test.ts`
- Modify: `src/office/officeQueue.ts` (delete the moved four; import them from `../workspace/agentTiming` if office code still uses them), `src/office/officeQueue.test.ts` (move its `describe("stuck agents")` block to `agentTiming.test.ts`)

**Interfaces:**
- Produces, all in `src/workspace/agentTiming.ts`:
  - `export const SILENT_MS = 2 * 60 * 1000;` `export const LONG_TOOL_MS = 5 * 60 * 1000;` `export type Stuck = "silent" | "tool";` `export function stuckReason(a: { working: boolean; tool: string | null; outputAt: number | null; toolSince: number | null; now: number }): Stuck | null` (verbatim move)
  - `export class AgentClocks { constructor(now?: () => number); track(paneId: Uuid, status: string | null, tool: string | null): void; statusSince(paneId: Uuid): number | null; toolSince(paneId: Uuid): number | null }` — `track` semantics copied from `OfficeLog.track` minus the `calls` counter: `status === null` forgets both clocks; a changed status stamps `now()`; a changed tool (including to/from null) stamps `now()`.
  - `export interface TurnTransition { id: Uuid; before: AgentStatus | undefined; after: AgentStatus | undefined }` and `export function turnTransitions(prev: AgentSnapshot, next: AgentSnapshot): TurnTransition[]` — one entry per pane id in either snapshot whose `lead?.status` differs. This is the working→done seam the agent-links plan consumes; Task 4 calls it from `applyAgents`.

- [ ] **Step 1: Write the failing tests** in `agentTiming.test.ts`: change the threshold import to `./agentTiming`, rename `"uses the office thresholds for stuck"` to `"uses the stuck thresholds"`, move in the `stuck agents` block, and add:

```ts
describe("AgentClocks", () => {
  it("stamps status and tool changes, not repeats", () => {
    let t = 1000;
    const c = new AgentClocks(() => t);
    c.track("p", "working", null);
    expect(c.statusSince("p")).toBe(1000);
    t = 2000; c.track("p", "working", "Bash");
    expect(c.statusSince("p")).toBe(1000);
    expect(c.toolSince("p")).toBe(2000);
    t = 3000; c.track("p", "working", "Bash");
    expect(c.toolSince("p")).toBe(2000);
    t = 4000; c.track("p", "done", null);
    expect(c.statusSince("p")).toBe(4000);
    expect(c.toolSince("p")).toBe(4000);
  });
  it("forgets a pane whose agent is gone", () => {
    const c = new AgentClocks(() => 5);
    c.track("p", "working", "Read");
    c.track("p", null, null);
    expect(c.statusSince("p")).toBeNull();
    expect(c.toolSince("p")).toBeNull();
  });
});

describe("turnTransitions", () => {
  it("reports only panes whose lead status changed, including appear and vanish", () => {
    // prev: a working, b done, c working ; next: a done, b done, d idle (c gone)
    expect(turnTransitions(prev, next)).toEqual(expect.arrayContaining([
      { id: "a", before: "working", after: "done" },
      { id: "c", before: "working", after: undefined },
      { id: "d", before: undefined, after: "idle" },
    ]));
    expect(turnTransitions(prev, next)).toHaveLength(3);
  });
});
```

(build `prev`/`next` as minimal `AgentSnapshot` objects with `lead: { status }` cast through the existing type.)
- [ ] **Step 2: Run** `npx vitest run src/workspace/agentTiming.test.ts` — Expected: FAIL (`AgentClocks`, `turnTransitions` not exported).
- [ ] **Step 3: Implement** the Produces list in `agentTiming.ts`; update its header comment (the stuck rule now lives here). Repoint `officeQueue.ts`/office importers.
- [ ] **Step 4: Run** `npx vitest run src/workspace src/office` and `npx tsc --noEmit` — Expected: PASS, clean.
- [ ] **Step 5: Commit** — `git commit -m "refactor: stuck rule, agent clocks and turn transitions live in agentTiming"`

### Task 4: Cut the office out of WorkspaceManager and its callers

**Files:**
- Modify: `src/workspace/WorkspaceManager.ts` (imports 127-129, 151-156; office block ~2570-2726; `officeFloors`/`officeWaiting`/`reviewFromOffice`/`officeLaunchers`/`deliverToOffice`/`noteAgentsForOffice`/`describeTurnSoon`/`closeOffice` ~2728-2915; lines ~1920, 2964, 3238-3240, 3263, 3697, 3777-3837, 4215; `funStore.setActivity` at ~2603 and ~4215)
- Modify: `src/workspace/WorkspaceBar.ts` (`officeSvg` line 20, button block 239-253, refresh 339-340, cleanup 355)
- Modify: `src/main.ts` (import line 30; office-full guard 156-161; Ctrl+Shift+O block 272-277; `flushFun` line 418)
- Modify: `src/palette/commands.ts` (`office.toggle` entry ~145-149)
- Modify: `src/settings/shortcutList.ts` (row 35 and rows 43-47)
- Modify: `src/terminal/TerminalPane.ts` (block list line 410: drop `k === "o"`; delete `acknowledge()` ~1035 and `get applicationCursorKeys()` ~1046, office-only after this task; reword comments at 117, 1005, 1581)
- Modify: `src/tray/quitGuard.ts` (`flushFun?` member + its `bounded(safely(deps.flushFun))` line), `src/tray/quitGuard.test.ts` (the three `flushFun` cases ~84-102)
- Modify: `src/remote/inputGen.test.ts:92-95` (expected `.typeText(` callers drop `workspace/WorkspaceManager.ts`; all four WM callers were office code)
- Modify: `src/diff/DiffReview.ts:994`, `src/fanout/FanoutCompare.ts:582` only if the type change needs it (the literal `{ from: null, kind: "review" | "commit" }` objects stay)

**Interfaces:**
- Consumes: `AgentClocks`, `turnTransitions` (Task 3).
- Produces (in `WorkspaceManager.ts`, exported):
  - `export type SendOriginKind = "prompt" | "review" | "commit";`
  - `export interface SendOrigin { from: Uuid | null; kind: SendOriginKind }`
  - `sendToPane(paneId, text, submit, expectKind?, origin?: SendOrigin, focus?, notAfterMs?, images?)` — signature otherwise unchanged. `origin` is not read by anything after this task; keep it referenced with one `void origin;` statement and a doc line saying the agent-links plan consumes it (needed for `noUnusedParameters`; do not rename it to `_origin`).
  - `private readonly agentClocks = new AgentClocks();`
  - `agentClock(paneId)` returns `{ since: this.agentClocks.statusSince(paneId) ?? this.statusSince.get(paneId) ?? null, outputAt: ..., toolSince: this.agentClocks.toolSince(paneId) }`.
  - In `applyAgents` (same call site, before `this._agents = next`), `noteAgentsForOffice(this._agents, next)` becomes `this.noteAgentTransitions(this._agents, next)`: `private noteAgentTransitions(prev: AgentSnapshot, next: AgentSnapshot): void` calls `this.agentClocks.track(id, next[id]?.lead?.status ?? null, next[id]?.lead?.tool ?? null)` for every id in either snapshot. It does not iterate `turnTransitions` yet (no consumer; no empty loop). Its doc comment names `turnTransitions(prev, next)` as the turn-end detector the agent-links plan calls from here.
  - Remote `inputOf.since` third argument: `this._agents[id]?.lead?.source === "hook" ? this.agentClocks.statusSince(id) : null`.

- [ ] **Step 1: Update the failing-first tests.** In `quitGuard.test.ts` delete the three `flushFun` cases and keep every other case; in `inputGen.test.ts` change the expected `.typeText(` caller list to `["remote/remoteOps.ts", "terminal/TerminalPane.ts"]` and drop "Office peek keys, approve-all" from its comment. Run `npx vitest run src/remote/inputGen.test.ts` — Expected: FAIL (WorkspaceManager still calls `typeText`).
- [ ] **Step 2: WorkspaceManager.** Delete the office imports, the whole "Office view" section, `officeFloors`, `officeWaiting`, `reviewFromOffice`, `officeLaunchers`, `deliverToOffice`, `describeTurnSoon`, `closeOffice`, `officeOpen`, `onOfficeChange`, `isOfficeFull`, `toggleOffice`, `openOffice`, `sendFromOffice`, every `funStore`/`addTask`/`officeLog` call, and the `deliverToOffice` calls at ~1920, ~3831, ~3837. Add `SendOrigin`/`SendOriginKind`, `agentClocks`, `noteAgentTransitions` per Interfaces. Replace `officeLog.clearMail(paneId)` in `forgetInbox` with nothing (clocks are dropped by `track(id, null, …)` when the lead leaves the snapshot). Reword `noteAnswer`'s doc (phone only) and `sendToPane`'s `origin` doc. Then run `npx tsc --noEmit` and remove whatever it reports newly unused (expected: `activityApi` import, possibly `fill`, `t` helpers, `workspaceAccountOfPane` is still used at 984/1136 — keep).
- [ ] **Step 3: Callers.** WorkspaceBar button and its refresh/cleanup lines; main.ts import, office-full guard block (the whole `if (manager.isOfficeFull() …) return;` with its comment), Ctrl+Shift+O block, `flushFun:` line; palette `office.toggle`; shortcutList row `Ctrl+Shift+O` and the five-line "Office view" group; TerminalPane `k === "o"`, `acknowledge`, `applicationCursorKeys`, comments; quitGuard `flushFun`.
- [ ] **Step 4: Verify.** `grep -rn "isOfficeFull\|toggleOffice\|officeLog\|funStore\|flushFun\|deliverToOffice\|OfficeMessageKind\|heroModel\|addTask" src --include=*.ts | grep -v "^src/office/"` — Expected: no output. `npx tsc --noEmit` clean; `npx vitest run` all PASS (in particular `shortcutList.test.ts`, `quitGuard.test.ts`, `inputGen.test.ts`, `agentTiming.test.ts`, `src/remote`).
- [ ] **Step 5: Commit** — `git commit -m "Office view: unhook it from the workspace manager, top bar, shortcut and palette"`

### Task 5: Delete `src/office/`, fun strings, office i18n keys and CSS

**Files:**
- Delete: `src/office/` (entire folder, tests included), `src/i18n/funStrings.ts`
- Modify: `src/i18n/i18n.ts` (import line 4 and spread `...funStrings` at line 92; the contiguous key block from `"shortcut.office"` (line 1258) through the end of `"office.agent"` (just before `"shortcut.inboxNext"`, line 2863): every key matching `^  "(office\.|shortcut\.office)`)
- Modify: `src/style.css`: delete from `/* ── Office view (src/office/)` (line 4424) through the `@media (max-width: 820px) { .office__kinds … }` block (ends line 6395), i.e. up to but not including `/* Toast (ui/Toast.ts) …`. This range holds only `.office*`, `.fun*`, `.hp*`, `.px-sheet` (all only used by `src/office/`) and `.workspace-bar__icon-btn--on` (only used by the removed office button). Checked at planning time: every `@keyframes` in the range is `office-*` and none, nor `--px`/`--wall*`/`--ink`/`--o-scale`, is referenced outside it in any `.css` file. Re-run that check if `style.css` changed since 2026-12-10.

**Interfaces:** none produced.

- [ ] **Step 1: Delete** the folder and file; edit `i18n.ts` and `style.css` as above. Keep `group.office` in `activityStrings.ts` and the `"office"` file group in `settings/activityModel.ts` (Microsoft Office documents, not the view).
- [ ] **Step 2: Verify.** `grep -n -i "office" src/style.css` → no output. `grep -n "\"office\.\|shortcut\.office\|funStrings" src/i18n/i18n.ts` → no output. `grep -rn "\.hp\b\|hp-\|px-sheet\|office__\|fun-" src --include=*.ts` → no output. `npx tsc --noEmit` clean; `npx vitest run` all PASS (i18n completeness tests included).
- [ ] **Step 3: Commit** — `git commit -m "Office view: delete src/office, its strings and CSS"`

### Task 6: Docs, comments and the backend comment

**Files:**
- Modify: `README.md` (section `#### Office view`, lines 175-227, up to `#### Multiple accounts`; shortcut rows 597-601), `README.ko.md` (`#### 사무실 보기` 166-207 up to `#### 여러 계정`; rows 550-554), `README.ja.md` (`#### オフィス表示` 172-213 up to `#### 複数アカウント`; rows 571-575). Also any table-of-contents / feature-list line linking to those sections (grep the anchors).
- Modify: `CLAUDE.md`: delete the `│   ├── office/ …` structure line (line 75, one long line); document the kept modules in the structure instead: add `menuDetect` (menu detection for remote answer/peek and the dialog check) to the `terminal/` line, `pointerDrag.ts` (window-wide pointer drags) to the `ui/` line, and "stuck rule, `AgentClocks`, `turnTransitions` (agentTiming)" to the `workspace/` line; in rule 19, line ~743 drop "Office view, approve-all" from the write list, line ~971 change "An answer typed from the phone or the Office keys" to "An answer typed from the phone".
- Modify: `src-tauri/src/token_usage/background.rs:4` doc comment: drop "the office hero," from the list.
- Modify comments: `src/remote/statusClock.ts:20` ("the office log's time" → "the agent clock's time, `AgentClocks.statusSince`"), `src/remote/inputGen.ts:5` (drop "the Office view's keys and prompt box, approve-all"), `src/remote/remoteOps.ts:136,160` ("like the office peek's buttons" / "the same function the office peek uses" → refer to `menuDetect`).

- [ ] **Step 1: Edit** all of the above. Leave README "Office documents (docx, xlsx, pptx)" lines (README.md:409, .ko:377, .ja:388) alone.
- [ ] **Step 2: Verify Rust untouched in behaviour.** Run `cargo check --no-default-features --lib --tests -p ymux` (Expected: finishes, no errors), `cargo test --no-default-features --lib -p ymux` (Expected: `test result: ok.`, 0 failed; includes `ipc_guard` and i18n-free Rust suites), `cargo clippy --workspace -- -D warnings` (Expected: no warnings; on Linux use the `--no-default-features` variant per rule 1).
- [ ] **Step 3: Commit** — `git commit -m "docs: drop the Office view from the READMEs and CLAUDE.md"`

### Task 7: Final sweep

**Files:** none expected; fix any stray hit in its owning file.

- [ ] **Step 1: Grep.**

```bash
git grep -n -i "office" -- . ':!docs/superpowers' ':!.omc' ':!.omo' ':!.github/release-notes'
git grep -n -i "funStore\|funStrings\|heroModel\|OfficeView\|officeLog\|peekKeys\|toggleOffice\|Ctrl+Shift+O\|Cmd+Shift+O" -- . ':!docs/superpowers'
```

Expected for the first: only these allowed hits —
`src/i18n/activityStrings.ts` (`group.office`, "Office documents"), `src/i18n/i18n.test.ts:52` (`"office"` group), `src/settings/activityModel.ts:60` (`id: "office"` docx/xlsx/pptx), `src-tauri/src/attach.rs` (`officedocument` MIME types), `src-tauri/src/fspath.rs` (Office formats doc comments), `src-tauri/src/activity/redact.rs` (`webhook.office.com`), `src-tauri/src/remote/runtime/e2e.rs` (`Office PC` demo), README "Office documents/文書/문서" lines, and anything under `packaging/` (report Store-listing hits to the owner, do not edit). Expected for the second: no output.
- [ ] **Step 2: Full suite.** `npx tsc --noEmit`, `npx vitest run`, `cargo check --no-default-features --lib --tests -p ymux`, `cargo test --no-default-features --lib -p ymux`, `cargo clippy --workspace -- -D warnings` — Expected: all clean / all pass. Record the new vitest file and test counts (they drop by the office suites) for the reviewer.
- [ ] **Step 3: Manual smoke (dev app, `YMUX_DEV_*` off):** top bar has no office button; Ctrl+Shift+O in a terminal reaches the shell; Ctrl+Shift+H still splits; a running Claude pane shows elapsed time and, after 5 min on one tool, the "tool" stuck badge; tray Quit exits cleanly.
- [ ] **Step 4: Commit** only if Step 1 forced a fix — `git commit -m "Office view: last references"`

---

## Owner decisions (flagged by the planner)

1. **`origin` stays unread** after the office goes; it is kept alive with `void origin;` until the agent-links plan reads it. Likewise the working→done detection survives as the tested pure `turnTransitions` (Task 3), not as a live loop in `applyAgents`, because nothing consumes it until agent links land.
2. **Where the clocks and stuck rule live.** The brief says to move pure helpers under `src/terminal/` or `src/ui/`. The stuck rule and the new `AgentClocks`/`turnTransitions` are agent-status logic whose only consumers are `agentTiming.ts` and `WorkspaceManager`, so the plan folds them into `src/workspace/agentTiming.ts` instead. Say if you want `src/terminal/agentClocks.ts` instead.
3. **`officeLog` was not office-only.** It fed the workspace panel's elapsed/stuck badges and the phone's `since_ms` for hook agents. The plan keeps that behaviour through `AgentClocks` (Task 3). The tool-call counter (`toolCalls`) is dropped (office-only consumer).
4. **Removed as dead after the office:** `TerminalPane.acknowledge()`, `TerminalPane.applicationCursorKeys`, `quitGuard`'s `flushFun` dep and its three tests, `keyBytes`/`directKey`/`PEEK_KEYS` (not moved), `describeTurnSoon`.
5. **Office localStorage keys** (heroes, fun stats, floor themes, mini place) are left behind, per spec.
