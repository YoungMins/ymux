<h1 align="center">ymux</h1>

<p align="center">
  <strong>English</strong> &nbsp;·&nbsp; <a href="./README.ko.md">한국어</a> &nbsp;·&nbsp; <a href="./README.ja.md">日本語</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-2.11.0-7fdbca?style=flat-square" alt="version 2.11.0" />
</p>

<p align="center">
  <a href="https://apps.microsoft.com/detail/9N20Z9NKD2Q1?mode=direct">
    <img src="https://get.microsoft.com/images/en-us%20dark.svg" width="200" alt="Get it from Microsoft" />
  </a>
</p>

<p align="center">
  <a href="https://ko-fi.com/youngminkim">
    <img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Support on Ko-fi" />
  </a>
</p>

<p align="center">
  <a href="./docs/media/ymux-tutorial-2way.mp4">
    <img src="./docs/media/ymux-tutorial-2way-preview.gif" width="800" alt="yMux tutorial: two Claude Code agents report to Neon (Antigravity CLI), Codex draws a mockup, Claude builds the page and Neon sends back a fix" />
  </a>
  <br />
  <a href="./docs/media/ymux-tutorial-2way.mp4">Watch the full tutorial (141 s)</a>
</p>

---

A lightweight, tmux-inspired terminal multiplexer for Windows and macOS.


ymux splits one window into as many terminals as you need, saves the layout per
workspace, and keeps shells, scrollback and AI coding agents organized. It is
built with Tauri 2 (Rust) and xterm.js, on WebView2 (Windows) and WKWebView
(macOS).

## Screenshots

<table>
  <tr>
    <td width="50%"><a href="./docs/media/store/01-split-agents.png"><img src="./docs/media/store/01-split-agents.png" alt="Split mode: Claude Code, Codex and Antigravity side by side, with a memo and live browser previews" /></a><br /><sub>Split mode: Claude Code, Codex and Antigravity side by side, with a memo and live browser previews</sub></td>
    <td width="50%"><a href="./docs/media/store/02-canvas-links.png"><img src="./docs/media/store/02-canvas-links.png" alt="Canvas: linked agents, a memo and browser panels, zoomed out" /></a><br /><sub>Canvas: linked agents, a memo and browser panels, zoomed out</sub></td>
  </tr>
  <tr>
    <td width="50%"><a href="./docs/media/store/03-files-panel.png"><img src="./docs/media/store/03-files-panel.png" alt="Side panel, Files view, following the active terminal's folder" /></a><br /><sub>Side panel, Files view, following the active terminal's folder</sub></td>
    <td width="50%"><a href="./docs/media/store/04-settings.png"><img src="./docs/media/store/04-settings.png" alt="Settings in the light appearance, with the search box and the Security &amp; automation section" /></a><br /><sub>Settings in the light appearance, with search and the Security &amp; automation section</sub></td>
  </tr>
</table>

## Install

### Windows

**Microsoft Store**:
<https://apps.microsoft.com/detail/9N20Z9NKD2Q1>. The Store build uses the
system Evergreen WebView2 runtime (built into Windows 11, delivered by Windows
Update on Windows 10) and registers a `ymux` app execution alias, so `ymux`
runs from any terminal.

**MSI**: download `ymux_*_x64_en-US.msi` from
[Releases](https://github.com/YoungMins/ymux/releases) and run it. The installer
bundles a WebView2 bootstrapper and adds the install directory to `PATH`, so
`ymux` can be launched from any terminal.

### macOS (Apple Silicon, macOS 11+)

Download `ymux_*_macos_aarch64.dmg` from
[Releases](https://github.com/YoungMins/ymux/releases), open it, and drag ymux
to Applications.

The app is signed ad-hoc but **not notarized**, so Gatekeeper blocks it on first
launch with a "damaged" or "unidentified developer" message. Clear the download
quarantine flag once:

```sh
xattr -dr com.apple.quarantine /Applications/ymux.app
```

## Features

### Terminals and layouts

- **Layouts that persist**: recursive horizontal / vertical splits. Each pane
  remembers its shell, `cwd`, and an optional startup command. A dragged
  divider snaps onto a neighbouring divider's line, and dividers lined up
  end to end then move together (`Alt`+drag moves one alone).
- **Canvas panels**: each workspace is a free canvas of panels. `Ctrl+Shift+T`
  adds a panel at the centre of the view; zoom with `Ctrl` + wheel, pan with
  `Space` + drag or the middle button. Panels snap to other panels' edges and
  centre lines, then to an 8-pixel grid, while you drag or resize (hold `Alt` to
  place freely). A minimap in the bottom-right corner shows every panel (in the
  agent's status colour) and the visible area; click or drag it to pan, and a
  toolbar toggle turns it off (it is hidden while a panel is fullscreen). Known
  limitation: after a terminal panel is resized its size rounds to whole
  character cells, so an edge snap can leave up to one cell of gap.
  `Ctrl`/`Shift`+click a title bar (or `Shift`+drag on empty canvas) to select several
  panels and drag them together; the bar above the selection aligns, distributes,
  equalises or arranges them in a grid (also in the context menu and palette).
- **Arrange by keyboard**: right-click a panel's title bar and choose **Arrange
  panel (keyboard)**, or run it from the command palette. It has no global
  shortcut. The arrow keys move the panel one grid step (8 px), `Shift`+arrows
  resize it, and holding `Ctrl` (`Cmd` on macOS) makes a step eight times larger.
  `L` links the panel to another terminal panel: Up / Down choose, `Enter` links
  (**Link to… (keyboard)** in the palette starts at this step). `Enter` keeps the
  new place and `Esc` puts the panel back. While the mode is on, keys without
  `Ctrl` / `Alt` do not reach the terminal. It is not available in split layout
  or fullscreen.
- **Live cwd inheritance**: splitting a pane opens the new pane in the directory
  the parent shell is in now, not its startup directory (OSC 7 tracking).
- **Shell auto-detection**: on Windows, `cmd.exe`, Windows PowerShell,
  PowerShell 7 (`pwsh`), Git Bash, WSL distros, and the Developer Command
  Prompt / Developer PowerShell of every Visual Studio install `vswhere` finds.
  On macOS, your login shell
  plus any zsh / bash / fish it finds (Homebrew included). zsh and bash start
  through a generated shim that sources your own dotfiles first and then adds
  the OSC 7 hook.
- **Persistent scrollback**: each pane's buffer (colors included) is restored
  beneath a dimmed *"session restored"* separator on the next launch. Toggle
  under **Settings → General**.
- **Pane zoom, rename, search**: `Ctrl+Shift+Z` hides every other pane,
  `Ctrl+Shift+R` renames the focused pane, `Ctrl+F` opens a find bar on the
  terminal (Enter / Shift+Enter step through matches).
- **Bottom-anchored prompt**: when output is shorter than the pane, the prompt
  sits at the bottom edge and output grows upward. On by default; toggle under
  **Settings → General**.
- **Clickable links and paths**: `Ctrl+Click` opens `http://` / `https://` links
  in your default browser, and filesystem paths a command printed with the OS
  default program. Executables and scripts are revealed in the file manager
  instead of run.
- **Paste text and images**: `Ctrl+V` pastes text. If the clipboard holds an
  image (for example a `Win+Shift+S` screenshot), it is saved to a self-cleaning
  temp file and its quoted path is typed instead. Pruned after 24 h
  (`paste_image_retention_hours`).
- **Drag files in**: drop files or folders onto a terminal and their quoted paths
  are typed at the cursor. Nothing runs until you press Enter.
- **Per-pane settings (⚙)**: set a custom background color and HotKey buttons
  (single- or multi-line commands on labelled buttons above the terminal).
  Shared hotkeys appear on every panel and, with an agent running, are sent to it as a message.
- **Chat view (experimental, off by default)**: a panel running Claude Code,
  Codex or Antigravity can be shown as a chat (Settings -> Chat view). The agent
  keeps running in the same terminal; only the view changes. Right-click any
  terminal -> **Show as chat** starts Claude Code, Codex or Antigravity as a
  chat. The chat has a model list and an effort slider, the agent's subagents
  and their conversations, `/` command hints and adjustable colours.
  `/resume` and `/autocompact` open a card to choose from, and a compacted
  conversation is marked where it happened. Scroll up a little and your own
  instruction shows at the top: click it to jump there, or step through earlier
  ones. Each instruction shows its date and time.
- **Right-click menu**: the terminal's menu keeps copy / paste, queue a prompt,
  restart, switch account, broadcast and split at the top level, and groups the
  rest into submenus: **Open here** (Files, Editor, Git), **Git** (Git panel,
  review changes, worktree) and **Agents & links** (**Link to…**, start a
  conversation, stop all links, fan-out). `→` opens a submenu, `←` or `Esc` goes
  back. **Link to…** lists the other terminal panels of the workspace and draws a
  link to the one you pick; the panel bar's right-click menu has it too.
- **Close to tray**: closing the window hides ymux to the tray (Windows
  notification area / macOS menu bar) and keeps every shell and agent running.
  Click the tray icon, or launch ymux again, to bring it back (one ymux runs at
  a time). Quit from the tray menu, `Cmd+Q` on macOS, or **Quit ymux** in the
  command palette (unsaved editors are still asked about).

### Workspaces

- **Numbered workspaces**: `Ctrl+Alt+1` .. `Ctrl+Alt+9` switch between the first
  nine. Add more with the `+` button in the workspace panel and remove one with
  the `×` on its row (the last one can't be deleted). Each workspace saves its
  own layout, and panes stay alive across switches so REPLs and tails don't die.
- **Workspace panel**: a collapsible, scrollable list on the left. Double-click a
  name to rename; drag a row to reorder. The active workspace is outlined.
- **Favorites, categories, archive**: right-click a workspace row to star it, file it
  under a category or archive it; drag rows between sections. Archived workspaces
  keep running and come back from the panel's footer.
- **Resume agents on open**: a workspace-row right-click switch (on by default)
  decides whether that workspace's agents resume their sessions when ymux
  starts; archiving a workspace turns it off.
- **Remembered window**: the main window's size, position and maximized state
  are restored on the next start.
- **Memos**: sticky plain-text notes that sit on the canvas as panels, as many
  as you like per workspace, in seven colours (the dot in a memo's corner).
  `Ctrl+Alt+N` always adds a new one to the active workspace; so do the canvas
  toolbar's **+ Memo**, the **New panel** (+) menu, the canvas right-click menu on
  empty space, the command palette and the note button beside each workspace number. They move, resize,
  select and align like other panels, and are saved with the canvas in
  `config.toml`. Notes written in an older version are imported as memos once.
- **Canvas colours**: Settings -> Canvas sets the canvas background colour
  (automatic from the theme, or your own `#rrggbb`), the dot grid and its
  colour, and the panel shadow.
- **Split layout**: a workspace can be tiled instead of free-floating. The
  canvas toolbar's split button (or the command palette's **"Toggle split
  layout"**) fills the window with the workspace's panes; `Ctrl+Shift+H` /
  `Ctrl+Shift+V` split the focused tile and the dividers drag to resize. Pan,
  zoom, the minimap and link arrows are off while tiled; switching back
  restores the free layout exactly. Settings -> Canvas picks the default mode
  for workspaces that have not chosen one.
- **Git worktree panes**: the command palette's **"Open pane in new git
  worktree"** asks for a branch name, creates a worktree (default: a sibling
  `.ymux-worktrees/<branch>` directory, override with `worktree_base_dir`) and
  opens a terminal in it. Closing the pane, or deleting the workspace, offers to
  remove the worktree again; branches and commits are never touched.

### AI agents

- **Agent status at a glance**: every terminal pane shows idle / running / done /
  needs-attention, from output activity and the bell / OSC 9 completion signal,
  as a colored pane border plus a tint on its workspace row. When a CLI
  finishes out of sight you get an OS notification and a short beep (toggle in
  Settings).
- **Launcher**: the top **+** menu lists installed agent CLIs, your shells and
  the GUI panes. Choose **Rescan** to refresh the list.
- **Agent tree**: the workspace panel lists every pane and tab with the agents
  running in it: Claude Code sessions and their subagents (via hooks), plus
  Codex, Antigravity CLI (`agy`), Gemini, aider and other CLIs (via a
  lightweight process scan). Click a row to jump to that pane.
- **Session resume**: restart ymux while a pane runs Claude Code or Codex and
  the pane resumes the same conversation: `claude --resume <id>
  --dangerously-skip-permissions` (always added, so you aren't re-approving what
  you already approved) or `codex resume <id>`. Eligible for 24 h after the
  session was last active. Works without agent tracking, by reading the CLI's
  own transcripts from disk. Shell-only panes keep restoring scrollback.

  Antigravity CLI creates a transcript after the first prompt. yMux checks
  which conversation lock each `agy` client holds, so it can distinguish
  multiple sessions started in the same folder. On restart, it resumes a
  known conversation with `agy --conversation <id>`. You can also run this
  command yourself if a previous run did not save the conversation ID.

  **Upgrade note.** After you have used agy panes, do not go back to v0.22.1
  or earlier: those versions drop all resume records when the sessions file
  contains an agy record. Newer versions skip a record they cannot read and
  keep the rest.
- **Claude Code hook tracking** (off by default, **Settings → General**): adds
  user-level HTTP hooks to `~/.claude/settings.json` and to the Claude folder of
  every account (see Multiple accounts below; a folder that does not exist yet
  is skipped until a terminal starts in it). While it is on, *every* Claude Code
  session on the machine that uses one of those folders, including ones
  outside ymux, sends its hook events (prompts, tool input and output) to
  ymux's port on `127.0.0.1`. ymux ignores events that don't come from its own
  panes; turning tracking off removes the hooks from all of those folders. If
  ymux is not running while tracking is on, Claude Code reports those hooks as
  failed (for example "Stop hook error occurred"), so turn tracking off before
  you uninstall ymux, delete an account, or downgrade to a version that does
  not know about accounts (it would leave the hooks in the account folders).
  ymux ships no helper binary.

#### Auto-continue (Claude Code)

Turn it on per terminal in the pane's ⚙ dialog or with the command palette
("Toggle auto-continue for this pane"); an **AUTO** badge appears in the
pane title, and hovering it lists the last answers. While it is on, ymux
answers Claude Code's multiple-choice questions (`AskUserQuestion`) itself: it
picks the option whose label ends with "(Recommended)" (all such options for a
multi-select question). If any question has no recommended option, ymux
refuses the question and tells Claude to choose for itself. It needs Claude Code
hook tracking (Settings → General), works for Claude Code only, and is
runtime-only: it is off again after a restart or when the terminal closes.
Risk: the recommended option is only Claude's suggestion and is not always the
right one, so use it where an unattended wrong answer is cheap to undo.

#### Agent links

Drag from any of a panel's four connector handles (one per edge) to another panel to draw an arrow: the
first agent can then message the second. Links are
per workspace and need Claude Code, Codex or Antigravity CLI (`agy`) in both panes.

- **They talk on their own.** An agent that ends any answer with a line
  `[ymux-send to="Name"]` (no `to` = every linked peer) has that answer
  delivered to the peer, with no action from you. When you draw, widen or
  re-enable a link, or start a new agent in a linked pane, yMux sends it a short
  setup message that teaches this. A busy peer gets the message when it is free.
  The link's round limit counts these too, until you type; a link with
  **Unlimited rounds** can go on until you stop it.

- **Talk to one peer.** Right-click the arrow or counter and turn on **Two-way link**.
  Enter instructions and choose **Share protocol and instructions with both**
  to send the setup message again (after `/clear`, or for old links). Choose **Start on this link…** in
  the same menu to give just those two agents a task. Each direction has its
  own round limit and instructions.
- **Talk to multiple peers.** Use "Start conversation with linked
  agents…" in the panel menu (or the command palette), or the phone. The agent
  must end its turn with `[ymux-reply: yes]` (continue) or `[ymux-reply: no]`
  (stop); a missing or malformed tag stops the chain.
- **Choose the recipient.** `[ymux-reply: yes to="A, B"]` sends only to the
  named peers (names are the panes' titles); no match stops the chain
  ("Stopped: the agent named no linked agent").
- **Limits.** Each link has a round limit (default 10; tick "Unlimited rounds" in the link's popover for no cap, shown as `n/∞`).
- **Instruction.** Each link can carry an instruction (up to 500 characters),
  sent with every delivery along that link, not with the opening prompt.
- **Codex turn end.** It is read exactly from Codex's own session log; the
  quiet-time guess applies at once until an exact end has been seen, and
  afterwards only after a 15 s delay, cancelled if the exact end arrives.
- **Antigravity CLI turn end.** agy takes part too. Its turn end is a
  quiet-time guess only, so a long silent pause in the middle of a turn can
  end the turn early and pass on a partial answer. Its answer is read only
  once yMux knows which conversation the pane runs (see Session resume).
  Turn on **Show agent conversations on paired devices** in remote settings
  to see these conversations. The agy `Stop` hook and per-account folders
  are unsupported.
- **Conversation timeline.** The "Conversation" button in a link's popover and
  the "Conversations" button in the toolbar (the whole workspace) list from, to,
  round and status. It is kept in memory for this run only, the last 300
  entries, never saved or sent.
- **Stopping.** To stop a conversation, press "Stop all links", disable or
  delete the link, close the panel, or stop it from your phone. Typing in a
  panel also works in a conversation you started. In one an agent started,
  typing in the **sender** does **not** stop it: typing takes a panel out only
  while it still owes an answer (the receiver of a delivered message).
- **Waiting.** A message for a panel with no agent waits until one starts. If an
  agent's answer cannot be read in an agent-started conversation, yMux waits 60
  seconds while the agent is quiet, reads once more and gives up on that branch.
  A queued message is not pasted behind text you have typed but not sent, when
  yMux can read the agent's input box. It is not typed into a shell that is at
  its prompt either (an agent running in the background of the pane), in shells
  that report their prompt.
- **Trust.** A linked agent acts on what its peer writes, and that may contain
  text from web pages or files. Link agents that run with permission prompts off
  only when you accept that.

Link text stays on the machine, except what the phone's conversation view
already shows (see Remote server).

#### Manager agent

Before starting, select the default agent and use the folder button to pick
a work folder. Select **All yMux projects** or a workspace, then choose
**Status report** to draft a request. Review it and send it. The selection
tells the manager which projects to work on. Work folder restrictions still apply.

One agent CLI (Claude Code by default, Codex selectable) can run yMux for you.
Open the **Manager** view in the side panel, choose a **work folder**, and
press Start. The manager runs in its own "Manager" workspace and drives yMux
through a local MCP server: it creates project folders, opens and arranges
workspaces and panels, types into terminals, reads their screens, draws and
starts agent links, and follows named **recipes** (TOML files under
`~/.ymux/manager/recipes`, one example is included). You talk to it in the chat
view; every action it takes is listed there as one line. **Stop everything**
sends it Escape and stops every active link chain in every workspace, yours
included.

- **Fully automatic.** The manager launches with its CLI's permission-bypass
  flag and asks for no approval. Its tools open panels and create folders only
  inside the work folder, with caps on panels, chains and calls per second.
- **Local only.** Screens and answers it reads stay on this machine. It needs
  agent tracking (Settings) on.
- **From the phone.** A paired phone can start and stop it, if you allow that
  (see Remote server).
- **Risk.** It reads other panes' output, which can contain text from web pages
  or tools that tries to steer it. Its own shell is not limited to the work
  folder.

#### Multiple accounts

Keep several Claude Code or Codex logins side by side, the way a website lets
you sign in to more than one account. Press **+** in the top bar and pick
Claude Code or Codex: ymux asks which account to start it under — the default
login (`~/.claude`, `~/.codex`), one of your accounts, or **+ Add account…**.
A new account only needs a name; ymux gives it its own login folders under its
config directory, and the agent asks you to sign in the first time it runs
there. **Settings → Accounts** lists the accounts for renaming, recoloring and
deleting (an existing login folder can still be set by hand under
"advanced"). Deleting an account also deletes the login folder ymux made for
it, so re-adding it means signing in again; folders you set by hand are never
deleted. You can also pick the account per terminal in the pane's ⚙
dialog, or give a whole workspace a default by right-clicking its row in the
workspace panel. A terminal with an account shows a colored badge in its title.
ymux sets the variables when a terminal starts, so changing the account asks
whether to restart the running terminals that use another one (it closes what
runs in them, and an agent starts again as a fresh conversation); choose
**Later** and the badge stays dimmed until you use **Restart terminal** (right-click
menu or command palette). Token usage reads every configured account's
folders, and session resume looks in the folder of the account the terminal
ran under.

#### Review changes

Read an agent's work as a diff and send line comments straight back to it.
Open it from the command palette (**"Review changes"**), the Git pane's
**Review changes** button or a worktree row, or **Review** in the fan-out
compare view. It is a full-window overlay for one repository or worktree (Esc
or ✕ closes it; it is kept alive while hidden, and nothing about it is saved to
your layout).

- **Files and hunks**: the changed files are listed on the left, the selected
  file's hunks on the right, in **unified** or **split** view. Untracked files
  show as additions, binary files are marked, and very large diffs are
  truncated (3000 files; 512 KiB of patch per file).
- **Compare with**: `HEAD` (everything uncommitted, the default) or a branch,
  which diffs against the merge-base. **Ignore CR** hides CRLF-only noise. The
  view refreshes when the window regains focus and when the agent finishes.
- **Comments**: click a line to comment, Shift+click to extend a range. Comments
  live only in the overlay (closing it discards them); if the code moves under
  a comment, it is marked "moved or gone" instead of pointing at the wrong line.
- **Send to agent**: pastes your comments (each with its file, line and a few
  lines of context) into the terminal of the agent running in that repository.
  If several agents match, you pick one. ymux presses Enter for you **only if
  "Press Enter after sending" is ticked**; it is off by default. It will not
  paste while the agent is waiting on a permission or trust prompt, nor into a
  terminal that is not accepting pasted text, and when there is no agent at all
  it copies the text to the clipboard instead. A prompt over 32 KiB asks first.

#### Attention inbox

The workspace bar has a bell with a badge counting panes that need attention
(an agent asked a question or needs approval) or have finished while you were
elsewhere. Click it for the list (attention items first), plus the last 20
you have already read; picking a row jumps to that pane. `Ctrl+Shift+U` jumps
straight to the next pane that needs attention. Focusing a pane marks it read.

#### Fan-out

Give one prompt to several agents, each in its own git worktree, and compare
what comes back. Run **"Fan out prompt to agents…"** from the command palette:

| Field | Meaning |
|-------|---------|
| Repository / Base branch | Where the worktrees branch from |
| Agents | 1 to 8 lanes; each is Claude Code, Codex or Antigravity CLI. An account can be chosen for Claude Code and Codex only |
| Branch prefix | Default `fanout`. Branches are named `<prefix>/<run>-<agent>-<n>` |
| Prompt | Up to 32 KiB, sent to every lane |
| Open in a new workspace | Put the lanes in a fresh workspace |
| Press Enter automatically | On by default. Off: the prompt is typed and you press Enter |

Each lane gets a new branch and worktree (the same location as worktree panes,
`.ymux-worktrees` unless `worktree_base_dir` is set) and a terminal running the
plain agent command. Fan-out adds **no** permission-bypass flags. Two lanes sit
side by side, up to four in a grid, more in tabs. The prompt is pasted once the
agent is ready, never put on the command line. If the agent shows a trust
dialog or any other question, that lane waits until you answer it in its pane.
After 90 seconds without a ready agent you get **Send now** or **Copy prompt**.
A lane that fails to start is reported and everything already created is kept.

**"Compare fan-out lanes…"** lists each lane's status, files changed (+/−) and
commits ahead, with **Review** (opens the diff against the fan-out base),
**Focus pane** and **Keep…**. Keep never merges: it shows the merge command,
types it in the main worktree for you to run, and offers to clean up the other
lanes. Cleanup removes the worktrees you confirm and deletes branches with
`git branch -d`, so an unmerged branch survives.

### Activity log & notifications

Optional and **off by default**: **Settings → Activity & notifications**. ymux
can keep a local log of what your agents did and send a short report to chat or
a webhook when a turn ends or an agent needs you. It costs no model tokens;
nothing leaves your PC unless you add a destination.

**What is recorded.** One JSON line per prompt, tool call, permission request
and finished turn. Claude Code events come from the hook tracking above (so it
must be on); Codex turns are read from the CLI's own session file, only for
terminals ymux already tracks. A tool record keeps the tool name, the file paths
it touched (clipped), a clipped command line and its exit code. A finished turn
adds duration, changed files with +/− counts from `git diff --stat`, and
whether a test run passed. **Not recorded**: file contents, tool output,
full transcripts, and, unless you tick **Record prompt text**,
your prompts and the assistant's reply text.

**Redaction.** Everything is redacted before it reaches disk, a summarizer or a
webhook: private-key blocks, vendor tokens (`sk-…`, `ghp_…`, `xox…`, AWS and
Google keys), JWTs, `Bearer` headers, `user:pass@` URLs, chat-webhook URLs and
`key=value` secrets. This is pattern matching, not a guarantee.

**Storage.** One file per day, `activity/YYYY-MM-DD.jsonl` in the ymux config
directory (see [Configuration](#configuration)). Logs are deleted after 14 days
(**Keep logs**), the total is capped at 200 MiB (`max_total_mb`) and one day at
20 MiB, dropping tool records first. **Open log folder** and **Clear log** are
in the same section, which also lists recent turns.

**Summaries.** Written when a turn ends, from the facts above, never from
transcripts:

- **Built-in rules** (default): no model, offline. Templates exist for English,
  Korean and Japanese (other languages get English).
- **Ollama**: use **Load models** to list what you have pulled and pick one. A
  small model is plenty. Install [Ollama](https://ollama.com), then for example:

  ```sh
  ollama pull gemma3:1b
  ```

  The default endpoint is `http://127.0.0.1:11434`.
- **OpenAI-compatible** (LM Studio and similar): endpoint, model and an API key
  that is stored encrypted and never shown again.

The endpoint must be on this computer: the host is checked after name
resolution, so a name that points elsewhere is refused. **Allow remote
endpoint** lifts that, after which turn text is sent to that server. Requests
time out after 20 seconds by default, and any failure falls back to the
built-in summary. **Test summary** shows what a model returns.

**Webhook destinations.** Add as many as you like (up to 20), each with its own
settings:

| Format | Notes |
|--------|-------|
| JSON (generic) | Signed (below); multipart when files are attached |
| Slack | Incoming-webhook blocks; attachments are listed by name only |
| Discord | Embeds; files uploaded within Discord's size limit, up to 10 |
| Microsoft Teams | Workflows Adaptive Card; attachments are listed by name only |

Per destination: enabled, name, URL, events (**Turn finished**, **Needs
attention**), detail (**Summary** or **Full**: adds pane, account, working
folder, files and test result), **Include prompts** (off), a batch window
(default 10 s; up to 10 events go in one message), and an optional HMAC secret.
**Send test** and **Preview payload** show what would go out. Failed deliveries
are queued on disk (200 messages or 5 MiB per destination) and retried with
back-off (5 s doubling to 30 min, 8 tries, honoring `Retry-After`); redirects
are never followed. **A webhook URL is a credential**: anyone who has it can
post to that channel, so ymux stores it (and the secret and API key) encrypted
in `secrets.json` (Windows DPAPI; a `0600` file on macOS), never in
`config.toml`, and never shows it again. An `http://` URL is flagged because
the report would cross the network unencrypted.

Verifying the JSON format. Each request carries `X-Ymux-Timestamp` (Unix
seconds), `X-Ymux-Delivery` (a unique id) and, when a secret is set,
`X-Ymux-Signature: sha256=<hex>` with `hex(HMAC-SHA256(secret, timestamp + "." +
body))`. For a multipart request the signed body is the first part, `payload`.

```python
import hmac, hashlib

def verify(secret: str, timestamp: str, body: bytes, signature: str) -> bool:
    mac = hmac.new(secret.encode(), timestamp.encode() + b"." + body, hashlib.sha256)
    return hmac.compare_digest("sha256=" + mac.hexdigest(), signature)
```

Also reject timestamps far from now and repeated delivery ids.

**Attachments.** Per destination, off by default: send the files a turn
produced with its report. Candidates are files the turn created or changed
inside the terminal's repository or worktree, plus anything placed in the
report folder (`.ymux/report` by default, **Report folder**) during the turn.
Allowed types, which you choose (none by default): images (png, jpg, gif, webp),
PDF, audio (mp3, wav, ogg), video (mp4, webm), Office documents (docx, xlsx,
pptx) and text (md, txt, csv). Defaults: 8 MB per file, 8 MB in total, 4 files
(limits 25 MB and 10 files). A file is sent only if it is a regular file, not a
symlink, with a single hard link, whose contents match its extension (a text
file that contains a secret is refused), and whose name is not sensitive
(`.env*`, `*.pem`, `*.key`, `id_rsa*`, `*secret*`, `*credentials*`, and similar,
or anything under `.git`, `.ssh`, `.aws`). It is checked again, from the open
file, at the moment of sending. Anything that fails or exceeds a limit is listed
by name instead; the delivery itself never fails because of it.

**Downgrading.** Versions up to 0.13.9 do not know this feature: opening one
drops the webhook list from `config.toml` (the encrypted secrets stay in
`secrets.json`), so back up your destinations first.

### Remote server (phone access)

Optional and **off by default**: **Settings → Remote server**. Watch your
agents and answer them from your phone. ymux connects out to a relay you run
yourself, [yMux-Server](https://github.com/YoungMins/yMux-Server); your phone
opens that server's web app, which you can add to the home screen.

**Sync between PCs.** In the same place, your shared hotkeys and memos can be
kept the same on all your PCs. The server stores them encrypted and cannot read
them; another PC joins with the sync code. Phones paired with a PC that may send
prompts get them too, and a hotkey such a phone adds or changes does not run
until you accept it on a PC. Display settings (appearance, bell
notifications, bottom prompt, canvas, default layout, chat colors) follow too,
unless you switch that off; font size and language stay per PC.

**Set it up**

1. Deploy yMux-Server with Docker (default port 11020, behind your own HTTPS
   domain). See its README.
2. In ymux, enter the server address and the setup token (`docker compose exec
   ymux-server ymux-server token`) under **Settings → Remote server**.
3. Switch the connection on (**Connect to the server**).
4. Click **Pair a phone** and scan the QR code with the phone's camera. The
   phone shows a 6-digit number: **type it into ymux**. ymux never displays it.
5. Use it. Several computers can share one server, and one phone can be paired
   with each of them.

**What the phone can do.** See every agent pane and its status across all
workspaces, read a pane's screen, answer a menu or permission question, send
Stop (Escape), and send a prompt (queued automatically while the agent is
busy). It can also start a conversation between linked agents (an opening
prompt, prompt level) and stop one (answer level); a pane that has links is
marked in the list. This needs an up-to-date web app (the buttons are hidden
by an older one). It gets a notification when an agent is waiting or has
finished. It can also show the computer's CPU, RAM, GPU, disk and network load.
There is no remote command for raw keys, new panes or files; the one thing it
can open is the manager agent, described next.

**Manager agent from the phone.** The phone can tell the manager's pane apart,
see whether it is off, starting, running or failed to start (and why: tracking
is off, the agent CLI is missing, the workspace limit, or another reason), and
start or stop it. Starting is **off by default**: tick **Let a paired device start the manager
agent** in **Settings → Remote server**; it also needs the prompt access level,
agent tracking on this computer, and a manager work folder (the phone cannot
turn either on or set one). The phone can resume the
manager's last conversation or begin a new one, and it cannot start one that
is already running. **Stop** closes the manager like the Stop button in the
Manager view, and **Stop everything** does what the button of that name does
(it stops every link chain and sends Escape; the manager keeps running).
Stopping needs the answer level and works even when starting is switched off.
Nothing else about the manager can be set from the phone: not the agent, work
folder, account or command line. Each start and stop is written to the audit
log. It needs an up-to-date yMux-Server web app; an older one shows nothing new.

**Conversation view.** For Claude Code and Codex, the phone shows the agent's
conversation as chat bubbles with rendered Markdown (tables, lists and code
blocks read properly on a narrow screen; a wide table scrolls inside its own
box) instead of raw terminal text. A Conversation / Screen switch keeps the
old view. ymux reads the agent's own transcript, and only your messages, the
agent's replies and one-line tool calls leave the computer (encrypted and
redacted; no tool output). Turn it off with **Show agent conversations on
paired devices** in **Settings → Remote server** (on by default). It needs an
up-to-date yMux-Server; older ones keep the screen text view.

**Pictures, after exit, groups, versions.** Pictures from the conversation (ones
attached to a prompt and ones the agent opened or captured; PNG, JPEG, GIF and
WebP up to 8 MB) can show in the chat bubbles, with a full-screen viewer. This
is off by default: pictures are encrypted but cannot be redacted, so a
screenshot may show secrets. Switch it on with **Show pictures from
conversations on paired devices** in **Settings → Remote server**. After an
agent exits back to the shell, its last conversation stays readable on the
phone for a day (while ymux keeps running, or until another agent starts in
that pane). The phone lists panes grouped by workspace, with counts and a
"needs you" badge, and the groups collapse. Versions are shown: the phone's
settings list the page, the server and each computer's yMux, and Settings →
Remote server shows the server's version. A computer whose yMux is too old for
the conversation view says so on the phone. Pictures need yMux-Server 0.19.0.

**Models, subagents, commands.** The conversation view has the PC chat's model
list and effort slider, the agent's subagents and their conversations, `/`
command hints, plans and to-do progress. Diffs and tool output stay on the PC.
With **Let a paired device start agents** (Settings → Remote server, off by
default) a phone can start Claude Code, Codex or Antigravity in a terminal at an
empty prompt; the agent runs without permission prompts. Needs yMux 2.8.0 and an
up-to-date yMux-Server.

**Picture attachments, accounts.** The phone can attach up to 4 pictures (JPEG
or PNG; the phone shrinks them to 2048 px and converts iPhone HEIC) to a prompt.
ymux checks each file again, strips metadata such as the location, saves it in
the pasted-images folder (kept at least 1 hour) and types the path before the
text. This is off by default: switch it on with **Allow connected devices to
attach pictures to a prompt** in **Settings → Remote server**; it needs the
prompt access level. The phone also shows each agent pane's account (name and
colour dot). Attachments need yMux-Server 0.20.0.

**Codex panes.** When two interactive Codex sessions share a folder, or after
`/new` or `/fork` in Codex, ymux cannot tell which conversation belongs to the
pane, so the phone shows the screen view for that pane.

**Access levels**, set per phone: **View only**, **View and answer**, or
**View, answer and prompt**.

**Security.** The computer alone decides whether a command runs: the server
only relays. Everything between the phone and ymux is end-to-end encrypted, so
the relay cannot read or change it. Pairing needs the number typed on the
computer. Every remote action is written to a local audit log
(`remote/audit.jsonl` in the config folder; it holds no prompt or screen text).
Two limits: the server serves the phone's web app, so host it yourself, on a
machine you trust, and keep it updated; and scan a pairing QR only from your
own screen, never one you received in a message or on a web page.

### Side panel: Files, Memos, Usage and Manager

One panel on the right, shared by all workspaces. Icons at the top switch
between four views, and each keeps its state while hidden. The open state, view
and width persist; drag the left edge to resize.

- **Files**: toggle with `Ctrl+Shift+E`. Follows the active pane's working
  directory as you `cd`. Double-click or Enter on a file opens it in a reused
  editor tab, and a preview of the selected file or folder sits beneath the list
  (`Tab` shows and hides it). The same goes for the Files pane. Two kinds open
  differently: an **image** (png, jpg, gif, webp, bmp, ico, svg, avif) opens in
  an image panel (fit or 100%, reload), and an **HTML** file opens as its
  source in the editor with the rendered page, scripts running, in a browser
  panel to its right. The page is served from a loopback-only server for that
  file's folder (so relative CSS, scripts and images work), and saving the
  source reloads the page. The page cannot call ymux's own commands, and the
  server refuses a drive root or your home folder itself.
- **Memos**: sticky notes shared by every workspace, saved as you type; a
  deleted one can be undone from the notice. Open it from its tab or the command
  palette.
- **Usage**: switch to it with the panel's usage icon (the toolbar's side-panel
  button reopens the last view) or open it from the command palette. It shows:
  - local token counts for Claude Code, Codex and Antigravity, read from their session logs,
    for the last 5 hours, last 7 days or all recorded history, grouped by AI
    provider, model, project or account, with a total line for the selected
    period (**All recorded usage** shows the grand total);
  - remaining 5-hour and weekly quota with a reset countdown, shown as
    remaining or used (your choice). Quotas are fetched directly from Anthropic
    and OpenAI using the sign-in token those CLIs already stored on your PC
    (see [Privacy](#privacy)). Antigravity quota is shown per model group and
    refreshes about every 5 minutes. Only signed-in CLIs are shown per account (the default account also keeps
    a CLI with recorded usage);
  - a warning when a running Claude Code or Codex account reaches 80% of its
    5-hour or weekly limit: a toast, plus a system notification if
    notifications are on. It works whether the view is open or not.

  Local totals refresh every 10 seconds while visible; account quotas are
  fetched at most once a minute (a failed fetch is retried sooner, and the ↻
  button at most every 30 seconds) and the rest of the time shown from the
  last result. Local totals exclude web chats
  and other devices and can include previously used accounts, so they are not
  the same as your subscription quota. When a quota can't be fetched, a recorded
  snapshot is shown and labelled stale.
- **Usage > Storage**: how much disk space Claude Code, Codex and Antigravity use,
  by tool, kind and workspace. Old Claude conversations, subagent logs, tool
  results and temp files can be deleted there, for good, and only when you press
  Delete. Items in use or changed in the last 24 hours are locked, a folder with
  git work that may exist nowhere else asks a second time, and Codex and
  Antigravity are shown only. Token totals stay the same after a deletion. The
  status bar warns above 30 GB (Settings -> General; 0 turns it off).

### Built-in panes

Rendered by ymux itself, next to terminals. Each opens as a split of the
focused pane in its working directory:

- a terminal's right-click menu, under **Open here**: Files, Editor, Git;
- the top bar's **+** (**New panel**) menu: agents, terminals, then Files,
  Editor, Git, Browser and Memo. The canvas right-click menu and the command
  palette offer the same list; the top bar has no separate Browser button;
- the command palette: **Split: files pane**, **Split: editor pane**,
  **Split: git pane**.

The editor also opens when you press Enter on a file in the side panel.

| Pane | What it does |
|------|--------------|
| **Files** | Browse, preview, rename, create, multi-select, copy/move, overwrite prompts, delete to trash (with confirmation) |
| **Image** | Opened from the file browser: fit to panel or 100%, reload; one panel is reused for the next image |
| **Editor** | Syntax-highlighted text editor: save, find/replace, go to line, CRLF/BOM preserved, unsaved-changes guard, crash-safety drafts, external-change detection |
| **Git** | Commit graph, branch list and checkout, worktree add/remove (with confirmation), **Review changes** (diff review) |
| **Browser** | Iframe browser with URL bar and back / forward / reload; the URL persists across switches and restarts. Stays visible at any canvas zoom (page zoom follows the canvas); hidden while you pan or drag, or when it would cover the canvas toolbar or minimap |

> **Note:** the browser pane is an HTML `<iframe>`, so sites that refuse
> embedding via `X-Frame-Options` or CSP `frame-ancestors` (for example
> github.com, google.com) won't load. It is meant for local dev servers,
> Storybook, internal dashboards and docs, not general browsing.

### Productivity

- **Command palette**: `Ctrl+Shift+P`, fuzzy-match any built-in action by name
  or keybinding. Some actions live only there: **Rename tab**, **Close other
  tabs**, **New workspace**, **Delete workspace**, rename workspace, and the
  editor / files / git pane splits.
- **System monitor**: a bottom status bar streams CPU / RAM / GPU / disk /
  network every 2 seconds. Values turn amber at 70% and red at 90%.
- **Status bar health items**: at its left, **Tracking** shows whether agent
  tracking is on, **Remote** appears while the remote link is enabled, and
  **Update** appears while an update is waiting. Click one to open the matching
  Settings section.
- **Getting started**: a new profile sees a small card with three optional
  steps: start an agent, turn on agent tracking, link two panels. A step turns
  to "Done" when it is true. Close the card with **Dismiss**; show it again with
  **Settings → About → Show getting started**. An empty workspace shows a few
  quick actions from the New panel list.
- **Update notifications**: a background check of GitHub releases every 6 hours
  shows a dismissable banner. Nothing is installed automatically.
- **Rating and star banner**: once you have used ymux on 5 separate days, a
  small bar may ask you to star ymux on GitHub, and in the Microsoft Store build
  also to rate it there (the Store button is not shown in other builds).
  **Later** asks again after 30 days, **Don't ask again** stops it, and it
  appears at most twice in all. It only opens a web page when you click; nothing
  is sent, and ymux does not know whether you rated or starred.
- **Support and GitHub links**: **Settings → About** has the Ko-fi support
  link ([ko-fi.com/youngminkim](https://ko-fi.com/youngminkim)), GitHub and Star.
  They are no longer in the top bar.

### Customization

- **Settings (⚙)**: General, Accounts, Security & automation, Canvas, Activity
  & notifications, Remote server, Syntax Colors, Shortcuts, Config Files and
  About sections. Pick the language and appearance, manage accounts, set up the
  activity log and webhooks, edit the editor's syntax palette, browse the
  shortcut reference, or open `theme.toml` directly. The search box at the top
  hides the sections and rows that do not match what you type.
- **Security & automation**: one place that lists the switches which let ymux or
  an agent act for you or send data off this computer: agent tracking, the
  remote server, the activity log and webhooks, permission bypass and
  auto-continue. They are the same settings as before, gathered in one section;
  no default changed.
- **Appearance**: **Settings → General → Appearance** is **Dark**, **Light** or
  **Match system**. A terminal with its own background colour keeps it.
- **13 languages**: English, 한국어, 日本語, 中文, हिन्दी, Español, Français,
  العربية, Português, Русский, Türkçe, Deutsch, Tiếng Việt. Switch from the
  selector in the bottom-right status bar.
- **Hardened against embedded web content**: every backend command checks the
  caller's origin, so a page in a browser pane can't invoke ymux's IPC. ymux
  refuses to load if framed by another page, and the built-in browser forwards
  only a small fixed set of harmless shortcuts.

## Keyboard shortcuts

On macOS every `Ctrl` below becomes `Cmd`, which leaves `Ctrl` free for the
shell (`Ctrl+C`, `Ctrl+D`, `Ctrl+R`). Two exceptions are called out in the
table: pane cycling stays on `Ctrl+Tab` because macOS reserves `Cmd+Tab` for
the application switcher, and workspace switching drops the `Alt`.

| Shortcut (Windows)          | macOS              | Action                               |
|-----------------------------|--------------------|--------------------------------------|
| `Ctrl+Shift+H`              | `Cmd+Shift+H`      | New panel to the right of the focused one |
| `Ctrl+Shift+V`              | `Cmd+Shift+V`      | New panel below the focused one |
| `Ctrl+Shift+W`              | `Cmd+Shift+W`      | Close focused pane                   |
| `Ctrl+Shift+T`              | `Cmd+Shift+T`      | New panel at the centre of the view |
| `Ctrl+Shift+Y`              | `Cmd+Shift+Y`      | Reopen the last closed pane          |
| `Ctrl+Shift+Z`              | `Cmd+Shift+Z`      | Fullscreen panel / back |
| `Ctrl+Shift+U`              | `Cmd+Shift+U`      | Jump to next pane needing attention  |
| `Ctrl+Shift+K`              | `Cmd+Shift+K`      | Queue a prompt for the focused pane's agent (sent when its turn ends) |
| `Ctrl+Shift+B`              | `Cmd+Shift+B`      | Toggle broadcast input to this workspace's shown terminals |
| `Ctrl+Shift+←/→`            | `Cmd+Shift+←/→`    | Swap panel position with previous / next |
| `Ctrl+Shift+R`              | `Cmd+Shift+R`      | Rename focused pane                  |
| `Ctrl+Shift+P`              | `Cmd+Shift+P`      | Open command palette                 |
| `Ctrl+Alt+N`                | `Cmd+Opt+N`        | New memo on the active canvas       |
| `Ctrl+Shift+E`              | `Cmd+Shift+E`      | Toggle the side panel (Files view)   |
| `Ctrl+V`                    | `Cmd+V`            | Paste clipboard text (image → temp-file path) |
| `Ctrl+F`                    | `Cmd+F`            | Search terminal scrollback (find / replace in an editor pane) |
| `Ctrl+S`                    | `Cmd+S`            | Save the file (editor pane)          |
| `Ctrl+G`                    | `Cmd+G`            | Go to line (editor pane)             |
| `Ctrl++` / `Ctrl+-`         | `Cmd++` / `Cmd+-`  | Increase / decrease terminal font size |
| `Ctrl+0`                    | `Cmd+0`            | Reset canvas zoom (terminal font size when already at 100%) |
| `Ctrl` + mouse wheel        | `Cmd` + mouse wheel | Zoom the canvas |
| `Space` + drag / middle-drag | `Space` + drag / middle-drag | Pan the canvas |
| `Ctrl+Tab`                  | `Ctrl+Tab`         | Focus next pane                      |
| `Ctrl+Shift+Tab`            | `Ctrl+Shift+Tab`   | Focus previous pane                  |
| `Ctrl+Alt+1` .. `Ctrl+Alt+9` | `Cmd+1` .. `Cmd+9` | Switch workspace                    |
| `Ctrl+Click` on a URL/path  | `Cmd+Click`        | Open link, or a printed file path, with the OS default program |
| Double-click workspace name | —                  | Rename workspace                     |
| Drag a workspace row        | —                  | Reorder workspaces                   |
| Right-click in a terminal   | —                  | Context menu: copy/paste, split, and submenus for Open here (files / editor / git), Git, and Agents & links (Link to…) |
| Right-click a panel's title bar | —              | Panel menu: fullscreen, rename, close, **Arrange panel (keyboard)**, **Link to…** |
| `Ctrl+Shift+P` → **Arrange panel (keyboard)** | same | Arrange mode (no global shortcut): arrows move, `Shift`+arrows resize, `Ctrl` for larger steps, `L` link, `Enter` keep, `Esc` undo |
| `⚙` button (toolbar)        | —                  | Open Settings (general, accounts, security & automation, canvas, activity & notifications, remote server, syntax colors, shortcuts, config files, about) |

The Usage view has no shortcut: use the panel's usage icon
or the command palette.

## Configuration

`config.toml` stores workspaces, layouts and cached shell profiles. It is
rewritten on every structural change (debounced) and on app close.

`theme.toml` stores the color palette, including the editor's syntax colors.
Edit it with **Settings → Syntax Colors**, or open the file via
**Settings → Config Files → Open**.

Both live in the ymux config directory:

| Platform | Path |
|----------|------|
| Windows  | `%APPDATA%\ymux\` |
| macOS    | `~/Library/Application Support/ymux/` |

On macOS the same directory also holds the generated shell-integration files
(`zsh-init/`, `bash-init.sh`). They are rewritten on every shell detection and
are safe to delete.

## Privacy

ymux has no accounts, analytics or telemetry, and runs no servers of its own. Layouts,
scrollback, memos and settings stay on your PC. The only requests ymux makes on
its own are the GitHub update check (the occasional rating / star banner sends
nothing) and, if you use the Usage view or run Claude Code or Codex in a
panel (about once a minute, every 5 minutes while the window is hidden), quota
requests to Anthropic and OpenAI that send the token those CLIs already stored
locally to the provider that issued it. For Antigravity, ymux runs its own
`agy usage` command instead (at most every 5 minutes on its own), which asks Google. If you turn on the activity log you
may also point ymux at webhook destinations and a summarizer endpoint; data goes
only where you send it (see [Activity log & notifications](#activity-log--notifications)).
If you switch on the remote server, ymux keeps an encrypted connection to the
server address you entered (see [Remote server](#remote-server-phone-access)).
See the full [privacy policy](./packaging/microsoft-store/PRIVACY.md).

## Development

Requires Rust (stable), Node 20+ and pnpm.

```sh
pnpm install
pnpm tauri dev          # run in dev mode
pnpm tauri build        # MSI on Windows, .app + .dmg on macOS
pnpm test               # fmt + tsc + clippy + tests
npx tsc --noEmit        # TypeScript type check
cargo clippy --workspace -- -D warnings
cargo test -p ytheme -p ypath
cargo test --no-default-features --lib -p ymux
```

`tauri build` produces the installer for the host you run it on (the MSI bundler
is Windows-only and the DMG bundler macOS-only), which is what the release
workflow does. On Linux the Rust crate still checks cleanly with
`cargo check --no-default-features --lib --tests -p ymux`, but the desktop app is
not shipped for Linux.

Maintainers: the Microsoft Store MSIX package is built with
`scripts/package-msix.ps1`; see
[packaging/microsoft-store/README.md](./packaging/microsoft-store/README.md).

## Status

Actively developed. Every tag goes through a Linux test, Windows MSI and macOS
DMG pipeline. See [Releases](https://github.com/YoungMins/ymux/releases) for the
changelog.

## License

[MIT](./LICENSE) © 2026 Kim YoungMin
