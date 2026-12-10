# Antigravity CLI (`agy`) Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `agy` a first-class agent. It gets a launcher row and appears in the agent tree with a pane status. It can take part in canvas link conversations: turn end comes from quiet decay, and the answer is read from its transcript. A pane whose conversation is known resumes it after a restart.

**Architecture:**
- **New agent kind.** `AgentKind` gains `Agy`. Every exhaustive match gets a decided arm.
- **Data directory.** `AgentDirs` gains a home-only `agy` directory. Its transcripts are `brain/<uuid>/.system_generated/logs/transcript_full.jsonl`.
- **Binding.** It reuses the Codex machinery: one disk-guess path (`guess_transcript`), a sticky rival set and the background-process filters. The rule is machine-wide and never revalidated.
- **Answer.** `canvas_last_answer` reads agy lines through a small agy arm inside `remote/chat/last.rs`. The phone's `chat` and `image` ops refuse agy.
- **Frontend.** One pure function in `turnEnd.ts` emits the quiet-decay turn end.

**Tech Stack:** Rust (Tauri 2, serde_json, the borrowing `remote::chat::json` parser), TypeScript (vitest).

**Spec:** `docs/superpowers/specs/2026-12-10-link-followups-design.md`, section 8. This plan runs after Plans A–D, on the same branch. Line numbers below are from before A–D landed, so find code by symbol name.

**Deviations from spec §8.** Each was decided from evidence gathered on 2026-12-10 and is open to the owner's veto:
1. **Root directory.** The data root is `~/.gemini/antigravity-cli`, not `~/.gemini/antigravity`. On 2026-12-10, agy's own `--bg-updater` replaced `agy.exe`; the old binary is kept as `agy.exe.<ts>.old`. The new CLI logs "Launching CLI mode" and writes under `~/.gemini/antigravity-cli`. The old root holds IDE-tagged conversations, and `~/.gemini/antigravity-ide` is a third directory.
2. **Transcript file.** The reader uses `transcript_full.jsonl`, not `transcript.jsonl`. `transcript.jsonl` silently cuts long `content`. In the 30 profiled conversations, 55 `PLANNER_RESPONSE` lines carry `truncated_fields: ["content"]`; one kept 2652 of 4185 chars. The `[ymux-reply: …]` tag sits at the end of an answer, so it would be lost. The full twin is written at the same moment and carries no `truncated_fields`.
3. **No cwd check for a Disk-guessed agy (rule 19 deviation).** agy records no cwd in its transcript; a cwd exists only in its SQLite store, which ymux does not read. So `chat::open`'s Disk-binding cwd check (`recorded_in`) is replaced, for agy only, by the stricter guard at bind time below. The phone `chat`/`image` ops never serve agy, so this relaxation reaches the local canvas only.
4. **Rivals are machine-wide, and there is no revalidation.** Candidates cannot be filtered by cwd, so any other agy process on the machine, in any directory, counts as a rival (the spec said "same cwd"). A guessed binding is never revalidated, unlike Codex's. agy writes the transcript at the first prompt, not late. Its subagents ("swarm" plugin; bursts of 4–5 brain dirs created in the same second) create extra conversations mid-turn, and revalidation would unbind the pane on every fan-out.

## Global Constraints

- CLAUDE.md rules apply, especially:
  - rule 1: every new function is pure and not desktop-gated, except the scan-loop line;
  - rule 15: compare paths with `ypath`, never `==`;
  - rule 16: no new Tauri command; `canvas_last_answer` is reused;
  - rule 17: fail closed;
  - rule 19: `chat`/`image` never serve agy.
- **No new dependency.** In particular there is no SQLite crate: agy's `conversations/*.db` is never read.
- ymux only reads under `~/.gemini`, never writes.
- The agy data root is one constant, `accounts::AGY_DATA_DIR = [".gemini", "antigravity-cli"]`. The transcript location is one pair of constants: `agent_scan_disk::AGY_LOG_DIR = [".system_generated", "logs"]` and `AGY_TRANSCRIPT_FILE = "transcript_full.jsonl"`. If the final live check finds another layout, only these constants and the fixtures change.
- agy answer text is cleaned, not redacted (as in `chat::last`). It is never logged and never `Debug`-printed: `LastAnswer`'s manual `Debug` already shows only the length.
- **Fail closed.** When it cannot be told which conversation a pane's agy runs, the pane stays unbound. The link then shows `waiting-session`, and nothing is resumed.
- Test fixtures are synthetic lines with the profiled shape. Never copy content from `~/.gemini`.
- **Out of scope:**
  - exact turn end through agy's command-only `Stop` hook (rule 13 is http-only);
  - per-account agy directories;
  - phone `chat`/`image` for agy;
  - fan-out lanes;
  - the token monitor.
- **Strings.** No new user-visible strings are expected: "Antigravity CLI" is a product name, and the resume banner shows the kind `agy`. Any string that is added goes in all 13 languages (rule 7).
- **Commits.** Never stage `.omc/`, `.omo/`, `.superpowers/` or `.github/release-notes/`. Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Gates for each Rust task:**
  - `cargo test --no-default-features --lib -p ymux <filter>`
  - `cargo fmt --all`
  - `cargo clippy --workspace -- -D warnings`
  - `cargo check --no-default-features --lib --tests -p ymux`
- **Gates for each TS task:** `npx vitest run <file>` and `npx tsc --noEmit`.
- **Manual checks** in `pnpm tauri dev` share the live `config.toml`. Back up `%APPDATA%\ymux\config.toml` first.

## Review Focus

1. **A long agy answer.** It must keep its `[ymux-reply: …]` tag. The reader opens `transcript_full.jsonl` only, never the truncating `transcript.jsonl`. A test puts a decoy, truncated `transcript.jsonl` beside it (Task 4), and `is_session_file` refuses the decoy (Task 2).
2. **Subagent fan-out after binding.** A Disk-guessed agy pane must stay bound to the same id when more eligible transcripts appear later (Task 3).
3. **Another agy anywhere.** Another agy in any directory (a second pane, a terminal, an `agy -p` one-shot) must block the guess, even after it exits. An orphaned `agy --bg-updater` must not block it forever (Task 3).
4. **Panes that must never bind or resume.** That is `agy -c` / `--continue`, `agy -p …`, and `agy models` or any other subcommand in a pane. `agy --conversation <id>` / `-conversation=<id>` binds exactly, even next to a rival (Tasks 3, 5).
5. **What counts as the answer.** It is the trailing run of `PLANNER_RESPONSE` text after the newest non-assistant step:
   - narration that carries `tool_calls` is not the answer;
   - a `GENERIC` step (tool output) ends the run;
   - a thinking-only step is skipped;
   - an unfinished (`status` ≠ `DONE`) step is stale;
   - whole-second `created_at` against `since_ms` is checked at the boundary (Task 4).

---

### Task 1: Launcher row and install location

**Files:**
- Modify: `src-tauri/src/agent_launch.rs`: `AGENTS`, `known_dirs`, and tests `table_has_the_verified_bypass_flags`, `known_dirs_cover_the_installer_locations`

**Interfaces:**
- Produces: an `AgentDef { id: "agy", name: "Antigravity CLI", exes: &["agy"], bypass_args: &["--dangerously-skip-permissions"], note: None }`, placed after `gemini`. Under `localappdata`, `known_dirs` also yields `<localappdata>/agy/bin`. `~/.local/bin` (the macOS install location) is already listed, so no change is needed there.

- [ ] **Step 1: Write the failing tests.**
  - In `table_has_the_verified_bypass_flags`, add `("agy", &["--dangerously-skip-permissions"])` and change `AGENTS.len()` to `14`.
  - In `known_dirs_cover_the_installer_locations`, add `PathBuf::from("/lad").join("agy").join("bin")` to the list.
  - Add a new test, `agy_found_only_under_localappdata_is_typed_by_path`. It calls `detect_with(&[], &known_dirs(None, None, Some(Path::new("/lad"))), true, &fs(&["/lad/agy/bin/agy.exe"]))` and asserts that the `agy` entry has `path == Some(<that path>)`, `program == "agy"` and `powershell_only == false`.
- [ ] **Step 2: Run** `cargo test --no-default-features --lib -p ymux agent_launch`. Expected: FAIL (14 ≠ 13, missing dir).
- [ ] **Step 3: Implement.** Add the `AGENTS` row and the `known_dirs` line (`dirs.push(l.join("agy").join("bin"))` inside `if let Some(l) = localappdata`).
- [ ] **Step 4: Run the tests again.** Expected: PASS. Then run the Rust gates.
- [ ] **Step 5: Commit.** `git add src-tauri/src/agent_launch.rs`; message `Launcher: Antigravity CLI (agy)` plus the trailer.

### Task 2: `AgentKind::Agy`, its directory and transcript location, and the phone gate

**Files:**
- Modify: `src-tauri/src/agent_sessions.rs`: `AgentKind` (`as_str`), `resume_argv`, `carried_args`; test `agent_kind_round_trips_the_registry_kind_strings`; the test helper `dirs_at`
- Modify: `src-tauri/src/accounts.rs`: `AgentDirs`, `for_agent`, `agent_dirs`, `home_dirs`; the test closure near line 591
- Modify: `src-tauri/src/agent_scan_disk.rs`: `transcript_root`, `candidate_sessions_in`, `transcript_lookup`; new agy functions and tests
- Modify: `src-tauri/src/agent_binding.rs`: `argv_session_id` (interim arm)
- Modify: `src-tauri/src/remote/chat.rs`: `is_session_file`, `recorded_in`, `is_wrapper`, `with_items`, `answer`, `image`; tests in `remote/chat/tests.rs`
- Modify: `src-tauri/src/remote/chat/last.rs`: `line_items` (interim arm)
- Modify (each `AgentDirs { … }` literal gets `agy: String::new()`):
  - `src-tauri/src/token_usage/final_tests.rs` (~82)
  - `src-tauri/src/token_usage/harden2_tests.rs` (~73, ~87, ~654, ~662)
  - `src-tauri/src/token_usage/index_tests.rs` (~40, ~529)
  - `src-tauri/src/token_usage/tests.rs` (~210)

**Interfaces:**
- **`AgentKind`.** `AgentKind::Agy` serialises as `"agy"` and `as_str() == "agy"`. `from_kind("agy")` still returns `None` in this task: Task 3 flips it together with the binding rules, so no tracker code sees agy before its rules exist.
- **Directory.**
  - `accounts::AGY_DATA_DIR: [&str; 2] = [".gemini", "antigravity-cli"]`.
  - `AgentDirs.agy: String` is `home` joined with both segments, empty without a home. It is never taken from the environment (agy documents no override).
  - `AgentDirs::for_agent(AgentKind::Agy) == &self.agy`.
- **Transcript location** (`agent_scan_disk`):
  - `pub const AGY_LOG_DIR: [&str; 2] = [".system_generated", "logs"];`
  - `pub const AGY_TRANSCRIPT_FILE: &str = "transcript_full.jsonl";`
  - `pub fn agy_transcript_path(brain_root: &Path, session_id: &str) -> PathBuf`: `<root>/<id>/.system_generated/logs/transcript_full.jsonl`.
  - `pub fn parse_agy_created(first_line: &str) -> Option<u64>`: the `created_at` string of the line's JSON object, run through `parse_rfc3339_secs`.
  - `pub fn agy_candidates(brain_root: &Path, cwd: &str, now: SystemTime) -> Vec<DiskSession>`.
  - `transcript_root(Agy, d) == d/brain`.
  - `candidate_sessions_in(Agy, …)` calls `agy_candidates`.
  - `transcript_lookup(Agy, …)` returns `Ok(Some(agy_transcript_path(..)))` when that path is a file (`is_file_at`), `Ok(None)` when it is missing, and `Ok(None)` for an invalid id.
- **Remote chat gate** (`remote/chat.rs`):
  - `is_session_file(Agy, p, id)` is true only when the file name is `AGY_TRANSCRIPT_FILE`, its parent is named `logs`, the grandparent `.system_generated`, and the great-grandparent is exactly `id`. `open` already requires the canonical path to be inside the root. The model can write files under `brain/<id>/scratch/`, so a suffix match is not enough.
  - `recorded_in(Agy, …)` returns `Ok(true)`, with a comment pointing at deviation 3.
  - `is_wrapper(Agy, _)` uses an empty prefix list.
  - The `with_items` match gets `AgentKind::Agy => Vec::new()`.
  - `answer(…)` returns `Some(none())` and `image(…)` returns `Some(gone())` when `b.agent == AgentKind::Agy`, before `resolve`.
- **Interim arms, each replaced by a later task:**
  - `argv_session_id(Agy, _) -> None` (Task 3);
  - `resume_argv(Agy, _) -> None`, which makes `outcome_for` answer `None` (Task 5);
  - the `carried_args` rules arm `AgentKind::Agy => |_| None` (Task 5);
  - the `last.rs` `line_items` arm `AgentKind::Agy => Vec::new()` (Task 4).

- [ ] **Step 1: Write the failing tests.**
  - `agent_sessions.rs` (extend `agent_kind_round_trips_the_registry_kind_strings`): `AgentKind::Agy.as_str() == "agy"`, `serde_json::to_string(&AgentKind::Agy).unwrap() == "\"agy\""`, and `AgentKind::from_kind("agy") == None` (flipped in Task 3).
  - `accounts.rs`, new test `agy_dir_is_home_only`:
    - `home_dirs(Some(&h)).agy == h.join(".gemini").join("antigravity-cli").display().to_string()`;
    - `agent_dirs` with `CLAUDE_CONFIG_DIR`/`CODEX_HOME` layers set gives the same `agy`;
    - `home_dirs(None).agy == ""`;
    - `for_agent(AgentKind::Agy)` returns it.
  - `agent_scan_disk.rs`, new test `agy_transcript_lookup_finds_only_the_full_transcript`:
    - a temp root with `<SID>/.system_generated/logs/transcript_full.jsonl` gives `Some(that path)`;
    - a root with only `transcript.jsonl` gives `Ok(None)`;
    - id `"../x"` gives `Ok(None)`;
    - also assert `transcript_root(AgentKind::Agy, "/c") == Path::new("/c").join("brain")`.
  - `agent_scan_disk.rs`, new test `agy_candidates_take_created_from_the_first_line`. In a brain root, create:
    - dir `A` (valid uuid) whose full transcript's first line is `{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"2026-12-09T10:00:00Z","content":"x"}`;
    - dir `B` (valid uuid) with no transcript;
    - dir `not-an-id` with a transcript;
    - dir `C` (valid uuid) whose first line has no `created_at`.

    Assert the result is exactly A (`created == parse_rfc3339_secs("2026-12-09T10:00:00Z")`) and C (`created == None`), both with `cwd == "/pane"`, the argument passed in.
  - `agent_scan_disk.rs`, new test `parse_agy_created_reads_whole_seconds`: the line above gives `Some(secs)`; `"{}"`, `"not json"` and `{"created_at":5}` give `None`.
  - `remote/chat/tests.rs`, new test `agy_is_session_file_pins_the_exact_depth`. True for `root/SID/.system_generated/logs/transcript_full.jsonl`. False for:
    - `…/logs/transcript.jsonl`;
    - `root/OTHER/.system_generated/logs/transcript_full.jsonl`;
    - `root/SID/scratch/.system_generated/logs/transcript_full.jsonl`;
    - `root/SID/.system_generated/messages/transcript_full.jsonl`.
  - `remote/chat/tests.rs`, new test `the_phone_never_reads_an_agy_conversation`. A valid agy full transcript sits in a temp root, and the `Binding` has agent `Agy`, source `Hook`. Then the file-local `answer(...)` helper gives `Some(none())`, and `super::image(&b, root, "/w", "p", "", "0.100", 0, true, &mut None, &mut PicCache::default(), &mut 0)` gives `Some(gone())`.
- [ ] **Step 2: Run** `cargo test --no-default-features --lib -p ymux agy`. Expected: compile errors for the missing variant and functions.
- [ ] **Step 3: Implement.**
  - Add the variant. Follow the compiler's list of non-exhaustive matches and give each the arm decided in Interfaces above.
  - Add the `agy` field to `AgentDirs`, `agent_dirs` and `home_dirs`, and to every struct literal listed under Files.
  - `agy_candidates`:
    1. `read_dir` the root, budget `MAX_DIR_ENTRIES`, keeping dirs whose name passes `is_valid_session_id`.
    2. Keep those whose `agy_transcript_path` is a regular file with an mtime inside `FRESH_WINDOW` of `now`.
    3. Sort newest mtime first and truncate to `MAX_CANDIDATES`.
    4. Take `created` from `read_head(path, 1)` through `parse_agy_created`.
    5. Each `DiskSession` gets `cwd: cwd.to_string()`, since agy records none: the pane's cwd becomes the record's cwd, which is where a resume spawns.
- [ ] **Step 4: Run** the agy tests, then the whole suite `cargo test --no-default-features --lib -p ymux`. Expected: PASS, including every existing `token_usage`, `accounts` and `chat` test. Then run the Rust gates.
- [ ] **Step 5: Commit** the files listed above. Message: `Agents: AgentKind::Agy, agy data dir and transcript location; phone chat/image refuse agy`.

### Task 3: Detection and binding (fail closed, machine-wide)

**Files:**
- Modify: `src-tauri/src/agent_scan.rs`: `AGENT_EXES`, `other_agents`, the scan loop's `others` gate (the `pane_agents.values().any(|a| a.kind == "codex")` line); tests
- Modify: `src-tauri/src/agent_binding.rs`: argv helpers, `argv_session_id`, `guess_transcript`; tests
- Modify: `src-tauri/src/agent_sessions.rs`: `AgentKind::from_kind`, `SessionTracker` (new field `agy_rivals`, `observe`, `release`, `forget`); tests

**Interfaces:**
- **`agent_binding`** (Go `flag` syntax: one or two leading dashes, an optional `=value`; parsing stops at the first positional):
  - `pub(crate) const AGY_SUBCOMMANDS: &[&str]`, read off `agy --help`: `agent`, `agents`, `changelog`, `help`, `install`, `mcp`, `mic-serve`, `models`, `plugin`, `plugins`, `remote-control`, `update`.
  - `pub fn is_agy_updater(argv: &[String]) -> bool`: some argument is `--bg-updater` or starts with `--bg-updater=`.
  - `pub fn is_background_agy(argv: &[String]) -> bool`. True when any of these holds:
    - it is the updater;
    - a flag named `p`, `print`, `prompt`, `h`, `help` or `version` comes before the first positional;
    - the first positional is in `AGY_SUBCOMMANDS`.

    The value flags skipped when they have no `=` are `add-dir`, `agent`, `conversation`, `effort`, `input-format`, `json-schema`, `log-file`, `mode`, `model`, `output-format`, `print-timeout`, `project`, `i` and `prompt-interactive`.
  - `pub fn agy_continues(argv: &[String]) -> bool`: a flag named `c` or `continue`, whose `=value` is not `false`, comes before the first positional.
  - `argv_session_id(AgentKind::Agy, argv)`: the value of the flag named `conversation` (the next argument, or after `=`), if it passes `is_valid_session_id`; else `None`.
  - `guess_transcript` for Agy:
    - like Codex, `eligible().count() != 1` means `None`;
    - the `contested` check ignores cwd: any other `o.kind == Agy` outside the subtree with `known_id.is_none()` and `start_secs <= created` contests.
- **`agent_scan`:**
  - `AGENT_EXES` gains `"agy"`.
  - `other_agents` skips an Agy root whose `is_agy_updater(&p.argv)` holds. It keeps background and print-mode agy, which may write conversations.
  - The scan loop lists `others` on every tick when any pane agent has kind `"codex"` or `"agy"`.
- **`agent_sessions`:**
  - `from_kind("agy") == Some(Agy)`.
  - A new `SessionTracker` field, `agy_rivals: HashSet<Uuid>`, documented like `codex_rivals` but machine-wide. It is cleared everywhere `codex_rivals` is (new process in the pane, `release`, `forget`).
  - In `observe`, for an unbound Agy pane:
    1. Any `o` in `others` with `o.kind == Agy` and `!process.subtree.contains(&o.pid)` inserts the pane into `agy_rivals`. cwd is not consulted, and the check runs on every sighting, throttle or not, like the Codex block.
    2. Before the guess, return without guessing if the pane is in `agy_rivals`, or `is_background_agy(&process.argv)`, or `agy_continues(&process.argv)`.
  - `wants_revalidation` stays Codex-only (deviation 4).

- [ ] **Step 1: Write the failing tests.**
  - `agent_scan.rs`:
    - `match_agent("agy", &argv(&["agy"])) == Some("agy")`, and `match_agent("agy", &argv(&["C:\\x\\agy.exe", "--dangerously-skip-permissions"])) == Some("agy")`.
    - New test `agy_other_agents_skip_the_updater_and_keep_print_runs`. Processes: pid 20 `agy` (interactive, cwd `D:\a`), pid 21 `agy` with `["agy", "-p", "hi"]`, pid 22 an orphan `agy` with `["agy.exe", "--bg-updater", "--app_data_dir=antigravity-cli"]`, pid 23 an `agy` child of 20. `other_agents` pids are `[20, 21]`, both with kind `AgentKind::Agy`. Assert on a sorted pid list.
    - Extend the pane-scan test style (`scan_pane_agents`) so an agy under a shell reports kind `"agy"`, and its updater child is not a second agent.
  - `agent_binding.rs`:
    - New test `agy_argv_id_reads_go_style_flags`: `["agy", "--conversation", ID_A]`, `["agy", "-conversation=" + ID_A]` and `["C:\\x\\agy.exe", "--model", "m", "--conversation", ID_A]` give `Some(ID_A)`; `["agy", "--conversation", "../x"]`, `["agy", "-c"]` and `["agy"]` give `None`.
    - New test `agy_background_and_continue`. `is_background_agy` is true for:
      - `["agy", "-p", "x"]`
      - `["agy", "--print=x"]`
      - `["agy", "models"]`
      - `["agy", "--model", "m", "mcp", "list"]`
      - `["agy", "--bg-updater"]`
      - `["agy", "--help"]`

      It is false for `["agy"]`, `["agy", "--dangerously-skip-permissions"]`, `["agy", "-i", "hello"]` and `["agy", "--model", "models"]`, where `models` is the value. `agy_continues` is true for `["agy", "-c"]`, `["agy", "--continue"]` and `["agy", "-c=true"]`, and false for `["agy", "-c=false"]` and `["agy"]`.
    - New test `agy_guess_is_machine_wide`. Pane process at start 1000, cwd `D:\Work\proj`, one candidate created at 1500. With an unbound agy rival in `D:\elsewhere` started at 900, the result is `None`. With no rival, `Some`. With two candidates (1500, 1600), `None`.
  - `agent_sessions.rs`. Add helpers mirroring `codex_obs`/`codex_other`: `agy_obs(pane, pid, start, argv)` (kind `"agy"`, `Some(CWD)`) and `agy_other(pid, start, cwd)` (kind `AgentKind::Agy`). New tests:
    - `a_lone_agy_binds_from_disk_and_stays_bound_when_subagent_conversations_appear`:
      1. observe at 2000 with candidates `[disk_at(ID_A, CWD, 1500)]`: the active id is `ID_A`, with source `Disk`;
      2. at 2010 with `[ID_A@1500, ID_B@2005, ID_C@2005]`: still `ID_A`, active;
      3. `t.servable_record(a, 2011)` is `Some`.
    - `an_agy_that_ever_saw_another_agy_anywhere_never_guesses`. Rival `agy_other(200, 900, "D:\\elsewhere")` is seen at 1100. At 1300 there are no others, and the candidate is `[ID_B@1250]`: no binding. A new process (pid 101, start 1400) in the pane then binds `ID_C@1450`.
    - `agy_continue_print_and_subcommands_never_guess`. Each of `["agy", "-c"]`, `["agy", "-p", "x"]` and `["agy", "models"]`, with a lone candidate, ends with no active record.
    - `agy_conversation_flag_binds_exactly_next_to_a_rival`. `["agy", "--conversation", ID_B]` with a rival present gives `ID_B` with source `Process`.
    - Extend `agent_kind_round_trips_the_registry_kind_strings`: `from_kind("agy") == Some(AgentKind::Agy)` and `from_kind("AGY") == Some(AgentKind::Agy)`.
- [ ] **Step 2: Run** `cargo test --no-default-features --lib -p ymux agy`. Expected: FAIL.
- [ ] **Step 3: Implement** the Interfaces above. The Go-flag tokenising is one private helper in `agent_binding.rs`, `fn agy_flag(a: &str) -> Option<(&str, Option<&str>)>`. It strips one or two leading `-`, splits at the first `=`, and returns `None` for a positional or a bare `-`/`--`. The three public functions and `argv_session_id`'s Agy arm walk `cli_args(argv)` with it.
- [ ] **Step 4: Run** the agy tests, then the full Rust suite. Existing tests must still pass: the Codex rival and revalidation tests, and `tracker_skips_an_agent_with_no_resume_story`, which uses gemini. Then run the Rust gates.
- [ ] **Step 5: Commit** the three files. Message: `Agents: detect agy and bind its conversation only when no other agy could have written it`.

### Task 4: agy answer reader for `canvas_last_answer`

**Files:**
- Modify: `src-tauri/src/remote/chat/last.rs`: `line_items` and a new private `fn agy_items(v: &J<'_>) -> Vec<(&'static str, String)>`
- Test: `src-tauri/src/remote/chat/last_tests.rs`

**Interfaces:**
- **Consumes.** `agy_transcript_path`, `transcript_lookup(Agy)` and `is_session_file(Agy)` come from Task 2. `walk` and `last_answer` are unchanged.
- **Produces.** In `line_items`, for `AgentKind::Agy`, the timestamp key is `created_at`; it stays `timestamp` for the others. The items come from `agy_items`, which maps a parsed line to roles for `walk`:
  - A `PLANNER_RESPONSE` whose `status` is absent or `"DONE"` gives:
    - `("assistant", clean_chat(content))` when its `content` string is non-blank;
    - then `("tool", "")` when `tool_calls` is a non-empty array.

    So narration before a tool call never joins the run. `thinking` is never read.
  - A `PLANNER_RESPONSE` with another `status` gives `[("tool", "")]`, so an unfinished step is a boundary.
  - A thinking-only `PLANNER_RESPONSE` (no content, no tool calls) gives `[]`, and `walk` passes over it.
  - Any other `type` (`GENERIC`, `USER_INPUT`, `SYSTEM_MESSAGE`, `CHECKPOINT`, unknown), or a line without `type`, gives `[("tool", "")]`: a boundary.

  The agy parser stays in `last.rs` (the phone never parses agy).

- [ ] **Step 1: Write the failing tests** in `last_tests.rs`, with synthetic lines only.
  - **Helpers:**
    - `agy_line(step: u64, source: &str, ty: &str, ts: &str, extra: Value) -> String`. It builds `{"step_index", "source", "type", "status":"DONE", "created_at":ts}` merged with `extra`.
    - `agy_user(text, ts)` uses `content: "<USER_REQUEST>\n{text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-09T19:00:00+09:00\n</ADDITIONAL_METADATA>"`.
    - `agy_tools(ts)` is a `PLANNER_RESPONSE` with `model`, `input_tokens:1`, `cache_read_tokens:0`, `output_tokens:1` and `tool_calls:[{"name":"view_file","args":{"Path":"/w/a.rs"}}]`.
    - `agy_generic(ts)` is `{"source":"MODEL","type":"GENERIC","content":"ok"}`.
    - `agy_answer(text, ts)` is a `PLANNER_RESPONSE` with `content:text` and `thinking:"…"`.
    - `agy_system(ts)` is `{"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>x</SYSTEM_MESSAGE>"}`.
    - `agy_root(full: &[String], truncated: Option<&[String]>) -> (TempDir, u64)` writes `<d>/<SID>/.system_generated/logs/transcript_full.jsonl`, plus `transcript.jsonl` when `truncated` is given. It returns the offset of the last line.
    - Timestamps are whole seconds: `A_USER = "2026-12-09T10:00:00Z"`, `A_MID = "2026-12-09T10:00:05Z"`, `A_LAST = "2026-12-09T10:00:10Z"`.
  - **Tests:**
    - `agy_last_answer_is_the_final_planner_response`: `[user, tools, generic, answer("Done\n[ymux-reply: yes]", A_LAST)]` gives `Answer { text: "Done\n[ymux-reply: yes]", at_ms: ms(A_LAST), id: "{off}.0", truncated: false }`.
    - `agy_long_answer_keeps_its_tag_from_the_full_transcript`. The full file's answer is `"x".repeat(5000) + "\n[ymux-reply: yes]"`. The decoy `transcript.jsonl` holds the same answer cut at 2600 chars. The text ends with `"[ymux-reply: yes]"` and has length 5018.
    - `agy_narration_with_tool_calls_and_tool_output_are_not_the_answer`. `[user, PLANNER_RESPONSE{content:"Let me check", tool_calls:[…]}, generic]` gives `Stale`. `[user, PLANNER_RESPONSE{content:"Let me check", tool_calls:[…]}]` gives `Stale` too.
    - `agy_system_message_ends_the_run_and_thinking_steps_are_skipped`. `[user, answer("Old", A_MID), system(A_MID), PLANNER_RESPONSE{thinking only}, answer("New", A_LAST)]` gives text `"New"`.
    - `agy_unfinished_step_is_stale`: the last line is `answer("half", A_LAST)` with `status:"RUNNING"`, giving `Stale`.
    - `agy_whole_second_timestamps_against_since`. With the first test's lines, `since = ms(A_LAST)` gives `Answer` and `since = ms(A_LAST) + 1` gives `Stale`. And `[user(A_USER), answer("Old", A_MID), user(A_LAST)]` with `since = ms(A_USER)` gives `Stale`: the new input ends the walk before the old answer.
    - `agy_disk_binding_reads_without_a_recorded_cwd`. `last_answer(&bind(AgentKind::Agy, IdSource::Disk), root, "/w", 0, &mut None)` on the first test's file gives `Answer`.
- [ ] **Step 2: Run** `cargo test --no-default-features --lib -p ymux agy_`. Expected: FAIL (`Stale` or `None` everywhere).
- [ ] **Step 3: Implement** `agy_items` and the two `line_items` changes in `last.rs`. `line_items` already returns `Option<(u64, Vec<(&'static str, String)>)>`: Agy builds that vector directly instead of going through `Raw`.
- [ ] **Step 4: Run** the agy tests and all of `last_tests`. Expected: PASS. Then run the Rust gates.
- [ ] **Step 5: Commit** `last.rs` and `last_tests.rs`. Message: `Links: read an agy pane's last answer from transcript_full.jsonl`.

### Task 5: Resume with `agy --conversation <id>`

**Files:**
- Modify: `src-tauri/src/agent_sessions.rs`: `resume_argv`, a new `fn agy_flag(flag: &str) -> Option<FlagRule>`, `carried_args`; tests

**Interfaces:**
- **Consumes.** `agent_binding::AGY_SUBCOMMANDS` (Task 3).
- **`resume_argv(Agy, id)`** gives `["agy", "--conversation", id]`, for a valid id only. No bypass flag is added: unlike Claude's, the resumed agy carries only the user's own startup flags.
- **`agy_flag`** (names as `carried_args` splits them; a single-dash long form is unknown, so the result falls back to bare):
  - `KeepValue`: `--model`, `--agent`, `--effort`, `--mode`, `--add-dir`.
  - `KeepBool`: `--dangerously-skip-permissions`, `--sandbox`.
  - `DropValue`: `--conversation`, `-i`, `--prompt-interactive` (an initial prompt is never re-sent).
  - `Drop`: `-c`, `--continue`.
  - Everything else is `None`, which falls back to bare. That covers `-p`, `--print`, `--prompt`, `--project`, `--new-project`, `--remote-control` and `--log-file`.
- **`carried_args`.** The rules arm becomes `AgentKind::Agy => agy_flag`. Its first-positional check now applies to `Codex | Agy`. For Agy, a first positional in `AGY_SUBCOMMANDS` returns `None`.

- [ ] **Step 1: Write the failing tests** (use the module's existing `cmd(agent, startup, shell)` helper).
  - `resume_argv(AgentKind::Agy, ID_A) == Some(vec!["agy", "--conversation", ID_A])`. `resume_argv(AgentKind::Agy, "../x") == None`.
  - New test `agy_resume_carries_only_known_flags`:
    - `cmd(Agy, "agy --dangerously-skip-permissions --model gemini-x", Posix) == "agy --conversation <ID> --dangerously-skip-permissions --model gemini-x"`;
    - `cmd(Agy, "agy -c --sandbox", Posix) == "agy --conversation <ID> --sandbox"`;
    - `cmd(Agy, "agy -i 'hello there' --sandbox", Posix) == "agy --conversation <ID> --sandbox"`;
    - `cmd(Agy, "agy --conversation <OTHER>", Posix) == "agy --conversation <ID>"`;
    - bare (`"agy --conversation <ID>"`) for `"agy -p hi"`, `"agy --project p"`, `"agy mcp list"` and `"claude"`.
  - New test `an_agy_record_resumes_through_outcome_for`. `outcome_for(Some(&session_for(Agy, ID_A, cwd "D:/w")), "agy --dangerously-skip-permissions", ShellFamily::PowerShell, now, |_| true)` is `ResumeOutcome::Resume` with `plan.agent == "agy"` and `plan.command == "agy --conversation <ID_A> --dangerously-skip-permissions"`. Build the session with the module's existing `session(...)` helper, then set `.agent`.
- [ ] **Step 2: Run** `cargo test --no-default-features --lib -p ymux agy`. Expected: FAIL.
- [ ] **Step 3: Implement** the Interfaces above.
- [ ] **Step 4: Run** the agy tests and every `agent_sessions` test. Expected: PASS. Then run the Rust gates.
- [ ] **Step 5: Commit** `agent_sessions.rs`. Message: `Resume: agy --conversation <id> with the pane's known startup flags`.

### Task 6: Frontend: agy turn end from quiet decay

**Files:**
- Modify: `src/canvas/turnEnd.ts`, `src/canvas/turnEnd.test.ts`
- Modify: `src/workspace/WorkspaceManager.ts`, the pane `onStatusChange` callback (next to the existing `codexEnd` block)

**Interfaces:**
- Produces `export function agyTurnEnded(prev: PaneStatus, next: PaneStatus, lead: Agent | null | undefined, dialog: boolean): boolean`. It is true exactly when there is no `dialog`, `lead.kind === "agy"`, `lead.source === "process"`, `prev === "running"` and `next` is `"done"` or `"attention"`. It shares a private helper with `codexTurnEnded`, and `codexTurnEnded`'s behaviour is unchanged.
- **WorkspaceManager.**
  - When `lead?.kind === "agy" && lead.source === "process" && prevStatus === "running" && (status === "done" || status === "attention")`, and `agyTurnEnded(prevStatus, status, lead, this.rawDialog(spec.id, now))` holds, it emits `paneEvents.emit({ kind: "agent-turn-ended", paneId: spec.id, agent: "agy", at: now })`.
  - It does not go through `CodexTurnGate`: agy has no exact signal, so this is its only turn end.
  - The screen (`rawDialog`) is read only on that transition.
  - Update the comment above the `codexEnd` block and the header comment of `turnEnd.ts` to name agy.

- [ ] **Step 1: Write the failing test.** In `turnEnd.test.ts`, add `agy_turn_end_from_pane_status`, mirroring `codex_turn_end_from_pane_status`, with `ag = { kind: "agy", status: "idle", source: "process", tool: null }`:
  - `running→done` and `running→attention` are true;
  - a dialog gives false;
  - `done→attention` is false;
  - `{...ag, kind: "gemini"}` is false;
  - `{...ag, source: "hook"}` is false;
  - `null` is false.

  Also add `expect(codexTurnEnded("running", "done", { ...cx, kind: "agy" }, false)).toBe(false)` to the codex test.
- [ ] **Step 2: Run** `npx vitest run src/canvas/turnEnd.test.ts`. Expected: FAIL (no export).
- [ ] **Step 3: Implement** `agyTurnEnded` and the WorkspaceManager branch.
- [ ] **Step 4: Run** `npx vitest run src/canvas/turnEnd.test.ts` and `npx tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** the three files. Message: `Links: agy turn end from quiet decay`.

### Task 7: Docs

**Files:**
- Modify: `README.md`, `README.ko.md`, `README.ja.md`, `CLAUDE.md`

Plan D's docs predate this plan, so this task adds the agy facts on top of them.

- [ ] **Step 1: README × 3** (each in its own language, matching the surrounding text):
  - **AI agents → Agent tree.** Add Antigravity CLI (`agy`) to the process-scan list.
  - **Session resume.** Add "`agy --conversation <id>` (Antigravity CLI), when ymux could tell which conversation the pane runs: not while another `agy` runs anywhere on the machine, nor after `agy -c`".
  - **Agent links** (Plan D's section). One sentence: agy takes part with a quiet-decay turn end, and its answer is read only once its conversation is known.
- [ ] **Step 2: CLAUDE.md.**
  - Structure entries:
    - `agent_launch.rs`: the agy row.
    - `agent_scan_disk.rs`: agy brain candidates, and `transcript_full.jsonl` because `transcript.jsonl` truncates.
    - `agent_binding.rs`: agy Go-style argv, `is_background_agy`/`agy_continues`, and the machine-wide guess.
    - `accounts.rs`: `AGY_DATA_DIR`, home-only.
    - `remote/`: `chat/last.rs` also reads agy.
  - Rule 17: add an **agy** bullet beside the Codex one, giving the binding rule and deviations 3–4 in one paragraph each.
  - Rule 19: in the `chat` bullet, say `chat`/`image` answer `{"conv":""}` / `gone` for an agy pane, and that `canvas_last_answer` serves a Disk-guessed agy without a recorded-cwd check (deviation 3).
- [ ] **Step 3: Commit** the four files. Message: `Docs: Antigravity CLI support`.

### Task 8: Whole-plan gate, live check, review

- [ ] **Step 1: Full suite.**
  - `npx vitest run`
  - `npx tsc --noEmit`
  - `cargo fmt --all -- --check`
  - `cargo clippy --workspace -- -D warnings`
  - `cargo test --no-default-features --lib -p ymux`
  - `cargo check --no-default-features --lib --tests -p ymux`

  Expected: all green.
- [ ] **Step 2: Live check with the owner.** This is a gate: the fixtures follow the shape profiled under the old root, because the new root was empty and logged out on 2026-12-10. The owner signs in to agy and runs `pnpm tauri dev` (config backed up). Confirm each of these:
  1. "+" lists Antigravity CLI. The typed command starts agy, and the agent tree shows `Agy` with running/done status.
  2. After one prompt, `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript_full.jsonl` exists. Its lines still carry `type`, `created_at`, `content` and `status`, and the final step is a `PLANNER_RESPONSE`. Check with a key-only script; never paste the content.
  3. Link a Claude pane and the agy pane on a canvas and start a chain. The agy hop is delivered, its answer comes back through `canvas_last_answer` while agy keeps the file open (file sharing), and the chain continues.
  4. Restart ymux. The pane types `agy --conversation <uuid> …` and agy reopens that conversation, which confirms the brain uuid is what `--conversation` takes.
  5. Start a second agy in another folder, then open a fresh agy pane. The fresh pane stays unbound, and its link shows waiting-session.

  If 2 or 4 differ, change only the constants and fixtures (`AGY_DATA_DIR`, `AGY_LOG_DIR`, `AGY_TRANSCRIPT_FILE`, `agy_items`), re-run Step 1, and commit `agy: match the live layout`.
- [ ] **Step 3: Whole-plan review.** It is a Claude `code-review` pass over this plan's commits, not Codex (owner's choice, 2026-12-10). Ask it to check:
  - the Review Focus list;
  - the four deviations;
  - that no agy text is logged, `Debug`-printed or sent to the phone;
  - that the tests are proportionate.
- [ ] **Step 4: Fix any findings** in follow-up commits and re-run Step 1.
