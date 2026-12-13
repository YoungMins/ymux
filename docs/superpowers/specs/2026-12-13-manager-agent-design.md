# Manager agent: design

Date: 2026-12-13. Status: draft for owner approval.

## Intent

The owner wants one agent to run yMux for them: create projects, lay out
workspaces and panels, link terminals, type into terminals, read their
screens, and drive whole work processes ("plan, then front end and back end
in parallel, then review") without the owner arranging anything by hand.
Today the owner does all of that manually; the canvas links and the phone
link already automate pieces of it.

## Decisions taken with the owner

1. **Shape A.** The manager is an ordinary agent CLI (Claude Code by
   default, Codex selectable) running in a yMux terminal pane. yMux gives it
   tools over MCP; yMux does not call an LLM API itself.
2. **A chat interface of its own,** like the yMux Server phone app: the
   owner talks to the manager in a chat view, not in the terminal.
3. **Fully automatic.** The manager acts without asking for approval.
4. **Recipes.** Work processes are saved, named recipes the manager follows.
5. **A fixed work folder (added 2026-12-13).** The owner sets one work folder
   in yMux; the manager may create project folders and open panels only
   inside it. Without a work folder set, those tools refuse.

## Goals

- A chat view showing the manager's conversation (user text, replies, one
  line per tool step) with an input box that sends a prompt to the manager.
- An MCP tool set covering: projects (create folder, optional `git init`),
  workspaces (list, create, rename, switch, archive), panels (list, spawn an
  agent or shell panel with a cwd and command, close, move/resize, read the
  screen, type text / submit a prompt / send Escape), links (list, create,
  remove, start a chain, stop), recipes (list, read, save).
- Recipes: a named description of roles (agent kind, startup flags, cwd
  relative to the project, instruction), the links between roles, and the
  completion rule; the manager instantiates one into a workspace and runs it.
- A stop-everything control in the chat view: interrupts the manager and
  stops every link chain it started.

## Non-goals

- No LLM API calls from yMux, no API keys.
- No approval prompts (owner decision 3). The safety rails listed under
  "Settled after the builder check" are not approvals.
- No phone access to the manager in this version (the phone can already
  read the manager's pane like any agent pane).
- No multiple managers. One manager per yMux instance.

## Anti-goals

- A web page (browser pane, HTML preview, embedded browser) or a non-manager
  pane's agent being able to call the manager's tools. That is remote code
  execution (rule 16).
- The manager silently acting with nothing recorded where the owner looks.
- Breaking the owner's existing workspaces: the manager may rearrange and
  close panels because the owner asked for full automation, but every action
  is recorded in the chat view.

## Constraints

- Rule 16: every new `#[tauri::command]` starts with `guard_local`.
- Rule 13's pattern for a loopback receiver: bind `127.0.0.1`, per-run CSPRNG
  token, `Origin` header refused, bounded connections and deadlines, nothing
  may panic.
- Rule 2 if a `PaneSpec` field is added; rule 7 (13 languages) for strings;
  rule 6 if a shortcut is added; rule 11/merge_layouts_from for any new
  config setting.
- Rule 18: paths handed to the manager's CLI (its MCP config file) go through
  `fspath::real_path`.
- Writes to a PTY go through the page's `api.writePane` path so the input
  generation (`inputGen`) stays correct (rule 19).

## Approaches considered

- **A. Agent CLI in a pane + yMux MCP server (chosen).** Reuses the owner's
  agent subscriptions and the agent's own reasoning; yMux only exposes tools
  and a chat view. Cost: careful tool permissions.
- **B. Built-in chat assistant calling an LLM API.** yMux owns the whole
  loop, but needs keys and a tool loop of its own; much larger.
- **C. Phone-op reuse only.** Expose the existing remote ops locally. Too
  narrow: no projects, workspaces, links creation or recipes.

## Design

### The manager pane

- A setting picks the manager's agent (`claude` default, `codex`) and its
  startup flags. "Start manager" spawns it in a dedicated workspace named
  "Manager" (created if missing, kept at the end of the list), cwd = a
  managed folder `<home>/.ymux/manager` holding its MCP config and recipes.
- The pane gets `YMUX_MANAGER_TOKEN` (fresh per spawn, 128+ CSPRNG bits) in
  its environment, and the CLI is launched with yMux's MCP server configured:
  Claude Code via `--mcp-config <file>`, Codex via its `mcp_servers` config
  override. The token goes in a header the CLI interpolates from the
  environment, never into a file on disk. (Builder: verify both CLIs'
  current flags for an http MCP server with an env-interpolated header.)
- One manager at a time; its pane id is remembered in memory only.

### The MCP server

- Loopback HTTP MCP (streamable HTTP, JSON-RPC), a new pure-std module beside
  `hook_http.rs`, on an OS-assigned port, started with the manager and
  stopped when its pane exits. The port is not persisted.
- Authorisation, in order: no `Origin` header; token matches the live
  manager's token (constant time); otherwise 403. Bounded like rule 13.
- Each tool call is forwarded to the page (like `remote://request`) because
  the page owns workspaces, the canvas and the panes; the reply is rebuilt
  field by field in Rust. Deadline per call (e.g. 10 s; screen reads and
  spawns may need more).
- Screen reads are cleaned (control characters out) but not redacted: they
  stay on this machine and go only to the manager's own process.
- The manager may not target its own pane with write tools (no self-typing
  loops), and may not close the Manager workspace.

### The chat view

- A new side-panel view "Manager" next to Files and Usage (SidePanel's view
  switcher). It shows the manager's transcript using the same reader the
  phone uses (`remote/chat.rs`, served locally like `canvas_last_answer`,
  not redacted, never leaving the machine), polled while visible.
- Tool steps render as one-line cards; yMux additionally records every MCP
  call it executed (tool, target, result) in a per-run action log shown
  interleaved by time, so the record does not depend on the transcript.
- Input box: sends the text as a prompt to the manager pane (paste + submit,
  the same path as `sendToPane`). Status dot from the agent tree.
- Buttons: Start / Stop manager, Stop everything (Escape to the manager +
  stop every link chain started through the manager's tools), Show terminal
  (focus the manager pane).

### Recipes

- Stored as one TOML file each under `<home>/.ymux/manager/recipes/`, so
  both the owner and the manager can read and edit them; also readable and
  writable through MCP tools (`recipe_list`, `recipe_get`, `recipe_save`).
- Shape: `name`, `description`, `roles[]` (`id`, `agent`, `flags`, `cwd`
  relative to the project root, `instruction`), `links[]` (`from`, `to`,
  per-link instruction, existing link options), `done` (free text the manager
  uses to judge completion).
- A recipe is guidance for the manager plus a tool `recipe_apply(name,
  project_dir, workspace)` that lays out the panels and links in one step;
  the manager then drives the work through prompts and link chains.
- yMux ships one example recipe ("plan, build, review").

### Settled after the builder check (orchestrator's calls, owner to confirm)

- **No approval prompts inside the CLI either.** The manager launches with
  its agent's permission-bypass flags (the launcher table's, as resumes do)
  and yMux's MCP tools pre-allowed, so it never stops on a permission prompt.
  Its built-in tools (shell, file edits) stay available.
- **Accepted risk: prompt injection.** The manager reads other panes' screens
  and agent answers, which can carry text written by web pages or tools.
  With full automation, injected text can make it spawn panels and type
  commands. This is the cost of owner decision 3; the rails below limit the
  damage, the action log makes it visible, Stop everything ends it.
- **Work folder (owner decision 5).** `Config.manager.work_root`, set only
  through a guarded command from the chat view (backend-owned like rule 11:
  not copied in `merge_layouts_from`, so neither a stale page save nor a
  manager tool can move it). It must be an existing, absolute, local folder
  that `fsx::is_refused_root` accepts. `project_create.path`,
  `recipe_apply.project_dir` and `panel_spawn.cwd` must be inside it
  (canonical, `fsx::is_within`), else `outside_root`; with none set they
  answer `no_root`. Limit: this binds yMux's tools only. The manager's own
  shell (bypass flags) can still write anywhere the owner's account can, and
  editing `config.toml` by hand takes effect at the next start.
- **Safety rails (not approvals):**
  - `project_create` refuses rule 20's too-broad folders
    (`fsx::is_refused_root`: drive roots, home and above,
    Desktop/Documents/Downloads themselves) and existing non-empty folders
    unless asked to adopt them.
  - `panel_close` refuses an editor with unsaved changes; it may close
    running agents.
  - Caps: at most 24 panels created by the manager per run that are still
    open, at most 8 active link chains started by it, at most 30 tool calls
    per 10 s (then `busy`).
  - No write tool may target the manager's own pane; the Manager workspace
    cannot be closed or archived.
- **Token fallback.** If a CLI cannot interpolate an environment variable
  into an MCP header, the token goes into the generated config file under
  `<home>/.ymux/manager/` (fresh token per spawn, file rewritten per spawn,
  path through `fspath::real_path`). Codex stays in scope either way.
- **Agent tracking.** Start manager requires `agent_tracking` on (the chat
  view needs the session binding); if it is off, the chat view offers a
  button that turns it on through `set_agent_tracking`.
- **Resume.** Start resumes the manager's previous conversation when one is
  resumable (`agent_sessions`, same rules as other panes); a "New
  conversation" button starts fresh.
- **Page not answering.** The page keeps working while the window is hidden
  to the tray (direct event handlers, no animation frames). Deadlines: 10 s
  per call, 30 s for `panel_spawn` and `recipe_apply`; on timeout the reply
  is `timeout` (result unknown), as with the phone. A modal does not block
  tool calls.
- **Split layout.** Tools work in split-mode workspaces; move/resize answer
  `unsupported` there. `workspace_create` takes the global default layout
  mode.
- **Stop everything** stops every active link chain in every workspace
  (owner's or manager's) and sends Escape to the manager.
- **Recipes are trusted owner files.** `agent` must be a row of the launcher
  table; `flags` are free text (the owner and the manager already have full
  power); `cwd` must stay inside the project folder.

## Left to the builder

- Exact tool names and argument schemas, MCP protocol version, and how tool
  results are shaped.
- Polling interval of the chat view, card styling, layout placement of
  panels created by `recipe_apply`.
- How the manager's own instructions (a system prompt or `CLAUDE.md` /
  `AGENTS.md` in its folder describing the tools and recipes) are written.
