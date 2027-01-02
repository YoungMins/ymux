# CLAUDE.md — yMux Development Guide

## Project Structure

```
ymux/
├── Cargo.toml              # Workspace root
├── src-tauri/              # Main Tauri app (ymux)
│   ├── Cargo.toml          # ymux package (desktop feature gate)
│   ├── tauri.conf.json     # Tauri config (version, bundle, CSP)
│   ├── tauri.macos.conf.json # macOS overlay (dmg/app targets, min OS)
│   ├── capabilities/       # Tauri 2 permission config
│   ├── wix/                # WiX fragments (PATH registration)
│   ├── icons/              # App icons (.ico, .png)
│   └── src/
│       ├── main.rs             # Entry point (desktop only)
│       ├── lib.rs              # Library crate (all modules)
│       ├── commands.rs         # Tauri IPC commands (desktop)
│       ├── activity/           # Opt-in activity log: hook/Codex events -> worker (redact, git stat, per-day JSONL store, hub); ActivityTap fed by hook_http; tail.rs: Codex rollout tail, emits `codex-turn-ended` / `codex-tail-ended` (pure; runtime.rs is desktop)
│       ├── accounts.rs         # Per-pane AI-CLI accounts: effective account -> CLAUDE_CONFIG_DIR / CODEX_HOME env at PTY spawn, managed_dirs layout under `~/.ymux` (new) or `<config>/accounts` (old), removal roots + in-use check, plus `AGY_DATA_DIR` (`~/.gemini/antigravity-cli`, the Antigravity CLI data root: home-only, no per-account agy dirs) (pure; folder create/trash commands in settings.rs)
│       ├── agent_chat.rs       # Chat view, backend half (rule 22): guarded `agent_chat*` commands serving a pane's conversation to the `main` page via `remote/chat/rich.rs` (desktop)
│       ├── agent_chat_commands.rs # Guarded commands of the chat view's model list, slash commands and subagents (desktop)
│       ├── agent_commands.rs   # Slash-command suggestions: the user's own commands/skills read from disk (names + descriptions; links followed only in the user's own folders, local targets only) (pure)
│       ├── agent_models.rs     # Model/effort choices per CLI, read from the CLIs' own files (`agy models` for agy), with a built-in Claude version table (pure + one bounded child process)
│       ├── agent_resume_list.rs # Conversations the chat view's `/resume` card lists: a folder's interactive Claude/Codex ones, newest 30, titled, no freshness window, bounded reads (pure)
│       ├── agent_binding.rs    # Which conversation a pane's agent process runs: hook / sessions pid file / argv / transcript sources, most exact first; agy: Go-style argv (`--conversation <id>`, `-flag`/`--flag`/`=value`), `is_background_agy` / `is_agy_updater` / `agy_continues`, and the machine-wide disk guess (pure)
│       ├── agent_launch.rs     # Top-bar "+" launcher: agent CLI table (incl. the `agy` row, Antigravity CLI), permission-bypass flags, login-shell PATH detection (detect_agents)
│       ├── agents.rs           # Agent tree registry state machine (pure, not desktop-gated)
│       ├── agent_scan.rs       # 2s process-tree scan for agent CLIs (matcher pure; scan loop desktop)
│       ├── agent_scan_disk.rs  # Disk-scan fallback for session resume: finds an agent's transcript by cwd match; agy has no cwd, so its candidates are the fresh `brain/<id>/` dirs and the transcript is `.system_generated/logs/transcript_full.jsonl` (`AGY_LOG_DIR`, `AGY_TRANSCRIPT_FILE`), never `transcript.jsonl`, which truncates (pure)
│       ├── agent_sessions.rs   # Resumable agent sessions: resume argv/command, freshness window (pure)
│       ├── attach.rs           # Which files may ride along with a webhook delivery: eligible() + open_verified() at send time (pure std)
│       ├── auto_continue.rs    # Per-pane auto-answer of Claude Code's AskUserQuestion: choice fn, decision JSON, pane set (pure)
│       ├── agent_hooks.rs      # Install/uninstall Claude Code http hooks in every account's Claude dir settings.json: merge fns + plan_hooks/apply_plan (pure; reconcile_hooks in commands.rs)
│       ├── static_http.rs      # Loopback static server behind the HTML preview (rule 20): token per root folder, Host check, GET/HEAD, containment, bounded; `Roots`, pure `decide`, `PreviewServer`, `global()` (pure std, NOT desktop-gated, real-socket tests)
│       ├── hook_http.rs        # Loopback receiver for those hooks: auth, parsing, port choice, listener (pure std)
│       ├── config/             # Config model + store
│       ├── drafts.rs           # Editor pane crash-safety drafts, debounced by pane id (pure)
│       ├── durable.rs          # Atomic, fsynced replace of small state files (unique sibling temp + rename; config, sessions, scrollback, drafts, settings.json) (pure std + uuid)
│       ├── error.rs            # Crate-wide YmuxError / YmuxResult
│       ├── feedback_prompt.rs  # Rate/star banner backend (rule 18): decision (5 distinct local days, 5 min after launch, Later = 30 days, 2 asks max, done = never), state file `<config>/ymux/feedback_prompt.json` via durable (unreadable = don't ask), `STORE_REVIEW_URI` constant, `YMUX_DEV_FEEDBACK_PROMPT=store|github` debug override (pure; commands in commands.rs)
│       ├── fspath.rs           # Resolve + open a path lifted from terminal output; reveal-vs-run policy; real_path/real_dir/is_packaged for the Store build (rule 18) (pure)
│       ├── fsops.rs            # Filesystem #[tauri::command]s: list/create/rename/copy/move/delete (desktop)
│       ├── fsx.rs              # Pure decisions behind the Files pane: listing, sort, binary sniff, same-file, `canon_with_tail` (canonical path with a missing tail; walks up only past `NotFound`) (pure)
│       ├── git/                # Git pane backend: log/branch/worktree porcelain parsing + commands
│       ├── ipc_guard.rs        # Per-command origin/label guard (rule 16); no page can invoke a command unguarded (pure)
│       ├── clipboard_image.rs  # Read a pasted image (or, for macOS right-click Paste, text) off the OS clipboard directly (desktop)
│       ├── manager/            # Manager agent (rule 21): mod (paths under `~/.ymux/manager`, token env/header, deadlines, caps), mcp_http (loopback MCP server: `authorize`, JSON-RPC, `McpServer`/`StopFlag`), tools (the 23-tool catalog + argument validation), dispatch (call pipeline rate -> validate -> self -> `precheck` -> route; `Waits`, `Pipeline`, `Host` trait), fs_tools (work-root checks, `project_create`, recipe TOML parse/list/get/save, `ensure_manager_dir`), reply (page replies rebuilt field by field, `ActionLog`), launch (`mcp_config_json`, per-agent argv, `state.json`), runtime (commands `manager_start`/`manager_stop`/`manager_reply`/`manager_set_root`/`manager_get_root`/`manager_chat` + the `Host` over `manager://request`; desktop), instructions.md (written as the manager's CLAUDE.md/AGENTS.md), example_recipe.toml (pure std except runtime.rs)
│       ├── paste_images.rs     # Save + time-prune pasted clipboard images (pure)
│       ├── library.rs          # App-wide hotkeys and memos: `<config>/library.json`, backend-owned (NOT in `Config`, so a page save never overwrites it), per-item put/remove/reorder with tombstones, unknown fields kept, an unreadable or newer file = read-only and never replaced (pure)
│       ├── library_commands.rs # Its guarded `library_*` commands + the `library://changed` event (desktop)
│       ├── links.rs            # Agent links, backend half: `canvas_last_answer` command (guarded; a pane's last agent answer for the canvas via `remote::chat::last`, independent of `share_chat`) (desktop)
│       ├── pty/                # PTY session management
│       ├── quit_gate.rs        # Close-to-tray / real-quit handshake state machine (pure)
│       ├── sync/           # Hotkeys + memos shared between the owner's PCs (rule 23): keys (space key, sync code), envelope, merge, engine (state machine, `engine/hands.rs`: the `space` record and phone traffic), phones (grants, proposals, removal ledger `sync-phones.json`), settings (display settings: `sync-settings.json`, report/merge), control (key lifecycle, commands' decisions, `sync.json`; all pure); runtime.rs = `sync_*` commands + `sync://changed` / `sync://settings` (desktop)
│       ├── remote/             # Remote server link (rule 19): proto (frames, signed strings), keys (P-256, pairing proof), session (the §5.1 authorisation), pairing, clip (redact + clip outgoing text), chat (the `chat` op: transcript reader + locate, answered without the page; `chat/last.rs` also reads agy's `transcript_full.jsonl` for the canvas; `chat/rich.rs`: the local chat view's richer items (diffs, tool output, a plan's text; rule 22, never sent to a device), `chat/model.rs` (current model/effort from the transcript), `chat/subagents.rs` (subagent list + their conversations, bounded reads, cached per session); `chat/json.rs` borrowing parser, `chat/pics.rs` pictures for the `image` op), panes (notify transitions, send throttle), engine (protocol state machine), backoff, audit (JSONL), fixtures/ (copied from yMux-Server) (all pure); runtime.rs = socket thread + commands (desktop); locate.rs = which transcript a pane's agent owns, shared by `chat`/`image` and the canvas (desktop)
│       ├── secrets.rs          # Backend-owned secret store (webhook URL / HMAC secret / LLM API key): DPAPI on Windows, 0600 elsewhere; write-only over IPC
│       ├── scrollback.rs       # Persist/restore per-pane terminal scrollback (pure)
│       ├── shell/              # Shell detection (detect.rs)
│       ├── summarizer/         # Turn summaries: rule-based, Ollama, OpenAI-compatible request/parse + transport with loopback guard (pure; http executor in transport)
│       ├── textfile.rs         # EOL/BOM/encoding-safe text read/write (pure)
│       ├── token_usage/        # Usage view backend: Claude/Codex/Antigravity (provider `agy`: only each `brain/<id>/.system_generated/logs/transcript_full.jsonl`, deduped by conversation+step like Claude; project from `cache/conversation_metadata.json`, healed later; limits and login from `agy usage --json`, run in the background by agy_quota.rs; login.rs: a card is logged in only with a real token or key) session-log parse, persistent per-file index (index.rs: summaries keyed by path+len+mtime, appended files read from a saved offset, sharded JSON under <config>/ymux/token-index, budgeted newest-first first indexing, no file cap (a 1M-file safety valve only, reported as file_limit_hit)). A file leaves the figures ONLY by RETIREMENT, and only when THAT file is confirmed gone (disk::presence: NotFound while its root is reachable; a truncated/failed listing, an unavailable root, an unusable store all just keep the entry and retry); retired.rs folds it into <config>/ymux/token-index/retired.json (user data, format 2: per-Claude-or-agy-key record of what was folded and under which account/model/project, so a later LARGER copy upgrades it in place and a retiring loser never depends on a live winner; Codex per-session max cumulative; atomic, previous kept as retired.json.bak; shards of retired files are deleted two refreshes later, only after the store was read back, covers them and .bak was refreshed; an unreadable or newer-format store is NEVER replaced: it turns the store read-only and sets snapshot.retired_unavailable; Index::reset_retired is the only wipe and is unwired). INDEX_VERSION bumps need a migrate_shard arm + fixture, RETIRED_FORMAT bumps a migrate_retired arm + fixture (harden2_tests fails otherwise); a complete summary is never overwritten by an unfinished re-parse. real_tests.rs holds the three #[ignore]d gates for the real deletion (build_real_index_in_place, verify_real_index_covers, simulate_real_deletion)) + collect, aggregate (cross-file dedup: Claude by message id, agy by conversation+step, Codex per-session cumulative; rows, hourly heatmap; retired rows map to a card via the account, its `also`, else the default account); quota fetch + cache (desktop)
│       ├── tray.rs             # Tray icon, hide-to-tray, quit handshake commands, and `tauri-plugin-window-state` (main window only: size, position, maximized; saved on tray-hide and quit) (desktop)
│       ├── storage/            # Storage cleanup, pure core (rule 24; NOT desktop-gated, roots injected): mod (`classify` = the allowlist, `resolve_roots` = the debug-build refusal), walk (never follows a link), protect (what is in use), owners (which transcripts name a `s/<digits>` temp folder), scan, delete (decides everything again)
│       ├── storage_commands.rs # Its guarded `storage_get` / `storage_total` / `storage_refresh` / `storage_delete`, the scan thread and the 6 h totals timer, `storage://changed` / `storage://progress` (desktop)
│       ├── sysmonitor.rs       # System monitor (desktop); GPU load on Windows only: PDH `GPU Engine` counters, names and LUIDs from DXGI
│       ├── gpu_usage.rs        # Those counters added up per adapter and engine (pure)
│       ├── updater.rs          # Update checker (desktop; not started in the packaged Store build)
│       ├── webhooks/           # Webhook destinations: payload builders (json/slack/discord/teams), HMAC, backoff, retry queue, delivery worker (runtime.rs is desktop)
│       ├── webview.rs          # Native browser (desktop, experimental)
│       ├── embedded_browser.rs # Child-webview browser panes via Window::add_child (desktop)
│       └── settings.rs         # Settings panel commands: theme load/save, open config dir, managed account folders ~/.ymux/accounts/<id>/{claude,codex} (prepare_account_dirs; remove_account_dirs moves them to the trash, refused while a pane uses them) (desktop)
├── src/                    # Frontend (TypeScript)
│   ├── main.ts             # App entry point
│   ├── bootGuard.ts        # Refuse to boot inside a frame; MUST stay main.ts's first import (rule 16)
│   ├── frameGuard.ts       # isTopLevelWindow(): the top-level-document check bootGuard relies on (security-critical)
│   ├── platform.ts         # IS_MAC + Cmd/Ctrl modifier abstraction
│   ├── style.css           # All CSS
│   ├── types.ts            # TypeScript mirror of Rust models
│   ├── i18n/               # 13-language translations: i18n.ts (t(), `keysWithPrefix`), iaStrings.ts (New panel, menu groups, Link to, status health, Security & automation, search; glossary: a canvas item is a "panel" in every language, `i18n.test.ts` fails on the old words), activityStrings.ts (Activity & notifications), tokenStrings.ts (Usage view), appearanceStrings.ts (Appearance row), onboardStrings.ts (first-run card, empty canvas) as per-language row tables
│   ├── onboarding/         # First-run card + empty canvas: onboardModel (pure: `firstRunDue` (flag + at most one workspace and panel), `firstRunSteps` ticked from real state, `emptyStateVisible`, `emptyActions` = up to 2 agents, default terminal, Files), FirstRunCard (non-modal card, three optional steps, nothing starts or installs without that step's click; `showFirstRun()` for the palette and Settings -> About), EmptyState (overlay per canvas via `onCanvasCreated`, hidden in the Manager workspace, reuses `newPanel.ts` items), onboarding.css; strings in `i18n/onboardStrings.ts`; `Config::first_run_dismissed`: serde default TRUE (a config file from before the field is an existing user), `Config::default()` false (no file = new profile, `store.rs` `fresh_at`), recovered/fallback defaults true, copied in `merge_layouts_from`, no CONFIG_VERSION bump
│   ├── ipc/bridge.ts       # Tauri IPC wrappers
│   ├── sidepanel/          # Right-side panel with a Files/Memos/Usage/Manager view switcher (SidePanel)
│   ├── filedock/           # Side-panel state + cwd follow (dockModel, cwdFollow)
│   ├── tokenmonitor/       # AI token usage view (TokenMonitor, model: grouping, totals, heatmap)
│   ├── storage/            # Side panel "Usage | Storage" (rule 24): StorageView (totals, cleanable list, confirm dialogs), storageModel (pure: filters, which ids are sent); strings `i18n/storageStrings.ts`
│   ├── files/              # Files pane (fileOpenTarget: image/html/default routing table (pure), FilesPane, fileModel, preview, clipboard: app-wide files clipboard, keys: pure keymap, navState: requested vs listed folder, followGate: holds cwd-follow while typing)
│   ├── image/              # Image pane (`pane_kind: "image"`, ImagePane: `fs_read_image` bytes -> blob: URL, fit/100%/reload; blobUrl.ts: one live URL, revoked on change/dispose)
│   ├── preview/            # previewUrl.ts: is a URL the preview server's (rule 20) (pure)
│   ├── editor/             # Editor pane (EditorPane, CodeMirror 6 setup, eol, theme)
│   ├── git/                # Git pane (GitPane, graphLanes, worktreeFlow)
│   ├── diff/               # Diff review overlay (DiffReview, diffModel, reviewPrompt, targetPick): runtime-only, not a pane kind
│   ├── fanout/             # Fan-out dialog + compare overlay (FanoutDialog, FanoutCompare, lanes, plan, layout, readyGate, blockingScreen)
│   ├── workspace/          # WorkspaceManager + WorkspaceBar ("+" launcher: opens newPanel.ts) + newPanelModel.ts (pure: the one New panel list, agents / terminals / panel kinds, shared by the "+", the canvas context menu and the palette) + newPanel.ts (menu + palette commands, agent scan) + WorkspacePanel + agentTree (workspace panel tree) + inbox.ts (attention inbox model); agentTiming (stuck rule, `AgentClocks`, `turnTransitions`); agentLaunch (launcher command line), chatMode (pure, rule 22: effective view, ready latch, send outcome), interrupted (pure: a Claude turn stopped with Escape fires no hook, so the screen settles it to idle), activePane, fontSize, reorder, sections (favourites/categories/archive order, `moveToSectionEnd`, pure; INVARIANT: `config.workspaces` is in display order, archived last, the active workspace is never archived), hiddenBuilds (workspaces the manager hydrated without showing; `HiddenBuilds`), autoResume (`launchPlan`: a hidden hydrate neither resumes agents nor runs saved startup commands; per-workspace "Resume agents on open" switch, default on, off when archived), viewerTab (reused viewer panel per anchor pane), workspaceLabel 
│   ├── terminal/           # TerminalPane + HotKeyBar + bottomAnchor (bottom-anchored prompt), menuDetect (menu detection for remote answer/peek and the dialog check), pathLinks (clickable paths: pathRow -> pathMatch -> pathProbe -> pathOpen); paste, ime, dropPaths, shellQuote, paneStatus, tabLabel, resumePlan (resume vs replay on spawn), restoreGuard/scrollbackPersist, viewportSync, pinnedGrid (the FitAddon's inverse: the grid a box holds, for the canvas zoom pin)
│   ├── chat/               # Chat view of an agent panel (experimental, rule 22): ChatView, chatModel (pure), transcript, host.ts (the contract with WorkspaceManager), composer, promptNav + promptBar (jumping between the user's own prompts), menuBar, modelBar (model + effort), subagentPanel, commandHint/commandMatch/commandTable (slash-command hints), commandCard (the chat's own cards for bare `/resume` and `/autocompact`), toolCard, toolLabel, highlight, diffView, markdownView, fileLink, popover; fakeHost + demo.html/demo.ts are for tests and local preview only. Strings in `i18n/chatStrings.ts` and `chatSettingsStrings.ts` and `chatNavStrings.ts`
│   ├── browser/            # BrowserPane (iframe) + EmbeddedBrowserPane (child webview)
│   ├── layout/             # LayoutTree (legacy `root` tree: read by canvas migration and written once for a new workspace's `root`) + Pane interface
│   ├── canvas/             # Canvas workspaces: geometry (pure: transforms, zoom, placement, card threshold, visibility, `snapMove`/`snapResize`: edge/centre-line then 8 px grid snap, `Alt` bypasses; known limit: a resized terminal panel rounds to whole cells, so an edge snap can leave up to one cell of gap), minimapModel (pure) + Minimap (DOM; `canvas_minimap` in `config/model.rs`, hidden while a panel is fullscreen), panels (pure: panel list ops, `workspaceIdOfPanel`, links dropped with their panel), migrate (root tree → panels, once, area size), panelMenu (context-menu extension registry), splitTree (split layout mode, pure: tile tree parse/reconcile/split/remove/ratio/layout + dividers, first tree from canvas rects; per-workspace `layout_mode`/`split_layout` (JSON string) + global `default_layout_mode`, copied in `merge_layouts_from`; the tree only arranges `panels`, whose rects split mode never writes; `WorkspaceCanvas` split mode: tiles at zoom 1, 4 px dividers, `splitInsert` from `insertPanel`, pan/zoom/move/resize/band/align/minimap/arrows off), zoomApply (applies the canvas zoom once per change, at wheel end; skips hidden/card panels), surface (canvas background/dots/shadow from the theme + the `canvas_bg`/`canvas_grid`/`canvas_grid_color`/`canvas_shadow` settings, pure; applied live by `WorkspaceCanvas.refreshSurface`), WorkspaceCanvas (DOM: frames inside a `.canvas__world` layer at world*zoom, a pan only translates that layer and the `.canvas__grid` layer by `layerOffset` (rounded pan; identity in fullscreen/split), so `panelRect`/`drawn` are layer coords and screen = those + `worldOffset()`; a panel move drag only translates the frame and writes left/top on release; pan/zoom, cards, fullscreen, SVG overlay, `onDispose`), agent links: events (pane event bus: turn ended, user input, tagged prompt delivered), linkProtocol (delivery wrapper + `[ymux-reply: yes|no]` parser with `to="A, B"`, the `[ymux-send to="Name"]` tag (inside a chain = `yes`; outside, the only tag that counts), a `[ymux-` / `[/ymux-` inside a peer's body is rewritten to `(` so it cannot forge the wrapper, peer labels, the setup text and the per-link instruction line, pure), linkTeach (sends the setup by itself: owner-drawn/widened/re-enabled link or a new agent run in a linked pane, and again to a pane told about a peer whose link was deleted or disabled, or whose panel was closed; never for a restored/resumed agent; a manager or recipe link is remembered as quiet only until restart (memory only, no config field: after a restart a new agent in its panes is taught like any other); once per run and peer set, a setup the full queue refused is retried; names told earlier in a run stay known; pure), linkLabels (peer labels; `componentLabels` = the one numbering, used by setup, user-started chains and sends, pure), linkModel (add/remove/patch/refusals, instruction up to 500 chars, `max_rounds` 1..1 000 000 with 0 = unlimited (badge `n/∞`, the router never caps it; the manager's `link_create` is 1..=99 and refuses 0, a recipe's 0 means "default" and is clamped to 99 (rule 21)), `startBlocker` = why the panel menu's start item is disabled, pure), linkRouter (chains, rounds, states, the `unknown-recipient` stop; `open` = an agent-opened chain that keeps the links' rounds (only human input, a start or reset refreshes them), held in memory while either end is busy (`flushHeld`; so also a send tag from a member that owes no answer), dropped by Stop, a closed pane or a disabled link; a disabled or deleted link also drops its queued hops and undoes their rounds (`dropLink`), also mid-delivery; also held while the target pane has no agent; a recipient name that means a pane this one is not linked to is `unknown-recipient` (with one link only a name that means no pane at all is ignored); typing takes a pane out of an agent-opened chain only while it owes an answer (user-started chains: typing always does); in an agent-opened chain a `no`/missing/malformed/unknown answer ends only that branch, and a chain nobody can finish (a peer left) ends at once; pure), linkLog (conversation timeline ring buffer, 300 per workspace, memory only, pure) + LinkTimeline (DOM), codexTurns (`CodexTurnGate`: exact Codex turn end from `codex-turn-ended` vs the quiet-decay fallback, pure) + turnEnd + linkWiring (router <-> pane events <-> prompt queue, `canvas_last_answer` poll with a 3 s deadline; outside a chain it reads each turn of a linked pane for a send tag, silent without one; every read answer is consumed once (`at_ms` + `id`), and the setup's acknowledgement is consumed without acting; a read is never older than the pane's last submit (`user-input` with `submit`; keys and pastes without Enter move nothing) outside a turn or delivered link/setup message; in an agent-opened chain an unreadable answer starts a 60 s grace (`ANSWER_GRACE_MS`, re-armed while working or waiting), then one last read and the branch is given up (the same grace starts when an owing pane in such a chain loses its agent); a hop still queued to a pane with no agent for that long goes back to a held send with its round undone (`LinkRouter.park`); a delivered hop adds the names it showed to the reader's taught names, newest winning; `WorkspaceManager.pumpQueue` holds a link or setup message behind an unsent draft the screen shows, and while the shell is at its prompt (`TerminalPane.atShellPrompt`: an OSC 7 report, no line submitted since, and the screen ends within 4 rows of it and, as output is parsed, never ran further down (or full screen) since that report; a report between the paste and the Enter withholds the Enter), so an agent in the background cannot get it run as commands. Not covered: shells with no per-prompt report (fish, WSL, Nushell, most ssh), another command in the foreground, output below the prompt, Ctrl+L), linkGeometry (arrow anchors/path/badge, pure), LinkLayer (DOM: arrows in the overlay, four connector handles, one per edge, popover, stop-all button), arrange (keyboard arrange mode, pure: keyToAction Arrows move / Shift+Arrows resize / Ctrl-or-Cmd larger step / Enter / Escape / L, `stepRect` on `resizeRect`'s minimums, `endReason`, link-list cursor) + arrangeMode (DOM controller: entered ONLY from the palette or the panel menu, no global shortcut; a capturing window keydown exists only while the mode is on; WorkspaceCanvas.arrangeBegin/Set/End hold the frame and the terminal's box observer, one persist on commit and one refit; Escape, blur, workspace switch, fullscreen, split or a closed panel restore the original rect; hint bar + `src/a11y/announcer`)
│   ├── palette/            # Command Palette (Ctrl+Shift+P)
│   ├── menu/               # Terminal right-click context menu (ContextMenu.ts; an entry may carry `submenu`, which replaces the menu beside its row)
│   ├── manager/            # Manager agent, page side (rule 21): managerOps (runs the backend's `manager://request` tools against workspaces/panels/links; page-side caps and rails), managerWiring (Start/Stop flow, `planStart`, `quoteArgv` per shell family, request listener), chatModel (transcript + action log merged by time), ManagerView (side-panel "Manager" view: chat, input, Start/Stop/Stop everything/Show terminal, work folder), recipeLayout (pure: recipe roles -> panel rects), manager.css
│   ├── library/            # App-wide library, page side: store (the page's copy, newest `rev` wins), hotkeys (which buttons a panel shows; a panel hotkey identical to a shared one is drawn once, as shared), hotkeyDiff (the dialog saves only what it changed), askDialog (the question about a hotkey a phone wrote, rule 23), MemosView (side panel "Memos" view; rows patched, never rebuilt). A shared hotkey goes to a running agent as a message (the chat's send path), else raw like a panel's own
│   ├── note/               # Memo panels (`pane_kind: "note"`): NotePane (plain-text sticky, 500 ms debounced save into the spec's `note_text`/`note_color`), noteModel (colours, clip, title), legacyNotes (one-time import of the old localStorage notes overlay, keys removed only after a successful save)
│   ├── remote/             # Remote server page side (rule 19): remoteModel (status/devices), remoteOps (executes the phone's list/peek/answer/interrupt/prompt against the panes), remotePublisher (pane snapshots + notify transitions to the backend), remoteWiring, pairDialog (check-number entry) + qr, menuId (menu id minting), inputGen (PTY write generation)
│   ├── settings/           # Settings panel (⚙): general, accounts, Security & automation (SecuritySection.ts: the agent-tracking switch + self-test, and cards that describe and link to the remote / activity / bypass / auto-continue switches; no default or stored value moved), canvas, activity & notifications (ActivitySection.ts is a thin orchestrator over ActivityLogBlock, SummarizerBlock, WebhookBlock, webhookView, with shared DOM helpers in activityDom), remote (with `SyncBlock.ts`, rule 23; `syncSettings.ts` reports and applies the synced display settings; strings `i18n/syncStrings.ts`), syntax colors, shortcuts (shortcutList.ts), config files, About (AboutSection.ts: version, update waiting, support/GitHub/star). settingsSearch.ts (pure): the search box filters sections and rows by label in the current language; `openSettingsSection(id)` (SettingsOverlay) opens a section from elsewhere (status bar health items)
│   ├── hotkey/             # HotKeyManager modal (⚙)
│   ├── appearance/         # Light/dark/system chrome: appearance.ts (`applyAppearance` sets `<html data-theme>` from `Config::appearance`, mirrors it in localStorage, follows the OS while `system`; `onAppearanceChange`), palette.ts (pure: the xterm light preset applies ONLY to a pane with no `bg_color`; light syntax colours replace a field only where it still equals ytheme's default; theme.toml is never read or rewritten; user colours always win). `public/appearance-boot.js` is the blocking pre-paint script (appearanceBoot.test.ts keeps it in step). style.css's `:root[data-theme="light"]` block restates every colour token: add a colour token to `:root` and you MUST restate it there (tokens.test.ts checks completeness and washes, contrast.test.ts 4.5:1 text and 3:1 indicators in both sets). `settings/appearanceRow.ts` is the Settings row
│   ├── statusbar/          # System monitor status bar + health items (healthModel.ts, pure: agent tracking / remote link / update waiting; a click opens the matching Settings section)
│   ├── accounts/           # Account profiles UI side: accountModel (effective account, pure), badge (title-row account dot), createAccount (name-only managed account)
│   ├── autocontinue/       # Auto-continue mirror of the backend's per-pane state (model: panes + answer log; control: setAutoContinue)
│   ├── tray/               # quitGuard: frontend half of a real quit (flush drafts, ask about unsaved editors; any failure answers "go ahead")
│   ├── ui/                 # Small shared UI primitives (Dialog.ts, fonts.ts: the one monospace font stack, trapTab.ts: modal Tab trap, pointerDrag.ts: window-wide pointer drags that end on release/cancel/blur/dispose)
│   ├── feedback/           # Rate/star banner (FeedbackBanner), Settings > About Store rate row (storeRateRow); backend feedback_prompt.rs
│   ├── util/               # Small shared utilities (beep.ts; ui/bannerStack.ts stacks the update + feedback banners)
│   └── update/             # Update banner; updateState.ts shares the waiting update with the status bar
├── crates/
│   ├── ytheme/             # Shared theme library
│   └── ypath/              # Path comparison keys (NFC + syntax-based case folding)
├── scripts/
│   └── test.sh             # fmt + tsc + vitest + clippy + tests (Linux-safe)
└── .github/workflows/
    ├── ci.yml               # CI on push to main / PRs: Linux (fmt, clippy, tsc, vitest, tests) + Windows tests
    └── release.yml          # Release: test + build + publish on v* tags
```

## Development Commands

```sh
pnpm install                 # Install frontend deps
pnpm tauri dev               # Run in dev mode (hot reload)
pwsh scripts/dev-isolated.ps1   # Dev build beside an installed ymux: own data dir (YMUX_DEV_CONFIG_DIR) + identifier
pnpm tauri build             # MSI on Windows, .app + .dmg on macOS
cargo test --workspace       # ⚠ Don't use on Linux — pulls GTK
cargo test -p ytheme -p ypath
cargo test --no-default-features --lib -p ymux
cargo check --no-default-features --lib --tests -p ymux  # Linux safe
cargo fmt --all              # Format entire workspace
cargo clippy --workspace -- -D warnings
npx tsc --noEmit             # TypeScript type check
```

## Critical Rules

### 1. Feature Gate: `desktop`

The `ymux` crate uses `#[cfg(feature = "desktop")]` for Tauri-dependent modules:
- `commands.rs`, `updater.rs`, `sysmonitor.rs`,
  `fsops.rs`, `clipboard_image.rs`, `embedded_browser.rs`, `settings.rs`,
  `tray.rs`, `links.rs`, `library_commands.rs`, `agent_chat.rs`, `remote/locate.rs`,
  `manager/runtime.rs`, `sync/runtime.rs`, `storage_commands.rs`

`hook_http.rs` is deliberately *not* gated: it is pure `std`, so its auth
decision and a real-socket round trip run on Linux CI.

**Always verify:** `cargo check --no-default-features --lib --tests -p ymux` must pass on Linux.

### 2. PaneSpec Field Sync (THE #1 SOURCE OF BUGS)

When adding a new field to `PaneSpec`, you MUST update **ALL 3 PLACES**:

1. **Rust model** — `src-tauri/src/config/model.rs` → `PaneSpec` struct + all constructors
2. **TypeScript type** — `src/types.ts` → `PaneSpec` interface
3. **`paneNode()`** and **`nodeToSpec()`** — `src/layout/LayoutTree.ts` → manual field copies (both directions; the canvas migration reads old `root` trees through them)

The memo fields `note_text` / `note_color` follow the same rule.

Canvas panels store `PaneSpec` objects whole, so `mutatePanelSpec` needs no
field list. Missing any of the places above causes the field to silently
disappear during save/load or migration. `LayoutTree.test.ts`'s
`editor_file_path_survives_save_load` walks `paneNode`/`nodeToSpec` for
`file_path`; extend it, and `migrate.test.ts`'s "every PaneSpec field survives
migration" case, for a new field.

### 3. TOML Serialization Gotcha

`Option<T>` fields inside `#[serde(tag = "kind")]` tagged enums **DO NOT round-trip through TOML**. The `toml` crate deserializes them as `None` even when the TOML file has the value.

**Workaround:** Use `String` with `#[serde(default)]` instead of `Option<String>`. Empty string = no value.

### 4. No sidecar binaries

ymux bundles no `externalBin`: the last sidecar, the `y` hook relay, was
replaced by Claude Code http hooks (rule 13), and `scripts/build-tools.mjs`,
the CI dummy-sidecar step and `YMUX_TARGET_TRIPLE` went with it. If you ever
add one back, remember that Tauri's build script validates `externalBin` paths
even during `cargo check`/`cargo test` (CI then needs dummy files before the
desktop check), that the bundler looks for `<name>-<target-triple>[.exe]`
(so a `--target` build needs a matching staging triple), and that anything
written into another tool's config by absolute path is stranded by a rename.
Prefer an in-process listener or a GUI pane.

### 5. Version Bump Checklist

Update ALL of these (they must match):
- `src-tauri/Cargo.toml` → `version`
- `src-tauri/tauri.conf.json` → `version`
- `package.json` → `version`
- `README.md` / `README.ko.md` / `README.ja.md` → badge URL
- Run `cargo check` to regenerate `Cargo.lock`
- Store MSIX version needs no manual bump: `scripts/package-msix.ps1` derives it from `tauri.conf.json` (X.Y.Z → X.Y.Z.0, the same number since 2.0.0; 0.x shipped to the Store as 1.x, so never go below 2.0.0)

### 6. xterm.js Key Handling

`attachCustomKeyEventHandler` in `TerminalPane.ts` blocks certain keys from reaching xterm so they bubble to ymux's global handler. When adding a new Ctrl+Shift+X shortcut:
1. Add it to main.ts keydown handler
2. Add `k === "x"` to the handler's block list in TerminalPane
3. Add a row to `src/settings/shortcutList.ts`'s `SHORTCUTS` array (rendered
   by the Settings panel's Shortcuts section, `src/settings/SettingsOverlay.ts`).
   `shortcutList.test.ts` re-derives the `key ===`/`ev.code ===` literals
   main.ts's keydown handler matches on and fails if one has no row here —
   read its header comment for exactly what it does and doesn't catch
   (`src/help/HelpOverlay.ts`, the old standalone reference this table used
   to live in, is deleted — nothing has mounted it since `SettingsOverlay.ts`
   replaced its `?` button)
4. Add to Command Palette (`commands.ts` builtinCommands)
5. Add i18n key for the description
6. Add to README keyboard shortcut tables (3 files)

Ctrl+0 is shared by canvas zoom reset and font reset (`resetZoomOrFont`: zoom ≠ 100% resets the zoom, else the font).

### 7. i18n

All user-visible strings go through `src/i18n/i18n.ts`. 13 languages. When adding a key:
```typescript
"category.keyName": {
    en: "English", ko: "한국어", ja: "日本語",
    zh: "中文", hi: "हिन्दी", es: "Español",
    fr: "Français", ar: "العربية", pt: "Português",
    ru: "Русский", tr: "Türkçe", de: "Deutsch", vi: "Tiếng Việt",
},
```

### 8. CONFIG_VERSION

Bump `CONFIG_VERSION` in `src-tauri/src/config/model.rs` when:
- Shell detection args change (forces re-detection)
- Existing field semantics change

Do NOT bump for additive fields with `#[serde(default)]` — they load transparently.

### 9. Vendored WiX template

`src-tauri/wix/main.wxs` is a **copy of Tauri's stock MSI template** (extracted from
`@tauri-apps/cli` 2.13.0), wired in via `bundle.windows.wix.template`. It carries exactly
one deviation, marked by a comment: `ApplicationStartMenuShortcut` has no `Icon` attribute.

Why: `Icon="ProductIcon"` writes `C:\Windows\Installer\{ProductCode}\ProductIcon` into the
`.lnk`. Tauri mints a new ProductCode per version, so a major upgrade deletes that folder —
and any user copy of the shortcut (the **taskbar pin**, which no installer rewrites) is left
pointing at a missing file and renders as a blank page icon. Without the attribute the shell
resolves the icon from the target exe instead, which survives upgrades.

**When bumping the Tauri CLI:** re-extract the stock template, re-apply the one-line removal,
and diff — a stale vendored template silently loses new installer features. Extract with:

```powershell
$bin = "node_modules\@tauri-apps\cli-win32-x64-msvc\cli.win32-x64-msvc.node"
$s = [System.Text.Encoding]::UTF8.GetString([System.IO.File]::ReadAllBytes($bin))
$st = $s.IndexOf('<?if $(sys.BUILDARCH)="x86"?>')
$e  = $s.IndexOf("</Wix>", $s.IndexOf("ApplicationStartMenuShortcut"))
[System.IO.File]::WriteAllText("stock-main.wxs", $s.Substring($st, ($e + 6) - $st))
```

Also note: `src-tauri/icons/icon.ico` must stay **multi-resolution with 32×32 first** —
`tauri-codegen` takes `entries()[0]` verbatim as the window icon, so a 256-only `.ico`
gives the window a 256×256 icon. Regenerate with `pnpm tauri icon src-tauri/icons/icon.png -o <tmp>`
and copy the resulting `icon.ico`.

### 10. Platform support: Windows + macOS (arm64)

Two shipping platforms, one codebase. What differs, and where:

| Concern | Windows | macOS |
|---------|---------|-------|
| Bundle | MSI (WiX, vendored template) | `.app` + `.dmg`, arm64 only |
| Store | MSIX (`packaging/microsoft-store`): AppData virtualised, no GitHub updater (rule 18) | none |
| Bundle config | `tauri.conf.json` | `+ tauri.macos.conf.json` (auto-merged by Tauri) |
| Icon | `icons/icon.ico` | `icons/icon.icns` |
| Shells | cmd / PowerShell / pwsh / Git Bash / WSL | `$SHELL` + zsh / bash / fish |
| OSC 7 hook | PROMPT / `--rcfile` | zsh `ZDOTDIR` shim, bash `--rcfile` |
| CLI on PATH | MSI writes the install dir into PATH (for `ymux`) | nothing — no bundled CLI is meant to be typed |
| Signing | none needed | ad-hoc (`APPLE_SIGNING_IDENTITY: '-'`), not notarized |

**The zsh shim is the subtle part.** zsh gives an external launcher exactly one
injection point — `ZDOTDIR` — and it swaps out *all four* startup files at once.
So `shell/detect.rs` generates `<config>/ymux/zsh-init/{.zshenv,.zprofile,.zshrc,.zlogin}`,
each of which re-sources the user's real counterpart before handing control
back. Break that and users silently lose their aliases and `PATH`. It is
covered by `pty::session::tests::macos_shell_integration_reports_live_cwd`,
which spawns a real PTY and asserts a live cwd comes back — run it on macOS,
because Linux CI cannot compile it. The dotfile-sourcing half is also covered
on Linux: `shell::detect::tests::real_zsh_sources_user_dotfiles_through_the_shim`
runs the shim under a real `zsh -l -i` against a temp `$HOME` (CI installs
zsh; the test skips where it is missing). A cached zsh profile's
`YMUX_USER_ZDOTDIR` is empty for "none" — pre-v9 configs cached `$HOME`
there, which is why `CONFIG_VERSION` 9 re-detects and the shim treats `$HOME`
as empty.

**Keyboard.** All shortcuts are written in the canonical `Ctrl+…` form and
translated at runtime by `src/platform.ts`. Never compare `ev.ctrlKey`
directly in new shortcut code — use `hasMod(ev)`, or macOS users lose
`Ctrl+C`/`Ctrl+F` to the app instead of the shell. Two bindings deliberately
stay on Ctrl (`Ctrl+Tab`, `Ctrl+Shift+Tab`) because macOS reserves `Cmd+Tab`.

**Verifying the Windows path from macOS.** `cargo check` does not link, so the
Windows-only `#[cfg(windows)]` code can still be compile-checked locally:

```sh
rustup target add x86_64-pc-windows-msvc
cargo check --target x86_64-pc-windows-msvc --no-default-features --lib -p ymux
```

### 11. `agent_tracking` / `agent_hook_port` / `agent_hook_dirs` are backend-authoritative — don't add them to `merge_layouts_from`

Every other `Config` setting added since rule 8's `CONFIG_VERSION` note must be
copied in `Config::merge_layouts_from` (see the memory note: a setting missing
there silently reverts to its default on every restart). `agent_tracking` is
the deliberate exception: it is flipped only by `set_agent_tracking`, which
also installs/uninstalls the Claude Code hooks as a side effect, so a stale
frontend save overwriting it out-of-band would desync the config from the
actual hook state on disk. `agent_hook_port` is the same kind of exception:
it is the literal port in the installed hooks' URL (rule 13), chosen and
persisted only by `commands::start_hook_receiver`. `agent_hook_dirs` is the
third: the Claude config dirs whose `settings.json` carries ymux's hooks (raw
spellings), written only by `commands::reconcile_hooks` inside its
`HOOK_WRITES` lock, in the same step as the file writes — and, for the toggle,
as the `agent_tracking` flip. A stale save overwriting it would strand hooks
in an account dir that nothing remembers to clean. If you add a new bool/enum setting, copy it in
`merge_layouts_from` like the rest — only mirror this exception if the setting
is similarly owned by a backend side effect, not just because it's convenient.

### 12. The Claude Code hook settings merge is marker-based — never reorder or drop foreign hooks

`agent_hooks::install_hooks` / `uninstall_hooks` rewrite the user's
`settings.json` in place — one file per Claude config dir (`~/.claude` plus
every account's `CLAUDE_CONFIG_DIR`; `apply_plan` runs `install_at` /
`uninstall_at` on each, uninstalls before installs, and one dir failing never
stops the others). Everything below holds per file. Every hook ymux owns is an `http` entry
whose URL is a loopback host with the `/ymux-agent-hook` path (any port); the
retired `y` command entries are recognised by their `--ymux-agent-hook`
marker. Install only touches ymux entries (refreshing the port, dropping the
retired ones) or appends a new group, and uninstall only removes ymux entries
of either shape, via `retain`/`retain_mut` — never `remove`,
which under `serde_json`'s `preserve_order` is a `swap_remove` and would
reorder the user's own keys and hooks. Any hook or settings key without the
marker must come back byte-for-byte — including a foreign `http` hook on
loopback, and the user's own `allowedHttpHookUrls`/`httpHookAllowedEnvVars`
items. If you touch this file, run the
`install_preserves_foreign_hooks_and_key_order` / `uninstall_restores_foreign_settings_exactly`
tests before anything else — they exist specifically to catch an edit that
silently reorders or eats someone else's hook.

### 13. Claude Code hooks arrive over loopback HTTP — token-gated, empty-bodied, fixed port

Agent tracking has no helper binary. `agent_hooks::install_hooks` writes a
`type: "http"` handler under every event in `HOOK_EVENTS`:

```json
{ "type": "http", "url": "http://127.0.0.1:<port>/ymux-agent-hook", "timeout": 2,
  "headers": { "X-Ymux-Pane": "${YMUX_PANE_ID}", "X-Ymux-Token": "${YMUX_HOOK_TOKEN}" },
  "allowedEnvVars": ["YMUX_PANE_ID", "YMUX_HOOK_TOKEN"] }
```

and `hook_http` (pure std, not desktop-gated, tested with a real listener)
receives it. `commands::start_hook_receiver` wires accepted events into
`apply_agent_hook` — the same `HookEvent` the old `y` relay produced, so
`agents.rs`, the tree and the resume binding are unchanged. The rules:

- **Loopback only.** Bind `127.0.0.1`, never `0.0.0.0`, and write `127.0.0.1`
  (not `localhost`, which may resolve to `::1` first) into the URL. On Windows
  `bind_loopback` sets `SO_EXCLUSIVEADDRUSE` (defence in depth: on Windows 11
  a same-address `SO_REUSEADDR` squat is refused anyway, and a wildcard
  squatter loses every `127.0.0.1` connection to the specific socket).
- **One install per account dir.** Hooks go into `settings.json` of every
  distinct (rule 15) Claude dir in `accounts::account_dirs` — the default, home
  (the "none" account) and each profile — and `Config::agent_hook_dirs`
  remembers where. `commands::reconcile_hooks` (enable, disable, startup,
  accounts changed in `save_config`, `spawn_pane`) is the only writer, under
  the static `HOOK_WRITES` lock, re-reading the config under it. Only the
  default/home dirs may be created; a missing profile dir is skipped (and not
  recorded) until a pane spawns into it. A failed uninstall stays recorded and
  is retried; a failure in a profile dir is an issue returned to the UI, not an
  error, but one in the default/home dir blocks the toggle. Implicit triggers
  never write in debug builds (without `YMUX_DEV_AGENT_HOOKS=1`) or in a
  stand-down instance.
- **Hooks are user-level, so every Claude session sends to the port.** While
  tracking is on, Claude sessions *outside* ymux that use any of those dirs
  POST their hook events —
  prompts, tool input and output — to `127.0.0.1:<port>` too. A running ymux
  answers them with a quiet 204 and reads nothing (no token); while ymux is
  closed, whatever process holds the port receives them. Turning tracking off
  removes the hooks. This is why the port must never move while a ymux uses
  it (next bullets) and why the README says so.
- **Bounded.** The token is checked only after the head arrives, so any local
  user can connect: each connection has a whole-request deadline
  (`hook_http::LIMITS`, 3 s, re-applied before every read), at most 32 are
  served at once (extras are closed on accept), only a quiet 204 drains an
  unread body, and nothing in the path may panic (a panic ends that thread for the rest of the
  run: release builds unwind, see the root `Cargo.toml`;
  `hostile_heads_and_bodies_never_panic` fuzzes it).
- **Token + pane.** ymux mints a fresh token per run (244 CSPRNG bits)
  (`hook_http::new_token`) and injects `YMUX_HOOK_TOKEN` into every PTY next to
  `YMUX_PANE_ID`; Claude Code interpolates both into the headers. Wrong token
  (constant-time compare) or a pane this ymux doesn't own → 403. An `Origin`
  header → 403: browsers attach one to every cross-origin POST and can't set
  the custom headers without a preflight, so a web page in a browser pane
  can't forge events; Claude Code's client never sends one (verified against a
  live 2.1 run). An empty token → **204, ignored** — a Claude session
  started outside ymux, or in a pane of a ymux without a receiver, and a
  non-2xx would put a hook error into it. An empty token authorises nothing.
  `GET /ymux-agent-hook/ping` answers a fixed `ymux-agent-hook/1` with no
  token (browsers still refused by `Origin`). See `hook_http::authorize` for
  the full order.
- **2xx means an empty body.** Answer 204 with no body on success. A 2xx JSON
  body is parsed by Claude Code as hook output (decisions, context) and any
  other 2xx body is an error. For the same reason an authenticated request
  whose body is not JSON or has no `hook_event_name` is dropped with a quiet
  204, never a 400 (Claude Code would show a hook error every turn); only
  unauthenticated or malformed *requests* (bad head) get a status. The
  response goes out before the registry is touched, so Claude never waits on ymux's locks; an oversized authenticated
  body is also a quiet 204 (dropped), never an error.
  **The one exception is auto-continue** (`auto_continue.rs`, runtime-only
  per-pane switch `set_auto_continue`): a `200 application/json` decision, and
  only when ALL hold — the token is valid, the pane is one of ours
  (`authorize` returned `Accept`), the pane is in `AppState::auto_continue`,
  the event is `PreToolUse`, `tool_name` is `AskUserQuestion`, and the body
  parses as `tool_input.questions[]`. Anything else, including a malformed
  question, stays an empty 204 (no decision, normal UI). The decision is
  computed from the already-parsed body taking only the small auto-panes
  mutex (plus the PTY sessions lookup that already existed) and no registry
  lock, the event is
  queued and the response written first, and only then is the frontend told
  (`auto-continue:answered`). It answers `allow` with the full original
  `tool_input` plus `answers`, or `deny` with `auto_continue::DENY_REASON`
  when any question has no `(Recommended)` option (or `DUPLICATE_REASON` when
  two questions share the same text). Logged question/answer strings are
  clipped to 200 chars; the decision body is not. The set is also reset to OFF
  in `spawn_pane` after a successful spawn. The `answers` format
  (question text → label, multi-select joined by `join_labels`) comes from the
  docs and still needs a live check. The set is cleared on `kill_pane` and
  never persisted (like rule 11's backend-owned state, it is not in
  `merge_layouts_from`).
- **The port is fixed.** Claude Code interpolates env vars into header values
  only, never into the URL, so the port is a literal in the user's
  `settings.json`. It is chosen once, kept in `Config::agent_hook_port`
  (backend-owned, not in `merge_layouts_from` — rule 11) and reused every
  launch. If it is taken, `choose_port` pings it first: **another ymux →
  this instance runs without a receiver** (its panes get an empty token and
  no hook events; the process scan still lists their agents) and leaves the
  port and `settings.json` alone — moving them would send the first
  instance's token to a port anyone can take once it exits. Release
  builds are single-instance (`tauri-plugin-single-instance`, registered
  first in `main.rs`, `semver` feature off so versions don't coexist): a
  relaunch shows the running window and exits inside `build()`, before
  `setup` ever reaches `choose_port`. So a second ymux on the port is now a
  debug build (`tauri dev` shares the identifier and deliberately skips the
  plugin) or the Windows startup race where the first instance holds the
  mutex but has not created its message window yet; keep the stand-down
  path for those. Only a
  non-ymux holder makes it take an OS-assigned port; release builds persist
  it and the startup refresh rewrites the hooks' URL. Debug
  builds (`tauri dev`, sharing the live config) neither persist nor refresh
  unless `YMUX_DEV_AGENT_HOOKS=1`.
- **A hook's session id is a claim, not a fact.** Anything holding the
  token can POST any id, and a resumed Claude runs with
  `--dangerously-skip-permissions` (deliberately, for every Claude resume —
  don't change that). So `SessionTracker::observe` records a hook-borne id
  only when the pane's own Claude process vouches for it: the pane is already
  bound to it, or the scan's process there names it (pid file or argv), or a
  transcript for it is in the pane's cwd (`ypath::same_path`). Unvouched ids
  still drive the agent tree's live status; they just never steer a resume.
- **No `SessionStart`.** Claude Code runs only `command`/`mcp_tool` handlers
  for it (and `Setup`), so the lead and the hook session id first arrive with
  `UserPromptSubmit`; the process scan and transcript fallback cover the gap.
- **Restriction knobs.** `allowedHttpHookUrls` / `httpHookAllowedEnvVars`
  default to unset (nothing blocked). If the user-level settings already
  define either, install adds the exact `http://127.0.0.1:<port>/ymux-agent-hook`
  (replaced when the port changes — never a `:*` wildcard, which would loosen
  the user's own restriction) / the two env names, and uninstall removes
  exactly those; neither key is ever created (defining `allowedHttpHookUrls`
  would block every other http hook).
  Managed or project-level lists are out of ymux's reach.
- **ymux not running.** The hooks then fail with a connection error, which
  Claude Code treats as non-blocking but *reports* (e.g. "Stop hook error
  occurred · ctrl+o to see" per turn). That is the cost of having no relay
  binary; the answer is turning tracking off before uninstalling.
- **The hook path also feeds `ActivityTap` (rule 17).** On the `Accept` path
  only, the already-parsed body is reduced to clipped fields and handed to the
  activity worker with `try_send`, before the reply. Unauthenticated, 403 and
  quiet-204 requests never reach it, and it may not change the status, body or
  timing of the response.
- **Self-test pane.** "Test agent tracking" (Settings -> General,
  `activity::runtime::agent_tracking_selftest`, `hook_http::selftest`) POSTs
  to this receiver as a pane would. It mints a random UUID, `arm`s it, and
  `handle` counts that id as a known pane only while armed and only after
  `authorize` has checked the token; right after the body is read
  `selftest::fire` disarms it (one shot), signals the waiting command and
  answers the usual empty 204 — before the event is parsed, queued, tapped or
  decided on, so the agent tree, activity log, webhooks and auto-continue
  never see it. A wrong token, an `Origin` header or an unarmed id is the
  normal 403. The token is kept in a process static (`remember_token`, set by
  `serve`) for that command only; the report holds ports and dir paths, never
  a token or a settings value other than a port, and `settings.json` is only
  ever read (`agent_hooks::inspect_dir`).
- **Migration.** Install removes every retired `y … --ymux-agent-hook` command
  entry (`agent_hooks::LEGACY_MARKER`), `SessionStart` included; uninstall
  removes both shapes. Keep that until no supported upgrade path can still
  carry `y` entries.

### 14. A panel shown after being hidden needs a refit *and* a viewport resync

`WorkspaceCanvas` keeps every panel's pane mounted (hidden, never destroyed:
`visibility`/`display: none` for a card, a fullscreen switch or an inactive
workspace), so scrollback and PTY state survive. But re-parenting/un-hiding an
element resets `.xterm-viewport`'s `scrollTop` to 0 behind xterm's back (see the
memory note on this), and its box may have resized while hidden. A panel shown
after being hidden (card → live, fullscreen exit, workspace switch) needs
`scheduleFit()`; at canvas zoom ≠ 1 use `scheduleFit({ pinGrid: true })`, which
resyncs the viewport without a PTY resize (`WorkspaceCanvas.refitAll()` does
this for every shown panel). A plain `fit()` without the viewport resync leaves
the next wheel notch jumping to the top of scrollback. Any new code path that
shows a previously-hidden pane element needs the same `scheduleFit()` call, not
a raw `fit()`.

### 15. Never compare two paths with `==` — use `ypath`

Paths reach ymux from producers that spell them differently: a shell's OSC 7
payload, `git worktree list --porcelain` (forward slashes and git's own
drive-letter case, even on Windows), a TOML config file, the filesystem
itself. Byte equality between any two of those is
wrong in at least three ways, and each one shows up as "the file dock keeps
jumping back to row 0":

- **Composition.** macOS reports decomposed (NFD) filenames. The same `한글`
  directory is different bytes depending on which side produced it.
- **Case.** `C:\Repo` and `c:\repo` are one directory; `/srv/A` and `/srv/a`
  are two. Which rule applies is a property of the **path's syntax**, never
  of `cfg!(windows)` — a Windows ymux drives WSL and SSH shells, and folding
  a case-sensitive root silently merges distinct files.
- **Separators.** `\` is a legal POSIX filename character, so it may only be
  folded to `/` once the path has proved Windows semantics.

`ypath::same_path(a, b)` / `ypath::comparison_key(p)` encode all three.
The key is **lossy and for comparison only** — never open it, store it in the
config, or hand it to `git`; keep the raw string for that. Applied today in
`pty::osc7::CwdChange`, `git/mod.rs`'s worktree tests, and `fsx::same_file`
(where it sits *before* `canonicalize`, which still catches symlinks, 8.3
names and genuinely case-insensitive volumes but costs syscalls and cannot
answer for a path that no longer exists).

On the frontend the mirror is deliberately partial: `src/filedock/cwdFollow.ts`
dedupes on `normalize("NFC")` only, because the Rust side has already applied
the full rule before any cwd is emitted, and a second, differently-opinionated
case rule in TS is the one way to make the two layers disagree.

### 16. Every `#[tauri::command]` starts with its guard

ymux's commands have **no ACL**: `build.rs` has no `AppManifest`, so Tauri
never checks capabilities for app commands, and every page ymux loads can
`invoke` them — an `eb-*` embedded browser always, and on Windows even a
`browser` pane's iframe (WebView2 injects the invoke key into subframes).
Without a guard, a website can call `spawn_pane` or `write_pane` — RCE.

So the first statement of every command is one of:

- `guard_local(&webview, &request, "<name>")?` (`src-tauri/src/fspath.rs`)
  — label `main` **and** an `Origin` derived from config. The default.
- `guard_embedded_child(&webview, &registry, "<name>")?`
  (`embedded_browser.rs`) — only for the commands in
  `ipc_guard::EMBEDDED_CHILD_COMMANDS` (today `child_webview_focused`,
  `forward_keystroke`). Anything on that list is callable by any website;
  it must take its identity from the caller's label and validate every
  argument. Don't add to it.

Enforced by `ipc_guard::tests::every_registered_command_starts_with_a_guard`
(`src-tauri/src/ipc_guard.rs`), which parses `main.rs`'s `generate_handler!`
and each command body — it runs under `cargo test --no-default-features --lib -p ymux`.
Don't "fix" this by adding an `AppManifest` or putting ymux commands in a
capability file: that switches ACL enforcement on for every command at once.
`eb-*` webviews deliberately have no capability at all — Tauri injects
`invoke` into every webview regardless, so none is needed.

Two things `guard_local` cannot see, handled elsewhere: ymux's own page
framed inside a browser pane (refused by CSP `frame-ancestors 'none'` and
`src/bootGuard.ts`, which must stay `main.ts`'s first import), and what a
forwarded keystroke *means* (`ipc_guard::forwarded_shortcut_key` /
`src/browser/forwardedKeys.ts` — an exact table, key derived from code,
never close-pane). Anything that creates a PTY must not be triggerable from
a web page either, so split (Ctrl+Shift+H/V) and new tab (Ctrl+Shift+T) are
not forwardable.

### 17. Activity capture never blocks the hook reply, and nothing leaves the machine unredacted

The opt-in activity log, turn summaries and webhooks (`activity/`,
`summarizer/`, `webhooks/`, `secrets.rs`, `attach.rs`) sit on the hook path and
send data to hosts the user names. The rules:

- **Capture is Accept-only, bounded and non-blocking.** `hook_http::ActivityTap`
  extracts clipped fields from the already-parsed body of an `Accept`ed event
  and `try_send`s them on a bounded `sync_channel` (`ACTIVITY_QUEUE`, 1024)
  *before* the reply goes out. A full channel drops the message; it never waits.
  Redaction, git, disk and Codex file work all run on the worker thread, never
  on the receiver. Workspace, account and cwd come from backend state, never
  from a hook claim.
- **Redact before anything else.** `activity::redact` runs on the worker before
  a record reaches disk, the hub or a summarizer, and prompts and assistant
  text are dropped unless `record_prompts` is on. Payload builders clip and
  strip again, and prompts reach a destination only with `include_prompts`.
  Redaction is pattern matching, so keep the defaults conservative.
- **Secrets stay in `secrets.rs`.** A webhook URL, HMAC secret or LLM API key
  is never in `config.toml`, a log line, `Debug` output or an IPC response; the
  commands are write-only and return presence booleans. `url_hint` is
  scheme + host only and is rewritten by the backend. `activity`, `summarizer`
  and `webhooks` ARE user settings copied in `merge_layouts_from`
  (unlike rule 11's backend-owned fields).
- **Outbound HTTP uses the shared clients only** (`webhooks::client`,
  `summarizer::transport`): no redirects, connect and total timeouts, response
  and body size caps. The summarizer additionally resolves the host and refuses
  any non-loopback address unless `allow_remote` is set, so a name that points
  elsewhere does not pass on its spelling. A new feature that talks to the
  network goes through one of them, not a fresh client (the one sanctioned
  exception is rule 19's WebSocket).
- **A file is attached only after `attach::eligible`**, and is re-verified at
  send time. The leaf is opened without following links, the handle must be a
  regular file with one hard link and the identity (device + inode, or volume
  serial + file index), size and mtime that planning recorded, its real path
  (read back from the handle) must still be inside the canonical root and clear
  of the deny list, and the bytes sent are the ones read from that handle
  (`open_verified`). Containment uses `fsx::is_within` (rule 15). A failure
  lists the file; it never fails the delivery.
- **Codex is tailed only for tracker-bound sessions** whose rollout
  `session_meta.cwd` matches the pane's cwd (`ypath::same_path`), from the
  file's current end, with a read cap per poll. A session id alone is not trusted.
  What counts as the interactive TUI's rollout (`agent_scan_disk::codex_is_resumable`)
  is `source == "cli"` or `originator == "codex-tui"` with `source` `"cli"` or
  `"vscode"` (codex-cli 0.160.1+ writes `"vscode"` there); exec, Desktop, the
  Claude Code plugin, `codex_vscode` and sub-agents (object `source`) never are.
  Codex writes its rollout late, so its disk guess fails closed
  (`agent_binding::pick_codex_session`): an unclaimed rollout of the cwd is
  eligible when it began after the process started, or was prompted after it
  (strictly later; `/resume`); of several, only the one prompted last, and
  only if no other began later than that prompt; nothing for a process whose
  start time is unknown. Prompt times come from the TUI's
  `<CODEX_HOME>/history.jsonl` (last 1 MiB; only `session_id` and `ts` are
  read), which names every Codex on the machine, so one counts only when it
  is **proven**: within 3 s of an Enter seen in THIS pane during this process
  (`proven_prompts`; the last 32 sampled `last_submit_secs`, checked against
  the newest 32 history times of each conversation; a proof, once seen, is
  remembered for the process; memory only). A move compares with the bound
  conversation's latest history time, proven or not. Ids
  another running agent process is known to hold are never picked. A record
  of another pane claims its id; against a proven pick only if it is active
  and its pane has a process bound this run (otherwise it is removed, e.g. a
  workspace not opened since a restart), and always with a resume pending. A rollout named
  by a prompt in the last 24 h is dated by the file itself (Windows keeps the
  directory entry's time stale while Codex holds it open). Never guess for a
  process that has seen another interactive Codex in its folder at any time
  (`SessionTracker::codex_rivals`, fed from `others` on every observation,
  memory only), nor for a background subcommand.
  A Disk-guessed binding is re-checked (`wants_revalidation`): it moves to a
  proven rollout prompted later than the bound one (so it follows `/resume`,
  `/new`, `/fork` once the user has prompted there). It is dropped when the
  choice is ambiguous (a prompt tie, a newer unprompted rollout) or is another
  rollout while the pane has a rival (a rival alone drops nothing). With a
  rival that is for the rest of the process; without one the pane binds again,
  but only to a proven pick. `codex resume <id>` in argv still binds exactly,
  but is only the starting binding: under the same proof and with no rival the
  pane moves on (it is never dropped from argv's id), and argv's id is ignored
  for the rest of that process, also after a later drop. A proven bind or
  move settles a pending resume of the pane; an expired one clears the
  binding. Limits, by design: nothing is followed before the first prompt in
  the new conversation, nor ever in a pane that has seen a rival; a prompt not
  typed through the pane proves nothing; a message Codex sends from its own
  queue is stamped when sent, so it proves nothing by itself; two Enters within
  3 s (this pane, and a Codex in another folder that resumed this folder's
  conversation) can move the pane until its next prompt.
  A guessed Codex session IS auto-resumed
  with the pane's startup flags (`outcome_for`; pre-existing policy,
  unchanged). **The tail runs whether or not the activity log is on**:
  `activity::runtime::codex_tick` tails every tracker-bound Codex session
  because the canvas links need the exact turn end; only `tap.offer` (capture)
  stays behind the opt-in. A `task_complete` or `turn_aborted` record emits
  `codex-turn-ended {pane_id, session_id, turn_id}` (no text), and a pane
  leaving the tail emits `codex-tail-ended {pane_id}`; a newly seen pane starts
  at the file end (no backfill). The page (`canvas/codexTurns.ts`) keeps the
  quiet-decay turn end as a fallback: immediate until an exact end was seen for
  that (pane, Codex session), then delayed 15 s (`FALLBACK_DELAY_MS`) and
  cancelled by an exact end; exact ends are deduplicated per (pane, turn), and
  `codex-tail-ended` resets the seen state. A background
  `codex app-server` / `exec-server` / `exec` / `mcp-server` process
  (`agent_binding::is_background_codex`) is not a competing author in
  `scan::other_agents`, since ChatGPT and the Claude Code plugin keep those
  running in the pane's cwd. Rollouts compressed to `.jsonl.zst` are not found.
- **Antigravity CLI (`agy`) binds only when no other agy could have written
  the conversation.** agy records no cwd, so a disk guess has nothing to match
  the pane's folder against: `guess_transcript` takes the one fresh
  `~/.gemini/antigravity-cli/brain/<id>/` conversation (transcript
  `.system_generated/logs/transcript_full.jsonl`, `agent_scan_disk::AGY_*`)
  and only when exactly one eligible, unclaimed candidate began after the
  process started, the process has a known start time (`start_secs == 0` means
  no guess) and it is not background (`is_background_agy`: updater
  `--bg-updater`, `-p`/`--print`, help/version, a subcommand) nor `-c`
  (`agy_continues`: which conversation it continues is not in argv).

  agy writes the transcript only at the first prompt, not at startup, so an
  idle agy pane has no conversation of its own and a lone candidate may be a
  short-lived `agy -p` run elsewhere that no scan saw. The guess is therefore
  input-gated (`agent_binding::guess_floor`): `commands::write_pane` records
  the last write that carries CR/LF (`is_submit`; xterm's query replies,
  focus and mouse reports never do) per pane in `PtyManager` (memory only),
  the tracker keeps the first such time in a later second than the process
  start (`SessionTracker::agy_first_input`; the Enter that launched agy lands
  in the start second), and only a candidate created no earlier than that
  input less `AGY_INPUT_SLACK` (2 s) is eligible. Nothing typed: no disk read,
  no guess.

  `agy_presence::conversations` checks who has each
  `presence/<id>.lock` open in the agy data directory. A unique interactive
  client PID with one live lock binds exactly, even when several clients
  share a server. Ignore stale files and ambiguous ownership. On Windows the
  owner query costs ~40 ms a file, so it runs only for a file whose read is
  refused with `ERROR_LOCK_VIOLATION` (a live client); a lock's mtime says
  nothing (a resume does not touch it). Once a lock has named a conversation,
  a scan that misses the lock never goes back to a different id in argv. The process
  flags `--conversation <id>`, `--resume <id>` and `-r <id>` also bind exactly.
  Rivals only block the fallback disk guess. They are machine-wide (agy
  conversations carry no cwd): any other interactive agy visible in the scan,
  in any folder and outside the process's own tree, blocks the guess for good
  (`SessionTracker::agy_rivals`, memory only, regardless of whether that agy
  is already bound, since a bound agy's sub-agents still write new
  conversations). Unlike Codex there is
  no `wants_revalidation` for agy: its sub-agents write `brain/` dirs of
  their own, which would drop a correct binding, and the guess itself is
  already input-gated. Without exact evidence a pane may stay unbound
  and its link shows waiting-session.

  Resume is
  `agy --conversation <id>` with only the startup flags `agent_sessions`
  knows, and no bypass flag is added. Because a disk-guessed agy conversation
  has no recorded cwd to check (agy records none), `chat::recorded_in` accepts it
  for the canvas (`canvas_last_answer`) and the phone's `chat`.

  agy's turn
  end is the page's quiet-decay transition only (`canvas/turnEnd.ts`
  `agyTurnEnded`; its `Stop` hook is command-only and rule 13 is http-only),
  so a long silent pause mid-turn can end the turn early and hand a link a
  partial answer. Per-account agy dirs are not supported. Only
  `transcript_full.jsonl` is read; whether long sessions split it into
  `chunks/transcript_full/` parts that the main file stops carrying is
  unverified (in a short live session the chunk duplicated the main file).

  The agent sessions
  store skips records it cannot read (an unknown kind, a bad pane id; the
  count is logged) instead of loading empty: ymux up to v0.22.1 treats a file
  holding an agy record as empty and the next save erases every record, so do
  not go back to v0.22.1 or earlier after using agy panes.
- **The daily digest is counts only.** `webhooks::digest` builds one
  `kind = "digest"` event per scheduled period from the activity log's counts
  (turns, sessions, tool calls/failures, diff stats, top workspaces) and
  `token_usage`'s hourly totals — never a prompt or assistant text,
  whatever `include_prompts` says; names are redacted and clipped, and the
  payload builders clean and clip again. A destination gets it by its own
  `daily_digest` switch (`WebhookDestination::wants`), through the normal
  queue/retry/HMAC path. It has no thread: `Env::on_tick` on the activity
  worker's minute tick calls `webhooks::runtime::digest_tick`, which decides
  with the pure `digest::next_due` and builds on a short-lived thread.
  `<config>/webhooks/digest_state.json` (`durable::write_atomic`) holds the
  UTC ms at which the last scheduled period ended (a legacy `last_sent` date
  reads as that day's digest hour). A scheduled digest covers the period since
  that end up to now (the first ever: since local midnight), at most 48 h
  back, at most one send per local day at/after `digest_hour`, labelled with
  its local start and end; an empty period sends nothing and advances nothing,
  so no turn is skipped and nothing older than the cap is backfilled. "Send
  digest now" is a test send of today so far and never moves the period. While
  `token_usage`'s index is still building (`snapshot.indexing`) the digest
  omits token figures and says they are unavailable. `ActivityConfig::digest_hour` and `daily_digest` are user settings
  copied in `merge_layouts_from`.
- **Unattended git is defanged.** The end-of-turn diff stat runs with
  `core.fsmonitor=false` and is skipped for any repo whose local config defines
  `filter.*` drivers (`git::has_local_filter_drivers`), since diffing would run
  them. Never add a git call here that can execute repo-controlled commands.

### 18. Packaged (Microsoft Store / MSIX) build: AppData is virtualised for ymux alone

The Store build is an MSIX package with default file-system write
virtualisation. When ymux.exe itself creates `%APPDATA%\ymux` or
`%LOCALAPPDATA%\ymux` (a fresh Store user), the writes land in
`%LOCALAPPDATA%\Packages\<family>\LocalCache\{Roaming,Local}\ymux\…`, and only
ymux and its WebView2 see them. Everything ymux launches (pane shells, agent
CLIs, Explorer, default programs) sees the real AppData. So:

- **Any AppData path handed to another process goes through
  `fspath::real_path`** (`real_dir` for a folder: it canonicalises a file
  inside, since the folder itself may exist in both views). Write the file
  first; a missing path falls back to itself. Applied today to pasted images
  (`paste_images`), files a phone sent (`remote/file_store.rs`), Git Bash's `--rcfile` (`shell/detect.rs`) and the "open
  folder / theme.toml / activity log" buttons. A cached shell profile carries
  the path it was detected with, which is why `CONFIG_VERSION` 10 re-detects.
- **Managed accounts live under `~/.ymux/accounts/<id>/{claude,codex}`**
  (`accounts::managed_base`), because their paths become `CLAUDE_CONFIG_DIR` /
  `CODEX_HOME` for other processes. Accounts made earlier keep the
  `<config>/accounts/<id>` path their profile saved (never moved); the
  frontend's `isManagedAccount` matches the `/accounts/<id>/<leaf>` suffix, so
  both layouts count. `remove_account_dirs` moves to the trash, only under those
  two bases, and refuses while a live pane's `AgentDirs` point there.
- **Feedback banner.** Every build may show a one-off banner (`src/feedback/`, state in `feedback_prompt.rs`, backend-owned, not in `merge_layouts_from`): GitHub/macOS builds offer `Star on GitHub` only; the Store build adds `Rate in the Store`, which calls `open_store_review`: no argument, the `ms-windows-store://review/?ProductId=...` URI is a Rust constant, refused unless `is_packaged()`. Never widen `open_url` to other schemes. Settings > About has a Store-only Rate button.
- **The Store build skips the GitHub update checker** (`fspath::is_packaged()`,
  `GetCurrentPackageFullName`, cached): the Store updates it.
- Do not add a manifest opt-out; fix the path instead.
- `Config::shells` is backend-owned (the startup rescan
  `commands::start_shell_rescan` adds newly installed shells), so
  `merge_layouts_from` never copies it. Rescan only adds: a cached profile
  cannot be told from a hand-edited one, and panes pin shells by name.

### 19. Remote server link: the desktop is the only authoriser

With `remote.enabled`, ymux holds an outbound WebSocket to the user's own
relay server (protocol: `yMux-Server/PROTOCOL.md`). A paired phone can list
agent panes, read a pane's screen, read a pane's agent conversation (`chat`)
and, if the owner switched it on, the pictures in it (`image`), answer a menu
option, step through an agent's question form (`form`), type its own answer into
that form's free-text row (`fill`), send Escape and send a prompt, which, if the owner switched it on, may
carry pictures the phone uploaded (`upload`) and, if the owner chose "Pictures
and files", any file or video (`file`), and start (capability `prompt`)
or stop (capability `respond`) a conversation between linked agents (`link`),
and, if the owner switched it on, start the manager agent (`manager`, rule 21).
It can also list the pane's models, subagents and slash commands (`models`,
`subagents`, `commands`), read each account's usage limits (`usage`) and the computer's load (`system`), change the model or effort (`set_model`) and, if the
owner switched it on, start an agent in a bare terminal (`start_agent`).
That is all: there is no op for raw keys, new or closed panes (the one
exception is `manager`, which makes and closes the manager's own pane), creating,
editing or deleting links, or reading files (the only file ops are
`upload` of JPEG/PNG pictures and `file` of any other kind, both for a prompt
and both only INTO the desktop; the only files ever read for a
device are the transcript and, behind `share_images`, picture files the
conversation names, see the Pictures bullet), and an unknown op is
`unknown_op`. Code is `src-tauri/src/remote/`.

- **`form` types one Right or Left arrow into a detected question form, nothing else.**
  Fields: `pane`, `menu_id`, `action` (`next` | `back`, nothing else is
  `bad_request`); capability `respond`; results `sent|stale|gone|failed`
  (`clip::reply_data`, same set as `answer`; the page can answer no other).
  It follows `answer`: the id must be the pane's current one with its three
  bindings unchanged, retired BEFORE the key goes out, and `remoteOps.formStep`
  re-reads the screen through `menuDetect.formSteps` (a Claude Code
  AskUserQuestion form: check-box options or a tab row of questions) and sends
  the one arrow (`TerminalPane.typeKey`: SS3 in application-cursor mode, one
  `writePane`, so `inputGen` moves). It ticks, chooses and submits nothing: the
  final `1. Submit answers` stays an `answer`. `failed` = no such form, the step
  is not offered (`next` is withheld on the review step and on a last
  multi-select with only a `Submit` button and no tab row) or the pointer is on
  the free-text row; every other doubt is `stale`. A step retires its id only
  for 1.5 s (`MenuIds.retireStep`), so a step that changed nothing does not hide
  the form. `peek` carries `form: {next, back}` (two booleans, rebuilt in
  `clip::peek`) only while a form is up. `answer` is also `failed` when the
  pointer is on a `Type something` row (`menuDetect.pointerOnText`; a digit
  would land in that text; a permission prompt's "tell Claude" row is not
  covered). One individual audit line per accepted `form`. Built from the Claude
  Code 2.0.77 source; the 2.1.347 tab row (`Ask  Header √  Header  Submit`
  under a `─` row, footer `←/→ to switch`) is recognised from screens seen
  live 2026-12-18, but the current tab is inverse video and not in the text,
  so both steps are offered on every tab (a step at either end is a harmless
  no-op); whether 2.1.347 moves on Right from inside the option list and what
  follows the last question is NOT verified live. "No raw keys" still holds: two
  fixed keys, only to a detected form.
- **`fill` types a phone's own answer into a Claude Code question, nothing
  else.** Fields: `pane`, `menu_id`, `text` (1..500 chars; tab/CR/LF become
  spaces, other controls and Cf/Zl/Zp go, trimmed, blank is `bad_request`;
  `Debug` shows a length only); capability `prompt`; results
  `sent|typed|stale|gone|failed|refused` (`clip::reply_data`: the page can
  answer the first five, only the engine `refused`, a first non-blank `!`, as
  for `prompt`, before the page is asked). Single-select only, Claude only,
  and only where `menuDetect.fillTarget` finds the agent's EMPTY last row
  (`Type something.` / `Type something else`; no check boxes, no
  `Submit answers`, no auto-continue countdown); `peek` carries `fill: true`
  while that holds (and no leftover text, below). `remoteOps.fill` checks as
  `answer` does (id and its three bindings), then one write of the Down arrows
  to the row (never its digit; SS3 in application-cursor mode), polls for the
  pointer, one plain unbracketed write of the text, polls for the row to show
  it, then one `\r` (id retired, `answered`). Any other write or change in
  between is `stale` before the text and `typed` after it; so is the 5 s
  deadline. `typed` leaves the text on the PC: it is remembered
  (`MenuIds.noteLeftover`) and while the pointer sits on that row showing it,
  `answer`, `form` and `fill` are `failed` and `peek` omits `fill`. A text
  starting with a digit is `failed` (a lone digit may pick an option). One
  individual audit line per accepted `fill`, no text. Built from the 2.0.77
  source; single-select fill was verified live on 2.1.347 on 2026-12-18 (Down
  reached the row, the text landed, Enter submitted); multi-select is refused
  and the form steps after the 2.1 tab-row fix are still to be checked live.
- **`link` starts or stops a link chain, nothing else.** Fields: `pane`,
  `action` (`start` with `text`, or `stop`; there is no `stop_all`). The engine
  checks the capability per action, `clean_prompt` is applied to the text, and a
  `start` whose first non-blank character is `!` is `refused` in Rust, without
  asking the page (same rule as `prompt`; the page can never answer `refused`).
  The page executes it through `WorkspaceManager.startLinkChain` (the router's
  `start` plus the prompt queue) and `stopLinkChainsOf`. Results are checked per
  action in `clip::link_reply`: start -> `started|none|busy|gone|failed`, stop
  -> `stopped|none|gone|failed`. `list` panes carry `links: {out, active}`
  (numbers and booleans only), rebuilt field by field in `clip::panes`. An
  accepted `link` is an individual audit line like the other writes. The phone
  needs an up-to-date yMux-Server web app to show the buttons.
- **`manager` starts or stops the manager agent (rule 21), nothing else.**
  Fields: `action` = `start` (with a boolean `resume`; `false` = a new
  conversation), `stop` or `stop_all`; any other field (`pane`, agent, folder,
  command line) or a `resume` on another action is `bad_request`. Capability per
  action: `start` = `prompt`, `stop` / `stop_all` = `respond`. `start` is gated
  by `Config::remote.allow_manager` (default false, backend-owned like
  `accept_images`: set only by `remote_configure`, never in
  `merge_layouts_from`); off, the ENGINE answers `off` before the page is asked
  and the page can never answer it (`clip::manager_reply`: start ->
  `starting|already|tracking|no_root`, stop and stop_all ->
  `stopped|none`). `no_root` = no manager work folder is saved: the shared start
  path (`managerWiring.beginStart`, also the PC Start button) checks it after
  `already` and `tracking`, so the phone is no laxer than the PC (only an empty
  folder counts; a saved one that went bad fails at use, as for the PC). Stopping
  works with the switch off. The page answers `starting` at once (a start
  outlasts the 5 s deadline) and the outcome arrives as the `manager` object
  that `list` and every `panes` push carry beside `panes`:
  `{state: off|starting|on|failed, pane, agent, allowed, error}`, rebuilt field
  by field in `clip::manager_state` (unknown state or agent drops it; `error`
  is only in `failed`, one of `tracking|agent_missing|workspace_limit|other`;
  `allowed` is the engine's own switch, whatever the page sends). A change of
  it, or of the switch, is a `panes` push. Audit: one individual line per
  accepted write with the fixed op `manager_start|manager_stop|manager_stop_all`;
  an `off` start is only counted. `stop` answers `stopped` / `none` / `failed`:
  it stops the MCP server, dismisses any "close running agent?" dialog open on
  the pane, removes the pane and kills its PTY (`closeManagerPane`), and the
  state turns `off` only once both are gone; if not, `failed` and the state
  stays `on` (retry). `stop_all` also cancels a start still pending, and
  answers `stopped` when a running or starting manager or any link chain was
  ended, `none` only when there was nothing (the running manager itself keeps
  running). A start is `strict`: a shell that did not come up, or a pane closed
  before the run goes `on`, undoes everything (server, pane) and fails with
  `other`. Known limit: a start already handed to the page is NOT cancelled
  when the switch goes off, the capability drops or the device is removed
  (the engine cannot reach the page for that); it finishes, and the owner can
  stop it. App quit stops the MCP server and kills every PTY (`final_flush`).
- **`models`, `subagents`, `commands` are page-answered reads** (`view`, `view`,
  `prompt`; one shared budget of 4 a second per device, at most 2 waiting per device so
  they cannot fill the slots a Stop needs, counted in the audit, timeouts too). The page answers because `agy models` can block for 20 s and
  the link has one worker thread. With `share_chat` off, `subagents` is empty
  without asking the page and `commands` holds built-ins only (`builtin_only`).
  The user's own command names and descriptions do leave the PC, redacted and
  clipped; a name redaction would change is dropped.
- **`usage` is a page-answered read too** (`view`, no fields, same budget as
  `models` but one waiting place of its own, so it never takes theirs; works
  with no agent running). A signed-out CLI is not sent. Only account names and colours,
  limit groups, percentages and reset times leave: no token counts, projects,
  paths, account ids, auth status or warning text (`remote/usageModel.ts`,
  rebuilt again in `clip::usage`). The page reuses a read under 60 s old and
  shares the one in flight with the quota poll (for at most 60 s; a later read
  wins over an abandoned one). After 3 s it answers the last data, stale by its
  age, or `ready:false`; a failed read marks it all stale. No limits = never
  stale.
- **`system` is answered by the desktop, never the page** (`view`, no fields, in
  the `models` read budget, holds no waiting place): `sysmonitor`'s latest
  reading, `ready:false` if none in the last 10 s, rebuilt in `clip::system`
  (no host, user, process or address).
- **`set_model` types the CLI's own `/model` or `/effort`, nothing else.**
  Capability `prompt`; `agent`, `what`, `id`, `effort`. The page takes only values
  from the list it LAST SERVED for that pane (`stale` otherwise; it never fetches
  inside the op) and builds the text with `modelCommand.ts`, under the same guards
  as the PC (rule 22). `busy` with under 3.5 s left, no Enter in the last 1.5 s.
  Claude's "Switch model?" is `confirm` and never auto-answered. A withheld Enter
  must not set `chatUnsent`: with `chat_ui` off nothing clears it and the pane's
  prompts would stay blocked. In the page event the model id is `model` (`id` is
  the request id). One individual audit line, without the model.
- **`start_agent` starts Claude, Codex or agy in a bare terminal**, on the same
  launch path and line as "Show as chat" (bypass flags, the pane's own folder and
  account), only at a proven empty prompt. Capability `prompt`, fields `pane` and
  `agent`, 6 a minute per device, one out per pane. Gated by
  `Config::remote.allow_start_agent` (default false, backend-owned like
  `allow_manager`); off, the ENGINE answers `off` and drops `terminals` and
  `start` from `list` and `panes`. It changes no view, focus, workspace or size.
- **`chat` with `sub` reads one subagent of the pane's own conversation**, vetted
  by `subagents::open_sub` like the lead's file, always echoing `sub`. A phone
  sends it only after `subagents` worked in this session: an older desktop ignores
  the field and answers with the LEAD's conversation. `chat` items may carry
  `plan` and `todos` (redacted, clipped, inside the page budget); diffs and tool
  output never leave.
- **The relay is not trusted, even to read.** Every body between a paired
  device and this desktop is sealed with that device's *link key* (AES-256-GCM,
  fresh random 96-bit nonce per message, the §1 additional-data strings,
  `keys::LinkKey`), so the server can neither read nor forge it. A plaintext
  command is never accepted. Only `notify` (titles) and the pairing frames are
  readable by the server.
- **The desktop decides.** The server only relays. `engine::on_cmd` runs, in
  this order: the device is paired; its signature over `cmd|<body>` verifies
  against the key *this desktop* stored (never one the server sends); the body
  opens under that device's link key (no device, bad signature or a body that
  does not open: dropped and counted, and a known device gets a sealed
  `re:0 bad_sig`); then `session::Sessions::authorise` runs the rest of §5.1:
  size and shape, `desktop_id` and `device_id`, the device's current session
  and a `seq` that is exactly the last accepted one + 1 (consumed here; the
  first of a session is 1; anything at or below the last is `replay`, anything
  further ahead means the relay dropped or reordered a command, so the
  device's session is revoked, `bad_session` answered, the number not
  consumed, one aggregated `seq_gap` audit line: that makes `prev.seq` exact,
  every seq up to it was accepted), `ts_ms` within 30 s of
  this desktop's clock (`expired`), the capability (`view` < `respond` <
  `prompt`; an unknown capability string runs nothing), the op's fields. Any
  failure is a sealed `reply ok:false` with a code and an audit line, and
  nothing reaches the page. Don't add a path that skips `authorise`.
- **One session per device, opened by the device.** A session exists only
  because a device sent a valid sealed, signed `open` (`engine::on_open`).
  Issuing one revokes the device's older one, so a command a relay held back
  dies when its device opens again. `device_online` / `device_offline` / `conn`
  are display hints (the online dot): they never create, select or extend a
  session, though `device_offline` of the last connection may revoke. A
  desktop reconnect clears every session. At most 5 `open`s per device per
  10 s; the rest are dropped (a relay replaying old `open`s). A capability
  change sends `reopen` in the current session, then revokes it. The `session`
  reply carries `prev` = the session it revoked and the last `seq` accepted in
  it (`Sessions` keeps that per device across every way a session ends, until
  the device is removed), so a device can settle commands whose outcome it
  does not know. Everything sent to a device after its `session` reply carries
  `session`, a strictly increasing `n` and `at_ms` (this desktop's clock)
  (`Sessions::stamp`); a reply whose session ended meanwhile is dropped. A
  `re:0` failure reply has `session:""`, no `n` and no `at_ms` (the server's
  vectors read 5.1 that way), and `ref` = b64u of the first 16 bytes of
  SHA-256 of the received `sig` string (on every `re:0` reply, not only
  `bad_sig`); the `bad_sig` ones have a
  budget of their own, 20 per device per minute, the rest dropped silently.
- **Menu ids and the `!` rule.** `answer` needs a `menu_id` and `n` in 1..=9.
  The page (`src/remote/menuId.ts`) mints a random id for one (fingerprint,
  input generation, status generation): the options plus every row above them
  back to two blank rows (at most 60), the pane's input generation, and the
  agent's status generation. `peek` mints a new id whenever any of the three
  differs; `answer` recomputes all three, requires equality plus the label
  rule, retires the id BEFORE typing, and answers `stale` on any doubt (no
  menu, no generations, terminal not up). The input generation is
  `src/remote/inputGen.ts`: bumped in `api.writePane` (`ipc/bridge.ts`), the
  one caller of the PTY write command, so every write from the page counts
  (keys, paste, queue, approve-all, broadcast, remote ops), and on
  every `auto-continue:answered`; `inputGen.test.ts` greps for a second path.
  The status generation moves with each agent snapshot's raw lead
  status/tool/kind (`WorkspaceManager.applyAgents`), not the attention-coerced
  status. `interrupt` goes only to a pane with an agent (`gone` otherwise).
  A `prompt` loses its control characters
  (`clip::clean_prompt`) and one whose first non-blank character is `!` is
  `refused` here, in Rust, without asking the page (an agent CLI may run it as
  a shell command). The page can never answer `refused`.
- **Execution is the page's, bounded.** After authorisation the engine emits
  `remote://request` to the `main` webview (payload carries `deadline_ms`, the
  epoch time of the 5 s deadline: a `prompt` whose paste is in but whose
  deadline passed is left unsubmitted, `sendToPane`'s `notAfterMs`) and waits
  5 s for `remote_reply` (else `timeout`, which a phone treats as "delivered,
  result unknown" for a write; at most 8 waiting, else `busy`). The reply is rebuilt in
  `clip::reply_data` field by field, never forwarded as given. `peek` lines
  are logical lines: only xterm's soft-wrapped rows are joined (in the page);
  text an agent's own TUI wraps stays split.
- **`chat::last` (`canvas_last_answer`) serves the local canvas the same vetted file** (same `remote::locate` + `chat::resolve` checks), cleaned but not redacted, independent of `share_chat`; for an agy pane it reads `transcript_full.jsonl`, and a Disk-guessed agy conversation is served without a recorded-cwd check (agy records no cwd: the binding rules vouch for it); its text never leaves the machine (only to the `main` page and a local PTY; never logged, `Debug` shows lengths only).
- **`chat` is answered by the desktop, never by the page.** For an agy pane
  `chat` reads `transcript_full.jsonl` under the same vetting (an exact
  binding or rule 17's input-gated disk guess; `chat::agy_raw` shows the
  `<USER_REQUEST>` text, planner text and one-line tool calls, never
  `thinking`, tool output or system messages), and `image` answers `gone`
  without reading anything (no pictures for agy). After
  `authorise` (capability `view`) the engine pushes `Out::Chat`;
  `Shared::handle` resolves it through `Host::chat` (no lock held) and hands the
  answer to `Engine::chat_reply`, which goes through the normal in-flight slot,
  session stamping and audit (accepted reads counted per minute, like `peek`).
  `frontend_reply` ignores a chat id, so the page cannot answer one. More than
  5 accepted `chat` per device per second are `busy` in the engine (counted in
  the audit aggregate, nothing read; a chat refused for lack of in-flight room
  takes no slot); a conversation that exists but could not be read this time
  (a read error while looking, opening, scanning or reading) is `ok:false`
  `internal` (`Host::chat` returns `None`, `Engine::chat_failed`), counted too.
  `{"conv":""}` stays for no conversation to show (the pane never had one, or
  its record is an inactive Disk-inferred guess), an unvouched binding, sharing
  off, file not found. The conversation of an agent that has since exited back
  to the shell IS still shown, but only while nothing else claims the pane:
  `SessionTracker::servable_record` (pure, tested) serves a record that is
  `active`, or one that is inactive AND whose agent was seen exiting during
  this run (`exited_here`, memory only: a record that is already inactive when
  the app starts is never served until an agent is tied to a conversation in
  that pane again) AND agent-vouched (Hook or Process source,
  never Disk) AND has no live binding in the pane (a NEW agent process that is
  not yet tied to a conversation, or an agent ymux keeps no conversation for
  such as Gemini, hides the old one until a conversation is bound; once such a
  process has been seen the pane stays declined even after it exits) AND no
  resume pending or declined this run (failed resume, transcript missing) AND
  `updated_at` inside `FRESH_WINDOW` (24 h). Every other check below still
  applies.
  `remote/chat.rs` (pure, tested) reads the agent's own transcript file: Claude
  Code JSONL or a Codex rollout, found by the pane's tracker record
  (`servable_record`, `record_matches_pane` against the pane's own account dirs,
  `agent_scan_disk::transcript_lookup`, which tells a missing file from a read
  error and only accepts regular files for Codex). `chat::open` canonicalises
  on every request, requires the file to be inside the transcript root and to
  BE that session's file (`is_session_file`: Claude stem == session id, Codex
  name ends `-<id>.jsonl`, so a link to another session's file is refused),
  opens the leaf with `attach::open_plain_leaf` (no link followed, not a FIFO or
  device, regular, ONE hard link; `O_NONBLOCK|O_NOFOLLOW` on Unix), reads the
  handle's real path back (`attach::real_path_of`) and requires it inside the
  canonical root with the same name rule, then reads through that handle; when the binding's
  `IdSource` is `Disk` (the id was only inferred) the transcript's recorded cwd
  must be the pane's live cwd (`ypath::same_path`, rule 15; an unknown pane cwd
  refuses; never the record's own cwd). Hook/Process bindings are vouched for
  by the agent. `TauriHost::chat` remembers the path the directory walk found
  per pane (as found, uncanonicalised; keyed by agent, session id, config dir)
  but canonicalises and runs every check on each request, and
  re-reads `remote.share_chat` itself. Shown: user text (not meta, sidechain,
  compact summaries, tool results or harness wrappers (for Codex, a text block
  starting with a prefix of `chat::is_wrapper`, among them `<image` / `</image`
  and `<file `, dropped whole), nor shell-mode output:
  `<bash-input>` / Codex `<user_shell_command>` become a `tool` item with the
  command only, ended at its closing tag, the start of the output or its first
  line), assistant text and one-line `tool` items; never reasoning or
  tool output. `conv` = 12 bytes of SHA-256 over agent, session id, canonical
  path and the file identity (dev+inode / volume serial+file index), so a
  replaced file is another conversation. Positions are byte offsets, normally
  line starts; item ids `<offset>.<index>`; only newline-terminated lines
  count. Honoured `after: e` has `start == e`, honoured `before: s` has
  `end == s`, anything else is a newest page. The end of the complete lines is
  found by a scan of its own (`SCAN_MAX` 64 MiB, backwards from EOF), so an
  unfinished last line costs the page nothing; if no newline is found within
  it the request is an `internal` error. Per request: at most 4 MiB read for
  the page, a line over 2 MiB is skipped unparsed, at most 40 items and 64 KiB
  of text in whole lines (a line yields at most 20 items / 48 KiB). A valid
  record under 2 MiB is never split. A line longer than the page budget is
  crossed in steps: the reply's `end` / `start` is then a byte inside
  it (everything before it examined) and the next call resumes there, skipping
  the rest unparsed; a reply never claims bytes it did not examine. Texts:
  CR/CRLF to LF, newline and tab kept, other Cc/Cf/Zl/Zp dropped, redacted,
  clipped to 8000 chars (`clip::chat_text`); `tool` lines 200 chars
  (`clip::chat_tool_line`). Order: clean first, then pre-cut the cleaned text
  (32000 chars; a tool field 4000), then redact (a cut text is shown the
  closers `"'@` so quoted values and URL userinfo whose closer was cut away are
  still caught); a cut text loses its partial last line (or its last 4000
  chars, tool field 1000), so a secret straddling the cut leaves no fragment.
  A tool name is cleaned and redacted too.
  `Config::remote.share_chat` (default true, backend-owned, set by
  `remote_configure`) off answers `{"conv":""}` without reading anything.
- **Pictures (`image`) are a second, default-OFF switch.** A picture cannot be
  redacted (rule 17), so `Config::remote.share_images` (default false,
  backend-owned like `share_chat`, set by `remote_configure`, needs
  `share_chat` on too) gates everything: off, the reader lists no descriptor and
  never looks at a picture byte, and `image` answers `{"result":"gone"}` from
  the engine without reading. On, a chat item may carry `images` (at most 8;
  `id` = `<line offset>.<100+n>`, a number space item ids `<offset>.<0..40>`
  never meet; an item that exists only for its pictures is numbered 20..40 so
  every item keeps the same id with sharing on and off): the pictures of a user message, and those a tool result handed
  the agent (an item of role `tool`, empty text; its text output still never
  shown). The type is ALWAYS the file signature of the decoded start (PNG, JPEG,
  GIF, WebP), never the declared media type; SVG, unknown types, bad base64 and
  over 8 MiB are not listed. `image` (capability `view`, answered by the
  desktop through `Out::Image` / `Host::image`, never the page; 12 a second per
  device, then `busy`) goes through the very same vetting as `chat`
  (`chat::resolve`), requires `conv` to be the pane's current one, reads the
  line at the id's offset (a line start, complete, at most 24 MiB, through the
  verified handle), decodes the picture and answers it in 96 KiB parts
  (`pics::part_reply`; `clip::image` checks the part arithmetic and part 0's
  signature again). Anything unsatisfiable is `gone`, a read error `internal`.
  Decoded pictures are cached per (pane, conv, id), LRU by bytes only (32 MiB),
  so the parts cost one read; the cache drops with the pane's conversation and
  when sharing goes off (also at once in `remote_configure`). Each entry
  remembers the file length and the picture's line length at decode time and is
  dropped, not served, if the file has shrunk or the line at that offset no
  longer ends where it did. Lines with pictures are routinely over 2 MiB: lines up to
  `IMAGE_LINE_MAX` (24 MiB) are parsed (also with pictures off: their text
  used to be lost) by `chat::json`, a tree that borrows the line so a picture's
  base64 is never copied, and are paid from their own `BIG_BUDGET` (48 MiB per
  request) beside the page's 4 MiB, the first big line of a request always
  allowed; longer lines are skipped and crossed in steps as before. A line over
  2 MiB with more than 200 000 JSON values is skipped (`json::BIG_NODE_MAX`).
  Per device, `engine::WorkBudget` adds up what its `chat` / `image` calls made
  the desktop read of big lines: exactly each big line's own length, once per
  line per request, nothing for a line of 2 MiB or less (`Host::take_work`,
  charged by `Engine::note_work`). Inside 512 MiB per rolling 10 s a device is
  not limited at all. Over it the op is NOT refused: the engine tells the
  reader `big: false`, which then serves everything that needs no big line and
  stops, truthfully (`newer` / `older` true, honest cursors), in front of the
  first big line it would need; only when that first needed line is big does the
  answer become `busy` (`Engine::big_busy`, counted; an `image` cache hit is
  always served, a miss on a big line is `busy`). A tail poll (`after: end`)
  reads no big line again and is not `busy`, unless what is new is itself a
  big line; the window sliding past restores everything.
- **Picture FILES a conversation names are the second source of `image`**,
  behind the same `share_images` switch (off: nothing listed, no file touched;
  `remote/chat/fileimg.rs`). Any text item (user, assistant, tool line; Claude,
  Codex and agy alike) that names a `.png/.jpg/.jpeg/.gif/.webp` path, absolute
  or relative to the pane's LIVE cwd, may list a descriptor, id
  `<line offset>.<1000+n>` (`n` = index among the line's distinct paths, at
  most 32, so it does not depend on the file existing; embedded pictures keep
  `.100..`). Allowed roots only: the live cwd's subtree, `std::env::temp_dir()`,
  and the pasted-images folder (its real Store path too, rule 18); all compared
  canonical with `fsx::is_within` (rule 15), so a link or `..` out of a root is
  refused. The cwd is NO root when rule 20's too-broad test
  (`fsx::is_refused_root`, shared with `static_http`) refuses it: a filesystem
  root, the home folder or anything above it, or Downloads/Desktop/Documents
  themselves (their subfolders are fine), nor when it is not a local path.
  **No filesystem call is made for a path no root could hold**:
  `fileimg::lexical_candidate` (pure) refuses UNC, device, `\\wsl$`,
  `\\localhost` and other non-local spellings (`fspath::cwd_is_local`, not the
  laxer `network_probe_allowed`: a mapped drive or a cold WSL blocks for
  seconds, and `Host::chat`/`image` run inline in the remote worker) and, on
  Windows, any `:` after the drive (alternate data streams); the folded path
  must then be lexically inside some root (any spelling) before it is
  canonicalised, and canonicalising stays the final check. Per path:
  canonicalise, inside a root, `open_plain_leaf` (no link at the leaf, one hard link), real path read
  back from the handle and inside the root again, 1 byte to 8 MiB, signature
  PNG/JPEG/GIF/WebP (type = signature). A request probes at most 24 paths.
  `image` re-reads the line, re-extracts the paths, takes the nth and runs every
  check again (anything unsatisfiable is `gone`), reads the bytes from the
  handle, and caches by (identity, mtime, length) (not at all when the system
  gives no file identity). A file over 2 MiB is charged
  to the work budget like a big line (and `busy` without `big`). agy: file
  ids work, embedded agy media stays `gone`. Packaged build: these are real
  paths from other processes, read through the merged view, so no `real_path`.
  A Claude tool-result picture that answers (by `tool_use_id`) a `Read` of a
  path that an earlier item of the SAME page already lists as a picture file
  (compared with `ypath`, relative to the live cwd), and the `Read` line's own
  repeat of that file, are not listed again
  (`chat::drop_read_dupes`; ids of other items do not move, a result item left
  empty is dropped, a user message outside the window hides nothing, and the
  hidden id still answers `image`).
- **Uploads (`upload`) put pictures into a `prompt`; a third, default-OFF
  switch.** `Config::remote.accept_images` (backend-owned, set only by
  `remote_configure`, never in `merge_layouts_from`, no `CONFIG_VERSION`
  bump; Settings toggle in `RemoteSection.ts`, strings in `remoteStrings.ts`)
  gates it: off answers `{"result":"off"}` with nothing allocated, and
  switching it off drops all staging and unused handles and deletes their
  files. Op `upload` needs capability `prompt` (`forbidden` before any state).
  Fields: `upload` (16..32 `[A-Za-z0-9_-]`, per-device namespace), `idx`
  0..=255, `size` 1..=8 MiB, `sha256` (b64u of 32 bytes), `data` (b64u of one
  32 KiB part; the last holds the rest); `proto::parse_request` checks the
  shape and the exact part length. The pure state is `remote/upload.rs`
  (`Uploads`, clock passed in): parts are appended in order into memory keyed
  by (authenticated device, upload id), lazily grown (doubling, but capacity
  never past the declared `size`), never allocated from `size`; each staging
  has a generation, and the save result's `finished` / `failed` act only on
  the staging they were started for (a newer one under the same key is never
  bound or removed); a part for a staging being saved is `busy` and changes
  nothing; a duplicate (idx < next) or a gap (idx > next) stores nothing and
  answers `more/next`; `idx > 0` with no staging is `gone`; a changed size or
  hash is `invalid` and drops it; after `done` any part answers `done` again
  while the handle lives. Staging survives a session reopen and a desktop
  reconnect (memory only, gone with the run). Limits: 12 accepted parts per
  device per second (`busy`, counted), 4 uploads in progress per device / 8
  in all, 16 / 32 MiB reserved by declared size, 120 s idle and 10 min
  absolute, 16 finished unused handles per device with a 30 min TTL (file
  deleted on expiry), 60 files and 64 MiB completed per device per rolling
  hour (uploads in progress count at their declared size toward the handle,
  file and byte limits), and `paste_images::save_remote`'s disk cap (`full`). Intermediate parts
  are answered in the engine with no in-flight slot; the completing part takes
  one and, like `chat` / `image`, goes `Out::Upload` -> `Shared::handle` ->
  `upload::finish` (sha256 + length, `upload_check::check`, `save_remote` with
  the configured retention, all with no lock held) -> `Engine::upload_saved`;
  the page is never asked, and `frontend_reply` ignores an upload id. The
  engine keeps the staged bytes (`Arc`) until the result is back, so a dropped
  `Out` loses only that attempt; a result for an id no longer waiting deletes
  its file (`Out::Delete`). `prompt` takes optional `images` (0..4 distinct
  upload ids; text may then be empty): after the `!` check and the in-flight
  capacity check each id must be a finished, unused handle of THIS device,
  else `{"result":"missing"}` without asking the page (the page can never
  answer `missing`, like `refused`: `clip::reply_data` does not allow it);
  the handles are reserved, `queue` is forced false and the request event
  carries `images: [absolute paths]`. A reserved handle is released on the
  page results `waiting` / `blocked` / `gone` and every Rust-side rejection
  (but with uploads switched off a `prompt` naming pictures is `missing`
  without reserving, and a handle that would be released is deleted instead),
  and spent (removed, file kept for the agent; the paste-images retention
  prunes it) on `sent` / `failed` / `timeout` / `internal`, a reply dropped
  because its session ended, and `on_connect` / `on_disconnect`. The page
  (`remoteOps.prompt` -> `sendToPane`'s `images`, `terminal/paste.ts`
  `sendRemoteImages`) runs the usual pre-checks, plans every path with
  `decideImagePaste` (any refusal is `failed` before a byte is written), types
  each quoted path plus a space as its own raw write 150 ms apart (like a local
  clipboard image paste), then pastes the text and submits; past the deadline
  after the paths nothing more is typed; `stillFit` (agent still fit, no
  dialog or menu on screen) is re-checked before every path write and a
  failure is `failed`. `upload_check` accepts at most 4096 px per side and
  12 000 000 pixels (`MAX_SIDE` / `MAX_PIXELS`), checks JPEG DQT / DHT / DRI
  layouts, and passes the zlib stream, PLTE / tRNS, Huffman data and table
  contents verbatim (metadata is stripped; it is a structural filter, not a
  guarantee the bytes are harmless). The link going off (engine dropped in
  `run`) deletes every staged and unused-handle file first
  (`Engine::take_leftover_files`); `remote_configure` never drains the outbox
  from the command thread, the worker does. Device removal, a capability below
  `prompt`, the switch going off and a server switch drop staging and unused
  handles (files deleted; `set_devices` also forgets the per-device chat /
  image / work / upload budgets). Audit: parts and rejections are counted via
  `note_op(device, "upload", code)`, one individual line per finished upload
  (no hash, no path); `Debug` of staging and `Blob` prints sizes only.
- **Files (`file`) put any file or video into a `prompt`; a fourth,
  default-OFF switch that implies the third.** `Config::remote.accept_files`
  (backend-owned, set only by `remote_configure`, never in
  `merge_layouts_from`, no `CONFIG_VERSION` bump; `RemoteConfig::accepts`
  makes files imply pictures; Settings shows ONE three-way choice
  Off / Pictures / Pictures and files, `RemoteSection.ts`) gates it: off
  answers `{"result":"off"}`, a cancel is always `gone`. Op `file` needs
  `prompt`. Fields: `file` (id like `upload`'s), `idx` 0..=2133, `size`
  1..=200 MiB, `sha256`, `name` (1..200 chars, no control characters), `data`
  (b64u of one 96 KiB part, `files::FILE_PART_BYTES`); `{"op":"file","file":id,
  "cancel":true}` drops it. Only a `file` command may be longer than 64 KiB
  (136 KiB, `proto::MAX_BODY_FILE`, enforced in `session::authorise` after the
  parse; `MAX_SEALED` follows). Pure state is `remote/files.rs`
  (`FileUploads`, all limits are `FILE_*` constants: 12 parts/s shared with
  `upload`, 2 staging per device / 4 in all, 400 / 800 MiB reserved by declared
  size, 300 s idle, 30 min absolute, 8 handles per device with a 30 min TTL,
  20 files and 1 GiB per device per hour); bytes go to DISK, not memory:
  `file_store.rs` appends each part (engine `Out::FileAppend`, written by the
  runtime before the reply goes out) to `<cache>/ymux/remote-files/.staging`
  with a running SHA-256, refusing at part 0 when the folder would pass 2 GiB
  or the disk would drop below 2 GiB free (`full`). The last part takes an
  in-flight slot with a 30 s deadline (`FILE_FINISH_MS`, `Out::FileFinish`,
  `Engine::file_saved`): length and hash are checked, a JPEG/PNG goes through
  `upload::finish` (so metadata is stripped and it is `invalid` over 8 MiB),
  anything else is kept verbatim under `<millis>-<hex>/<cleaned leaf>` (never
  overwrites) and MARKED AS DOWNLOADED FROM THE INTERNET (Windows
  `Zone.Identifier` `ZoneId=3`, macOS quarantine xattr), path via
  `fspath::real_path` (rule 18). The leaf is cleaned (`files::sanitize_leaf`:
  last component only, NFC, safe characters, Windows device names, short
  stem, lowercase extension of at most 10 `[a-z0-9]`) and its type checked at
  part 0 (`files::refused_name`): shortcuts and shell-acting files
  (`lnk url scf library-ms desktop.ini` ...), programs and installers
  (`exe msi msix appx dll ...`) and disk images are `refused`; scripts and code
  are KEPT (the agent can read them anyway; the owner chose that). `done`
  carries the declared `size` and the cleaned name (at most 120 chars).
  `prompt` takes `files` (0..4 distinct ids) beside `images`: all reserved
  all-or-nothing (a missing file releases the pictures), `queue` forced false,
  the event carries `files: [paths]`, a handle is released or spent exactly
  like a picture's. The page types the pictures, then the files, each quoted
  plus a space, 150 ms apart (`terminal/paste.ts` `sendRemoteAttachments`).
  A `file` result for an id that timed out meanwhile deletes what it saved.
  Link off or the switch off clears staging and handles
  (`Stagings::clear`, `Out::FileDrop`); `file_store::prune` removes kept
  folders past the paste-images retention (at least 1 h) at link start and
  never follows links; `Out::Delete` routes a path under the remote-files
  folder to `file_store::delete`. A kept file is a download from a phone:
  nothing ever opens or runs it. Audit: counted per code, one individual line
  per finished file (no name, hash or path).
- **What a pane's `status` and `since_ms` mean to a phone.** A pane's `status`
  is the agent's real status, never the PC's `attention` (unseen) flag, which
  nothing on the phone could clear (`remoteModel::reportedStatus`). A hook lead
  reports the backend's status (but a `waiting` with the agent's input box on
  screen for 2 s and no dialog reads as `working`/`ready`, `staleWaiting.ts`), and `waiting` also when a debounced dialog
  check on the screen finds a real numbered menu (a pointer on one option plus
  another numbered option, the last one within the last 20 rows, `menuOptions`' shape) or a
  known trust phrase in the last 6 rows (`remote/dialogState.ts`); that check
  runs only while the backend says `working`. A process-scan lead (Codex,
  Gemini) has no status of its own: it takes the pane's, with `attention`
  counted as `done`, and the dialog check runs for `working`, `done` and
  `idle`, because such an agent goes quiet on its approval prompt. The dialog
  state is debounced (seen on two evaluations at least 1.5 s apart to start,
  gone on two to end; hook-reported `waiting` is immediate), rows echoing the
  last prompt sent to the pane are ignored, and the prompt phase uses the same
  status. `since_ms` is when that reported status began: `StatusClock`
  (`remote/statusClock.ts`) observes it on every evaluation (every trigger and
  the ~2 s scan heartbeat, whether or not the link is up), so it moves only
  when the reported status changes; panes no longer listed are forgotten. The
  publisher is poked directly (never through an animation frame, which a
  hidden window stops), and the heartbeat also steps every pane's status
  machine (`TerminalPane.tickStatus`), so a hidden window still reaches
  `done`. An answer typed from the phone tells the pane's
  status machine that input was submitted, only for a process lead
  (`answerNotesSubmit`); it is never a focus, and never for a hook lead, whose
  PC flag comes down when the agent leaves `waiting` (`noLongerWaitingPanes`).
- **Text is cleaned, redacted and clipped in Rust before it leaves**
  (`clip.rs`: control characters and Unicode format/line/paragraph separators
  (Cf, Zl, Zp: explicit ranges) out, `activity::redact`, then 2000 chars for
  lines and 120 for titles, labels and names). That covers `list`, `peek`,
  `panes` pushes, notifications and the device name taken from a pair request.
  Notifications carry a pane title and workspace label only, never screen text
  or a prompt. The audit log (`<config>/remote/audit.jsonl`, 1 MiB then one
  `.1`) holds time, device id, op, pane id, a decision code and a count, never
  text. Every rejection a remote party can repeat at will is counted, not
  logged one by one: one line per (device, or `-` when nobody was
  authenticated, and code) per minute with a count (`audit::Aggregate`; a
  claimed device id is never a key before authentication, and the number of
  open windows is capped). That covers unknown device, bad signature, a body
  that does not open, replay, `bad_session`, `expired`, `forbidden`,
  `bad_request`, `unknown_op`, `busy`, `refused`, the `open` flood and every
  pairing rejection (no window open, invalid proof, budget, ...). Individual
  lines are only for accepted WRITES (`answer`, `interrupt`, `prompt`) and
  their timeouts, pairing decisions (the check number never among them),
  capability changes and removals. Accepted READS (`list`, `peek`) are
  counted like rejections, one line per (device, op) per minute
  (`Aggregate::note_op`), so a phone polling `peek` cannot roll the log.
- **A device name is attacker text.** `pairing::device_name` removes every
  Unicode digit and all punctuation and symbols except `. - _ '` (letters,
  marks and spaces stay), collapses whitespace, clips to 40 chars and falls
  back to `Unnamed device`; the server and the PWA apply the same rule, and
  the stored name is the cleaned one. The pairing dialog shows it in its own
  labelled element ("chosen by the device, not verified"), never inside the
  sentence that asks for the number (that text is fixed, in 13 languages). The
  PWA service worker shows no push text at all: a fixed string chosen by `kind`.
- **Secrets stay in the `SecretStore`**, the same instance the webhooks use.
  Id `remote`: `secret` = the P-256 private key, `api_key` = the server's setup
  token. Id `remote-dev:<device_id>`: `secret` = that device's link key (the
  store's field names are fixed, so one id per device). They never reach
  `config.toml`, a log, `Debug` or an IPC response; `remote_set_token` is
  write-only and `remote_status` reports only `has_token`/`registered`. A link
  key is removed with its device and when the server address changes. A device
  in the config with no stored link key (the store ANSWERED "not present") is
  dropped (and the server told) at the next `prepare`: it could only talk
  unsealed. A store that cannot be READ (`get_checked` errs) keeps the device,
  unused this run, and `on_ready` sends no `device_remove` for it
  (`Engine::set_unusable`). The identity is loaded with the same checked read:
  an unreadable store never mints a new key or overwrites the file; the link
  stays down with status error `secret_store` and retries; only "not present"
  mints. Every write the remote module makes uses `SecretStore::set_checked`,
  which writes nothing and errs on an unreadable store (plain `set`, used by
  webhooks, would replace it with a fresh one). A readable store without the
  identity key while the config has a registered or device-holding
  `desktop_id` means the key was lost: `reset_identity_if_lost` starts clean
  (new `desktop_id`, `registered` false, no devices or link keys; address,
  name and notify settings kept) and reports `RemoteStatus.notice =
  "identity_reset"`, because the old id with a new key is `key_mismatch`
  forever. `Pairing`'s `Debug` redacts the code, and a `ready` from a connection
  to a server the user has since switched away from does not set `registered`
  (`mark_registered` compares the connection's URL under the config lock).
- **`Config::remote` is backend-owned** (rule 11): changed only by the
  `remote_*` commands, never copied in `merge_layouts_from`. Devices belong to
  a server, so changing `server_url` clears them, their link keys, the stored
  setup token and `registered` (the page therefore calls `remote_configure`
  first and `remote_set_token` after). No `CONFIG_VERSION` bump.
- **It never connects in a debug build** without `YMUX_DEV_REMOTE=1`, **nor in
  a stand-down instance** (no hook receiver, rule 13): `tauri dev` shares the
  live config and would otherwise claim the real desktop id. Status then says
  `unavailable`; the settings commands still work but no thread starts.
- **Versions are display only.** The `session` reply carries `app` (this
  build's `CARGO_PKG_VERSION`, `proto::APP_VERSION`) and the server's `ready`
  may carry `server`; both are at most 32 chars of `[0-9A-Za-z.+-]`
  (`proto::is_version`, anything else is "unknown", never an error). The
  server's is kept only in memory (`Engine::server_version`, forgotten with the
  connection; `RemoteStatus.server_version`, shown in Settings next to the
  connection state) and nothing is decided from either.
- **Transport.** `tungstenite` (sync, rustls with the ring provider and
  webpki roots, no native-tls/OpenSSL) is the one sanctioned network client
  outside `webhooks::client` and `summarizer::transport`, because a WebSocket
  needs one long-lived, bidirectional, frame-capped connection that those
  one-shot clients cannot give. URL rule: `https://host[:port][/base]`; plain
  `http://` only for `localhost` / `127.0.0.1`; no credentials, query or
  fragment. No `Origin` header, redirects are not followed (a non-101 answer is
  an error), frames capped at 256 KiB, error text never shown (fixed codes).
- **Pairing.** Each window has a fresh code (16 random bytes) and a fresh ECDH
  P-256 key `dk` (private half in memory only, dropped with the window); the
  QR link is `<server>/#pair=<desktop_id>.<code>.<dk>`, shown as a QR only
  (never as text: anyone who sees the link can ask to pair). The proof covers
  the phone's `ek` too. A request whose HMAC proof fails shows nothing and
  gets `ok:false`; an `ek` that is not a point is refused; an id already
  paired cannot be taken over by another key; a window lasts 120 s. The link
  key is `HKDF-SHA256(x of ECDH(dk, ek), salt = code, info = ...)`
  (`keys::LinkKey::derive`), so the code and everything the relay sees are
  not enough to compute it. The six-digit check number is drawn from the OS
  CSPRNG by rejection sampling (`keys::Check`), sealed to the phone in
  `pair_challenge` and NEVER put in an event, IPC answer, log or audit line
  (its `Debug` is redacted); the dialog shows no number, the user TYPES the
  one the phone shows, and `remote_pair_decide` compares it in constant time.
  Three wrong tries refuse the request and close the window; only a right
  number stores the device and its link key. A second request with a valid
  proof from another (device, key, `ek`) means the code leaked: both are
  refused, the window closes and the page is told (`remote://pair-conflict`).
- **The hello is bound to the server address.** The challenge's `origin` must
  equal the origin of the configured URL (`server_origin`); otherwise the
  desktop closes without signing and status says `origin_mismatch`. The hello
  signs `desktop|<id>|<origin>|<nonce>`; `setup_token` goes out only while
  `registered` is false.
- **Ordering of settings and the worker (`devset.rs`).** Every change to the
  paired devices or their capabilities (pair approval, set cap, remove, a
  server switch) runs in `DeviceSet::mutate`, which bumps one revision under
  the lock; the worker reads its snapshot at a revision and installs it only
  if the revision still stands (else it reads again), so an old list never
  revives a removed device or a higher capability. Lock order: that, the
  engine, then config. A server switch clears the setup token and the link
  keys BEFORE the new address is saved (`switch_server`); if one cannot be
  cleared the address is left as it was and the call fails, so the old
  server's token never goes to the new one.
- **Vectors.** `fixture_tests.rs` checks the ECDH + HKDF link key (from either
  private key), the pairing proof, the sealed `pair_check`, sealing,
  signatures and the whole recorded conversation (`session` with `prev`,
  `reply`/`panes`/`reopen` with `n` and `at_ms`, the `re:0` `bad_sig` with its
  `ref`) against the server repo's `fixtures/`, copied in verbatim; the check
  number itself is random, so what is checked is its shape. The
  `#[ignore]`d live tests (`runtime.rs`, `runtime/e2e.rs`) are driven by
  `yMux-Server/scripts/e2e.ps1`.
- **Every command starts with its guard** (rule 16). Adding a command: register
  it in `main.rs` and keep the engine, not the command, as the place decisions
  are made.

### 20. The HTML preview server serves one folder to a page that runs scripts: nothing else

Double-clicking an HTML file opens an editor panel plus an `embedded_browser`
panel (`PaneSpec.preview_path` = the file) showing it through
`static_http.rs` (pure std, not desktop-gated, tested with real sockets).
The page's JavaScript runs, so the server is the boundary:

- **Loopback, lazy, memory only.** `127.0.0.1:0` via `hook_http::bind_loopback`,
  started on first `html_preview_open`, port and roots never persisted (a
  restart asks `html_preview_open` again from `preview_path`; the stored `url`
  holds a dead token).
- **A token per root.** `html_preview_open(path)` (guarded, rule 16) registers
  the file's canonical parent folder under a 128-bit CSPRNG token (the same
  folder reuses it) and returns `http://127.0.0.1:<port>/<token>/<name>`.
  Lookup compares every token in constant time. Refused as roots
  (`YmuxError::TooBroad`, kind `too_broad`): a filesystem root, the home folder
  and every folder above it (`C:\Users`, `/home`), and the user's Downloads,
  Desktop and Documents folders themselves (their subfolders are fine). A file
  whose own name the server would refuse (`.hidden.html`) is refused at open, so
  a returned URL is always servable.
- **`decide` is the whole policy.** GET/HEAD only (405); `Host` exactly
  `127.0.0.1:<port>` (403, DNS rebinding); unknown token 404; the percent-decoded
  rest may contain no NUL, `\`, empty segment, or segment starting with `.`
  (`.git`, `.env`, `.ssh`, `..`: a served page must not read a project's
  dot-files), and no `:` on Windows; the joined path is canonicalised and must
  be inside the canonical root (`fsx::is_within`, rule 15) and a regular file; a
  folder serves its `index.html` (a folder without the trailing slash gets a
  301 to it), never a listing; over 64 MiB is 413. **The check that holds is
  `open_verified`** (rule 17's pattern): the canonical leaf is opened without
  following a link (`attach::open_plain_leaf`, one hard link), its real path is
  read back from the handle (`attach::real_path_of`) and must still be inside
  the root, and the bytes sent come from that handle, so a path swapped after
  `decide` cannot leak a file. Responses carry `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff` and no CORS headers. Bounded like rule 13:
  3 s for the head, 60 s per connection, 32 connections, nothing may panic. No
  write path exists; keep it that way.
- **The page is not ymux.** Its origin `http://127.0.0.1:<port>` is not an
  allowed origin and its webview is not `main`, so `guard_local` refuses all its
  `invoke`s (`the_preview_servers_origin_is_never_local` pins the origin half).
  Never add that origin to `allowed_origins`, and never add a command to
  `EMBEDDED_CHILD_COMMANDS` for it.
- **Live reload** is the page's: `EditorPane.onSaved` ->
  `WorkspaceManager.reloadPreviewsOf` reloads every preview panel whose HTML
  file's folder holds the saved file (`fs_paths_within`). Navigating a preview
  panel to a non-preview URL clears its `preview_path`. A refused or failed
  preview still opens the source in the editor, with a note; a panel whose
  `preview_path` cannot be resolved at spawn shows the note instead of a page.
- **Images** (`pane_kind: "image"`, `file_path`) come from `fs_read_image`
  (guarded; regular file, at most 32 MiB, type by signature via
  `fsx::sniff_image`, `.svg` by text) as bytes into a `blob:` URL (CSP
  `img-src 'self' blob: data:`), revoked on change and dispose. A file that is
  too large (`too_large`) or not a picture (`not_image`) goes to the OS default
  app, as any binary file does.

### 21. The manager agent: one agent CLI drives yMux over a loopback MCP server

The owner can start one agent CLI (Claude Code by default, Codex selectable;
`Config::manager.agent`) as the "manager". It runs in a pane of a dedicated
"Manager" workspace and is given 23 tools (`manager/tools.rs`: workspaces,
panels, links, `project_create`, recipes) over MCP. yMux calls no LLM API.
Fully automatic by owner decision: no approval prompts. Code is
`src-tauri/src/manager/` (page side `src/manager/`).

- **A paired phone may start and stop it (rule 19, `manager` op).** Only with
  the owner's `allow_manager` switch (start) and a device allowed to send
  prompts; the manager runs with permission prompts off. One state
  (`off|starting|on|failed`) and one start path live in `managerWiring.ts`,
  shared by the Manager view and the phone: `beginStart` answers `already`
  synchronously, so two starts never make two managers; work runs one
  operation at a time and a Stop while starting makes the start undo what it
  made (server stopped, pane closed). A phone start switches no view, takes no
  focus and runs with the window in the tray; the Manager view follows
  `onManagerRunChange`. The phone cannot choose the agent, work folder,
  account or command line.
- **Loopback MCP, token in the pane's env only.** `mcp_http` (pure std, not
  desktop-gated) is streamable HTTP with plain JSON replies and no sessions
  (stateless), `POST /mcp` on `127.0.0.1:0` (`hook_http::bind_loopback`), one
  server per Start, port never persisted. Token: `hook_http::new_token()` per
  Start, header `X-Ymux-Manager-Token`, compared with `tokens_equal`, put only
  in the manager pane's one-shot env as `YMUX_MANAGER_TOKEN`. It is never in
  `config.toml`, a `PaneSpec`, a file, a log, `Debug` or an IPC response. In
  `authorize` an `Origin` header, a non-loopback `Host` or a wrong token is
  403 (so a web page cannot call it); bounds as rule 13 (head 3 s, 32
  connections, body at most 1 MiB, nothing may panic).
- **Launch wiring (`manager/launch.rs`).** Claude: `--dangerously-skip-permissions`,
  `--mcp-config <mcp.json>` (header value `${YMUX_MANAGER_TOKEN}`, interpolated
  by the CLI; the path goes through `fspath::real_path` after the file is
  written, rule 18) and `--allowedTools mcp__ymux`. Codex: `-c
  mcp_servers.ymux.url=...`, `-c mcp_servers.ymux.env_http_headers={...}`,
  `-c mcp_servers.ymux.tool_timeout_sec=45`,
  `default_tools_approval_mode="approve"` and the bypass flag. A resume uses
  the conversation id kept in `<home>/.ymux/manager/state.json`. The manager's
  folder (`~/.ymux/manager`) holds its generated CLAUDE.md / AGENTS.md
  (`instructions.md`) and `recipes/`. Start needs `agent_tracking` on. The
  launch line is typed into the pane as its `startup_cmd`, which
  `forgetStartupCommand` clears right after the spawn so a restored workspace
  never re-types it (it carries no secret, but the port is stale).
- **The call pipeline (`dispatch::Pipeline::call`), in this order:** rate limit
  (30 calls per rolling 10 s, else `busy`) -> `validate` (shape) -> `self`
  (`refuses_self`: no write tool may target the manager's own pane) ->
  `precheck` (work-root paths, rewritten to canonical) -> route. A Rust tool
  (`project_create`, recipe list/get/save) runs on the HTTP thread; a page
  tool is forwarded as `manager://request` to the `main` webview (at most 8
  waiting, else `busy`) and answered by `manager_reply`, which an unknown or
  expired id ignores. Deadline 10 s, 30 s for `panel_spawn` and `recipe_apply`;
  expiry is `timeout` (result unknown). Waiters poll in at most 100 ms slices
  so Stop ends them. The page's reply is rebuilt field by field in
  `reply::rebuild`, never forwarded (a code the table does not know is
  `internal`). Every non-read call is recorded in the in-memory `ActionLog`
  (500 entries; tool, target, result) which the chat view shows beside the
  transcript.
- **The work folder.** `Config::manager.work_root` is backend-owned (rule 11):
  selected via `manager_pick_root` or entered manually, and set only by
  `manager_set_root` (guarded; existing, absolute, local, accepted
  by `fsx::is_refused_root`), never copied in `merge_layouts_from`, so neither
  a stale page save nor a manager tool moves it. `project_create.path` and
  `recipe_apply.project_dir` must be a subfolder of it, `panel_spawn.cwd` may
  be the root itself (`dispatch::precheck`, `fs_tools::inside_work_root`:
  `fsx::canon_with_tail` then `fsx::is_within`, rule 15), else
  `outside_root`; none set is `no_root`. `panel_spawn.cwd` must also be an
  EXISTING folder (`invalid` otherwise: a missing one would fall back to the
  home folder at spawn). The result codes live in one table
  (`tools::TOOLS[..].codes`): the catalog text, `reply::rebuild` and
  instructions.md all follow it, and a test reads `managerOps.ts` against it.
  `canon_with_tail` walks up only past
  a `NotFound` entry: a dangling link, access denied or a file in the path is
  `invalid`, so a link cannot smuggle a path out. The root is re-checked
  against the refused list on every use.
  **Limit: this binds yMux's tools only.** The manager's own shell
  (bypass flags) can write anywhere the owner's account can.
- **Rails (page side, `managerOps`, counted there because the page owns the
  panels):** at most 24 open manager-created panels and 8 active manager-started
  chains (answered `full`; `busy` is the call rate, too many waiting calls or
  a busy target); `panel_close` refuses a dirty editor; no write tool on the
  manager pane (`link_remove` is refused when either end is the manager pane,
  `link_start` without `to` when one of the panel's links ends at it);
  the Manager workspace cannot be closed or archived; move/resize answer
  `unsupported` in split layout.
- **Recipe roles.** After the panels and links, `recipe_apply` queues each
  role its `instruction` and the recipe's `done` (`roleSetup`) as a
  `setup:role:<paneId>` tagged queue item, so it waits for the agent and its
  acknowledgement is not acted on. Known limit: a Codex or agy pane that goes quiet
  in the middle of that acknowledgement can have the rest of it taken as the
  answer to a chain start queued behind it.
- **A manager never switches the owner's view, and never starts the owner's
  agents.** Start does not change the active workspace (the chat view is the
  interface; Show terminal switches on demand). A workspace the manager must
  open a panel in but the owner never showed is hydrated hidden
  (`HiddenBuilds`); `autoResume.launchPlan` makes a hidden hydrate skip agent
  resume AND the restored `startup_cmd`s, so it shows plain shells until the
  next app start or a manual resume.
- **Two chosen agents.** `link_start` with `to` starts a pair chain between
  `panel` and `to` (both need an agent, an enabled link `panel` -> `to`,
  neither busy). The read-only `link_log` returns the latest chain on a link
  from the in-memory `LinkLog` (newest 20 entries, `active`, `end`), rebuilt in
  `reply::rebuild` and never put in the `ActionLog`, a log or a file; the last
  `[ymux-reply: no]` answer is not delivered, so it is not in it.
- **Text stays local.** `manager_chat` serves the manager's own transcript
  through `remote::chat::answer_local`: cleaned, not redacted, never logged,
  never sent to the phone or a webhook. Screen reads (`panel_read`) are the
  same: they go only to the manager's process and the chat view.
- **Accepted risk: prompt injection.** The manager reads other panes' screens
  and answers, which may carry text from web pages or tools; with no approvals
  injected text can make it spawn panels and type commands. The caps, the work
  folder for yMux's own tools, the action log and Stop everything limit and
  expose it; they do not remove it. Do not add an approval-less path that
  widens what a manager tool may reach (files, URLs, other apps).
- **Stopping.** `kill_pane` on the manager's pane calls `ManagerRuntime::pane_killed`,
  which stops the server (frees the port, ends waiters, rejects later calls).
  "Stop everything" stops every active link chain in every workspace and
  sends Escape to the manager.
- **Known limits.** `cmd.exe` cannot be given an argument containing `"` or
  `%` (`quoteArgv` refuses it, so Codex's `-c key="value"` does not start in
  a cmd pane); a hidden-hydrated pane spawns at the default grid until first
  shown; the Codex `-c` quoting under PowerShell and `env_http_headers`
  honouring are still to be live-checked (fallback per the spec: header value
  in a per-spawn config file, path via `real_path`).

### 22. Chat view (experimental): a second view of the same terminal

With `Config.chat_ui` off (the default) the app behaves as before and saved
`view_mode`s are inert.

- **An overlay, never a replacement.** The chat sits inside the TerminalPane;
  the terminal stays laid out under `visibility: hidden` (no refit, no PTY
  resize, menu detection still reads its buffer), and nothing may focus xterm
  while the chat shows.
- **The title row stays while it has a badge** (account, AUTO, quota): the
  overlay starts below it (`TerminalPane.placeChat`, run again by `paintTitle`).
  A hotkey bar with no hotkeys floats over that row, so its top is not the edge.
- **One host.** It acts through the one memoised `WorkspaceManager.remoteHost()`
  (shared with the phone, so menu ids match) and `remoteOps`. Never send a key
  without a parsed menu.
- **Local only.** `rich` transcript content (diffs, tool output) never goes to
  the phone or the manager. The phone gets a plan's text and the to-dos through
  its own redacted path (rule 19).
- **Command, command-output and compaction items are rich-only** (roles
  `command` / `output` / `compact`, ids `<offset>.60+`, `rich::notes`): the
  plain readers (phone, manager, canvas) never show those lines. `agent_chat_sessions`
  (`agent_resume_list`) lists the pane's folder's conversations; their titles
  are the user's text and are never logged.
- **The phone shares the model, subagent and command code** of
  `WorkspaceManager`; a change there changes both.
- **A dialog is shown only when it is pending** (`remote/dialogState.ts`): the
  rows under the options are read as a paragraph, and after the dialog's own
  key hint only an input row or a working indicator ends it. CLI footers differ
  per dialog and per width (plan approval: `ctrl+g to edit in ...`), so add a
  captured screen to `chatDialog.test.ts` for each new one. A menu whose block
  cannot be read gets no id, hence no answer. A backend `waiting` with the
  agent's input box on screen for 2 s is stale (`staleWaiting.ts`; page and
  phone only).
- **Model and effort are changed by typing the CLI's own command** (`/model`,
  `/effort`), only at a proven empty prompt (`terminal/inputDraft.ts`), never
  over a dialog, a draft or a running turn. Claude and agy save the choice as
  their default; Codex keeps it for the session.
- **A message to a working agent goes straight into its input** (chat and
  phone alike, `remoteOps.prompt`): the CLI queues it itself. yMux's prompt
  queue holds it only for a `/` command to a working agent (it acts on the
  agent itself, e.g. `/clear`), behind the user's own (untagged) queued prompts
  (order), or while another write into the pane outlasts a 2 s wait; the queue
  is not pumped while a direct send is being written, nor, after one to a
  working agent, until that agent is seen working again or 3 s past its turn's
  end. If a permission prompt opens before such a send's Enter, it waits
  (deadline, Stop, agent or pane gone, typing in the pane end it) and presses
  Enter only if the box still shows the text. Claude records such a
  message as a `queued_command` attachment line, not a `user` line.
- **Stop right after a send** cancels it if Enter has not gone out. After a Stop,
  Claude 2.1.355 can redraw its box with `❯` in the last column of the upper rule
  and the text on the next row; `inputBoxText` reads both shapes. Our own
  leftover text is cleared with ONE Ctrl+C (Claude, Codex); any other text in
  the box means "blocked". agy never gets a Ctrl+C.
- **Starting an agent from a bare terminal** needs a shell that reports its
  prompt (OSC 7), so WSL and Nushell panes only get the "+" launcher.
- **A new chat gets the chat's width** (`canvas/geometry.ts`, held to `chat.css`
  by `chatPanelSize.test.ts`): new chats, and a panel still at the size the app
  gave it. A size the user set, split, fullscreen, fan-out and recipes keep theirs.
- Colours are the four `chat_color_*` settings, copied in `merge_layouts_from`.

### 23. Library sync between PCs: the code is the key

Hotkeys and memos (`library.json`) shared through the yMux-Server relay
(`yMux-Server/PROTOCOL.md` section 9), on the remote link's connection.

- **Trust.** The space key (16 random bytes, spelled as the 28-character sync
  code) is known to the owner's PCs only. The server stores sealed, signed
  records; it can withhold or roll them back but not read or forge them. PC and
  server names are other people's text (`textContent`). A record that is
  missing or does not verify is never a deletion. Each record carries its ancestry (`past`, short hashes of the
  versions it replaced, PROTOCOL.md 9.2), which is how a merge tells an edit
  made on top of ours from one made without knowing it: never drop it.
  When in doubt `merge.rs` keeps both texts: after a lost answer that can leave
  a copy nobody needed, or bring a deleted memo back. That is accepted; a lost
  text is not.
- **Who owns what.** `remote/` only passes through (`Host::sync_ready` /
  `sync_text` / `sync_step` / `sync_down`; sync frames go after the link's
  own, never under its engine lock). `sync/control.rs` decides everything and
  is pure; `sync/runtime.rs` is the only desktop-gated file of `sync/`. The key
  is `SecretStore` id `sync`, field `secret`, on the remote link's store.
- **Locks.** The sync runtime's mutex first, then the library or the secret
  store, each for one call. `library_commands` only sets a flag
  (`SyncRuntime::library_changed`), so the window thread never waits on sync.
- **Do not break.** An unreadable store is paused (`secret_store`): never a
  new key, never written over. A read-only library pauses sync and must never
  look empty. The key is stored only once a start reached the server (before
  the first upload is sent) or a join was confirmed and merged (after
  `library.before-sync.json` is written; if that fails nothing is merged).
  "Remove other PCs" writes the old space id to `<config>/sync.json` first and
  swaps the key only after the server ended that space; the id is what makes a
  restart finish it and never end the new space. A join cancel never ends a
  space (the code may be the owner's recovery after a server wipe).
- The code and key never reach a log, `Debug`, an event, `sync.json` or
  `config.toml`; `sync_show_code` is the one way the code leaves the backend.
- It connects only where the remote link does (rule 19).
- **Display settings** (PROTOCOL.md 9.2, record `settings`, epoch 0; the 13
  keys are `sync::settings::KEYS`, spelled once more in
  `src/settings/syncSettings.ts`, which owns their validation). The page owns
  `Config`; the backend NEVER writes it. `<config>/sync-settings.json` holds the
  switch, each `{v, ms, applied}`, and the server hash; unreadable or newer =
  left alone and settings do not sync (hotkeys and memos do). A value from the
  server waits as `applied:false` until the page reports it back, which it does
  only after `save_config` succeeded; a report that differs from a pending value
  is ignored. A new or re-enabled PC is `fresh`: the space's values win. The
  page reports after every successful save (`WorkspaceManager.onSaved`), in one
  promise chain. A failure with the record parks settings alone, never the
  engine's back-off. Nothing is reported or stored while sync is off. A new
  synced setting goes in both lists and in `merge_layouts_from`.
- **Phones** (PROTOCOL.md 9.5; `sync/phones.rs` pure, `engine/hands.rs` the
  traffic). A device paired with THIS PC with capability `prompt` gets a grant
  (the read keys, newest 180 epochs, sealed with its link key). `remote/` only
  sets a flag (`SyncRuntime::devices_stale`), never calls sync under
  `devset.mutate`. A failed phone or `space` request parks itself and never
  stops PC sync.
- **Removal.** `<config>/sync-phones.json` notes a grant (pairing = id +
  `added_ms`) BEFORE it leaves. A noted pairing that is no longer a `prompt`
  device is revoked: every item is sealed under a higher epoch from then on,
  also offline and after a restart, and the entry goes only once the `space`
  record holds that epoch and the ungrant is done. An unreadable file assumes
  a removal. Never write the ledger lazily.
- **Proposals** are only ever applied by `phones::apply`: signature, device and
  capability checked when handled, never passed to `merge::merge`, refused
  (not clipped) when too long, and the `eid` is committed in `library.json` in
  the same write as the change, before `take`.
- **Stop.** "Stop on this PC" first ungrants this PC's grants while connected
  (`LEAVE_WAIT` 3 s at most): afterwards it has no key to enter the space with,
  so offline it cannot, and the confirm text says so.
- **`ask`.** A hotkey a phone added or changed carries `ask`, `prev` (what a PC
  last accepted) and `ask_from` in the record. It must not run or be sent:
  `sharedAsDef` returns no command for it, so keep every shared-hotkey caller
  on that. `library_accept` / `library_reject` take what the owner was shown
  (`library/askDialog.ts`) and do nothing if it has changed.
- `remote/runtime/sync_live.rs` is the `#[ignore]`d two-desktop check against a
  real server.

### 24. Storage cleanup permanently deletes user data: every doubt protects

The Storage view (`storage/`, `storage_commands.rs`) measures what the agent
CLIs keep and deletes some of it, only by the owner's button. Nothing is ever
deleted automatically, from the phone or by the manager.

- **`storage::classify` is the whole allowlist**: a temp task folder
  (`<temp>/claude/<project>/<session uuid>` or `<temp>/claude/s/<digits>`), a
  conversation's `subagents/` or `tool-results/`, and a whole Claude
  conversation. A Claude-root item holding a `memory` folder stays. **Codex and
  agy are show-only.** A Codex rollout can be the history of a fork
  (`SessionMeta.history_base`, openai/codex 0.180), Codex's own delete refuses
  such a thread, and finding the references means reading `.jsonl.zst` files
  ymux cannot read. Do not offer one without solving that.
- **The page sends ids, never paths.** Ids are new with every full scan.
  `delete` derives the path again, re-runs the allowlist, checks containment
  (`fsx::is_within` on canonical paths) and no link on any component (again
  right before removing), and re-reads the file times. The guard is gathered
  again for each item, last (a process listing is reused for 2 s). Roots that
  are equal or nested are walked once (`distinct_roots`).
- **Protected** (`protect.rs`, fail closed): the guard could not be built
  (`unknown`); a live Claude session (argv, its pid file, or a pid file
  written in the last 7 days whose process is not here: WSL, a container,
  reason `elsewhere`); an
  id yMux or the manager remembers; written in the last 24 h; written since a
  running Claude of unknown conversation started. A temp folder (task or
  shared) is also protected when written since ANY running Claude started,
  whoever else names it (`/clear` keeps the old folder in use), and a shared
  one while any transcript could not be searched. A pid file covers its
  process, that process's parent and, further up, only `cmd`/`node` shims,
  never through a shell (a nested Claude). Claude Desktop (told by its install
  path) is not a Claude Code; `--ant-search-server` and a known Claude's direct
  children are its helpers.
- **Age** is the later of write and creation time (Windows, macOS) of the
  newest file inside, never a folder's time, and counts the owning sessions'
  conversation files.
- **A transcript goes only when the token index holds its current length and
  time** (`token_usage::covers`), so the usage figures do not change; not while
  indexing or when the retired store is unusable. Temp items and tool-result
  folders holding no `.jsonl` carry no tokens and need no index.
- **Links are never followed.** A symlink or junction inside a deletable item
  is removed itself; other reparse points (cloud placeholders) and an item
  that is or sits behind a link are left. A file with another hard link frees
  nothing (left out of a deletable temp item's size, not of the totals), and
  its read-only bit is never cleared. Never a root.
- **A git work tree with work that may exist nowhere else** (`git::holds_work`)
  is deleted only on its own, after a second confirmation. It counts
  uncommitted, untracked and ignored files (except inside rebuildable folders
  like `node_modules`), skip-worktree / assume-unchanged entries, commits no
  remote has (reflog included), any warning on stderr, a filter driver of the
  repo's own and a partial clone. It runs git only with every program-naming
  setting overridden and lazy fetch off, and only in a full scan or a delete.
- **The 6 h timer measures totals only** (`storage::total`): no git, no
  transcript opened, no ids; a measurement that a full scan
  overtook is dropped. The full scan runs when the view asks and publishes the
  totals (`Scan::partial`) before the items. It searches transcripts only for
  shared temp folders nothing else protects, and only those written since the
  oldest of them was made; a delete searches all. Conversations are looked for
  in every Claude folder (`Roots::claude_all`), nested ones included.
- A debug build deletes only under `YMUX_DEV_STORAGE_ROOT`.
- No app lock is held while walking or deleting. Tests use temp dirs only.

## TDD / Testing

### Quick run

```sh
pnpm test              # Full suite: fmt + tsc + clippy + tests
# or individually:
bash scripts/test.sh
```

### Test count (Rust 2006 on Windows + frontend 2653)

Measured 2027-01-02 on Windows with `cargo test --no-default-features --lib -p ymux`
(2006 passed, 0 failed, 16 ignored), `cargo test -p ytheme -p ypath` and
`npx vitest run`.

| Crate | Tests | What they cover |
|-------|-------|-----------------|
| ymux_lib | 2006 pass + 16 ignored on Windows (without `desktop`) | Remote server link (`remote/`: frames and signed strings, P-256 keys + pairing proof, ECDH/HKDF link key and sealing, session authorisation, clip/redact, audit log, engine, conversation pictures (`image` op, `chat/pics.rs`), phone picture uploads (`upload` op, `upload.rs`, `upload_check.rs`), vectors copied from yMux-Server's `fixtures/`), Config model + TOML round-trip, PTY, OSC 7 (incl. `CwdChange` respelling dedupe), shell detect, macOS shell integration, updater, sysmonitor, git log/branch/worktree porcelain (non-ASCII + cross-source path comparison, real-git round-trip), filesystem + text-file commands (`fsx`, `fsops`, `textfile`: EOL/BOM round-trip), command guards (`ipc_guard`), resumable agent sessions (`agent_sessions.rs`, `agent_scan_disk.rs`: resume-argv building, selector stripping, transcript disk scan), agent registry (`agents.rs`), process-tree agent scan (`agent_scan.rs`), Claude Code http-hook settings merge + `y` migration (`agent_hooks.rs`), hook receiver auth/parsing/port choice + live listener (`hook_http.rs`) |
| ytheme | 7 | Theme TOML round-trip, hex parsing, defaults |
| ypath | 9 | NFC folding, drive/UNC/verbatim/WSL case rules, POSIX case sensitivity, backslash as a POSIX filename character |
| _frontend_ | 2653 (204 files) | vitest: remote server page side (`src/remote/`, `RemoteSection`, `logicalLines`), layout tree, pane tabs, agent tree model, file dock (`cwdFollow`, `dockModel`), files pane models, editor models (EOL, close guard, drafts, keymap, headless CM6), git pane models (graph lanes, keys), bottom-anchored prompt, IME, pane status, workspace reorder, drop paths, viewport sync, scrollback, platform shortcut mapping, Settings shortcut list vs. main.ts's keydown handler (`shortcutList.test.ts`) |

The 8 Windows-only `pty::osc7::tests` failures noted in earlier versions of
this section no longer occur: the Windows run is clean.

Counts drift — re-derive with `cargo test -p <crate>` / `npx vitest run`
rather than trusting this table.

### TDD workflow for new features

1. **Write a failing test first** — in the relevant crate's `#[cfg(test)]` module
2. **Run it**: `cargo test -p <crate> -- <test_name>`
3. **Implement** until the test passes
4. **Run full suite**: `pnpm test`
5. **Commit**

### What to test when adding a PaneSpec field

```rust
// In src-tauri/src/config/model.rs tests:
#[test]
fn new_field_toml_roundtrip() {
    let mut config = Config::default();
    let ws = config.workspace_mut(1);
    if let LayoutNode::Pane(ref mut p) = ws.root {
        p.new_field = "value".to_string();
    }
    let toml_str = toml::to_string_pretty(&config).unwrap();
    let loaded: Config = toml::from_str(&toml_str).unwrap();
    assert_eq!(loaded.workspaces[0].panes()[0].new_field, "value");
}
```

Also update the `panespec_all_fields_roundtrip` test to include the new field.

## Release Process

```sh
git checkout main && git pull
git merge <feature-branch>        # the branch the work landed on
# bump the version everywhere (rule 5), commit it on main
git tag vX.Y.Z                    # must match the bumped version
git push origin main vX.Y.Z
```

`.github/workflows/ci.yml` runs the Linux and Windows test jobs on every push
to `main` and every pull request, so a bad commit is caught before tagging.

Pushing a `v*` tag runs `.github/workflows/release.yml`. It can also be run
by hand (Actions → release → Run workflow, i.e. `workflow_dispatch`) with a
`tag` input and a `draft` choice (default `true`) — that is the path for
ad-hoc test builds.

CI automatically:
1. Runs tests on Linux (fast fail)
2. Builds the MSI on Windows **and creates the release** —
   it goes first precisely so exactly one job ever creates it
3. Builds the arm64 `.dmg` on macOS and uploads it onto that release
4. Rewrites the release body with install info + auto-generated notes

Then: GitHub → Releases → Edit draft → Publish.
