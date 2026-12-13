# Manager Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One agent CLI (Claude Code by default, Codex selectable) running in a yMux pane drives yMux through a loopback MCP server (projects, workspaces, panels, links, recipes), and the owner talks to it from a "Manager" chat view in the side panel.

**Architecture:** A new pure-std Rust module `manager/` serves MCP (streamable HTTP, JSON-RPC, plain `application/json` replies, stateless) on `127.0.0.1:<OS port>`, token-gated like rule 13. Filesystem tools (projects, recipes) run in Rust; every other tool is forwarded to the `main` page as a `manager://request` event and answered by `manager_reply`, rebuilt field by field in Rust, like the phone link (rule 19). The page owns workspaces, panels, links and PTY writes (`api.writePane`, so `inputGen` stays right). The chat view reads the manager's transcript through the phone's chat reader with redaction off, interleaved with a Rust-side action log of every executed tool call.

**Tech Stack:** Rust (std `TcpListener`, `serde_json`, `toml`), Tauri 2 commands/events, TypeScript + vitest.

**Spec:** `docs/superpowers/specs/2026-12-13-manager-agent-design.md` (approved 2026-12-13). Read it before any task.

## Global Constraints

- Rule 16: the first statement of every new `#[tauri::command]` is `guard_local(&webview, &request, "<name>")?`; register it in `main.rs` `generate_handler!` with an absolute path; `ipc_guard::tests::every_registered_command_starts_with_a_guard` must pass.
- Rule 13 receiver pattern: bind via `hook_http::bind_loopback(0)`; token `hook_http::new_token()` fresh per Start; compare with `hook_http::tokens_equal`; any `Origin` header → 403; non-loopback `Host` → 403; at most 32 connections (`ConnSlot`); head 16 KiB within 3 s; body ≤ 1 MiB; nothing on the request path may panic.
- Token travels only in the manager pane's environment as `YMUX_MANAGER_TOKEN`, header `X-Ymux-Manager-Token`, MCP path `/mcp`. Never in `config.toml`, a `PaneSpec`, a log, `Debug` output or an IPC response.
- Deadlines: 10 s per forwarded call; 30 s for `panel_spawn` and `recipe_apply`; on expiry the tool result is `timeout` (result unknown).
- Rails: `project_create` refuses `fsx::is_refused_root` folders and existing non-empty folders unless `adopt: true`; `panel_close` refuses an editor with unsaved changes; at most 24 open panels created by the manager this run, 8 active link chains started by it, 30 tool calls per rolling 10 s (`busy`); no write tool (`panel_type`, `panel_escape`, `panel_close`, `panel_move`, `link_*` touching it) may target the manager's own pane; the Manager workspace cannot be closed or archived.
- Screen and transcript text for the manager/chat view: cleaned (`clip::clean_chat` / control characters out), NOT redacted, never sent off the machine, never logged.
- Recipes: `<home>/.ymux/manager/recipes/<name>.toml`; `name` matches `^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$`; `agent` must be an `agent_launch::AGENTS` id; role `cwd` relative and inside the project (no absolute, no `..` escaping, checked lexically and after canonicalising when it exists).
- Paths handed to the manager CLI (its MCP config file) go through `fspath::real_path` after the file is written (rule 18).
- Rule 7: every user-visible string in 13 languages via a new `src/i18n/managerStrings.ts` (prefix `manager.`).
- Work folder (owner decision 5): `Config.manager.work_root` is backend-owned, set only by `manager_set_root`, never copied in `merge_layouts_from`. It must be an existing absolute local folder accepted by `fsx::is_refused_root`. `project_create.path`, `recipe_apply.project_dir` and `panel_spawn.cwd` must be inside it after canonicalising (`fsx::is_within`), else `outside_root`; unset → `no_root`. Checked in Rust before anything is created or forwarded.
- Rule 11: the other `Config.manager` fields (`agent`, `flags`, `workspace_id`) are user settings → copied in `Config::merge_layouts_from`. No `CONFIG_VERSION` bump (additive, `#[serde(default)]`). Rule 3: plain `String`/`u32` fields only.
- Rule 2 is NOT triggered: no `PaneSpec` field is added.
- `cargo check --no-default-features --lib --tests -p ymux`, `cargo clippy --workspace -- -D warnings`, `cargo fmt --all -- --check`, `npx tsc --noEmit`, `npx vitest run`, `cargo test --no-default-features --lib -p ymux` all pass after each task.
- Subagents never run `agy`. GUI checks only in the isolated dev build (`pwsh scripts/dev-isolated.ps1`), announced before launch, closed right after.
- Commit trailer: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never stage `.omc/`, `.omo/`, `listingData.csv`, `.github/release-notes/v0.13.10.md`.

## Review Focus

1. **The manager pane dies mid-call** (owner closes it, agent crashes): waiting calls must end (`stopped`), the server must stop and release its port, and the next Start must work. Test: Task 2 `shutdown_answers_waiting_calls_and_frees_port`.
2. **App restart with a Manager workspace on disk**: the restored pane carries a stale startup command (dead port) and must not run as a tool-less manager or be auto-resumed; Start replaces it. Test: Task 8 `planStart` cases.
3. **Tools aimed at a workspace that is not active / never activated this run** (lazy canvas): `panel_spawn`, `panel_list`, `link_create` must work without switching the owner's view. Test: Task 8 `managerOps` "inactive workspace" cases.
4. **Odd path spellings** for `project_create.path`, `recipe_apply.project_dir`, `panel_spawn.cwd` and role `cwd`: relative, `..`, UNC, `\\?\`, trailing separators, home itself, a sibling folder whose name starts with the work folder's name (`D:\Work2` vs `D:\Work`), a link/junction inside the work folder pointing out of it. Expected: absolute local paths only; anything outside the work folder, too broad or escaping refused before any write or forward. Test: Task 4 `project_paths_*`, `inside_work_root_*`, `role_cwd_*`.
5. **Hostile or odd JSON-RPC** (batch array, missing `id`, notification for an unknown method, 2 MiB body, non-UTF-8, `Transfer-Encoding: chunked`): a status or JSON-RPC error, never a panic or hang. Test: Task 2 `hostile_requests_never_panic`.

---

## File Structure

Rust (`src-tauri/src/manager/`, `pub mod manager;` in `lib.rs`; only `runtime.rs` is `#[cfg(feature = "desktop")]`):
- `mod.rs` — module docs, constants (`TOKEN_HEADER`, `MCP_PATH`, deadlines, caps), `ManagerPaths`.
- `mcp_http.rs` — listener, auth, JSON-RPC framing, `Dispatch` trait, shutdown (pure std, real-socket tests).
- `tools.rs` — tool catalog (names, descriptions, input schemas), argument validation into `ToolCall`, `RateLimit`, self-target refusal.
- `fs_tools.rs` — `project_create`, recipe list/get/save/parse/validate, example recipe, generated instruction files.
- `reply.rs` — rebuild page replies per tool; `ActionLog` ring buffer.
- `launch.rs` — argv for Claude / Codex with MCP wiring and resume; MCP config JSON.
- `runtime.rs` (desktop) — `ManagerRuntime` state, page forwarding with deadlines, commands.

Rust modified: `pty/manager.rs` + `pty/session.rs` (one-shot per-pane env), `config/model.rs` (`ManagerConfig`), `remote/chat.rs` (unredacted reader), `main.rs`, `lib.rs`, `commands.rs` (`kill_pane` stops the manager).

TypeScript (`src/manager/`):
- `managerOps.ts` — page tool handler over a `ManagerHost` interface, caps (pure, tested).
- `managerWiring.ts` — event listener, Start/Stop flow, `planStart` (pure part tested).
- `chatModel.ts` — merge transcript items + action log by time (pure, tested).
- `ManagerView.ts` — the side-panel view (DOM).
- `recipeLayout.ts` — canvas rects for recipe roles (pure, tested).

TypeScript modified: `ipc/bridge.ts`, `types.ts`, `workspace/WorkspaceManager.ts`, `sidepanel/SidePanel.ts`, `filedock/dockModel.ts`, `i18n/i18n.ts`, new `i18n/managerStrings.ts`, `style.css`, `main.ts` (wiring start).

---

### Task 1: Config, manager paths, one-shot pane env

**Files:**
- Modify: `src-tauri/src/config/model.rs` (Config ~112-164, Default ~383, `merge_layouts_from` ~473), `src/types.ts` (Config ~161)
- Create: `src-tauri/src/manager/mod.rs`; Modify: `src-tauri/src/lib.rs`
- Modify: `src-tauri/src/pty/manager.rs` (~78), `src-tauri/src/pty/session.rs` (~325-346)

**Interfaces:**
- Produces:
  - `pub struct ManagerConfig { pub agent: String /* "claude" | "codex", default "claude" */, pub flags: String /* extra startup flags, default "" */, pub workspace_id: u32 /* 0 = none */, pub work_root: String /* "" = unset; backend-owned */ }`, `Config.manager: ManagerConfig` (`#[serde(default)]`); TS `interface ManagerConfig { agent: string; flags: string; workspace_id: number; work_root: string }`, `Config.manager?: ManagerConfig`. `merge_layouts_from` copies `agent`, `flags`, `workspace_id` and keeps `self.manager.work_root`.
  - `manager::ManagerPaths { root, recipes, mcp_config, state, claude_md, agents_md }` and `pub fn ManagerPaths::under(home: &Path) -> ManagerPaths` (`<home>/.ymux/manager`, files `mcp.json`, `state.json`, `CLAUDE.md`, `AGENTS.md`, dir `recipes/`; via `accounts::managed_base`).
  - Constants in `manager/mod.rs`: `TOKEN_ENV = "YMUX_MANAGER_TOKEN"`, `TOKEN_HEADER = "x-ymux-manager-token"`, `MCP_PATH = "/mcp"`, `CALL_DEADLINE_MS = 10_000`, `LONG_DEADLINE_MS = 30_000`, `MAX_MANAGER_PANELS = 24`, `MAX_MANAGER_CHAINS = 8`, `RATE_CALLS = 30`, `RATE_WINDOW_MS = 10_000`.
  - `PtyManager::set_pane_env(&self, id: Uuid, env: Vec<(String, String)>)` and `fn take_pane_env(&self, id: Uuid) -> Vec<(String, String)>` (one-shot, memory only, applied in the spawn env after `extra_env` and before `YMUX_PANE_ID`).

- [ ] **Step 1: Write failing tests**
  - `config::model::tests::manager_config_roundtrips_and_merges`: set `agent="codex"`, `flags="--model x"`, `workspace_id=3`, `work_root="D:\\Work"`; TOML round-trip equal; `merge_layouts_from` with an incoming `work_root="C:\\"` copies the other three and keeps `"D:\\Work"`; a TOML without `[manager]` loads `agent=="claude"`, `flags==""`, `workspace_id==0`, `work_root==""`.
  - `manager::tests::paths_live_under_dot_ymux_manager`: `ManagerPaths::under(Path::new("/h")).root == "/h/.ymux/manager"`, `recipes == root.join("recipes")`, `mcp_config` file name `mcp.json`.
  - `pty::manager::tests::pane_env_is_one_shot`: `set_pane_env(id, [("A","1")])`; first `take_pane_env(id) == [("A","1")]`, second is empty; another id is empty.
- [ ] **Step 2: Run** `cargo test --no-default-features --lib -p ymux -- manager_config paths_live pane_env_is_one_shot` → FAIL (not defined).
- [ ] **Step 3: Implement** the struct (+ `impl Default`), merge line, TS mirror, `manager/mod.rs`, `PtyManager` map (`Mutex<HashMap<Uuid, Vec<(String,String)>>>`) and the spawn-time `take_pane_env` call in `session.rs` (the spawn path that already loops `extra_env`). `Debug` for the pane-env map prints keys only.
- [ ] **Step 4: Run** the three tests + `cargo check --no-default-features --lib --tests -p ymux` → PASS.
- [ ] **Step 5: Commit** `Manager: config, paths, one-shot pane env`.

### Task 2: MCP HTTP server core

**Files:**
- Create: `src-tauri/src/manager/mcp_http.rs` (tests in the same file or `manager/mcp_http_tests.rs`)

**Interfaces:**
- Consumes: `hook_http::{bind_loopback, new_token, tokens_equal, parse_head, remaining, ConnSlot, RequestHead}`, Task 1 constants.
- Produces:
  - `pub trait Dispatch: Send + Sync + 'static { fn list_tools(&self) -> serde_json::Value; fn call(&self, name: &str, args: &serde_json::Value) -> ToolOutcome; }`
  - `pub enum ToolOutcome { Ok(serde_json::Value), Err(String /* stable code, e.g. "busy" */), }` → rendered as `tools/call` result `{content:[{type:"text",text:<compact JSON>}], structuredContent:<value>, isError:false}` / `{content:[{type:"text",text:"{\"error\":\"<code>\"}"}], isError:true}`.
  - `pub struct McpServer { .. }` with `pub fn start(token: String, dispatch: Arc<dyn Dispatch>) -> io::Result<McpServer>`, `pub fn port(&self) -> u16`, `pub fn stop(&self)` (sets a flag, wakes the accept loop with a loopback connect, makes in-progress `Dispatch::call`s observable via `pub fn stopping(&self) -> bool`; idempotent; `Drop` calls it).
  - `pub fn authorize(head: &RequestHead, token: &str) -> Verdict` with `Verdict::{Accept { len: usize }, Reject(u16)}`. Order: `Origin` present → 403; `Host` not `127.0.0.1:<any>`/`localhost:<any>` → 403; path ≠ `/mcp` → 404; GET/DELETE → 405; method ≠ POST → 405; token header missing or wrong → 403; `Transfer-Encoding` or no `Content-Length` → 411; length > 1 MiB → 413.
  - JSON-RPC: single object only (array → `-32600`); `initialize` → `{protocolVersion: <client's if in ["2025-11-25","2025-06-18","2025-03-26"], else "2025-06-18">, capabilities:{tools:{listChanged:false}}, serverInfo:{name:"ymux",version:CARGO_PKG_VERSION}, instructions:<one paragraph pointing at CLAUDE.md/AGENTS.md>}`; any notification (no `id`) → 202 empty; `ping` → `{}`; `tools/list` → `{tools: dispatch.list_tools()}`; `tools/call` → outcome; unknown method → `-32601`; bad params → `-32602`; unparsable → `-32700`. No `Mcp-Session-Id`. `MCP-Protocol-Version` header ignored.
  - Timing: head + body within 3 s (`remaining`); the `Dispatch::call` wait is NOT inside that budget (the dispatcher owns its own deadline); write timeout 5 s.

- [ ] **Step 1: Write failing real-socket tests** (a fake `Dispatch` with one tool `echo` and one `slow` that blocks until `stopping()`):
  - `initialize_then_list_then_call`: POST `initialize` → 200 JSON with `serverInfo.name=="ymux"`; `notifications/initialized` → 202 empty body; `tools/list` contains `echo`; `tools/call echo {"x":1}` → `structuredContent=={"x":1}`, `isError==false`.
  - `auth_order`: `Origin: http://evil` with the right token → 403; wrong token → 403; missing token → 403; `Host: example.com` → 403; GET `/mcp` with token → 405; POST `/other` → 404.
  - `shutdown_answers_waiting_calls_and_frees_port`: a `slow` call in flight; `stop()`; the call's HTTP reply arrives within 2 s as `isError:true` with `"stopped"`; a new `bind_loopback(port)` on the same port succeeds within 2 s.
  - `hostile_requests_never_panic`: batch array → `-32600`; 2 MiB body → 413; `Transfer-Encoding: chunked` → 411; non-UTF-8 body → `-32700`; body shorter than `Content-Length` then idle → connection closed by ~3 s; 40 idle connections → the 33rd+ closed on accept; server still answers `initialize` afterwards.
- [ ] **Step 2: Run** `cargo test --no-default-features --lib -p ymux -- manager::mcp_http` → FAIL.
- [ ] **Step 3: Implement** per the Interfaces block, copying `static_http.rs`'s accept/conn-thread shape (`ymux-manager-http`, `ymux-manager-conn`).
- [ ] **Step 4: Run** the tests → PASS; run them 5× in a loop to catch flakiness.
- [ ] **Step 5: Commit** `Manager: loopback MCP server (auth, JSON-RPC, shutdown)`.

### Task 3: Tool catalog, validation, rate limit, self-target refusal

**Files:**
- Create: `src-tauri/src/manager/tools.rs`

**Interfaces:**
- Consumes: Task 1 constants.
- Produces:
  - `pub fn catalog() -> serde_json::Value` — 21 tools, each `{name, description, inputSchema:{type:"object", properties, required, additionalProperties:false}}`:
    `workspace_list{}`, `workspace_create{name}`, `workspace_rename{workspace:int,name}`, `workspace_switch{workspace:int}`, `workspace_archive{workspace:int}`,
    `panel_list{workspace?:int}`, `panel_spawn{workspace:int, kind:"agent"|"shell", agent?:string, flags?:string, cwd:string, command?:string, title?:string}`, `panel_close{panel}`, `panel_move{panel, x:int, y:int, w:int, h:int}`, `panel_read{panel, lines?:int 1..200 default 80}`, `panel_type{panel, text, submit:bool}`, `panel_escape{panel}`,
    `link_list{workspace:int}`, `link_create{from, to, instruction?:string ≤500, max_rounds?:int 1..50}`, `link_remove{link}`, `link_start{panel, text}`, `link_stop{panel}`,
    `project_create{path, git?:bool, adopt?:bool}`,
    `recipe_list{}`, `recipe_get{name}`, `recipe_save{name, toml}`, `recipe_apply{name, project_dir, workspace?:int}`.
    Descriptions state the result codes (below) in one line each.
  - `pub enum Where { Page { deadline_ms: u64 }, Rust }` and `pub struct ToolCall { pub name: &'static str, pub args: serde_json::Value /* normalised, unknown keys dropped */, pub target_panes: Vec<String>, pub where_: Where }`.
  - `pub fn validate(name: &str, args: &Value) -> Result<ToolCall, &'static str /* "unknown_tool" | "invalid" */>` — types, ranges, text ≤ 32 000 chars, `panel`/`from`/`to` are UUID strings, `link` ≤ 64 chars; `panel_spawn` with `kind:"agent"` requires `agent` in `agent_launch::AGENTS` ids; `Where::Page` deadline `LONG_DEADLINE_MS` for `panel_spawn`/`recipe_apply`, else `CALL_DEADLINE_MS`; `project_create`, `recipe_list/get/save` are `Where::Rust` (`recipe_apply` is parsed in Rust then forwarded, so `Page`).
  - `pub fn refuses_self(call: &ToolCall, manager_pane: &str) -> bool` — true for any write tool (`panel_type`, `panel_escape`, `panel_close`, `panel_move`, `link_create`, `link_remove`, `link_start`, `link_stop`) whose `target_panes` contains the manager pane (case-insensitive UUID compare). `panel_read`/`panel_list` are allowed.
  - `pub struct RateLimit` with `pub fn new() -> Self` and `pub fn admit(&mut self, now_ms: u64) -> bool` (≤ `RATE_CALLS` per rolling `RATE_WINDOW_MS`).

- [ ] **Step 1: Write failing tests**: `catalog_has_21_unique_tools_with_object_schemas`; `validate_rejects_unknown_and_bad_types` (`panel_read{lines:500}` → `invalid`; `panel_spawn{kind:"agent",agent:"nope"}` → `invalid`; `panel_type{panel:"x"}` → `invalid`; extra key dropped not refused); `deadlines_by_tool` (`panel_spawn` → 30 000, `panel_read` → 10 000, `project_create` → `Rust`); `self_target_refused_for_writes_only`; `rate_limit_30_per_10s` (30 admitted at t=0, 31st refused, admitted again at t=10 001).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `Manager: tool catalog, validation, rate limit`.

### Task 4: Filesystem tools — projects, recipes, instruction files

**Files:**
- Create: `src-tauri/src/manager/fs_tools.rs`, `src-tauri/src/manager/example_recipe.toml` (embedded with `include_str!`), `src-tauri/src/manager/instructions.md` (embedded; the manager's CLAUDE.md/AGENTS.md text)

**Interfaces:**
- Consumes: `fsx::is_refused_root(root, home, folders)`, `fspath::cwd_is_local`, `agent_launch::AGENTS`, `ManagerPaths`.
- Produces:
  - `pub fn check_work_root(root: &str, home: Option<&Path>, broad: &[PathBuf]) -> Result<PathBuf /* canonical */, &'static str /* "invalid" | "not_local" | "missing" | "too_broad" */>` — the value `manager_set_root` accepts.
  - `pub fn inside_work_root(work_root: &str, path: &str) -> Result<PathBuf /* canonical, or canonical ancestor + tail when missing */, &'static str /* "no_root" | "invalid" | "not_local" | "outside_root" */>` — empty `work_root` → `no_root`; the path is lexically validated (absolute, local, no `..`), then its deepest existing ancestor is canonicalised + tail and must be `fsx::is_within` the canonical root (so a junction/symlink inside the root pointing out is refused, and `D:\Work2` is not inside `D:\Work`). The root itself counts as inside for `panel_spawn.cwd` but NOT for `project_create.path` / `recipe_apply.project_dir` (a project is a subfolder) → `outside_root`.
  - `pub fn project_create(work_root: &str, path: &str, git: bool, adopt: bool) -> Result<Value /* {"path": canonical, "created": bool, "git": bool} */, &'static str /* "no_root" | "outside_root" | "invalid" | "not_empty" | "not_local" | "io" */>` — calls `inside_work_root` first (the root itself was checked as not too broad when set, so the old too-broad check becomes part of `check_work_root`) — absolute local path only (`cwd_is_local`; refuse relative, UNC, `\\?\`, device), lexical `..` segments refused; refused root checked on the deepest existing ancestor canonicalised + tail (reuse `remote::chat::fileimg::canon_with_tail` if public, else move it to `fsx`); create with `create_dir_all`; non-empty existing dir without `adopt` → `not_empty`; `git` runs `git init` in it (std `Command`, `-c core.fsmonitor=false`, no shell) only when no `.git` exists.
  - `pub struct Recipe { pub name: String, pub description: String, pub roles: Vec<Role>, pub links: Vec<RecipeLink>, pub done: String }`, `pub struct Role { pub id: String, pub agent: String, pub flags: String, pub cwd: String, pub instruction: String }`, `pub struct RecipeLink { pub from: String, pub to: String, pub instruction: String, pub max_rounds: u32 /* 0 = default */ }` (serde, rule 3: `String` + `#[serde(default)]`).
  - `pub fn parse_recipe(text: &str) -> Result<Recipe, String /* first problem, ≤200 chars */>` — validates: name rule, 1..=12 roles, unique role ids `^[a-z][a-z0-9_-]{0,31}$`, `agent` ∈ AGENTS ids, `cwd` relative with no `..` escape (lexical fold stays inside), links reference role ids, `from != to`, instruction ≤ 500 chars.
  - `pub fn recipe_list(dir: &Path) -> Vec<Value /* {name, description} */>` (unparsable files listed with `"error"`), `pub fn recipe_get(dir, name) -> Result<String /* raw TOML */, &'static str>`, `pub fn recipe_save(dir, name, toml) -> Result<(), String>` (parse first; file name = name; `durable::write_atomic`).
  - `pub fn resolve_role_cwd(project: &Path, cwd: &str) -> Result<PathBuf, &'static str>` (joins, canonicalises if it exists, must stay `fsx::is_within(project)`; missing dirs created).
  - `pub fn ensure_manager_dir(paths: &ManagerPaths) -> io::Result<()>` — creates dirs; writes `CLAUDE.md` and `AGENTS.md` from `instructions.md` every call (first line `<!-- generated by yMux; edits are overwritten -->`); writes `recipes/plan-build-review.toml` only when `recipes/` holds no `.toml`.
  - Example recipe "plan-build-review": roles `planner` (claude, cwd "."), `frontend` (claude, cwd "."), `backend` (codex, cwd "."), `reviewer` (claude, cwd "."); links planner→frontend, planner→backend, frontend→reviewer, backend→reviewer; `done` = "reviewer reports no open findings".
  - `instructions.md` covers: what each tool does, result codes, that recipes live in `recipes/`, to record progress in replies, never to type into its own pane, and to prefer link chains for agent-to-agent hand-offs.

- [ ] **Step 1: Write failing tests** (temp dirs):
  - `work_root_check`: `""` → `invalid`; relative → `invalid`; UNC → `not_local`; missing folder → `missing`; home itself, a drive/filesystem root and `home/Documents` (in `broad`) → `too_broad`; `home/Documents/work` → ok (canonical).
  - `project_paths_refused` (work root = temp `W`): empty work root → `no_root`; `"rel/dir"` → `invalid`; `"<W>\\a\\..\\b"` → `invalid`; `"\\\\server\\share\\p"` → `not_local`; `W` itself → `outside_root`; a sibling `W2\p` → `outside_root`; `W/new` → created.
  - `inside_work_root_follows_links`: a symlink (Unix) / junction (Windows, skip if creation fails) `W/out` → outside dir; `W/out/p` → `outside_root`; `panel_spawn`-style check of `W` itself → ok.
  - `project_create_adopt_and_git`: non-empty dir → `not_empty`; same with `adopt` → ok, `created:false`; `git:true` on a new dir creates `.git` (skip if `git` missing on PATH).
  - `recipe_parse_validates` (unknown agent, duplicate role id, link to missing role, `cwd:"../x"`, `cwd:"/abs"` each → Err naming the field) and `example_recipe_parses`.
  - `role_cwd_stays_inside` (`"sub"` ok, `"sub/../.."` → Err, symlink out of the project → Err on Unix / junction skipped on Windows).
  - `recipe_save_roundtrip_and_list`; `ensure_manager_dir_writes_example_once` (a second call with a user recipe present does not add the example again; CLAUDE.md rewritten).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `Manager: project and recipe tools, instruction files`.

### Task 5: Reply rebuilders and the action log

**Files:**
- Create: `src-tauri/src/manager/reply.rs`

**Interfaces:**
- Produces:
  - `pub fn rebuild(tool: &str, data: &Value) -> Option<Value>` — field by field, unknown keys dropped, strings cleaned (`clip::clean_chat`) and clipped; `None` = malformed (caller answers `internal`). Shapes:
    - `workspace_list` → `{workspaces:[{id:int, name≤120, active:bool, archived:bool, mode:"canvas"|"split", panels:int}]}` (≤ 64 entries)
    - `workspace_create` → `{result:"ok"|"full", workspace?:int}`; `workspace_rename|switch|archive` → `{result:"ok"|"gone"|"refused"}`
    - `panel_list` → `{panels:[{id, workspace:int, kind≤32, title≤120, cwd≤1024, agent?≤32, status?≤16, manager_created:bool}]}` (≤ 128)
    - `panel_spawn` → `{result:"ok"|"gone"|"full"|"failed", panel?}`; `panel_close` → `{result:"ok"|"gone"|"unsaved"|"refused"}`; `panel_move` → `{result:"ok"|"gone"|"unsupported"}`
    - `panel_read` → `{lines:[string≤2000] (≤200), status≤16, menu:bool}`
    - `panel_type` → `{result:"sent"|"pasted"|"waiting"|"busy"|"gone"|"failed"}`; `panel_escape` → `{result:"ok"|"gone"}`
    - `link_list` → `{links:[{id≤64, from, to, enabled:bool, max_rounds:int, instruction≤500, active:bool}]}`; `link_create` → `{result:"ok"|"self"|"duplicate"|"not-terminal"|"gone"|"cross-workspace", link?}`; `link_remove` → `{result:"ok"|"gone"}`
    - `link_start` → `{result:"started"|"none"|"busy"|"gone"|"full"|"empty"}`; `link_stop` → `{result:"stopped"|"none"|"gone"}`
    - `recipe_apply` → `{result:"ok"|"gone"|"full"|"failed", workspace?:int, panels?:{<role id>: panel id}}`
  - `pub struct ActionLog` (ring of 500): `pub fn push(&mut self, at_ms: u64, tool: &str, target: &str /* ≤120 */, result: &str /* ≤32 */)`, `pub fn since(&self, seq: u64) -> (Vec<Value /* {seq, at_ms, tool, target, result} */>, u64 /* last seq */)`.

- [ ] **Step 1: Write failing tests**: `rebuild_drops_unknown_fields_and_bad_codes` (a `panel_type` reply `{result:"rm -rf"}` → `None`; extra keys dropped); `rebuild_clips_lines` (201 lines → 200; control chars removed; no redaction: `"sk-ant-xxx"`-shaped text survives); `action_log_ring_and_since` (501 pushes keep the last 500; `since(last)` empty).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `Manager: reply rebuilders, action log`.

### Task 6: Unredacted chat reader for the local chat view

**Files:**
- Modify: `src-tauri/src/remote/chat.rs` (`Rd` ~1090, `answer` ~262, text path `line_items → with_items → clip::chat_text / chat_tool_line`), `src-tauri/src/remote/clip.rs` if a non-redacting `chat_text_local` is needed; tests in `remote/chat/tests.rs`

**Interfaces:**
- Produces: `pub fn answer_local(b: &Binding, root: &Path, pane_cwd: &str, conv: &str, pos: Option<ChatPos>, cached: &mut Option<PathBuf>) -> Option<Value>` — identical to `answer(.., images=false, big=true, ..)` except text is cleaned and clipped without `redact`. Implemented by a `redact: bool` field on `Rd`; `answer` keeps `redact: true`. Same vetting (`resolve`), same paging, same shape.

- [ ] **Step 1: Write failing test** `local_reader_keeps_secret_shaped_text`: a Claude transcript fixture whose assistant text contains `password=hunter2` and `sk-ant-api03-abc…`; `answer(..)` item text is redacted (existing behaviour) while `answer_local(..)` item text contains both verbatim; ids, `conv`, `start`/`end` equal between the two.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** this test + `cargo test --no-default-features --lib -p ymux -- remote::chat` → PASS (no phone test changes).
- [ ] **Step 5: Commit** `Chat reader: unredacted local variant for the manager view`.

### Task 7: Launch argv and the desktop runtime (commands)

**Files:**
- Create: `src-tauri/src/manager/launch.rs` (pure, tested), `src-tauri/src/manager/runtime.rs` (desktop)
- Modify: `src-tauri/src/main.rs` (state + `generate_handler!`), `src-tauri/src/commands.rs` (`kill_pane`: if the id is the manager pane, `ManagerRuntime::stop`)

**Interfaces:**
- Consumes: Tasks 1–6; `agent_launch::detect_agents(false)`, `agent_sessions::resume_argv`-style ids, `remote::locate::locate_pane`, `fspath::real_path`, `PtyManager::set_pane_env`.
- Produces (pure, `launch.rs`):
  - `pub fn mcp_config_json(port: u16) -> String` → `{"mcpServers":{"ymux":{"type":"http","url":"http://127.0.0.1:<port>/mcp","headers":{"X-Ymux-Manager-Token":"${YMUX_MANAGER_TOKEN}"}}}}`.
  - `pub fn argv(agent: &str, program: &str, port: u16, mcp_config: &Path, resume: Option<&str>, flags: &str) -> Option<Vec<String>>`:
    - claude: `[program, "--dangerously-skip-permissions", ("--resume", id)?, "--mcp-config", <mcp_config>, "--allowedTools", "mcp__ymux", <flags split on whitespace>...]`
    - codex: `[program, ("resume", id)?, "--dangerously-bypass-approvals-and-sandbox", "-c", "mcp_servers.ymux.url=\"http://127.0.0.1:<port>/mcp\"", "-c", "mcp_servers.ymux.env_http_headers={\"X-Ymux-Manager-Token\"=\"YMUX_MANAGER_TOKEN\"}", "-c", "mcp_servers.ymux.default_tools_approval_mode=\"approve\"", "-c", "mcp_servers.ymux.tool_timeout_sec=45", <flags>...]`
    - any other agent → `None`.
  - `pub struct ManagerState { pub agent: String, pub session_id: String }` read/written as `state.json` (`durable::write_atomic`).
- Produces (desktop, `runtime.rs`), all commands guarded:
  - `manager_start(webview, request, app, state, pane_id: String, resume: bool) -> YmuxResult<ManagerStart>`; `ManagerStart { argv: Vec<String>, cwd: String }`. Steps: refuse unless `config.agent_tracking` (`YmuxError` kind `tracking_off`); stop any previous run; `ensure_manager_dir`; resolve the agent program from `detect_agents` (kind `agent_missing`); new token; `McpServer::start`; write `mcp.json` then `real_path` it; `set_pane_env(pane_id, [(TOKEN_ENV, token)])`; resume id from `state.json` when `resume` and the agent matches; return argv + `real_dir(root)`. The token never appears in the return value.
  - `manager_set_root(.., path: String) -> YmuxResult<String /* canonical */>` — `check_work_root` (error kinds as its codes), then stores the raw path in `config.manager.work_root` under the config lock and saves; the only writer of that field. `manager_get_root(..) -> YmuxResult<String>`.
  - `manager_stop(..) -> YmuxResult<()>`; `manager_reply(.., id: u64, data: Value) -> YmuxResult<()>`; `manager_chat(.., conv: String, after: Option<u64>, before: Option<u64>, log_since: u64) -> YmuxResult<Value /* {running, pane, chat: <answer_local or {"conv":""}>, actions:[..], log_seq} */>`. Panel and chain caps are counted page-side (Task 8); Rust counts only the call rate.
  - `Dispatch` impl: `RateLimit::admit` (else `busy`) → `validate` → `refuses_self` (`self`) → `Where::Rust` runs `fs_tools` on the calling thread → `Where::Page` emits `manager://request` `{id, tool, args, deadline_ms}` to `main` (max 8 waiting, else `busy`) and waits on a per-id channel up to the deadline (`timeout`), or `stopped` when the server stops → `reply::rebuild` (`internal` on `None`) → `ActionLog::push`. `manager_reply` for an unknown id is ignored. `recipe_apply` checks `project_dir` with `inside_work_root` (subfolder rule), parses the recipe and resolves every role `cwd` in Rust first, then forwards `{recipe: <normalised JSON>, project_dir: <canonical>, workspace?}`. `panel_spawn` checks `cwd` with `inside_work_root` (root allowed) and forwards the canonical cwd. The work root is re-read from config on every call (a change applies to the next call).
  - When `manager_chat` sees the manager pane bound (`locate_pane`), it saves `{agent, session_id}` to `state.json` if changed.

- [ ] **Step 1: Write failing tests** (`launch.rs`, plus a pure `dispatch_paths` helper test in `runtime`-free code: `panel_spawn` with cwd outside the root never reaches the forwarder and answers `outside_root`; with no root → `no_root`): `claude_argv_wires_mcp_and_bypass` (contains `--mcp-config`, the path, `--allowedTools mcp__ymux`, `--resume <id>` only when given, user flags last); `codex_argv_uses_env_header_and_approve` (no token value anywhere; `resume <id>` is argv[1..3]); `mcp_config_has_env_placeholder_not_token`; `state_json_roundtrip`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement** `launch.rs`, then `runtime.rs`, register `ManagerRuntime` with `.manage(..)` and the six commands (`manager_start`, `manager_stop`, `manager_reply`, `manager_chat`, `manager_set_root`, `manager_get_root`) in `generate_handler!`, wire `kill_pane`.
- [ ] **Step 4: Run** `cargo test --no-default-features --lib -p ymux -- manager ipc_guard` and `cargo check -p ymux` (desktop) and clippy → PASS.
- [ ] **Step 5: Commit** `Manager: launch argv, runtime and commands`.

### Task 8: Page side — bridge, WorkspaceManager hooks, tool handler, Start flow

**Files:**
- Modify: `src/ipc/bridge.ts`, `src/types.ts`, `src/workspace/WorkspaceManager.ts`, `src/main.ts`
- Create: `src/manager/managerOps.ts`, `src/manager/managerOps.test.ts`, `src/manager/managerWiring.ts`, `src/manager/managerWiring.test.ts`, `src/manager/recipeLayout.ts`, `src/manager/recipeLayout.test.ts`

**Interfaces:**
- Consumes: Task 7 commands/event; Task 5 reply shapes (the page must produce exactly those codes).
- Produces:
  - bridge: `managerApi = { start(paneId, resume): Promise<{argv: string[]; cwd: string}>, stop(), reply(id, data), chat(conv, after, before, logSince) }`; `onManagerRequest(h: (r: ManagerRequest) => void)`; `types.ts`: `ManagerRequest { id: number; tool: string; args: Record<string, unknown>; deadline_ms: number }`.
  - WorkspaceManager (public, new):
    - `spawnPanelIn(wsId: number, spec: PaneSpec): Promise<Uuid | null>` — lazily creates the workspace's canvas without activating it (Review Focus 3), places via the existing `insertPanel` logic, persists.
    - `isDirtyEditor(paneId: Uuid): boolean`.
    - `movePanel(paneId: Uuid, r: Rect): "ok" | "gone" | "unsupported"` (split mode → `unsupported`; else `setPanelRect` + `canvasFor(ws)?.sync()` + persist).
    - `createWorkspaceNamed(name: string): Promise<number | null>` (null when `MAX_WORKSPACES` reached; does not switch the owner's view unless asked; uses `config.default_layout_mode`).
    - `keepLast(wsId: number): void` — moves the workspace to the end of the visible list (respecting the `config.workspaces` order invariant in `sections`); called for the Manager workspace on Start and whenever the manager creates a workspace.
    - `managerHost(): ManagerHost` (same style as `remoteHost()`).
  - `managerOps.ts`: `interface ManagerHost` (only what the tools need: workspaces, panels, spawn, close, move, read via `screenLogicalText`, type via `sendToPane(.., focus=false)` for agent leads and `pasteText` + `"\r"` through `api.writePane` for shells, escape via `typeText("\x1b")`, links create/delete/list/start/stop, `isDirtyEditor`, `managerPaneId`, `managerWorkspaceId`); `handleManagerRequest(host, req, caps: ManagerCaps): Promise<unknown>` (never throws; per-tool failure shape `{result:"failed"}`); `class ManagerCaps` tracks panels created by the manager that are still open (≤ 24 → `full`) and chains it started that are active (≤ 8 → `full`); the Manager workspace refuses close/archive (`refused`); `link_create` across workspaces → `cross-workspace`.
  - `recipe_apply` in the page: create or reuse the workspace, spawn one panel per role (`agent` row's command from `agentCommand(detected, family)` + recipe flags, cwd from Rust), placement from `recipeLayout.rolesRects(n: number, origin: {x,y}): Rect[]` (grid, 2 columns, 720×460 world px, 24 px gap), then create links; returns role → panel ids.
  - `managerWiring.ts`: `startManagerWiring(manager): () => void` (listener + reply); `planStart(state: {workspaceId: number; workspaceExists: boolean; existingPanes: Uuid[]; trackingOn: boolean}): {action: "need-tracking"} | {action: "start", reuseWorkspace: boolean, closePanes: Uuid[]}` — always closes the Manager workspace's existing terminal panes before spawning (Review Focus 2); Manager workspace gets `auto_resume=false`; `startManager(manager, {resume})` runs plan → (create workspace "Manager", save `config.manager.workspace_id`) → new pane id → `managerApi.start(id, resume)` → `spawnPanelIn` with `newPane(shell, cwd)` + `startup_cmd` = quoted argv for the shell family (existing quoting in `agentLaunch.ts`) + `title "Manager"`; the pane closing (or `kill_pane`) calls `managerApi.stop()`.

- [ ] **Step 1: Write failing vitest cases**:
  - `managerOps.test.ts`: "spawns into an inactive workspace without switching" (fake host records `activate` never called); "panel_close refuses a dirty editor" → `unsaved`; "Manager workspace cannot be archived" → `refused`; "25th manager panel is full, closing one frees a slot"; "9th chain is full"; "panel_type on a shell pastes then sends CR through writePane" (fake records writes `["text", "\r"]`); "unknown tool → failed"; "a throwing host method → failed, never throws"; "panel_move in split mode → unsupported".
  - `managerWiring.test.ts` `planStart`: tracking off → `need-tracking`; workspace with 1 stale pane → closes it; missing workspace → `reuseWorkspace:false`.
  - `recipeLayout.test.ts`: 4 roles → 2×2 rects, no overlap, all `w=720,h=460`.
- [ ] **Step 2: Run** `npx vitest run src/manager` → FAIL. **Step 3: Implement.** **Step 4: Run** `npx vitest run` + `npx tsc --noEmit` → PASS; `inputGen.test.ts` still passes (no second write path).
- [ ] **Step 5: Commit** `Manager: page tool handler, workspace hooks, start flow`.

### Task 9: The Manager chat view

**Files:**
- Create: `src/manager/ManagerView.ts`, `src/manager/chatModel.ts`, `src/manager/chatModel.test.ts`, `src/i18n/managerStrings.ts`
- Modify: `src/sidepanel/SidePanel.ts` (`ICONS`, `TITLE_KEYS`, `VIEWS`, replace the two `view==="files" ? files : usage` ternaries with a lookup), `src/filedock/dockModel.ts` (`DockView` + `parseDockState`/`nextDockState` learn `"manager"`), `src/i18n/i18n.ts` (import + spread), `src/i18n/i18n.test.ts` (manager block), `src/style.css`

**Interfaces:**
- Consumes: `managerApi.chat`, `startManager`, `manager.stopAllLinks()`, `manager.focusPane`, `manager.setAgentTracking(true)`, agent tree status for the manager pane.
- Produces:
  - `chatModel.ts`: `type Entry = {kind:"user"|"assistant"|"tool", id, text, at_ms} | {kind:"action", seq, at_ms, tool, target, result}`; `merge(items: ChatItem[], actions: Action[]): Entry[]` (sorted by `at_ms`, stable: transcript before action on ties); `appendPage(state, reply)` keeps ≤ 400 entries and the `conv`/`end` cursor (a changed `conv` resets).
  - `ManagerView` (implements the side-panel pane contract: `spawn()`, `scheduleFit()`, `focus()`, `dispose()`): header (status dot, agent select claude/codex bound to `config.manager.agent`), transcript list (user right, assistant left, tool/action one-line cards), input box (Enter sends, Shift+Enter newline) → `sendToPane(managerPane, text, true, undefined, undefined, false)`; buttons Start / Stop / New conversation / Stop everything / Show terminal; tracking-off banner with a "Turn on" button; a "Work folder" row showing `manager_get_root` with a text field + "Set" (→ `manager_set_root`, error codes shown as `manager.root.*` strings); Start is disabled with `manager.root.needed` until a work folder is set. Polls `managerApi.chat` every 1 500 ms while visible and running, from the stored `end` (tail), and `before` when scrolled to the top.
  - "Stop everything": `typeText("\x1b")` to the manager pane + `manager.stopAllLinks()`.
  - Strings (`manager.*`, 13 languages): `title`, `start`, `stop`, `newConversation`, `stopAll`, `showTerminal`, `trackingOff`, `turnOnTracking`, `notRunning`, `agentMissing`, `placeholder`, `send`, `agent`, `workspaceFull`, `actionCard` (`{tool} → {result}`), `root.label`, `root.set`, `root.needed`, `root.invalid`, `root.notLocal`, `root.missing`, `root.tooBroad`.

- [ ] **Step 1: Write failing tests**: `chatModel.test.ts` ("merges by time, transcript first on ties", "conv change resets", "keeps ≤ 400 entries"); `i18n.test.ts` manager block (every `manager.` key has 13 languages); `dockModel` test "parses manager view and cycles files→usage→manager".
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `npx vitest run` + `npx tsc --noEmit` → PASS.
- [ ] **Step 5: Commit** `Manager: chat view in the side panel`.

### Task 10: Docs, full checks, live check in the isolated dev build

**Files:**
- Modify: `CLAUDE.md` (Project Structure entries for `manager/` and `src/manager/`; new rule 21 "The manager agent's MCP server" summarising: loopback + token in env only, Origin refused, forwarding + rebuild, rails and caps, unredacted local text never leaves the machine, page-side caps, `kill_pane` stops it), `README.md` / `README.ko.md` / `README.ja.md` (a "Manager agent" feature paragraph; no personal data)

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Full suite**: `cargo fmt --all -- --check`, `cargo clippy --workspace -- -D warnings`, `cargo test --no-default-features --lib -p ymux`, `cargo test -p ytheme -p ypath`, `npx tsc --noEmit`, `npx vitest run` → all PASS; record counts.
- [ ] **Step 3: Live check** (controller only, after announcing it to the owner): `pwsh scripts/dev-isolated.ps1` with `YMUX_DEV_AGENT_HOOKS=1`; turn on tracking; set a scratch work folder; Start manager (Claude): its `/mcp` lists `ymux` connected and 21 tools; ask it to "list workspaces" → an action card appears; ask it to create a project inside the work folder (and once outside it: expect `outside_root`) and spawn a shell panel there → panel appears without switching view; Stop everything; close the build. Repeat Start with Codex (verify the `-c` quoting under PowerShell works; if `env_http_headers` is not honoured, apply the spec's token fallback: header value written into a per-spawn config, path via `real_path`, and record it in CLAUDE.md rule 21). Note results in the ledger.
- [ ] **Step 4: Commit** `Manager: docs (rule 21, README)`.
