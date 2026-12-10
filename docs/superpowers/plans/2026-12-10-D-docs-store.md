# Docs and Store Text Implementation Plan (plan D of 4)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** README (en/ko/ja), CLAUDE.md and `listingData.csv` describe the canvas (snapping, minimap) and agent links (exact Codex turn end, `to=`, instruction, timeline, phone start/stop) as built by plans A, B and C, and nothing describes the removed Office view.

**Architecture:** Text only, no code. Run this plan LAST: every claim must match what A, B and C actually shipped, so each task starts by checking the code for the names it cites. The CSV is edited by a script (csv module round-trips the file byte-exactly with `utf-8-sig` and `\r\n`), not by hand.

**Tech Stack:** Markdown, CSV (Microsoft Store listing, 13 language columns), Python 3 (`python -I`) for the CSV edit and its check.

**Spec:** `docs/superpowers/specs/2026-12-10-link-followups-design.md` (item 7, "Docs and Store text", and "Calls made after the builder check"). Plans A, B, C: `docs/superpowers/plans/2026-12-10-A-*.md`, `-B-*.md`, `-C-*.md` (names per their writers).

## Global Constraints

- Every language column already in `listingData.csv` is rewritten; the builder translates, as the existing columns were (spec, Store text). Release notes (`.github/release-notes/`) are not touched.
- README is kept in three languages (README.md, README.ko.md, README.ja.md); keep their section order and heading depth identical.
- Agent text and link text never leave the machine: docs must not suggest otherwise (spec anti-goal; rule 19 `chat::last` note).
- Phone `link` op: `start` needs capability `prompt`, `stop` needs `respond`; results `started` / `stopped` / `none` / `busy` / `gone` / `refused` (`refused` only Rust answers); `list` panes carry `links: {out: number, active: boolean}`.
- `to=` syntax is `[ymux-reply: yes to="A, B"]`; `to=` with `no` is ignored; no match stops the chain with reason `unknown-recipient`.
- Instruction: per link, at most 500 chars, rides only on deliveries along that link, not on the opening prompt.
- Timeline: memory only, per workspace, at most 300 entries, this run only, never persisted, logged or sent.
- Snapping: 6 screen px to another panel's edge or centre line, else an 8 world-px grid; `Alt` bypasses; minimap is a toolbar toggle, setting `canvas_minimap` (default true), hidden while a panel is fullscreen.
- Store limits: each `Feature*` cell at most 200 characters; `Description` at most 10000 characters; the `Description` cell keeps its 10 paragraphs separated by `\r\n\r\n`.
- Never stage `.omc/`, `.superpowers/`, `.omo/`, `.github/release-notes/`. Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- A doc claim that no code backs (a name, default or limit differing from what A/B/C shipped): each task's first step greps the code for the exact names before writing.
- A leftover Office-view mention (README, CLAUDE.md, CSV) or a stale shortcut: Task 4's final grep pins this.
- CSV damage: a lost BOM, `\n` instead of `\r\n`, a changed row count, or any other cell edited. Task 1's check script compares every other cell byte-for-byte against `git show HEAD:listingData.csv`.
- A Store cell over its limit once translated (German, Spanish and Vietnamese run long): Task 1's check measures every column.
- README ko/ja drifting from the English structure (missing the new section): Task 2's check compares heading counts.

---

### Task 1: `listingData.csv` (Store text, 13 columns)

**Files:**
- Modify: `listingData.csv` (row 2 `Description`, paragraph index 7 of 10; row 317 `Feature12`)
- Create (scratchpad, not committed): `<scratchpad>/edit_listing.py` and `<scratchpad>/check_listing.py`

**Interfaces:**
- Consumes: the current file: header row `Field,ID,Type (Type),default,en-us,ko-kr,ja-jp,zh-cn,hi-in,es-es,fr-fr,ar-sa,pt-br,ru-ru,tr-tr,de-de,vi-vn`; 454 rows; language cells are columns 4..16. Today paragraph 7 of `Description` is `OFFICE VIEW Press Ctrl+Shift+O ...` (en) and the same paragraph in every other language; `Feature12` is the Office-view feature line. The file reads and writes byte-exactly via `csv.reader/writer(newline='', lineterminator='\r\n')` with `utf-8-sig`.
- Produces: nothing code depends on.

- [ ] **Step 1: Write `check_listing.py` first** (it fails now). It loads `listingData.csv` and `git show HEAD:listingData.csv` and asserts: row count 454; no cell contains `OFFICE`, `Office view`, `Ctrl+Shift+O` or its translated heading (check the old paragraph-7 heading words per column from HEAD, e.g. ko `사무실 보기`); every column 4..16 of row 2 still splits into 10 paragraphs on `\r\n\r\n` and is at most 10000 chars; paragraph 7 of each column contains `Alt` and `Ctrl` (shortcut kept in Latin script) and differs from HEAD; row 317 cells are at most 200 chars and differ from HEAD; every other cell equals HEAD byte-for-byte; the raw file starts with the UTF-8 BOM and `raw.count(b'\r\n') == raw.count(b'\n')`. Run `python -I check_listing.py`. Expected: FAIL (Office text still present).

- [ ] **Step 2: Write the copy.** English paragraph 7 (the other 12 columns are translations of it, keeping a short all-caps or script-equivalent heading as the neighbouring paragraphs do, `Ctrl`/`Alt` left in Latin): `FREE CANVAS AND AGENT LINKS Every workspace is a free canvas: place panels anywhere, zoom and pan, snap panels to each other (hold Alt to place freely) and find your way with a minimap. Draw an arrow from one agent to another to let two agents hold a conversation: when the first ends a turn with a reply tag, its answer is delivered to the next, with a round limit, a note for each link, an exact turn end for Claude Code and Codex, and a conversation timeline. Start or stop a conversation from your phone.` English `Feature12` (at most 200 chars; keep the form of Feature11): `Free canvas with snapping and minimap; link agents with arrows so they work as a team, follow the conversation, and start or stop it from your phone.`
  The sentence on starting from the phone must match plan C's access rule (needs the prompt level); do not state more than the copy above.

- [ ] **Step 3: Implement `edit_listing.py`**: read with `encoding='utf-8-sig', newline=''`, replace `rows[1][c]` paragraph 7 and `rows[316][c]` for c in 4..16 from a dict `{col_index: (para7, feature12)}` holding the 13 translations (column 4 = the English above; the dict must have exactly 13 keys, the script asserts it), write with `encoding='utf-8-sig', newline=''` and `csv.writer(f, lineterminator='\r\n')`. Row 317 is `Feature12` and row 2 is `Description`: the script asserts `rows[1][0] == 'Description'` and `rows[316][0] == 'Feature12'` before editing.

- [ ] **Step 4: Run both scripts.** Run: `python -I edit_listing.py && python -I check_listing.py`. Expected: check prints OK with the per-column lengths; then `git diff --stat listingData.csv` shows only that file, and `git diff --word-diff listingData.csv | head` shows only paragraph 7 and the Feature12 row changed.

- [ ] **Step 5: Commit**

```bash
git add listingData.csv
git commit -m "Store text: canvas and agent links replace the Office view"
```

(Add the trailer from Global Constraints.)

---

### Task 2: README.md, README.ko.md, README.ja.md

**Files:**
- Modify: `README.md`, `README.ko.md`, `README.ja.md`

**Interfaces:**
- Consumes (verify each against the merged A/B/C code before writing; fix the doc, not the code, if a name differs): `RULES_BLOCK` and `to=` in `src/canvas/linkProtocol.ts`; `AgentLink.instruction` and its 500-char clip in `src/canvas/linkModel.ts`; `DEFAULT_MAX_ROUNDS = 10` and `MAX_ROUNDS_LIMIT = 99` (linkModel.ts); the "Conversation" button and stop-all button in `src/canvas/LinkLayer.ts`; i18n keys in `src/i18n/linkStrings.ts` (use the same UI words in the docs: grep `links.stopAll` and the Conversation key); `canvas_minimap` in `src-tauri/src/config/model.rs`; the shortcut `Alt` for snapping in `src/canvas/WorkspaceCanvas.ts`; op `link` and `list.links` in `src-tauri/src/remote/proto.rs`.
- Produces: nothing code depends on.

- [ ] **Step 1: Confirm the README currently has no agent-links section** (`rg -n "ymux-reply|agent link|에이전트 링크|エージェントリンク" README*.md` finds nothing today, so the section is new in all three files) and that `Office documents (docx, xlsx, pptx)` in the file-preview paragraph (README.md ~357, ko ~336, ja ~347) is the file-type list, not the Office view: leave it.

- [ ] **Step 2: Canvas bullet.** In "Terminals and layouts", extend the `Canvas panels` bullet (README.md ~71, ko ~69, ja ~70) with: panels snap to other panels' edges and centre lines, then to an 8-pixel grid, while you drag or resize; hold `Alt` to place freely; a minimap in the bottom-right corner shows every panel (with the agent's status colour) and the visible area, click or drag it to pan, and a toolbar toggle turns it off (hidden while a panel is fullscreen).

- [ ] **Step 3: New section `#### Agent links`** in "AI agents", placed after "Auto-continue (Claude Code)" and before "Multiple accounts" (same place in ko/ja; keep their heading depth). Content, one short paragraph or list item each: what it is (drag from a panel's connector handle to another panel to draw an arrow; the receiver gets the sender's last answer); it only runs once you start it (`Start` in the link popover or the phone), and the agent must end its turn with `[ymux-reply: yes]` (continue) or `no` (stop), a missing or malformed tag stops the chain; `to="A, B"` after `yes` sends only to the named peers (names are the panes' titles; no match stops with "unknown recipient"); round limit per link (default 10, up to 99); per-link instruction (up to 500 characters, sent with each delivery along that link, not with the opening prompt); the Codex turn end is read exactly from Codex's own session log and falls back to the quiet-time guess only when no exact signal has been seen; the Conversation timeline (button in the link popover, and one in the toolbar for the whole workspace: from, to, round, status; kept in memory for this run only, last 300 entries, never saved or sent); stop with the stop-all button, by typing in a chain's pane, or from the phone; link text stays on the machine except what the phone's conversation view already shows (see Remote server). Add one line that links are per workspace and need Claude Code or Codex in both panes.

- [ ] **Step 4: Remote section.** In "What the phone can do" (README.md ~389; ko ~366; ja ~380) add: start a conversation between linked agents (opening prompt, prompt level) and stop one (answer level); a pane with links is marked in the list. State that it needs an up-to-date yMux-Server and PWA (the server code is unchanged, the PWA gained the buttons: check the version plan C bumps in `D:\Git\yMux-Server` and name it; if C bumps none, say "an up-to-date web app"). Keep "There is no remote command for raw keys, new panes or files."

- [ ] **Step 5: Shortcut tables.** Add no new row unless A/B/C added a shortcut (check `src/settings/shortcutList.ts`); if they did, mirror its row in the three tables. The snapping modifier goes in the `Canvas panels` bullet, not the table.

- [ ] **Step 6: Verify.** Run: `rg -n -i "office view|Ctrl\+Shift\+O|ymux-reply" README.md README.ko.md README.ja.md` (expect `ymux-reply` hits in all three files, none for the others) and `rg -c "^#### " README.md README.ko.md README.ja.md` (the three counts equal, one more than before the edit).

- [ ] **Step 7: Commit**

```bash
git add README.md README.ko.md README.ja.md
git commit -m "README: canvas snapping and minimap, agent links, phone start/stop (en/ko/ja)"
```

---

### Task 3: CLAUDE.md

**Files:**
- Modify: `CLAUDE.md` (structure tree line for `src/canvas/` ~80, the `activity/` and `agent_scan.rs` lines, and a sub-line for the Codex event; rule 17 bullet "Codex is tailed only for tracker-bound sessions" ~605; rule 19 first bullet "That is all: there is no op..." ~692 plus the `list` description)

**Interfaces:**
- Consumes: the final file names from plan A (`src/canvas/linkLog.ts`, the Codex turn-end listener file, the Tauri event `codex-turn-ended {pane_id, session_id, turn_id}`), plan B (snap helpers `snapMove` / `snapResize` in `src/canvas/geometry.ts`, the minimap file, `canvas_minimap`), plan C (op `link`, `list.links`, any new `remote/` file). `rg` for each before citing it.
- Produces: nothing code depends on.

- [ ] **Step 1: Structure tree.** Extend the `src/canvas/` entry: `geometry` also holds snap helpers (pure), add `linkLog` (conversation timeline ring buffer, memory only, 300 per workspace, pure), the minimap file, and the Codex turn-end listener; note `linkProtocol` now carries peer labels, `to=` and the instruction line, and `linkRouter` the `unknown-recipient` stop. Add the new Rust or TS files A, B or C created (find them with `git diff --name-status main...HEAD -- src src-tauri/src`) to the tree if they are not covered by an existing entry; also fix the `config/` entry only if `canvas_minimap` lives elsewhere.

- [ ] **Step 2: Rule 17.** In the Codex bullet, state: `codex_tick` now tails tracker-bound Codex sessions whether or not the activity log is on, because the canvas needs the exact turn end; only `tap.offer` (capture) stays behind the opt-in; a `TaskComplete` emits `codex-turn-ended {pane_id, session_id, turn_id}` carrying no text; the tail starts at the file end for a newly seen pane (no backfill); the frontend keeps the quiet-decay turn end as a fallback until an exact event was seen for that (pane, Codex session id), with duplicates dropped per (pane, turn) and an exact event within 10 s after a fallback dropped. Also reword any sentence in rule 17's opening that says the Codex tail needs the activity log.

- [ ] **Step 3: Rule 19.** In the first bullet change the op list to include `link` (start a conversation between linked agents at capability `prompt`, stop at `respond`; no other control over links: no creating, editing or deleting links, and `stop_all` only if plan C shipped it), and add a short bullet: `link` results, `refused` for a `start` text whose first non-blank character is `!` (Rust only, same rule as `prompt`), `clean_prompt` applied, the page executes through `router.start` and the prompt queue, `list` panes carry `links: {out, active}` rebuilt field by field in `clip::reply_data` (numbers and booleans only), audit line per accepted `link` write. Fix the "seven ops" wording if plan C left it.

- [ ] **Step 4: Verify.** Run: `rg -n -i "office|Ctrl\+Shift\+O" CLAUDE.md` (expect no match), `rg -n "linkLog|codex-turn-ended|snapMove|op .link|links:" CLAUDE.md` (expect a hit for each), and re-read every file name in the edited lines with `Glob` to confirm it exists.

- [ ] **Step 5: Commit**

```bash
git add CLAUDE.md
git commit -m "CLAUDE.md: link timeline, Codex exact turn end, snapping and minimap, phone link op"
```

---

### Task 4: Consistency sweep and whole-plan review

**Files:**
- Modify: only what the sweep finds (README*.md, CLAUDE.md, `listingData.csv`)

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces: nothing.

- [ ] **Step 1: Leftover sweep.** Run: `rg -n -i "office view|office room|pixel-art|Ctrl\+Shift\+O|officeView|office/" README.md README.ko.md README.ja.md CLAUDE.md` and `python -I check_listing.py`. Expected: no match, check OK. (`Office documents (docx, xlsx, pptx)` in the READMEs is a file-preview list and stays.) Also run `rg -n "src/office|ymux-office" CLAUDE.md package.json src-tauri/tauri.conf.json` to confirm the removal plan (2026-12-09-1) left nothing the docs still reference.

- [ ] **Step 2: Claim check.** For each number in the new text (6 px, 8 px, 300, 500, 10, 99, 10 s) `rg` the constant in code and confirm it matches; fix the doc if the builder tuned the value (spec allows tuning snap thresholds).

- [ ] **Step 3: Gates.** Run: `npx tsc --noEmit` and `cargo check --no-default-features --lib --tests -p ymux` (docs-only, so unchanged green is expected; a failure means an earlier plan broke the tree, report it, do not fix here).

- [ ] **Step 4: Commit any fixes** (`git add` only the files changed; skip when the sweep found nothing).

- [ ] **Step 5: Whole-plan review.** Run a Claude `code-review` pass over the plan D diff (not Codex), with the spec's item 7 and plans A, B, C in hand; fix findings, then hand back to the controller.

## Self-review

- Spec coverage: README x3 canvas + links + removal (Tasks 2, 4), CLAUDE.md structure + rule 17 + rule 19 (Task 3), CSV paragraph and `Feature12` in every language column (Task 1), Office/`Ctrl+Shift+O` leftover verification (Tasks 1, 4).
- Finding: README.md has no agent-links section today, so Task 2 adds one rather than editing one; the Office view is already absent from the READMEs and CLAUDE.md, present only in the CSV (row 2 paragraph 7, row 317).
- Names cited are verified in the repo today (`linkModel.ts` constants, `LinkLayer.ts` stop button, `linkStrings.ts`); names from A, B, C are re-checked by `rg` in each task's first steps because those plans run first.
