//! Serde data model for ymux's on-disk config.
//!
//! The entire user-visible state — workspaces, layouts, panes, and the cached
//! list of detected shell profiles — lives in a single [`Config`] that
//! round-trips through TOML.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Current on-disk schema version. Bump when a migration is needed.
///
/// History:
///   1 — initial schema.
///   2 — shell profile args embed the OSC 7 cwd init for PowerShell.
///   3 — cmd.exe switched from `%CD:\=/%` (parse-time) to `$P` (render-time)
///       for dynamic cwd, and Git Bash gained a `--rcfile`-based init that
///       installs a `PROMPT_COMMAND` OSC 7 hook. Any cached shell profile
///       from v1 or v2 is dropped on load so the next bootstrap re-detects.
///   4 — `PaneSpec` gained `kind` (Terminal / Browser), `url`, and
///       `hotkeys`. All new fields have serde defaults so v3 configs load
///       transparently; migration just bumps the version number.
///   5 — Shell detector now enumerates Visual Studio Developer Shells
///       (vswhere) and filters Docker Desktop WSL distros. Cached profiles
///       from v4 are stale; clearing forces a fresh detect.
///   6 — macOS support. `ShellProfile` gained `env` (serde-default, so v5
///       configs still load), and the unix detector now spawns zsh/bash with
///       shell-integration args that emit OSC 7. A v5 cache holds the old
///       argument-free unix profiles, so clearing forces a re-detect.
///   7 — POSIX shells (`sh`, `dash`, `ksh`) gained an `$ENV`-based OSC 7
///       hook. A v6 cache holds an `sh` profile with an empty `env`, so
///       those panes would keep reporting no cwd until a re-detect.
///   8 — Windows shells now start on UTF-8 (code page 65001): cmd.exe
///       chains `chcp`, PowerShell sets `[Console]::OutputEncoding`, and
///       Git Bash is wrapped in a `-c` launcher. The switch lives entirely
///       in the detector's argument lists, so a v7 cache keeps spawning
///       shells on the machine's legacy code page — CP949 on Korean
///       Windows — and every CJK glyph in those panes stays garbled until
///       a re-detect.
///   9 — zsh profile's YMUX_USER_ZDOTDIR semantics changed (empty = none);
///       re-detect shells. A v8 cache can still carry the old `$HOME`
///       fallback, which the zsh shim would take as the user's own ZDOTDIR
///       and then miss their `.zprofile`/`.zshrc` (and every `PATH` edit in
///       them) when their `.zshenv` points ZDOTDIR elsewhere.
///  10 — Git Bash's `--rcfile` path is now the real path
///       (`fspath::real_path`), not the virtualised AppData spelling a
///       Microsoft Store (MSIX) ymux would otherwise cache: bash runs
///       outside the package and cannot see the redirected file. A v9
///       cache carries the old spelling, so re-detect.
pub const CONFIG_VERSION: u32 = 10;

/// Maximum number of workspaces the UI exposes through `Ctrl+1..9`.
pub const MAX_WORKSPACES: u32 = 9;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default = "default_active_workspace")]
    pub active_workspace: u32,
    #[serde(default)]
    pub shells: Vec<ShellProfile>,
    #[serde(default)]
    pub workspaces: Vec<Workspace>,
    #[serde(default = "default_notify_on_bell")]
    pub notify_on_bell: bool,
    #[serde(default = "default_persist_scrollback")]
    pub persist_scrollback: bool,
    /// Draw a terminal whose content is shorter than its pane against the
    /// pane's bottom edge, so the prompt sits on the last row. Presentation
    /// only (the frontend's `bottomAnchor.ts`). Additive with a serde default,
    /// so no `CONFIG_VERSION` bump.
    #[serde(default = "default_bottom_anchor")]
    pub bottom_anchor: bool,
    /// Show the canvas minimap. User setting, copied in `merge_layouts_from`;
    /// additive with a serde default, no `CONFIG_VERSION` bump.
    #[serde(default = "default_true")]
    pub canvas_minimap: bool,
    /// Warn in the status bar when the agents' files pass this many GB; 0 =
    /// off. User setting, copied in `merge_layouts_from`; additive, no
    /// `CONFIG_VERSION` bump.
    #[serde(default = "default_storage_alert_gb")]
    pub storage_alert_gb: u32,
    /// Canvas surface colour as `#rrggbb`; empty = derived from the theme.
    /// A `String`, not an `Option` (rule 3). User setting, copied in
    /// `merge_layouts_from`; additive, no `CONFIG_VERSION` bump.
    #[serde(default)]
    pub canvas_bg: String,
    /// Draw the canvas dot grid.
    #[serde(default = "default_true")]
    pub canvas_grid: bool,
    /// Dot grid colour as `#rrggbb`; empty = derived from the surface.
    #[serde(default)]
    pub canvas_grid_color: String,
    /// Draw the drop shadow under canvas panels.
    #[serde(default = "default_true")]
    pub canvas_shadow: bool,
    /// Chrome appearance: "dark" (empty reads as dark), "light" or "system".
    /// A `String` (rule 3). User setting, copied in `merge_layouts_from`;
    /// additive, no `CONFIG_VERSION` bump. Applied by the page (`src/appearance/`).
    #[serde(default)]
    pub appearance: String,
    /// Layout mode a workspace follows when its own `layout_mode` is empty:
    /// `"canvas"` (default; empty reads as canvas) or `"split"`. A `String`
    /// (rule 3). User setting, copied in `merge_layouts_from`; additive, no
    /// `CONFIG_VERSION` bump.
    #[serde(default)]
    pub default_layout_mode: String,
    /// The experimental chat view is on: a terminal panel running an agent can
    /// be shown as a chat. User setting, copied in `merge_layouts_from`;
    /// additive, no `CONFIG_VERSION` bump.
    #[serde(default)]
    pub chat_ui: bool,
    /// Agents ("claude", "codex", "agy") whose panels open as chat. Like
    /// `chat_ui`.
    #[serde(default)]
    pub chat_default_agents: Vec<String>,
    /// The chat view's colours for the user's messages, the agent's, commands
    /// and code, as `#rrggbb`; empty = the design's own. `String`s (rule 3).
    /// User settings, copied in `merge_layouts_from` (anything else becomes
    /// empty there); additive, no `CONFIG_VERSION` bump.
    #[serde(default)]
    pub chat_color_user: String,
    #[serde(default)]
    pub chat_color_agent: String,
    #[serde(default)]
    pub chat_color_command: String,
    #[serde(default)]
    pub chat_color_code: String,
    #[serde(default = "default_paste_image_retention_hours")]
    pub paste_image_retention_hours: u32,
    /// Base directory under which ymux creates git worktrees for panes opened
    /// via "open in worktree". Empty means no base dir configured yet.
    #[serde(default)]
    pub worktree_base_dir: String,
    /// Terminal font size in CSS pixels, shared by every pane. Additive with
    /// a serde default, so older configs load untouched and need no
    /// `CONFIG_VERSION` bump.
    #[serde(default = "default_font_size")]
    pub font_size: u32,
    /// [`ShellProfile::name`] used for newly created panes and workspaces.
    /// Empty means "the first detected shell", which is also the fallback when
    /// the named profile no longer exists (e.g. pwsh was uninstalled).
    /// `String` rather than `Option<String>` per the tagged-enum TOML caveat
    /// the rest of this model follows.
    #[serde(default)]
    pub default_shell: String,
    /// Install ymux's Claude Code hooks into `~/.claude/settings.json` so the
    /// agent tree gets precise per-agent status and subagents. Off by default:
    /// writing another tool's settings file must be opt-in. Additive with a
    /// serde default, so no `CONFIG_VERSION` bump.
    #[serde(default)]
    pub agent_tracking: bool,
    /// Loopback port of the Claude Code hook receiver (`hook_http`). Chosen
    /// once and reused on every launch, because Claude Code's hook URL can't
    /// interpolate env vars — the port is a literal in
    /// `~/.claude/settings.json`. `0` = not chosen yet. Backend-owned like
    /// `agent_tracking` (CLAUDE.md rule 11): never copied in
    /// `merge_layouts_from`. Additive with a serde default, no
    /// `CONFIG_VERSION` bump.
    #[serde(default)]
    pub agent_hook_port: u16,
    /// Claude config dirs (raw spellings) whose `settings.json` currently
    /// carries ymux's hooks, so a profile removed while ymux was closed can
    /// still be cleaned up. Backend-owned (CLAUDE.md rule 11, the third
    /// exception): written only by `commands::reconcile_hooks` and never
    /// copied in `merge_layouts_from`. Additive with a serde default.
    #[serde(default)]
    pub agent_hook_dirs: Vec<String>,
    /// Named AI-CLI account profiles (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`
    /// pairs) a pane or workspace can pick. User setting, so it is copied in
    /// `merge_layouts_from`. Additive with a serde default, no
    /// `CONFIG_VERSION` bump.
    #[serde(default)]
    pub accounts: Vec<AccountProfile>,
    /// Activity log (opt-in). User setting, copied in `merge_layouts_from`.
    /// Additive with a serde default, no `CONFIG_VERSION` bump.
    #[serde(default)]
    pub activity: ActivityConfig,
    /// How turn summaries are produced. User setting, copied in
    /// `merge_layouts_from`. Additive with a serde default.
    #[serde(default)]
    pub summarizer: SummarizerConfig,
    /// Webhook destinations. User setting, copied (sanitized) in
    /// `merge_layouts_from`. Only `url_hint` is backend-owned: the URL and
    /// HMAC secret live in the secrets store. Additive, serde default.
    #[serde(default)]
    pub webhooks: Vec<crate::webhooks::WebhookDestination>,
    /// Remote server link (CLAUDE.md rule 19). Backend-owned like
    /// `agent_hook_port` (rule 11): changed only by the `remote_*` commands
    /// and never copied in `merge_layouts_from`, so a stale frontend save
    /// cannot re-enable the link, drop a paired phone or lift a capability.
    /// Additive with a serde default, no `CONFIG_VERSION` bump.
    #[serde(default)]
    pub remote: RemoteConfig,
    /// Manager agent settings. `agent`, `flags` and `workspace_id` are user
    /// settings copied in `merge_layouts_from`; `work_root` is backend-owned.
    /// Additive with a serde default, no `CONFIG_VERSION` bump.
    #[serde(default)]
    pub manager: ManagerConfig,
    /// The first-run card was dismissed (or never applies). A user setting,
    /// copied in merge_layouts_from; no CONFIG_VERSION bump. The serde
    /// default is `true` on purpose: a config file written before this field
    /// existed belongs to an existing user, who must never see the card. Only
    /// `Config::default()` (no file at all: a new profile) says `false`.
    #[serde(default = "default_true")]
    pub first_run_dismissed: bool,
}

/// Manager agent settings. Plain strings and numbers only (rule 3).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ManagerConfig {
    /// "claude" | "codex".
    pub agent: String,
    /// Extra startup flags for the manager's agent CLI.
    pub flags: String,
    /// The Manager workspace's id; 0 = none.
    pub workspace_id: u32,
    /// Work folder; "" = unset. Backend-owned: never copied in
    /// `merge_layouts_from` (only set by `manager_set_root`).
    pub work_root: String,
}

impl Default for ManagerConfig {
    fn default() -> Self {
        Self {
            agent: "claude".to_string(),
            flags: String::new(),
            workspace_id: 0,
            work_root: String::new(),
        }
    }
}

/// One paired phone. Plain strings and numbers only (rule 3).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(default)]
pub struct RemoteDevice {
    /// Lowercase UUID the phone minted.
    pub id: String,
    pub name: String,
    /// Raw uncompressed SEC1 P-256 public key, base64url. Public, not secret.
    pub pubkey: String,
    /// `view` < `respond` < `prompt`.
    pub cap: String,
    pub added_ms: u64,
}

/// Settings of the remote link. The private key and the setup token are NOT
/// here: they live in the secrets store (id `remote`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct RemoteConfig {
    pub enabled: bool,
    /// `https://host[:port][/base]` of the user's own relay server.
    pub server_url: String,
    /// Minted once; lowercase UUID. Empty until first configured.
    pub desktop_id: String,
    /// Shown on the phone. Empty = the host name (see `effective_name`).
    pub name: String,
    pub notify_waiting: bool,
    pub notify_done: bool,
    /// A paired device may read the agent conversation of a pane (`chat`,
    /// end-to-end encrypted and redacted). On unless the user switches it off;
    /// the struct-level serde default makes an older file load as `true`.
    pub share_chat: bool,
    /// A paired device may also see the pictures in those conversations
    /// (`image`, end-to-end encrypted). OFF by default: a picture cannot be
    /// redacted (rule 17) and a screenshot may show a secret. Only meaningful
    /// while `share_chat` is on.
    pub share_images: bool,
    /// A paired device with the `prompt` capability may upload pictures to
    /// attach to a prompt (`upload`). OFF by default: the files land in the
    /// paste-images folder and their paths are typed into an agent.
    pub accept_images: bool,
    /// A paired device with the `prompt` capability may also send any file
    /// (`file`, up to 200 MiB, videos included). OFF by default and implies
    /// `accept_images`: see [`RemoteConfig::accepts`].
    pub accept_files: bool,
    /// A paired device with the `prompt` capability may start the manager agent
    /// (`manager` / `start`). OFF by default: the manager runs with permission
    /// prompts off. Stopping it always works. Backend-owned (set only by
    /// `remote_configure`).
    pub allow_manager: bool,
    /// A paired device with the `prompt` capability may start an agent in a
    /// bare terminal (`start_agent`). OFF by default: the agent runs with
    /// permission prompts off. Backend-owned (set only by `remote_configure`).
    pub allow_start_agent: bool,
    /// The server accepted this desktop's key at least once.
    pub registered: bool,
    pub devices: Vec<RemoteDevice>,
}

impl Default for RemoteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            server_url: String::new(),
            desktop_id: String::new(),
            name: String::new(),
            notify_waiting: true,
            notify_done: false,
            share_chat: true,
            share_images: false,
            accept_images: false,
            accept_files: false,
            allow_manager: false,
            allow_start_agent: false,
            registered: false,
            devices: Vec::new(),
        }
    }
}

impl RemoteConfig {
    /// What the two "from devices" switches come to: files imply pictures, so
    /// `(images, files)` becomes `(images || files, files)`. Applied when the
    /// settings are saved and again when they are read.
    pub fn accepts(images: bool, files: bool) -> (bool, bool) {
        (images || files, files)
    }

    /// The name the phone sees: the configured one, else the host name, else
    /// `yMux`.
    pub fn effective_name(&self) -> String {
        let own = self.name.trim();
        if !own.is_empty() {
            return own.to_string();
        }
        ["COMPUTERNAME", "HOSTNAME"]
            .iter()
            .filter_map(|k| std::env::var(k).ok())
            .map(|v| v.trim().to_string())
            .find(|v| !v.is_empty())
            .unwrap_or_else(|| "yMux".to_string())
    }
}

/// Activity log settings. Off by default: recording what an agent did is
/// opt-in. Plain scalars and strings only (rule 3).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct ActivityConfig {
    pub enabled: bool,
    /// Daily log files older than this many days are deleted.
    pub retention_days: u32,
    /// Total size cap across all daily files, in MiB.
    pub max_total_mb: u32,
    /// Keep (clipped, redacted) prompt text in the log.
    pub record_prompts: bool,
    /// Per-repo folder whose files ride along with a turn's report.
    pub report_dir: String,
    /// App language code (the frontend mirrors its UI language here) for the
    /// rule-based summary. Anything unknown falls back to English.
    pub language: String,
    /// Local hour (0-23) at or after which the daily webhook digest is sent,
    /// for destinations with `daily_digest` on. Clamped on save.
    pub digest_hour: u8,
}

impl Default for ActivityConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            retention_days: 14,
            max_total_mb: 200,
            record_prompts: false,
            report_dir: ".ymux/report".to_owned(),
            language: "en".to_owned(),
            digest_hour: 18,
        }
    }
}

/// Turn-summary provider settings. `provider` is "rule" (default, offline),
/// "ollama" or "openai". The endpoint must be loopback unless `allow_remote`.
/// The API key is never here: it lives in the backend-owned secrets store.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct SummarizerConfig {
    pub provider: String,
    pub endpoint: String,
    pub model: String,
    pub timeout_secs: u32,
    pub max_input_chars: u32,
    pub allow_remote: bool,
}

impl Default for SummarizerConfig {
    fn default() -> Self {
        Self {
            provider: "rule".to_owned(),
            endpoint: "http://127.0.0.1:11434".to_owned(),
            model: String::new(),
            timeout_secs: 20,
            max_input_chars: 8000,
            allow_remote: false,
        }
    }
}

/// One AI-CLI account: where Claude Code and Codex keep their login/config.
/// An empty directory means "leave that tool on its default". Every field is
/// a plain `String` (rule 3) with a serde default.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct AccountProfile {
    /// Short stable id panes and workspaces refer to; never shown.
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// Value for `CLAUDE_CONFIG_DIR`. A leading `~` expands to the home dir.
    #[serde(default)]
    pub claude_config_dir: String,
    /// Value for `CODEX_HOME`. A leading `~` expands to the home dir.
    #[serde(default)]
    pub codex_home: String,
    /// `#rrggbb` badge colour, or empty for the default.
    #[serde(default)]
    pub color: String,
}

fn default_version() -> u32 {
    CONFIG_VERSION
}
fn default_active_workspace() -> u32 {
    1
}
fn default_notify_on_bell() -> bool {
    true
}
fn default_persist_scrollback() -> bool {
    true
}
fn default_bottom_anchor() -> bool {
    true
}
fn default_paste_image_retention_hours() -> u32 {
    24
}
fn default_font_size() -> u32 {
    13
}

/// Clamp bounds for [`Config::font_size`]. Below ~6px xterm's glyph metrics
/// collapse and `fit()` starts computing absurd column counts; above ~40px a
/// pane can no longer hold a usable terminal.
pub const MIN_FONT_SIZE: u32 = 6;
pub const MAX_FONT_SIZE: u32 = 40;

impl Default for Config {
    fn default() -> Self {
        Self {
            version: CONFIG_VERSION,
            active_workspace: 1,
            shells: Vec::new(),
            workspaces: vec![Workspace::empty(1, "main")],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: default_font_size(),
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        }
    }
}

/// `color` when it is exactly `#rrggbb`, else empty.
fn hex_color_or_empty(color: String) -> String {
    let ok = color
        .strip_prefix('#')
        .is_some_and(|h| h.len() == 6 && h.bytes().all(|b| b.is_ascii_hexdigit()));
    if ok {
        color
    } else {
        String::new()
    }
}

impl Config {
    /// Return the workspace matching `id`, creating it if absent.
    pub fn workspace_mut(&mut self, id: u32) -> &mut Workspace {
        if let Some(idx) = self.workspaces.iter().position(|w| w.id == id) {
            &mut self.workspaces[idx]
        } else {
            self.workspaces
                .push(Workspace::empty(id, format!("workspace-{id}")));
            self.workspaces.last_mut().expect("just pushed")
        }
    }

    /// Return the workspace with id `active_workspace`, falling back to the
    /// first workspace if the active id is stale.
    pub fn active(&self) -> Option<&Workspace> {
        self.workspaces
            .iter()
            .find(|w| w.id == self.active_workspace)
            .or_else(|| self.workspaces.first())
    }

    /// Look up a cached shell profile by name.
    pub fn shell(&self, name: &str) -> Option<&ShellProfile> {
        self.shells.iter().find(|s| s.name == name)
    }

    /// The shell a pane with no explicit shell should run: the profile named
    /// by `default_shell` if it is still installed, else the first detected
    /// one. `None` while the shell cache is empty.
    pub fn resolved_default_shell(&self) -> Option<&str> {
        self.shell(&self.default_shell)
            .or_else(|| self.shells.first())
            .map(|s| s.name.as_str())
    }

    /// Append every profile in `detected` whose name is not cached yet and
    /// report whether any was. Existing entries keep their place and content,
    /// so `shells[0]` (the fallback default) and every pane's pinned shell
    /// name stay valid. Nothing is ever removed: a cached profile cannot be
    /// told from a hand-edited one, and a pane may be pinned to it. A no-op
    /// while `shells` is empty (the bootstrap detection owns that case).
    pub fn add_detected_shells(&mut self, detected: Vec<ShellProfile>) -> bool {
        if self.shells.is_empty() {
            return false;
        }
        let mut added = false;
        for profile in detected {
            if !self.shells.iter().any(|s| s.name == profile.name) {
                self.shells.push(profile);
                added = true;
            }
        }
        added
    }

    /// Replace the `""` shell sentinel on every terminal pane with
    /// [`Self::resolved_default_shell`], so a pane keeps the shell it first
    /// opened with instead of following a later `default_shell` change.
    /// Non-empty names (even ones no longer installed) and non-terminal panes
    /// are left alone; a no-op while `shells` is empty. Returns whether any
    /// pane changed.
    pub fn pin_pane_shells(&mut self) -> bool {
        let Some(name) = self.resolved_default_shell().map(str::to_owned) else {
            return false;
        };
        let mut changed = false;
        for ws in &mut self.workspaces {
            ws.for_each_pane_mut(&mut |pane| {
                if pane.pane_kind == PaneKind::Terminal && pane.shell.is_empty() {
                    pane.shell = name.clone();
                    changed = true;
                }
            });
        }
        changed
    }

    /// Apply layout / workspace updates from `incoming` onto `self`, treating
    /// `shells` as a backend-owned detection cache that `incoming` never
    /// touches. This stops a stale frontend snapshot (e.g. one captured before
    /// shell detection finished, or before the startup rescan added a shell)
    /// from clobbering the cache and breaking subsequent `spawn_pane` calls.
    pub fn merge_layouts_from(&mut self, incoming: Config) {
        self.version = incoming.version;
        self.active_workspace = incoming.active_workspace;
        self.workspaces = incoming.workspaces;
        // Plain user settings: the frontend owns these outright — it received
        // them at bootstrap and is the only thing that edits them — so they
        // have to be copied back or every save silently reverts the user's
        // choice to whatever was on disk at launch. `shells` below is an
        // exception, being a backend-owned detection cache.
        self.notify_on_bell = incoming.notify_on_bell;
        self.persist_scrollback = incoming.persist_scrollback;
        self.bottom_anchor = incoming.bottom_anchor;
        self.canvas_minimap = incoming.canvas_minimap;
        self.storage_alert_gb = incoming.storage_alert_gb;
        self.canvas_bg = incoming.canvas_bg;
        self.canvas_grid = incoming.canvas_grid;
        self.canvas_grid_color = incoming.canvas_grid_color;
        self.canvas_shadow = incoming.canvas_shadow;
        self.appearance = incoming.appearance;
        self.default_layout_mode = incoming.default_layout_mode;
        self.chat_ui = incoming.chat_ui;
        self.chat_default_agents = incoming.chat_default_agents;
        self.chat_color_user = hex_color_or_empty(incoming.chat_color_user);
        self.chat_color_agent = hex_color_or_empty(incoming.chat_color_agent);
        self.chat_color_command = hex_color_or_empty(incoming.chat_color_command);
        self.chat_color_code = hex_color_or_empty(incoming.chat_color_code);
        self.paste_image_retention_hours = incoming.paste_image_retention_hours;
        self.worktree_base_dir = incoming.worktree_base_dir;
        self.font_size = incoming.font_size;
        self.default_shell = incoming.default_shell;
        self.accounts = incoming.accounts;
        self.activity = incoming.activity;
        self.activity.digest_hour = self.activity.digest_hour.min(23);
        self.summarizer = incoming.summarizer;
        // `manager.work_root` is backend-owned and stays as it is.
        self.manager.agent = incoming.manager.agent;
        self.manager.flags = incoming.manager.flags;
        self.manager.workspace_id = incoming.manager.workspace_id;
        self.first_run_dismissed = incoming.first_run_dismissed;
        // Sanitized: invalid/duplicate ids dropped, and `url_hint` is never
        // taken from the frontend (the backend derives it from the secret URL).
        self.webhooks = crate::webhooks::sanitize_destinations(incoming.webhooks, &self.webhooks);
        // `remote` likewise (rule 19): enabling it, pairing a phone and
        // changing a phone's capability each go through a `remote_*` command.
        // `agent_tracking` is deliberately NOT copied, the other exception to
        // the rule above: it is backend-owned. `set_agent_tracking` flips it
        // in the same step that installs/removes the Claude Code hooks, so it
        // must mirror what is actually in settings.json. Copying a (possibly
        // stale) frontend snapshot here would let an unrelated layout save
        // turn tracking off while the hooks stay installed.
        // `agent_hook_port` likewise: the installed hooks' URL carries it.
        // `agent_hook_dirs` likewise: it records where the hooks really are.
        // `shells` likewise: backend-owned. The frontend only reads the list
        // (bootstrap / `detect_shells_cmd`) and never edits it, and the
        // startup rescan (`add_detected_shells`) grows it behind the
        // frontend's back, so adopting the frontend's older copy here would
        // silently drop a shell the rescan just found.
    }

    /// Overwrite each pane's `cwd` with the matching entry from `cwds`
    /// (keyed on pane id) if present. Panes not present in the map are left
    /// untouched, which means panes that never reported an OSC 7 cwd keep
    /// whatever they had in config (usually their initial spawn directory).
    pub fn patch_cwds(&mut self, cwds: &std::collections::HashMap<Uuid, String>) {
        for ws in &mut self.workspaces {
            ws.for_each_pane_mut(&mut |pane| {
                if let Some(cwd) = cwds.get(&pane.id) {
                    pane.cwd = Some(cwd.clone());
                }
            });
        }
    }

    /// Apply any schema migrations needed to bring an on-disk config up to
    /// the current [`CONFIG_VERSION`]. Called from `ConfigStore::load`.
    pub fn migrate(&mut self) {
        for ws in &mut self.workspaces {
            ws.view = ws.view.sanitized();
        }
        if self.version < CONFIG_VERSION {
            // Every historical schema bump so far has meant the cached
            // shell profile args were incompatible with the latest detector
            // output. Dropping the cache forces re-detection on the next
            // bootstrap, which is cheap and always correct.
            self.shells.clear();
            self.version = CONFIG_VERSION;
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub id: u32,
    pub name: String,
    pub root: LayoutNode,
    /// Default [`AccountProfile::id`] for this workspace's panes; empty = none
    /// (the tools keep their own default dirs). Rides along inside the
    /// workspaces list, so `merge_layouts_from` already carries it.
    #[serde(default)]
    pub account: String,
    /// Panel section this workspace is listed under; empty = uncategorised.
    /// Categories are just the names in use (no separate list).
    #[serde(default)]
    pub category: String,
    /// Pinned to the top "favourites" section (keeps its category).
    #[serde(default)]
    pub favorite: bool,
    /// Hidden in the panel's archive; its panes keep running.
    #[serde(default)]
    pub archived: bool,
    /// Resume the agents (Claude/Codex/...) the panes held when the workspace
    /// is first opened. Off: panes open a plain shell; the saved agent session
    /// records stay. Archiving turns it off; un-archiving does not turn it on.
    /// Rides along inside the workspaces list (`merge_layouts_from`).
    #[serde(default = "default_true")]
    pub auto_resume: bool,
    /// `""` (follow `Config::default_layout_mode`), `"canvas"` or `"split"`.
    /// Rides along inside the workspaces list, so `merge_layouts_from`
    /// already carries it.
    #[serde(default)]
    pub layout_mode: String,
    /// The split tree for split mode as JSON (`src/canvas/splitTree.ts`);
    /// empty = none stored yet. A plain string (rule 3).
    #[serde(default)]
    pub split_layout: String,
    /// Free-canvas panels. Once non-empty they ARE the workspace's panes and
    /// `root` is a frozen legacy tree that no Rust path touches any more.
    #[serde(default)]
    pub panels: Vec<CanvasPanel>,
    /// Agent-to-agent links drawn on the canvas.
    #[serde(default)]
    pub links: Vec<AgentLink>,
    /// Pan / zoom of the canvas.
    #[serde(default)]
    pub view: CanvasView,
}

/// One pane placed on a workspace's canvas. World units are CSS px at zoom 1.
/// `spec` is last so TOML writes the scalars before the `spec` sub-table.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CanvasPanel {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub z: u32,
    pub spec: PaneSpec,
}

fn default_storage_alert_gb() -> u32 {
    30
}

fn default_max_rounds() -> u32 {
    10
}

fn default_true() -> bool {
    true
}

/// A directed link between two agent panes (by pane id).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentLink {
    pub id: Uuid,
    pub from: Uuid,
    pub to: Uuid,
    /// Rounds per direction; 0 = no cap (a stored 0 must survive a reload,
    /// so the default applies only to a MISSING key).
    #[serde(default = "default_max_rounds")]
    pub max_rounds: u32,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Sent with every delivery along this link. Empty = none (rule 3: a String, not an Option).
    #[serde(default)]
    pub instruction: String,
}

/// Canvas pan (screen px) and zoom.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct CanvasView {
    pub pan_x: f64,
    pub pan_y: f64,
    pub zoom: f64,
}

impl Default for CanvasView {
    fn default() -> Self {
        Self {
            pan_x: 0.0,
            pan_y: 0.0,
            zoom: 1.0,
        }
    }
}

impl CanvasView {
    pub const ZOOM_MIN: f64 = 0.25;
    pub const ZOOM_MAX: f64 = 2.0;

    /// Non-finite components fall back to the default; zoom is clamped.
    pub fn sanitized(self) -> Self {
        let d = Self::default();
        let fin = |v: f64, fallback: f64| if v.is_finite() { v } else { fallback };
        Self {
            pan_x: fin(self.pan_x, d.pan_x),
            pan_y: fin(self.pan_y, d.pan_y),
            zoom: fin(self.zoom, d.zoom).clamp(Self::ZOOM_MIN, Self::ZOOM_MAX),
        }
    }
}

impl Workspace {
    pub fn empty(id: u32, name: impl Into<String>) -> Self {
        Self {
            id,
            name: name.into(),
            root: LayoutNode::Pane(PaneSpec::new_default()),
            account: String::new(),
            category: String::new(),
            favorite: false,
            archived: false,
            auto_resume: true,
            layout_mode: String::new(),
            split_layout: String::new(),
            panels: Vec::new(),
            links: Vec::new(),
            view: CanvasView::default(),
        }
    }

    /// Visit every pane spec mutably: the canvas panels once there are any,
    /// otherwise the legacy `root` tree (which is never touched afterwards).
    pub fn for_each_pane_mut(&mut self, visit: &mut dyn FnMut(&mut PaneSpec)) {
        if self.panels.is_empty() {
            self.root.for_each_pane_mut(visit);
        } else {
            for p in &mut self.panels {
                visit(&mut p.spec);
            }
        }
    }

    /// All pane specs: the canvas panels' specs if any, else the legacy
    /// tree in depth-first order.
    pub fn panes(&self) -> Vec<&PaneSpec> {
        if !self.panels.is_empty() {
            return self.panels.iter().map(|p| &p.spec).collect();
        }
        fn walk<'a>(node: &'a LayoutNode, out: &mut Vec<&'a PaneSpec>) {
            match node {
                LayoutNode::Pane(p) => out.push(p),
                LayoutNode::Split { a, b, .. } => {
                    walk(a, out);
                    walk(b, out);
                }
                LayoutNode::Tabs { children, .. } => {
                    for c in children {
                        walk(c, out);
                    }
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.root, &mut out);
        out
    }
}

/// Recursive layout tree. Tagged enum so TOML reads `kind = "split" | "pane"
/// | "tabs"`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
// PaneSpec has grown several string/optional fields (worktree, scrollback,
// etc.) and now trips clippy::large_enum_variant against the much smaller
// Split/Tabs variants. Boxing PaneSpec would ripple through every
// `LayoutNode::Pane(...)` construction/match across the crate for a
// pane-tree data model that isn't allocated in hot loops, so it's not worth
// the churn right now.
#[allow(clippy::large_enum_variant)]
pub enum LayoutNode {
    Pane(PaneSpec),
    Split {
        direction: SplitDir,
        /// Fraction of the container occupied by `a`. Clamped to [0.05, 0.95]
        /// on load.
        ratio: f32,
        a: Box<LayoutNode>,
        b: Box<LayoutNode>,
    },
    Tabs {
        /// Stable identity for the tab group. Needed because the group is the
        /// unit the UI addresses: the renderer caches one `PaneGroup` (and its
        /// HotKeyBar) per id across layout rebuilds, and the file dock's
        /// "one viewer tab per pane, reused" registry has to survive tabs
        /// being opened and closed around it — which keying on a member pane
        /// id cannot. Defaulted rather than optional, per the tagged-enum
        /// TOML caveat (CLAUDE.md rule 3); a node written without one gets a
        /// fresh id on load, which is harmless because the registry is
        /// runtime-only.
        #[serde(default = "default_tabs_id")]
        id: Uuid,
        active: usize,
        children: Vec<LayoutNode>,
    },
}

fn default_tabs_id() -> Uuid {
    Uuid::new_v4()
}

impl LayoutNode {
    /// Split this node by wrapping it in a new [`LayoutNode::Split`] with a
    /// fresh pane on the `b` side. Returns a reference to the newly added
    /// pane spec.
    pub fn split_with(&mut self, direction: SplitDir, new_pane: PaneSpec) {
        let taken = std::mem::replace(self, LayoutNode::Pane(PaneSpec::placeholder()));
        *self = LayoutNode::Split {
            direction,
            ratio: 0.5,
            a: Box::new(taken),
            b: Box::new(LayoutNode::Pane(new_pane)),
        };
    }

    /// Remove the pane with `id` from the tree. If removing a pane collapses a
    /// split to a single child, the split is replaced by that child. Returns
    /// `true` if the pane was found and removed.
    pub fn remove_pane(&mut self, id: Uuid) -> RemoveResult {
        match self {
            LayoutNode::Pane(p) => {
                if p.id == id {
                    RemoveResult::RemoveSelf
                } else {
                    RemoveResult::NotFound
                }
            }
            LayoutNode::Split { a, b, .. } => match a.remove_pane(id) {
                RemoveResult::RemoveSelf => {
                    let kept = std::mem::replace(b.as_mut(), LayoutNode::placeholder());
                    *self = kept;
                    RemoveResult::Removed
                }
                RemoveResult::Removed => RemoveResult::Removed,
                RemoveResult::NotFound => match b.remove_pane(id) {
                    RemoveResult::RemoveSelf => {
                        let kept = std::mem::replace(a.as_mut(), LayoutNode::placeholder());
                        *self = kept;
                        RemoveResult::Removed
                    }
                    other => other,
                },
            },
            LayoutNode::Tabs {
                children, active, ..
            } => {
                let mut found = RemoveResult::NotFound;
                let mut to_remove: Option<usize> = None;
                for (idx, c) in children.iter_mut().enumerate() {
                    match c.remove_pane(id) {
                        RemoveResult::RemoveSelf => {
                            to_remove = Some(idx);
                            found = RemoveResult::Removed;
                            break;
                        }
                        RemoveResult::Removed => {
                            found = RemoveResult::Removed;
                            break;
                        }
                        RemoveResult::NotFound => {}
                    }
                }
                if let Some(idx) = to_remove {
                    children.remove(idx);
                    if children.is_empty() {
                        return RemoveResult::RemoveSelf;
                    }
                    if *active >= children.len() {
                        *active = children.len() - 1;
                    }
                }
                found
            }
        }
    }

    /// Placeholder used during in-place tree surgery. Never persisted.
    pub(crate) fn placeholder() -> Self {
        LayoutNode::Pane(PaneSpec::placeholder())
    }

    /// Find a pane by id, returning a mutable reference.
    pub fn find_pane_mut(&mut self, id: Uuid) -> Option<&mut PaneSpec> {
        match self {
            LayoutNode::Pane(p) if p.id == id => Some(p),
            LayoutNode::Pane(_) => None,
            LayoutNode::Split { a, b, .. } => a.find_pane_mut(id).or_else(|| b.find_pane_mut(id)),
            LayoutNode::Tabs { children, .. } => {
                children.iter_mut().find_map(|c| c.find_pane_mut(id))
            }
        }
    }

    /// Apply `visit` to every pane in the subtree, depth-first.
    pub fn for_each_pane_mut(&mut self, visit: &mut dyn FnMut(&mut PaneSpec)) {
        match self {
            LayoutNode::Pane(p) => visit(p),
            LayoutNode::Split { a, b, .. } => {
                a.for_each_pane_mut(visit);
                b.for_each_pane_mut(visit);
            }
            LayoutNode::Tabs { children, .. } => {
                for c in children {
                    c.for_each_pane_mut(visit);
                }
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum RemoveResult {
    /// The caller should replace itself with the sibling.
    RemoveSelf,
    /// Pane was removed somewhere deeper; nothing else to do.
    Removed,
    /// Pane not present in this subtree.
    NotFound,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SplitDir {
    Horizontal,
    Vertical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum PaneKind {
    TokenUsage,
    #[default]
    Terminal,
    Browser,
    NativeBrowser,
    EmbeddedBrowser,
    /// A GUI file manager rendered by the frontend (`src/files/FilesPane.ts`).
    /// It has no PTY. The directory it shows is the pane's `cwd`.
    Files,
    /// A text editor rendered by the frontend (`src/editor/EditorPane.ts`).
    /// It has no PTY. The file it has open is the pane's `file_path`.
    Editor,
    /// A git log / branch / worktree view rendered by the frontend
    /// (`src/git/GitPane.ts`). It has no PTY. The repository is the one
    /// containing the pane's `cwd`.
    Git,
    /// A sticky memo rendered by the frontend (`src/note/NotePane.ts`). It
    /// has no PTY. Its text is the pane's `note_text`, its colour `note_color`.
    Note,
    /// A picture viewer rendered by the frontend (`src/image/ImagePane.ts`).
    /// It has no PTY. The image it shows is the pane's `file_path`.
    Image,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct HotKeyDef {
    pub label: String,
    /// Raw command string. For `batch = true`, newlines separate discrete
    /// lines sent one-by-one, each terminated with `\r`.
    pub command: String,
    #[serde(default)]
    pub batch: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PaneSpec {
    pub id: Uuid,
    #[serde(default)]
    pub title: Option<String>,
    /// Reference to a [`ShellProfile::name`]. The empty string is a sentinel
    /// ("the default shell") that `load_bootstrap` pins to a concrete name at
    /// boot via [`Config::pin_pane_shells`]; it only survives on non-terminal
    /// panes, or while no shells are detected.
    #[serde(default)]
    pub shell: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub startup_cmd: Option<String>,
    #[serde(default)]
    pub env: Vec<(String, String)>,
    /// Terminal vs Browser. Renamed from `kind` to avoid collision with the
    /// `LayoutNode` tag (also named `kind`) when the pane spec is flattened
    /// into the tagged enum.
    #[serde(default, rename = "pane_kind")]
    pub pane_kind: PaneKind,
    /// Target URL when `kind == Browser`. Ignored for terminal panes.
    #[serde(default)]
    pub url: Option<String>,
    /// User-defined HotKey buttons shown above terminal panes.
    #[serde(default)]
    pub hotkeys: Vec<HotKeyDef>,
    /// Custom background color for this pane (hex like "#1a2b3c", or "" for default).
    #[serde(default)]
    pub bg_color: String,
    /// Non-empty when this pane is rooted in a git worktree created by ymux.
    /// Holds the worktree directory; used to offer cleanup when the pane closes.
    #[serde(default)]
    pub worktree_path: String,
    /// Absolute path of the file an `Editor` pane has open. Empty = untitled
    /// (an editor pane restored with no file shows its empty state).
    /// A `String`, not an `Option<String>`: rule 3 — `Option<T>` inside a
    /// `#[serde(tag = "kind")]` tagged enum does not round-trip through TOML,
    /// and `PaneSpec` is flattened into `LayoutNode::Pane`.
    #[serde(default)]
    pub file_path: String,
    /// [`AccountProfile::id`] this terminal pane runs under. Empty = inherit
    /// the workspace's account; `accounts::ACCOUNT_NONE` = no account even if
    /// the workspace has one. A `String` for the tagged-enum TOML reason.
    #[serde(default)]
    pub account: String,
    /// Text of a `Note` pane (the frontend clips it to 20 000 chars). A
    /// `String` for the tagged-enum TOML reason (rule 3).
    #[serde(default)]
    pub note_text: String,
    /// Colour name of a `Note` pane (`yellow`, `orange`, ...); empty = yellow.
    #[serde(default)]
    pub note_color: String,
    /// For a browser pane showing a local HTML file through the preview
    /// server (rule 20): that file's path. The URL holds a per-run token, so
    /// it is not stored; on spawn the page asks `html_preview_open` for a new
    /// one. Empty = an ordinary browser pane. A `String` for rule 3.
    #[serde(default)]
    pub preview_path: String,
    /// How a terminal pane is shown when the chat view is on: "chat",
    /// "terminal" or empty (the agent's default). A `String` for rule 3.
    #[serde(default)]
    pub view_mode: String,
}

impl PaneSpec {
    pub fn new_default() -> Self {
        Self {
            id: Uuid::new_v4(),
            title: None,
            shell: String::new(),
            cwd: None,
            startup_cmd: None,
            env: Vec::new(),
            pane_kind: PaneKind::Terminal,
            url: None,
            hotkeys: Vec::new(),
            bg_color: String::new(),
            worktree_path: String::new(),
            file_path: String::new(),
            account: String::new(),
            note_text: String::new(),
            note_color: String::new(),
            preview_path: String::new(),
            view_mode: String::new(),
        }
    }

    /// An all-zero [`Uuid`] spec used only as a transient placeholder during
    /// in-place tree surgery. Never written to disk.
    pub(crate) fn placeholder() -> Self {
        Self {
            id: Uuid::nil(),
            title: None,
            shell: String::new(),
            cwd: None,
            startup_cmd: None,
            env: Vec::new(),
            pane_kind: PaneKind::Terminal,
            url: None,
            hotkeys: Vec::new(),
            bg_color: String::new(),
            worktree_path: String::new(),
            file_path: String::new(),
            account: String::new(),
            note_text: String::new(),
            note_color: String::new(),
            preview_path: String::new(),
            view_mode: String::new(),
        }
    }

    pub fn new_browser(url: impl Into<String>) -> Self {
        Self {
            id: Uuid::new_v4(),
            title: None,
            shell: String::new(),
            cwd: None,
            startup_cmd: None,
            env: Vec::new(),
            pane_kind: PaneKind::Browser,
            url: Some(url.into()),
            hotkeys: Vec::new(),
            bg_color: String::new(),
            worktree_path: String::new(),
            file_path: String::new(),
            account: String::new(),
            note_text: String::new(),
            note_color: String::new(),
            preview_path: String::new(),
            view_mode: String::new(),
        }
    }

    /// A files pane showing `cwd`. `None` lets the frontend open the home
    /// directory on first show.
    pub fn new_files(cwd: Option<String>) -> Self {
        Self {
            pane_kind: PaneKind::Files,
            cwd,
            ..Self::new_default()
        }
    }

    /// An editor pane with `path` open (empty = untitled).
    pub fn new_editor(path: impl Into<String>) -> Self {
        Self {
            pane_kind: PaneKind::Editor,
            file_path: path.into(),
            ..Self::new_default()
        }
    }

    /// A memo with `text` (empty colour = yellow).
    pub fn new_note(text: impl Into<String>) -> Self {
        Self {
            pane_kind: PaneKind::Note,
            note_text: text.into(),
            ..Self::new_default()
        }
    }

    /// A git pane on the repository containing `cwd`. `None` makes the
    /// frontend follow the active pane's directory from the start.
    pub fn new_git(cwd: Option<String>) -> Self {
        Self {
            pane_kind: PaneKind::Git,
            cwd,
            ..Self::new_default()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ShellProfile {
    pub name: String,
    pub executable: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    /// Environment variables injected into every PTY spawned from this
    /// profile, applied *before* the pane's own `PaneSpec::env` so a pane can
    /// still override them. This is how the macOS zsh profile points
    /// `ZDOTDIR` at ymux's shell-integration shim (see `shell::detect`) — the
    /// only portable way to get an OSC 7 hook into an interactive zsh without
    /// editing the user's own dotfiles.
    #[serde(default)]
    pub env: Vec<(String, String)>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pane_with_id(id: Uuid) -> LayoutNode {
        LayoutNode::Pane(PaneSpec {
            id,
            title: None,
            shell: String::new(),
            cwd: None,
            startup_cmd: None,
            env: Vec::new(),
            pane_kind: PaneKind::Terminal,
            url: None,
            hotkeys: Vec::new(),
            bg_color: String::new(),
            worktree_path: String::new(),
            file_path: String::new(),
            account: String::new(),
            note_text: String::new(),
            note_color: String::new(),
            preview_path: String::new(),
            view_mode: String::new(),
        })
    }

    #[test]
    fn split_wraps_existing_pane() {
        let a = Uuid::new_v4();
        let mut node = pane_with_id(a);
        node.split_with(SplitDir::Horizontal, PaneSpec::new_default());
        match node {
            LayoutNode::Split {
                direction,
                a: lhs,
                b: rhs,
                ratio,
            } => {
                assert_eq!(direction, SplitDir::Horizontal);
                assert!((ratio - 0.5).abs() < 1e-6);
                assert!(matches!(*lhs, LayoutNode::Pane(ref p) if p.id == a));
                assert!(matches!(*rhs, LayoutNode::Pane(_)));
            }
            _ => panic!("expected split"),
        }
    }

    #[test]
    fn remove_collapses_split() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let mut node = LayoutNode::Split {
            direction: SplitDir::Vertical,
            ratio: 0.5,
            a: Box::new(pane_with_id(a)),
            b: Box::new(pane_with_id(b)),
        };
        let result = node.remove_pane(a);
        assert_eq!(result, RemoveResult::Removed);
        match node {
            LayoutNode::Pane(p) => assert_eq!(p.id, b),
            _ => panic!("split should have collapsed"),
        }
    }

    #[test]
    fn remove_last_pane_signals_self_removal() {
        let a = Uuid::new_v4();
        let mut node = pane_with_id(a);
        let result = node.remove_pane(a);
        assert_eq!(result, RemoveResult::RemoveSelf);
    }

    #[test]
    fn remove_nonexistent_is_noop() {
        let a = Uuid::new_v4();
        let other = Uuid::new_v4();
        let mut node = pane_with_id(a);
        assert_eq!(node.remove_pane(other), RemoveResult::NotFound);
    }

    #[test]
    fn nested_split_removal_keeps_structure() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let c = Uuid::new_v4();
        let mut node = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(pane_with_id(a)),
            b: Box::new(LayoutNode::Split {
                direction: SplitDir::Vertical,
                ratio: 0.5,
                a: Box::new(pane_with_id(b)),
                b: Box::new(pane_with_id(c)),
            }),
        };
        assert_eq!(node.remove_pane(b), RemoveResult::Removed);
        // The inner split collapses to just `c`, so the outer split is now
        // (a | c).
        match node {
            LayoutNode::Split { a: lhs, b: rhs, .. } => {
                assert!(matches!(*lhs, LayoutNode::Pane(ref p) if p.id == a));
                assert!(matches!(*rhs, LayoutNode::Pane(ref p) if p.id == c));
            }
            _ => panic!("expected split"),
        }
    }

    #[test]
    fn workspace_panes_depth_first() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let c = Uuid::new_v4();
        let ws = Workspace {
            id: 1,
            name: "main".into(),
            account: String::new(),
            category: String::new(),
            favorite: false,
            archived: false,
            auto_resume: true,
            layout_mode: String::new(),
            split_layout: String::new(),
            panels: vec![],
            links: vec![],
            view: CanvasView::default(),
            root: LayoutNode::Split {
                direction: SplitDir::Horizontal,
                ratio: 0.5,
                a: Box::new(pane_with_id(a)),
                b: Box::new(LayoutNode::Split {
                    direction: SplitDir::Vertical,
                    ratio: 0.5,
                    a: Box::new(pane_with_id(b)),
                    b: Box::new(pane_with_id(c)),
                }),
            },
        };
        let ids: Vec<_> = ws.panes().iter().map(|p| p.id).collect();
        assert_eq!(ids, vec![a, b, c]);
    }

    #[test]
    fn config_toml_round_trip() {
        let mut cfg = Config::default();
        cfg.shells.push(ShellProfile {
            name: "PowerShell 7".into(),
            executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe".into(),
            args: vec!["-NoLogo".into()],
            icon: Some("pwsh".into()),
            color: None,
            env: Vec::new(),
        });
        let serialized = toml::to_string(&cfg).expect("serialize");
        let parsed: Config = toml::from_str(&serialized).expect("deserialize");
        assert_eq!(parsed.version, CONFIG_VERSION);
        assert_eq!(parsed.active_workspace, 1);
        assert_eq!(parsed.shells.len(), 1);
        assert_eq!(parsed.shells[0].name, "PowerShell 7");
        assert_eq!(parsed.workspaces.len(), 1);
    }

    #[test]
    fn notify_on_bell_defaults_true_when_absent() {
        let toml_str = "version = 5\nactive_workspace = 1\n";
        let parsed: Config = toml::from_str(toml_str).expect("deserialize");
        assert!(parsed.notify_on_bell);
    }

    #[test]
    fn persist_scrollback_defaults_true_when_absent() {
        let toml_str = "version = 5\nactive_workspace = 1\n";
        let parsed: Config = toml::from_str(toml_str).expect("deserialize");
        assert!(parsed.persist_scrollback);
    }

    #[test]
    fn bottom_anchor_defaults_true_when_absent() {
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert!(parsed.bottom_anchor);
    }

    #[test]
    fn bottom_anchor_roundtrips_false() {
        let config = Config {
            bottom_anchor: false,
            ..Config::default()
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert!(!loaded.bottom_anchor);
    }

    #[test]
    fn first_run_dismissed_absent_means_existing_user() {
        // A file written before the field existed: an existing user.
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert!(parsed.first_run_dismissed);
        // A new profile (no file) starts undismissed.
        assert!(!Config::default().first_run_dismissed);
    }

    #[test]
    fn first_run_dismissed_roundtrips_and_merges() {
        let fresh = Config::default();
        let text = toml::to_string_pretty(&fresh).expect("serialize");
        let loaded: Config = toml::from_str(&text).expect("deserialize");
        assert!(!loaded.first_run_dismissed);

        let mut backend = Config::default();
        backend.merge_layouts_from(Config {
            first_run_dismissed: true,
            ..Config::default()
        });
        assert!(backend.first_run_dismissed);
    }

    #[test]
    fn storage_alert_defaults_and_merges() {
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert_eq!(parsed.storage_alert_gb, 30);
        let mut backend = Config::default();
        backend.merge_layouts_from(Config {
            storage_alert_gb: 0,
            ..Config::default()
        });
        assert_eq!(backend.storage_alert_gb, 0);
    }

    #[test]
    fn canvas_minimap_defaults_true_when_absent() {
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert!(parsed.canvas_minimap);
    }

    #[test]
    fn canvas_minimap_roundtrips_false() {
        let config = Config {
            canvas_minimap: false,
            ..Config::default()
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert!(!loaded.canvas_minimap);
    }

    #[test]
    fn appearance_defaults_empty_roundtrips_and_merges() {
        let parsed: Config = toml::from_str("").unwrap();
        assert!(parsed.appearance.is_empty());
        let cfg = Config {
            appearance: "light".into(),
            ..Config::default()
        };
        let loaded: Config = toml::from_str(&toml::to_string_pretty(&cfg).unwrap()).unwrap();
        assert_eq!(loaded.appearance, "light");
        let mut backend = Config::default();
        backend.merge_layouts_from(cfg);
        assert_eq!(backend.appearance, "light");
        backend.merge_layouts_from(Config::default());
        assert!(backend.appearance.is_empty());
    }

    #[test]
    fn merge_layouts_carries_canvas_minimap() {
        let mut backend = Config::default();
        assert!(backend.canvas_minimap);
        backend.merge_layouts_from(Config {
            canvas_minimap: false,
            ..Config::default()
        });
        assert!(!backend.canvas_minimap);
        backend.merge_layouts_from(Config::default());
        assert!(backend.canvas_minimap);
    }

    #[test]
    fn canvas_colour_settings_default_and_roundtrip() {
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert!(parsed.canvas_bg.is_empty() && parsed.canvas_grid_color.is_empty());
        assert!(parsed.canvas_grid && parsed.canvas_shadow);
        let config = Config {
            canvas_bg: "#102030".into(),
            canvas_grid: false,
            canvas_grid_color: "#abcdef".into(),
            canvas_shadow: false,
            ..Config::default()
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert_eq!(loaded.canvas_bg, "#102030");
        assert!(!loaded.canvas_grid);
        assert_eq!(loaded.canvas_grid_color, "#abcdef");
        assert!(!loaded.canvas_shadow);
    }

    #[test]
    fn merge_layouts_carries_canvas_colour_settings() {
        let mut backend = Config::default();
        backend.merge_layouts_from(Config {
            canvas_bg: "#102030".into(),
            canvas_grid: false,
            canvas_grid_color: "#abcdef".into(),
            canvas_shadow: false,
            ..Config::default()
        });
        assert_eq!(backend.canvas_bg, "#102030");
        assert!(!backend.canvas_grid);
        assert_eq!(backend.canvas_grid_color, "#abcdef");
        assert!(!backend.canvas_shadow);
        backend.merge_layouts_from(Config::default());
        assert!(backend.canvas_bg.is_empty() && backend.canvas_grid && backend.canvas_shadow);
    }

    #[test]
    fn paste_image_retention_hours_defaults_to_24_when_absent() {
        let toml_str = "version = 5\nactive_workspace = 1\n";
        let parsed: Config = toml::from_str(toml_str).expect("deserialize");
        assert_eq!(parsed.paste_image_retention_hours, 24);
    }

    #[test]
    fn default_shell_defaults_to_empty_when_absent() {
        let toml_str = "version = 5\nactive_workspace = 1\n";
        let parsed: Config = toml::from_str(toml_str).expect("deserialize");
        assert_eq!(parsed.default_shell, "");
    }

    #[test]
    fn default_shell_toml_roundtrip() {
        let config = Config {
            font_size: 13,
            default_shell: "Git Bash".into(),
            ..Config::default()
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert_eq!(loaded.default_shell, "Git Bash");
    }

    /// The frontend is the only editor of the plain settings fields, so a save
    /// has to carry them back onto the backend copy. Before this, toggling
    /// "notify on bell" (or picking a default shell) looked like it worked and
    /// then reverted on the next launch.
    #[test]
    fn merge_layouts_carries_user_settings_back() {
        let mut backend = Config::default();
        let frontend_save = Config {
            notify_on_bell: false,
            persist_scrollback: false,
            bottom_anchor: false,
            paste_image_retention_hours: 72,
            worktree_base_dir: "D:\\wt".into(),
            font_size: 18,
            default_shell: "pwsh".into(),
            ..Config::default()
        };
        backend.merge_layouts_from(frontend_save);
        assert!(!backend.notify_on_bell);
        assert!(!backend.persist_scrollback);
        assert!(!backend.bottom_anchor);
        assert_eq!(backend.paste_image_retention_hours, 72);
        assert_eq!(backend.worktree_base_dir, "D:\\wt");
        assert_eq!(backend.font_size, 18);
        assert_eq!(backend.default_shell, "pwsh");
    }

    /// `agent_tracking` is backend-owned: `set_agent_tracking` flips it
    /// alongside installing/removing the hooks. A layout save carrying a
    /// stale frontend copy must not override it, or tracking silently turns
    /// off while the hooks stay installed (and vice versa).
    #[test]
    fn merge_layouts_does_not_carry_agent_tracking() {
        let mut backend = Config {
            agent_tracking: true,
            ..Config::default()
        };
        let stale_save = Config {
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            ..Config::default()
        };
        backend.merge_layouts_from(stale_save);
        assert!(backend.agent_tracking);

        let mut backend_off = Config::default();
        backend_off.merge_layouts_from(Config {
            agent_tracking: true,
            ..Config::default()
        });
        assert!(!backend_off.agent_tracking);
    }

    /// A config written before `font_size` existed must load with the default
    /// rather than 0, which would render an invisible terminal.
    #[test]
    fn font_size_defaults_when_absent() {
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert_eq!(parsed.font_size, 13);
    }

    #[test]
    fn font_size_roundtrips() {
        let config = Config {
            font_size: 20,
            ..Config::default()
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert_eq!(loaded.font_size, 20);
    }

    /// Hooks are written into another tool's settings file, so the setting
    /// must be opt-in: a config written before it existed loads as off.
    #[test]
    fn agent_tracking_defaults_off_when_absent() {
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert!(!parsed.agent_tracking);
    }

    #[test]
    fn activity_and_summarizer_default_when_absent() {
        let parsed: Config = toml::from_str("version = 9\n").expect("parse");
        assert_eq!(parsed.activity, ActivityConfig::default());
        assert!(!parsed.activity.enabled);
        assert_eq!(parsed.activity.retention_days, 14);
        assert_eq!(parsed.activity.max_total_mb, 200);
        assert!(!parsed.activity.record_prompts);
        assert_eq!(parsed.activity.report_dir, ".ymux/report");
        assert_eq!(parsed.activity.language, "en");
        assert_eq!(parsed.summarizer, SummarizerConfig::default());
        assert_eq!(parsed.summarizer.provider, "rule");
        assert_eq!(parsed.summarizer.endpoint, "http://127.0.0.1:11434");
        assert_eq!(parsed.summarizer.timeout_secs, 20);
        assert_eq!(parsed.summarizer.max_input_chars, 8000);
        assert!(!parsed.summarizer.allow_remote);
        // A partial table keeps the other fields at their defaults.
        let partial: Config =
            toml::from_str("[activity]\nenabled = true\n[summarizer]\nmodel = \"gemma3:1b\"\n")
                .expect("parse");
        assert!(partial.activity.enabled);
        assert_eq!(partial.activity.retention_days, 14);
        assert_eq!(partial.summarizer.model, "gemma3:1b");
        assert_eq!(partial.summarizer.provider, "rule");
    }

    #[test]
    fn activity_and_summarizer_roundtrip() {
        let config = Config {
            activity: ActivityConfig {
                enabled: true,
                retention_days: 3,
                max_total_mb: 50,
                record_prompts: true,
                report_dir: "out/report".into(),
                language: "ko".into(),
                digest_hour: 7,
            },
            summarizer: SummarizerConfig {
                provider: "ollama".into(),
                endpoint: "http://localhost:1234".into(),
                model: "gemma3:1b".into(),
                timeout_secs: 5,
                max_input_chars: 100,
                allow_remote: true,
            },
            ..Config::default()
        };
        let s = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&s).expect("parse");
        assert_eq!(loaded.activity, config.activity);
        assert_eq!(loaded.activity.digest_hour, 7);
        assert_eq!(loaded.summarizer, config.summarizer);
    }

    /// Unlike `agent_tracking`, these are plain user settings: a save from
    /// the frontend must stick (rule 11), or they revert on every restart.
    #[test]
    fn merge_layouts_sanitizes_webhooks_and_keeps_the_backend_hint() {
        use crate::webhooks::WebhookDestination;
        let id = uuid::Uuid::new_v4().to_string();
        let mut backend = Config {
            webhooks: vec![WebhookDestination {
                id: id.clone(),
                url_hint: "https://hooks.example.com".into(),
                ..Default::default()
            }],
            ..Config::default()
        };
        let incoming = Config {
            webhooks: vec![
                WebhookDestination {
                    id: id.clone(),
                    name: "Team".into(),
                    url_hint: "https://evil.example".into(),
                    ..Default::default()
                },
                WebhookDestination {
                    id: "../../x".into(),
                    ..Default::default()
                },
            ],
            ..Config::default()
        };
        backend.merge_layouts_from(incoming);
        assert_eq!(backend.webhooks.len(), 1);
        assert_eq!(backend.webhooks[0].name, "Team");
        assert_eq!(backend.webhooks[0].url_hint, "https://hooks.example.com");
    }

    #[test]
    fn webhooks_default_and_roundtrip_in_config_toml() {
        let parsed: Config = toml::from_str(
            "version = 9
",
        )
        .expect("parse");
        assert!(parsed.webhooks.is_empty());
        let c = Config {
            webhooks: vec![crate::webhooks::WebhookDestination {
                id: uuid::Uuid::new_v4().to_string(),
                name: "n".into(),
                attach_types: vec!["png".into()],
                ..Default::default()
            }],
            ..Config::default()
        };
        let s = toml::to_string_pretty(&c).expect("serialize");
        let loaded: Config = toml::from_str(&s).expect("parse");
        assert_eq!(loaded.webhooks, c.webhooks);
    }

    #[test]
    fn digest_settings_default_round_trip_and_merge() {
        use crate::webhooks::WebhookDestination;
        // An old config.toml has neither: off, 18:00.
        let old: Config = toml::from_str("version = 9\n").expect("parse");
        assert_eq!(old.activity.digest_hour, 18);
        let d: WebhookDestination = toml::from_str("id = \"x\"\n").expect("parse");
        assert!(!d.daily_digest);
        let id = uuid::Uuid::new_v4().to_string();
        let mut incoming = Config::default();
        incoming.activity.digest_hour = 99;
        incoming.webhooks = vec![WebhookDestination {
            id: id.clone(),
            daily_digest: true,
            ..Default::default()
        }];
        let mut backend = Config::default();
        backend.merge_layouts_from(incoming);
        assert_eq!(backend.activity.digest_hour, 23, "clamped");
        assert!(backend.webhooks[0].daily_digest, "a save must stick");
        let s = toml::to_string_pretty(&backend).expect("serialize");
        let loaded: Config = toml::from_str(&s).expect("parse");
        assert!(loaded.webhooks[0].daily_digest);
        assert_eq!(loaded.activity.digest_hour, 23);
    }

    #[test]
    fn merge_layouts_carries_activity_and_summarizer() {
        let mut backend = Config::default();
        let mut incoming = Config::default();
        incoming.activity.enabled = true;
        incoming.activity.report_dir = "r".into();
        incoming.summarizer.provider = "openai".into();
        incoming.summarizer.allow_remote = true;
        backend.merge_layouts_from(incoming);
        assert!(backend.activity.enabled);
        assert_eq!(backend.activity.report_dir, "r");
        assert_eq!(backend.summarizer.provider, "openai");
        assert!(backend.summarizer.allow_remote);
    }

    /// The hook receiver's port is backend-owned like `agent_tracking`: it is
    /// written into `~/.claude/settings.json`, so a stale frontend save must
    /// never move it away from the URL the installed hooks point at.
    #[test]
    fn merge_layouts_does_not_carry_agent_hook_port() {
        let mut backend = Config {
            agent_hook_port: 41234,
            ..Config::default()
        };
        backend.merge_layouts_from(Config {
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            ..Config::default()
        });
        assert_eq!(backend.agent_hook_port, 41234);
    }

    /// The set of dirs holding hooks is backend-owned like the port.
    #[test]
    fn merge_layouts_does_not_carry_agent_hook_dirs() {
        let mut backend = Config {
            agent_hook_dirs: vec!["/a/.claude".into()],
            ..Config::default()
        };
        backend.merge_layouts_from(Config {
            agent_hook_dirs: Vec::new(),
            ..Config::default()
        });
        assert_eq!(backend.agent_hook_dirs, vec!["/a/.claude".to_string()]);
        let mut other = Config::default();
        other.merge_layouts_from(Config {
            agent_hook_dirs: vec!["/b".into()],
            ..Config::default()
        });
        assert!(other.agent_hook_dirs.is_empty());
    }

    #[test]
    fn merge_layouts_does_not_carry_remote() {
        let device = RemoteDevice {
            id: "11111111-1111-4111-8111-111111111111".into(),
            name: "Phone".into(),
            pubkey: "pk".into(),
            cap: "respond".into(),
            added_ms: 5,
        };
        let mut backend = Config {
            remote: RemoteConfig {
                enabled: true,
                server_url: "https://r.example".into(),
                devices: vec![device.clone()],
                allow_manager: false,
                allow_start_agent: false,
                ..RemoteConfig::default()
            },
            ..Config::default()
        };
        // A stale (or hostile) frontend save with every remote field changed.
        backend.merge_layouts_from(Config {
            remote: RemoteConfig {
                enabled: false,
                allow_manager: true,
                allow_start_agent: true,
                server_url: "https://evil.example".into(),
                devices: vec![RemoteDevice {
                    cap: "prompt".into(),
                    ..device.clone()
                }],
                ..RemoteConfig::default()
            },
            ..Config::default()
        });
        assert!(backend.remote.enabled);
        // The manager switch is the backend's: a stale save never turns it on.
        assert!(!backend.remote.allow_manager);
        assert!(!backend.remote.allow_start_agent);
        assert_eq!(backend.remote.server_url, "https://r.example");
        assert_eq!(backend.remote.devices, vec![device]);
        // And an empty one cannot enable it either.
        let mut off = Config::default();
        off.merge_layouts_from(Config {
            remote: RemoteConfig {
                enabled: true,
                ..RemoteConfig::default()
            },
            ..Config::default()
        });
        assert!(!off.remote.enabled);
    }

    #[test]
    fn remote_config_defaults_and_toml_roundtrip() {
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert!(!parsed.remote.enabled);
        assert!(parsed.remote.notify_waiting);
        assert!(!parsed.remote.notify_done);
        assert!(parsed.remote.share_chat);
        assert!(parsed.remote.devices.is_empty());
        // A `[remote]` table written before `share_chat` existed still shares.
        let old: Config =
            toml::from_str("version = 7\n[remote]\nenabled = true\nnotify_done = true\n")
                .expect("parse");
        assert!(old.remote.enabled && old.remote.share_chat);
        let off: Config =
            toml::from_str("version = 7\n[remote]\nshare_chat = false\n").expect("parse");
        assert!(!off.remote.share_chat);
        // A picture cannot be redacted: sharing them is off unless chosen, and
        // a file written before the field existed stays off.
        assert!(!parsed.remote.share_images && !old.remote.share_images);
        let pics: Config =
            toml::from_str("version = 7\n[remote]\nshare_images = true\n").expect("parse");
        assert!(pics.remote.share_images && pics.remote.share_chat);
        // Uploads from a phone are off unless chosen too.
        assert!(!parsed.remote.accept_images && !old.remote.accept_images);
        let up: Config =
            toml::from_str("version = 7\n[remote]\naccept_images = true\n").expect("parse");
        assert!(up.remote.accept_images);
        // Files from a phone are off unless chosen, and imply pictures.
        assert!(!parsed.remote.accept_files && !old.remote.accept_files && !up.remote.accept_files);
        let files: Config =
            toml::from_str("version = 7\n[remote]\naccept_files = true\n").expect("parse");
        assert!(files.remote.accept_files);
        // Starting the manager from a phone is off unless chosen.
        assert!(!parsed.remote.allow_manager && !old.remote.allow_manager);
        let mgr: Config =
            toml::from_str("version = 7\n[remote]\nallow_manager = true\n").expect("parse");
        assert!(mgr.remote.allow_manager);
        // So is starting an agent in a bare terminal.
        assert!(!parsed.remote.allow_start_agent && !mgr.remote.allow_start_agent);
        let start: Config =
            toml::from_str("version = 7\n[remote]\nallow_start_agent = true\n").expect("parse");
        assert!(start.remote.allow_start_agent);
        let config = Config {
            remote: RemoteConfig {
                enabled: true,
                server_url: "https://r.example:8443/base".into(),
                desktop_id: "22222222-2222-4222-8222-222222222222".into(),
                name: "Desk".into(),
                notify_waiting: false,
                notify_done: true,
                share_chat: false,
                share_images: true,
                accept_images: true,
                accept_files: true,
                allow_manager: true,
                allow_start_agent: true,
                registered: true,
                devices: vec![
                    RemoteDevice {
                        id: "11111111-1111-4111-8111-111111111111".into(),
                        name: "Phone".into(),
                        pubkey: "BAAA".into(),
                        cap: "prompt".into(),
                        added_ms: 1_700_000_000_000,
                    },
                    RemoteDevice::default(),
                ],
            },
            ..Config::default()
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert_eq!(loaded.remote, config.remote);
    }

    #[test]
    fn accept_files_implies_accept_images() {
        assert_eq!(RemoteConfig::accepts(false, false), (false, false));
        assert_eq!(RemoteConfig::accepts(true, false), (true, false));
        assert_eq!(RemoteConfig::accepts(false, true), (true, true));
        assert_eq!(RemoteConfig::accepts(true, true), (true, true));
    }

    #[test]
    fn remote_effective_name_prefers_the_configured_one() {
        let named = RemoteConfig {
            name: "  Desk ".into(),
            ..RemoteConfig::default()
        };
        assert_eq!(named.effective_name(), "Desk");
        assert!(!RemoteConfig::default().effective_name().is_empty());
    }

    #[test]
    fn agent_hook_port_defaults_to_unset_and_roundtrips() {
        let parsed: Config = toml::from_str("version = 7\n").expect("parse");
        assert_eq!(parsed.agent_hook_port, 0);
        let config = Config {
            agent_hook_port: 41234,
            ..Config::default()
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert_eq!(loaded.agent_hook_port, 41234);
    }

    #[test]
    fn agent_tracking_roundtrips() {
        let config = Config {
            agent_tracking: true,
            ..Config::default()
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert!(loaded.agent_tracking);
    }

    #[test]
    fn max_workspaces_is_nine() {
        assert_eq!(MAX_WORKSPACES, 9);
    }

    fn shell_named(name: &str) -> ShellProfile {
        ShellProfile {
            name: name.into(),
            executable: format!("/bin/{name}"),
            args: vec![],
            icon: None,
            color: None,
            env: Vec::new(),
        }
    }

    #[test]
    fn add_detected_shells_appends_only_new_names_and_keeps_order() {
        let mut cfg = Config {
            shells: vec![shell_named("b"), shell_named("a")],
            ..Config::default()
        };
        let mut edited = shell_named("a");
        edited.args = vec!["--mine".into()];
        assert!(cfg.add_detected_shells(vec![edited, shell_named("c"), shell_named("b")]));
        let names: Vec<_> = cfg.shells.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["b", "a", "c"]);
        // An existing entry is not overwritten by the detected one.
        assert_eq!(cfg.shells[1], shell_named("a"));
        // Nothing new: reports false and changes nothing.
        assert!(!cfg.add_detected_shells(vec![shell_named("c")]));
        assert_eq!(cfg.shells.len(), 3);
    }

    #[test]
    fn add_detected_shells_leaves_an_empty_cache_to_bootstrap() {
        let mut cfg = Config::default();
        assert!(!cfg.add_detected_shells(vec![shell_named("a")]));
        assert!(cfg.shells.is_empty());
    }

    #[test]
    fn merge_layouts_preserves_shells_when_incoming_is_empty() {
        // Regression: a stale frontend snapshot saved with `shells: []` used
        // to wipe the backend's detected shell cache, breaking the next
        // spawn_pane call with "unknown shell profile".
        let mut backend = Config {
            version: CONFIG_VERSION,
            active_workspace: 1,
            shells: vec![ShellProfile {
                name: "Windows PowerShell".into(),
                executable: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe".into(),
                args: vec!["-NoLogo".into()],
                icon: None,
                color: None,
                env: Vec::new(),
            }],
            workspaces: vec![Workspace::empty(1, "main")],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: 13,
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        };
        let frontend_save = Config {
            version: CONFIG_VERSION,
            active_workspace: 2,
            shells: vec![],
            workspaces: vec![Workspace::empty(2, "two")],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: 13,
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        };
        backend.merge_layouts_from(frontend_save);
        assert_eq!(backend.active_workspace, 2);
        assert_eq!(backend.workspaces.len(), 1);
        assert_eq!(backend.workspaces[0].id, 2);
        // Crucial: shells survived.
        assert_eq!(backend.shells.len(), 1);
        assert_eq!(backend.shells[0].name, "Windows PowerShell");
    }

    #[test]
    fn patch_cwds_updates_matching_panes_only() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let mut cfg = Config {
            version: CONFIG_VERSION,
            active_workspace: 1,
            shells: vec![],
            workspaces: vec![Workspace {
                id: 1,
                name: "main".into(),
                account: String::new(),
                category: String::new(),
                favorite: false,
                archived: false,
                auto_resume: true,
                layout_mode: String::new(),
                split_layout: String::new(),
                panels: vec![],
                links: vec![],
                view: CanvasView::default(),
                root: LayoutNode::Split {
                    direction: SplitDir::Horizontal,
                    ratio: 0.5,
                    a: Box::new(LayoutNode::Pane(PaneSpec {
                        id: a,
                        title: None,
                        shell: "PowerShell 7".into(),
                        cwd: Some("C:\\old".into()),
                        startup_cmd: None,
                        env: vec![],
                        pane_kind: PaneKind::Terminal,
                        url: None,
                        hotkeys: vec![],
                        bg_color: String::new(),
                        worktree_path: String::new(),
                        file_path: String::new(),
                        account: String::new(),
                        note_text: String::new(),
                        note_color: String::new(),
                        preview_path: String::new(),
                        view_mode: String::new(),
                    })),
                    b: Box::new(LayoutNode::Pane(PaneSpec {
                        id: b,
                        title: None,
                        shell: "PowerShell 7".into(),
                        cwd: None,
                        startup_cmd: None,
                        env: vec![],
                        pane_kind: PaneKind::Terminal,
                        url: None,
                        hotkeys: vec![],
                        bg_color: String::new(),
                        worktree_path: String::new(),
                        file_path: String::new(),
                        account: String::new(),
                        note_text: String::new(),
                        note_color: String::new(),
                        preview_path: String::new(),
                        view_mode: String::new(),
                    })),
                },
            }],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: 13,
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        };
        let mut cwds = std::collections::HashMap::new();
        cwds.insert(a, "C:\\Users\\alice\\dev".to_string());
        // Note: no entry for `b` — it should remain untouched.
        cfg.patch_cwds(&cwds);

        let a_pane = cfg.workspaces[0].root.find_pane_mut(a).unwrap();
        assert_eq!(a_pane.cwd.as_deref(), Some("C:\\Users\\alice\\dev"));
        let b_pane = cfg.workspaces[0].root.find_pane_mut(b).unwrap();
        assert_eq!(b_pane.cwd, None);
    }

    #[test]
    fn migrate_v1_to_v2_clears_shells() {
        let mut cfg = Config {
            version: 1,
            active_workspace: 1,
            shells: vec![ShellProfile {
                name: "stale".into(),
                executable: "/stale".into(),
                args: vec!["-old".into()],
                icon: None,
                color: None,
                env: Vec::new(),
            }],
            workspaces: vec![Workspace::empty(1, "main")],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: 13,
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        };
        cfg.migrate();
        assert_eq!(cfg.version, CONFIG_VERSION);
        assert!(cfg.shells.is_empty(), "stale v1 shells should be cleared");
    }

    #[test]
    fn migrate_is_noop_on_current_version() {
        let mut cfg = Config::default();
        cfg.shells.push(ShellProfile {
            name: "keep".into(),
            executable: "/keep".into(),
            args: vec![],
            icon: None,
            color: None,
            env: Vec::new(),
        });
        cfg.migrate();
        assert_eq!(cfg.shells.len(), 1);
    }

    #[test]
    fn for_each_pane_mut_visits_all_panes() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let c = Uuid::new_v4();
        let mut node = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(pane_with_id(a)),
            b: Box::new(LayoutNode::Split {
                direction: SplitDir::Vertical,
                ratio: 0.5,
                a: Box::new(pane_with_id(b)),
                b: Box::new(pane_with_id(c)),
            }),
        };
        let mut visited = Vec::new();
        node.for_each_pane_mut(&mut |p| {
            visited.push(p.id);
            p.title = Some("visited".to_string());
        });
        assert_eq!(visited, vec![a, b, c]);
        // Mutation should have persisted.
        assert_eq!(
            node.find_pane_mut(a).unwrap().title.as_deref(),
            Some("visited")
        );
    }

    #[test]
    fn migrate_v3_to_v4_defaults_panes_to_terminal() {
        // v3 configs have no `pane_kind`, `url`, or `hotkeys` fields. Loading
        // them should default every pane to Terminal with no hotkeys.
        let toml_v3 = r#"
version = 3
active_workspace = 1

[[workspaces]]
id = 1
name = "main"

[workspaces.root]
kind = "pane"
id = "00000000-0000-0000-0000-000000000001"
shell = "PowerShell 7"
"#;
        let mut cfg: Config = toml::from_str(toml_v3).expect("parse v3");
        cfg.migrate();
        assert_eq!(cfg.version, CONFIG_VERSION);
        let pane = cfg.workspaces[0].panes()[0];
        assert_eq!(pane.pane_kind, PaneKind::Terminal);
        assert!(pane.url.is_none());
        assert!(pane.hotkeys.is_empty());
    }

    #[test]
    fn browser_pane_round_trips_through_toml() {
        // The `LayoutNode` tag `kind` and the `PaneSpec.pane_kind` field must
        // coexist without collision — `pane_kind` is explicitly renamed for
        // exactly this reason.
        let mut cfg = Config::default();
        cfg.workspaces[0].root = LayoutNode::Pane(PaneSpec::new_browser("https://example.com"));
        let serialized = toml::to_string(&cfg).expect("serialize");
        let parsed: Config = toml::from_str(&serialized).expect("deserialize");
        let pane = parsed.workspaces[0].panes()[0];
        assert_eq!(pane.pane_kind, PaneKind::Browser);
        assert_eq!(pane.url.as_deref(), Some("https://example.com"));
    }

    #[test]
    fn hotkey_def_serde_round_trip() {
        let spec = PaneSpec {
            hotkeys: vec![
                HotKeyDef {
                    label: "git status".into(),
                    command: "git status".into(),
                    batch: false,
                },
                HotKeyDef {
                    label: "pull+install".into(),
                    command: "git pull\npnpm install".into(),
                    batch: true,
                },
            ],
            ..PaneSpec::new_default()
        };
        let toml_str = toml::to_string(&spec).expect("serialize");
        let parsed: PaneSpec = toml::from_str(&toml_str).expect("deserialize");
        assert_eq!(parsed.hotkeys.len(), 2);
        assert_eq!(parsed.hotkeys[0].label, "git status");
        assert!(!parsed.hotkeys[0].batch);
        assert!(parsed.hotkeys[1].batch);
    }

    #[test]
    fn merge_layouts_never_adopts_the_frontends_shells() {
        let mut backend = Config {
            version: CONFIG_VERSION,
            active_workspace: 1,
            shells: vec![ShellProfile {
                name: "old".into(),
                executable: "/old".into(),
                args: vec![],
                icon: None,
                color: None,
                env: Vec::new(),
            }],
            workspaces: vec![Workspace::empty(1, "main")],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: 13,
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        };
        let frontend_save = Config {
            version: CONFIG_VERSION,
            active_workspace: 1,
            shells: vec![
                ShellProfile {
                    name: "new-a".into(),
                    executable: "/a".into(),
                    args: vec![],
                    icon: None,
                    color: None,
                    env: Vec::new(),
                },
                ShellProfile {
                    name: "new-b".into(),
                    executable: "/b".into(),
                    args: vec![],
                    icon: None,
                    color: None,
                    env: Vec::new(),
                },
            ],
            workspaces: vec![Workspace::empty(1, "main")],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: 13,
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        };
        backend.merge_layouts_from(frontend_save);
        // Backend-owned: a stale frontend copy must not clobber it.
        assert_eq!(backend.shells.len(), 1);
        assert_eq!(backend.shells[0].name, "old");
    }

    /// Regression: bg_color must survive a full Config → TOML → Config round-trip.
    /// This caught the Option<String> deserialization bug in tagged enums.
    #[test]
    fn bg_color_toml_roundtrip() {
        let mut config = Config::default();
        let ws = config.workspace_mut(1);
        if let LayoutNode::Pane(ref mut p) = ws.root {
            p.bg_color = "#5b6e86".to_string();
        }
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        assert!(
            toml_str.contains("bg_color = \"#5b6e86\""),
            "TOML must contain bg_color"
        );
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let pane = loaded.workspaces[0].panes()[0];
        assert_eq!(pane.bg_color, "#5b6e86", "bg_color lost in round-trip");
    }

    /// Verify that all PaneSpec fields survive TOML round-trip (catches
    /// the "forgot to add new field" class of bugs).
    #[test]
    fn panespec_all_fields_roundtrip() {
        let spec = PaneSpec {
            id: Uuid::new_v4(),
            title: Some("test".into()),
            shell: "pwsh".into(),
            cwd: Some("C:\\Users".into()),
            startup_cmd: Some("echo hi".into()),
            env: vec![("FOO".into(), "bar".into())],
            pane_kind: PaneKind::Terminal,
            url: None,
            hotkeys: vec![HotKeyDef {
                label: "build".into(),
                command: "cargo build".into(),
                batch: true,
            }],
            bg_color: "#1a2b3c".to_string(),
            worktree_path: "C:\\wt\\agent-1".to_string(),
            file_path: "C:\\src\\작업\\main.rs".to_string(),
            account: "acc1".to_string(),
            note_text: "한글 memo\nline two \"quoted\"".to_string(),
            note_color: "pink".to_string(),
            preview_path: "C:\\site\\한글 index.html".to_string(),
            view_mode: "chat".to_string(),
        };
        let config = Config {
            version: CONFIG_VERSION,
            active_workspace: 1,
            shells: vec![],
            workspaces: vec![Workspace {
                id: 1,
                name: "test".into(),
                account: String::new(),
                category: String::new(),
                favorite: false,
                archived: false,
                auto_resume: true,
                layout_mode: String::new(),
                split_layout: String::new(),
                panels: vec![],
                links: vec![],
                view: CanvasView::default(),
                root: LayoutNode::Pane(spec.clone()),
            }],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: 13,
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let loaded_spec = loaded.workspaces[0].panes()[0];

        assert_eq!(loaded_spec.id, spec.id);
        assert_eq!(loaded_spec.title, spec.title);
        assert_eq!(loaded_spec.shell, spec.shell);
        assert_eq!(loaded_spec.cwd, spec.cwd);
        assert_eq!(loaded_spec.startup_cmd, spec.startup_cmd);
        assert_eq!(loaded_spec.env, spec.env);
        assert_eq!(loaded_spec.hotkeys.len(), 1);
        assert_eq!(loaded_spec.hotkeys[0].label, "build");
        assert!(loaded_spec.hotkeys[0].batch);
        assert_eq!(loaded_spec.note_text, spec.note_text);
        assert_eq!(loaded_spec.note_color, "pink");
        assert_eq!(loaded_spec.preview_path, "C:\\site\\한글 index.html");
        assert_eq!(loaded_spec.bg_color, "#1a2b3c");
        assert_eq!(loaded_spec.worktree_path, "C:\\wt\\agent-1");
        assert_eq!(loaded_spec.file_path, "C:\\src\\작업\\main.rs");
        assert_eq!(loaded_spec.account, "acc1");
        assert_eq!(loaded_spec.view_mode, "chat");
    }

    #[test]
    fn chat_view_settings_roundtrip_and_survive_a_frontend_save() {
        let old: Config = toml::from_str("version = 7").expect("parse");
        assert!(!old.chat_ui && old.chat_default_agents.is_empty());
        let page = Config {
            chat_ui: true,
            chat_default_agents: vec!["claude".into(), "agy".into()],
            ..Config::default()
        };
        let text = toml::to_string_pretty(&page).expect("serialize");
        let loaded: Config = toml::from_str(&text).expect("deserialize");
        assert!(loaded.chat_ui);
        assert_eq!(loaded.chat_default_agents, page.chat_default_agents);
        let mut backend = Config::default();
        backend.merge_layouts_from(loaded);
        assert!(backend.chat_ui);
        assert_eq!(backend.chat_default_agents, page.chat_default_agents);
    }

    #[test]
    fn chat_colors_roundtrip_merge_and_default() {
        let old: Config = toml::from_str("version = 1\nactive_workspace = 1\nworkspaces = []\n")
            .expect("a file from before the colours");
        assert_eq!(old.chat_color_user, "");
        let page = Config {
            chat_color_user: "#A1b2C3".into(),
            chat_color_agent: "#000000".into(),
            chat_color_command: "#ffffff".into(),
            chat_color_code: "#123abc".into(),
            ..Config::default()
        };
        let text = toml::to_string_pretty(&page).expect("serialize");
        let loaded: Config = toml::from_str(&text).expect("deserialize");
        let mut backend = Config::default();
        backend.merge_layouts_from(loaded);
        assert_eq!(backend.chat_color_user, "#A1b2C3");
        assert_eq!(backend.chat_color_agent, "#000000");
        assert_eq!(backend.chat_color_command, "#ffffff");
        assert_eq!(backend.chat_color_code, "#123abc");
        for bad in ["red", "#fff", "#gggggg", "123456", "#1234567", "#12345;"] {
            backend.merge_layouts_from(Config {
                chat_color_code: bad.into(),
                ..page.clone()
            });
            assert_eq!(backend.chat_color_code, "", "{bad}");
        }
    }

    /// `Config.accounts` and `Workspace.account` survive TOML, a pane's
    /// `account` survives nested in a split and a tab group (rule 3's tagged
    /// enum shapes), and files written before the fields existed still load.
    #[test]
    fn accounts_roundtrip_through_toml() {
        let mut cfg = Config {
            accounts: vec![
                AccountProfile {
                    id: "a1b2c3d4".into(),
                    name: "Work".into(),
                    claude_config_dir: "~/.claude-work".into(),
                    codex_home: "D:\\codex\\work".into(),
                    color: "#ff8800".into(),
                },
                AccountProfile {
                    id: "e5f6a7b8".into(),
                    name: "Personal".into(),
                    ..AccountProfile::default()
                },
            ],
            ..Config::default()
        };
        let ws = cfg.workspace_mut(1);
        ws.account = "a1b2c3d4".into();
        let pane = PaneSpec {
            account: "e5f6a7b8".into(),
            ..PaneSpec::new_default()
        };
        ws.root = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(LayoutNode::Pane(PaneSpec::new_default())),
            b: Box::new(LayoutNode::Tabs {
                id: Uuid::new_v4(),
                active: 0,
                children: vec![LayoutNode::Pane(pane)],
            }),
        };
        let toml_str = toml::to_string_pretty(&cfg).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert_eq!(loaded.accounts, cfg.accounts);
        assert_eq!(loaded.workspaces[0].account, "a1b2c3d4");
        let panes = loaded.workspaces[0].panes();
        assert_eq!(panes[0].account, "");
        assert_eq!(panes[1].account, "e5f6a7b8");

        let legacy: Config = toml::from_str(
            "version = 11\nactive_workspace = 1\n\n[[workspaces]]\nid = 1\nname = \"m\"\n\n[workspaces.root]\nkind = \"pane\"\nid = \"00000000-0000-0000-0000-000000000001\"\n",
        )
        .expect("legacy config loads");
        assert!(legacy.accounts.is_empty());
        assert_eq!(legacy.workspaces[0].account, "");
        assert_eq!(legacy.workspaces[0].panes()[0].account, "");
    }

    /// Rule 11: `accounts` is a plain user setting, so a layout save must
    /// carry it (and drop deleted ones) instead of reverting it on restart.
    #[test]
    fn merge_layouts_copies_accounts() {
        let acct = |id: &str| AccountProfile {
            id: id.into(),
            name: id.into(),
            ..AccountProfile::default()
        };
        let mut backend = Config {
            accounts: vec![acct("old")],
            ..Config::default()
        };
        let mut incoming = Config {
            accounts: vec![acct("one"), acct("two")],
            ..Config::default()
        };
        incoming.workspace_mut(1).account = "one".into();
        backend.merge_layouts_from(incoming);
        assert_eq!(
            backend
                .accounts
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
        assert_eq!(backend.workspaces[0].account, "one");

        backend.merge_layouts_from(Config::default());
        assert!(backend.accounts.is_empty());
    }

    /// An editor pane keeps its kind and its file through TOML, nested in a
    /// split *and* in a tab group — rule 3's two tagged-enum shapes. The
    /// file is the editor pane's only persisted state (spec §0.2); losing it
    /// reopens the pane empty.
    #[test]
    fn editor_pane_kind_and_file_path_roundtrip_nested() {
        let split = PaneSpec::new_editor("D:\\작업\\src\\lib.rs");
        let in_tabs = PaneSpec::new_editor("/home/me/notes.md");
        let untitled = PaneSpec::new_editor("");
        let mut config = Config::default();
        config.workspaces[0].root = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(LayoutNode::Pane(split.clone())),
            b: Box::new(LayoutNode::Tabs {
                id: Uuid::new_v4(),
                active: 1,
                children: vec![
                    LayoutNode::Pane(PaneSpec::new_default()),
                    LayoutNode::Pane(in_tabs.clone()),
                    LayoutNode::Pane(untitled.clone()),
                ],
            }),
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        assert!(toml_str.contains("pane_kind = \"editor\""), "{toml_str}");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let panes = loaded.workspaces[0].panes();
        let find = |id: Uuid| *panes.iter().find(|p| p.id == id).unwrap();
        assert_eq!(find(split.id).pane_kind, PaneKind::Editor);
        assert_eq!(find(split.id).file_path, "D:\\작업\\src\\lib.rs");
        assert_eq!(find(in_tabs.id).pane_kind, PaneKind::Editor);
        assert_eq!(find(in_tabs.id).file_path, "/home/me/notes.md");
        assert_eq!(find(untitled.id).file_path, "");
    }

    /// An image pane keeps its kind and file, and a browser pane its
    /// `preview_path`, through TOML; an old config without the field loads.
    #[test]
    fn image_kind_and_preview_path_roundtrip() {
        let mut config = Config::default();
        let ws = config.workspace_mut(1);
        if let LayoutNode::Pane(ref mut p) = ws.root {
            p.pane_kind = PaneKind::Image;
            p.file_path = "D:\\사진\\a.png".to_string();
            p.preview_path = "D:\\site\\index.html".to_string();
        }
        let text = toml::to_string_pretty(&config).unwrap();
        let loaded: Config = toml::from_str(&text).unwrap();
        let p = &loaded.workspaces[0].panes()[0];
        assert_eq!(p.pane_kind, PaneKind::Image);
        assert_eq!(p.file_path, "D:\\사진\\a.png");
        assert_eq!(p.preview_path, "D:\\site\\index.html");

        let old: String = text
            .lines()
            .filter(|l| !l.trim_start().starts_with("preview_path"))
            .collect::<Vec<_>>()
            .join("\n");
        let loaded: Config = toml::from_str(&old).unwrap();
        assert_eq!(loaded.workspaces[0].panes()[0].preview_path, "");
    }

    /// A config written before `file_path` existed loads with it empty.
    #[test]
    fn file_path_defaults_to_empty_for_old_configs() {
        let config = Config::default();
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let stripped: String = toml_str
            .lines()
            .filter(|l| !l.trim_start().starts_with("file_path"))
            .map(|l| format!("{l}\n"))
            .collect();
        let loaded: Config = toml::from_str(&stripped).expect("deserialize");
        assert_eq!(loaded.workspaces[0].panes()[0].file_path, "");
    }

    /// Token monitoring keeps its kind and empty shell through nested layouts.
    #[test]
    fn token_usage_pane_roundtrip_nested() {
        let mut monitor = PaneSpec::new_default();
        monitor.pane_kind = PaneKind::TokenUsage;
        monitor.shell.clear();
        let mut in_tabs = PaneSpec::new_default();
        in_tabs.pane_kind = PaneKind::TokenUsage;
        in_tabs.shell.clear();
        let mut config = Config::default();
        config.workspaces[0].root = LayoutNode::Split {
            direction: SplitDir::Vertical,
            ratio: 0.4,
            a: Box::new(LayoutNode::Pane(monitor.clone())),
            b: Box::new(LayoutNode::Tabs {
                id: Uuid::new_v4(),
                active: 1,
                children: vec![
                    LayoutNode::Pane(PaneSpec::new_default()),
                    LayoutNode::Pane(in_tabs.clone()),
                ],
            }),
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        assert!(
            toml_str.contains("pane_kind = \"token_usage\""),
            "{toml_str}"
        );
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let panes = loaded.workspaces[0].panes();
        let a = panes.iter().find(|p| p.id == monitor.id).unwrap();
        let b = panes.iter().find(|p| p.id == in_tabs.id).unwrap();
        assert_eq!(a.pane_kind, PaneKind::TokenUsage);
        assert!(a.shell.is_empty());
        assert_eq!(b.pane_kind, PaneKind::TokenUsage);
        assert!(b.shell.is_empty());
    }

    /// A memo keeps its kind, text (multi-line, quotes, non-ASCII) and colour
    /// through TOML, nested in a split and in a canvas panel.
    #[test]
    fn note_pane_roundtrip_nested() {
        let mut note = PaneSpec::new_note("한글 memo\nline two \"quoted\"\n\ttab");
        note.note_color = "green".into();
        let in_tabs = PaneSpec::new_note("");
        let mut config = Config::default();
        config.workspaces[0].root = LayoutNode::Split {
            direction: SplitDir::Vertical,
            ratio: 0.4,
            a: Box::new(LayoutNode::Pane(note.clone())),
            b: Box::new(LayoutNode::Tabs {
                id: Uuid::new_v4(),
                active: 0,
                children: vec![LayoutNode::Pane(in_tabs.clone())],
            }),
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        assert!(toml_str.contains("pane_kind = \"note\""), "{toml_str}");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let panes = loaded.workspaces[0].panes();
        let a = panes.iter().find(|p| p.id == note.id).unwrap();
        assert_eq!(a.pane_kind, PaneKind::Note);
        assert_eq!(a.note_text, note.note_text);
        assert_eq!(a.note_color, "green");
        let b = panes.iter().find(|p| p.id == in_tabs.id).unwrap();
        assert_eq!(b.pane_kind, PaneKind::Note);
        assert!(b.note_text.is_empty() && b.note_color.is_empty());

        let mut on_canvas = loaded;
        on_canvas.workspaces[0].panels = vec![CanvasPanel {
            x: 1.0,
            y: 2.0,
            w: 300.0,
            h: 200.0,
            z: 1,
            spec: note.clone(),
        }];
        let toml_str = toml::to_string_pretty(&on_canvas).expect("serialize");
        let again: Config = toml::from_str(&toml_str).expect("deserialize");
        let panel = &again.workspaces[0].panels[0].spec;
        assert_eq!(panel.pane_kind, PaneKind::Note);
        assert_eq!(panel.note_text, note.note_text);
        assert_eq!(panel.note_color, "green");
    }

    #[test]
    fn git_pane_kind_and_cwd_roundtrip_nested() {
        let git = PaneSpec::new_git(Some("D:\\작업\\ymux".into()));
        let in_tabs = PaneSpec::new_git(None);
        let mut config = Config::default();
        config.workspaces[0].root = LayoutNode::Split {
            direction: SplitDir::Vertical,
            ratio: 0.4,
            a: Box::new(LayoutNode::Pane(git.clone())),
            b: Box::new(LayoutNode::Tabs {
                id: Uuid::new_v4(),
                active: 1,
                children: vec![
                    LayoutNode::Pane(PaneSpec::new_default()),
                    LayoutNode::Pane(in_tabs.clone()),
                ],
            }),
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        assert!(toml_str.contains("pane_kind = \"git\""), "{toml_str}");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let panes = loaded.workspaces[0].panes();
        let a = panes.iter().find(|p| p.id == git.id).unwrap();
        let b = panes.iter().find(|p| p.id == in_tabs.id).unwrap();
        assert_eq!(a.pane_kind, PaneKind::Git);
        assert_eq!(a.cwd.as_deref(), Some("D:\\작업\\ymux"));
        assert_eq!(b.pane_kind, PaneKind::Git);
        assert_eq!(b.cwd, None);
    }

    /// A files pane keeps its kind and its directory (`cwd`) through TOML,
    /// nested in a split *and* in a tab group: the two tagged-enum shapes
    /// rule 3 warns about. The directory is the files pane's only state.
    #[test]
    fn files_pane_kind_and_cwd_roundtrip_nested() {
        let files = PaneSpec::new_files(Some("D:\\작업\\src".into()));
        let in_tabs = PaneSpec::new_files(Some("/home/me".into()));
        let mut config = Config::default();
        config.workspaces[0].root = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(LayoutNode::Pane(files.clone())),
            b: Box::new(LayoutNode::Tabs {
                id: Uuid::new_v4(),
                active: 0,
                children: vec![
                    LayoutNode::Pane(in_tabs.clone()),
                    LayoutNode::Pane(PaneSpec::new_default()),
                ],
            }),
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        assert!(toml_str.contains("pane_kind = \"files\""), "{toml_str}");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let panes = loaded.workspaces[0].panes();
        let a = panes.iter().find(|p| p.id == files.id).unwrap();
        let b = panes.iter().find(|p| p.id == in_tabs.id).unwrap();
        assert_eq!(a.pane_kind, PaneKind::Files);
        assert_eq!(a.cwd.as_deref(), Some("D:\\작업\\src"));
        assert_eq!(b.pane_kind, PaneKind::Files);
        assert_eq!(b.cwd.as_deref(), Some("/home/me"));
    }

    /// `cwd` and `title` must survive the round-trip for a pane nested inside
    /// a split, not just for a lone root pane.
    ///
    /// This is the shape that actually matters — the moment you split, every
    /// pane lives under `LayoutNode::Split`, and `LayoutNode` is a
    /// `#[serde(tag = "kind")]` enum, which is the construct the TOML caveat
    /// in CLAUDE.md warns about for `Option<T>`. "Reopen where you left off"
    /// is exactly `cwd` making it back out of this file.
    #[test]
    fn nested_pane_cwd_and_title_roundtrip() {
        let mut a = PaneSpec::new_default();
        a.cwd = Some("/Users/alice/projects".into());
        a.title = Some("build".into());
        let mut b = PaneSpec::new_default();
        b.cwd = Some("/tmp".into());

        let mut config = Config::default();
        config.workspaces[0].root = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(LayoutNode::Pane(a.clone())),
            b: Box::new(LayoutNode::Split {
                direction: SplitDir::Vertical,
                ratio: 0.5,
                a: Box::new(LayoutNode::Pane(b.clone())),
                b: Box::new(LayoutNode::Pane(PaneSpec::new_default())),
            }),
        };

        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let panes = loaded.workspaces[0].panes();
        assert_eq!(panes.len(), 3);
        assert_eq!(panes[0].cwd.as_deref(), Some("/Users/alice/projects"));
        assert_eq!(panes[0].title.as_deref(), Some("build"));
        assert_eq!(panes[1].cwd.as_deref(), Some("/tmp"));
        assert_eq!(panes[2].cwd, None);
    }

    /// Regression: worktree_path must survive a full Config → TOML → Config
    /// round-trip, mirroring the bg_color coverage above.
    #[test]
    fn panespec_worktree_field_roundtrip() {
        let mut config = Config::default();
        let ws = config.workspace_mut(1);
        if let LayoutNode::Pane(ref mut p) = ws.root {
            p.worktree_path = "C:\\wt\\agent-1".to_string();
        }
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        // The toml crate's pretty printer emits TOML literal strings (single
        // quotes) for values containing backslashes, so no escaping needed.
        assert!(toml_str.contains("worktree_path = 'C:\\wt\\agent-1'"));
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        assert_eq!(
            loaded.workspaces[0].panes()[0].worktree_path,
            "C:\\wt\\agent-1"
        );
    }

    /// Empty bg_color (default) must round-trip as empty string, not disappear.
    #[test]
    fn empty_bg_color_roundtrip() {
        let config = Config::default();
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let pane = loaded.workspaces[0].panes()[0];
        assert_eq!(pane.bg_color, "", "empty bg_color must stay empty");
    }

    /// Empty worktree_path (default) must round-trip as empty string, not disappear.
    #[test]
    fn empty_worktree_path_roundtrip() {
        let config = Config::default();
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let pane = loaded.workspaces[0].panes()[0];
        assert_eq!(
            pane.worktree_path, "",
            "empty worktree_path must stay empty"
        );
    }

    /// Split layout with mixed bg_color values must preserve each pane's color.
    #[test]
    fn split_layout_bg_color_roundtrip() {
        let a = Uuid::new_v4();
        let b = Uuid::new_v4();
        let config = Config {
            version: CONFIG_VERSION,
            active_workspace: 1,
            shells: vec![],
            workspaces: vec![Workspace {
                id: 1,
                name: "main".into(),
                account: String::new(),
                category: String::new(),
                favorite: false,
                archived: false,
                auto_resume: true,
                layout_mode: String::new(),
                split_layout: String::new(),
                panels: vec![],
                links: vec![],
                view: CanvasView::default(),
                root: LayoutNode::Split {
                    direction: SplitDir::Horizontal,
                    ratio: 0.5,
                    a: Box::new(LayoutNode::Pane(PaneSpec {
                        id: a,
                        bg_color: "#ff0000".to_string(),
                        ..PaneSpec::new_default()
                    })),
                    b: Box::new(LayoutNode::Pane(PaneSpec {
                        id: b,
                        bg_color: String::new(),
                        ..PaneSpec::new_default()
                    })),
                },
            }],
            notify_on_bell: true,
            persist_scrollback: true,
            bottom_anchor: true,
            canvas_minimap: true,
            canvas_bg: String::new(),
            canvas_grid: true,
            canvas_grid_color: String::new(),
            canvas_shadow: true,
            storage_alert_gb: 30,
            appearance: String::new(),
            default_layout_mode: String::new(),
            chat_ui: false,
            chat_default_agents: Vec::new(),
            chat_color_user: String::new(),
            chat_color_agent: String::new(),
            chat_color_command: String::new(),
            chat_color_code: String::new(),
            paste_image_retention_hours: 24,
            worktree_base_dir: String::new(),
            font_size: 13,
            default_shell: String::new(),
            agent_tracking: false,
            agent_hook_port: 0,
            agent_hook_dirs: Vec::new(),
            accounts: Vec::new(),
            activity: ActivityConfig::default(),
            summarizer: SummarizerConfig::default(),
            webhooks: Vec::new(),
            remote: RemoteConfig::default(),
            manager: ManagerConfig::default(),
            first_run_dismissed: false,
        };
        let toml_str = toml::to_string_pretty(&config).expect("serialize");
        let loaded: Config = toml::from_str(&toml_str).expect("deserialize");
        let panes = loaded.workspaces[0].panes();
        let pa = panes.iter().find(|p| p.id == a).unwrap();
        let pb = panes.iter().find(|p| p.id == b).unwrap();
        assert_eq!(pa.bg_color, "#ff0000");
        assert_eq!(pb.bg_color, "");
    }

    fn tab_pane(title: &str) -> LayoutNode {
        let mut p = PaneSpec::new_default();
        p.title = Some(title.to_string());
        p.shell = "pwsh".into();
        p.cwd = Some("C:/work".into());
        LayoutNode::Pane(p)
    }

    #[test]
    fn tabs_node_roundtrips_through_toml() {
        let mut cfg = Config::default();
        let group = Uuid::new_v4();
        cfg.workspace_mut(1).root = LayoutNode::Tabs {
            id: group,
            active: 1,
            children: vec![tab_pane("first"), tab_pane("second"), tab_pane("third")],
        };
        let text = toml::to_string_pretty(&cfg).expect("serialize");
        let back: Config = toml::from_str(&text).expect("deserialize");
        match &back.workspaces[0].root {
            LayoutNode::Tabs {
                id,
                active,
                children,
            } => {
                assert_eq!(*id, group, "the group id survives a round trip");
                assert_eq!(*active, 1, "the active index survives a round trip");
                assert_eq!(children.len(), 3);
                let titles: Vec<&str> = children
                    .iter()
                    .map(|c| match c {
                        LayoutNode::Pane(p) => p.title.as_deref().unwrap_or(""),
                        _ => panic!("child is not a pane"),
                    })
                    .collect();
                assert_eq!(titles, vec!["first", "second", "third"]);
            }
            other => panic!("expected a tabs node, got {other:?}"),
        }
    }

    #[test]
    fn tabs_node_roundtrips_nested_in_a_split() {
        let mut cfg = Config::default();
        cfg.workspace_mut(1).root = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(LayoutNode::Tabs {
                id: Uuid::new_v4(),
                active: 0,
                children: vec![tab_pane("t1"), tab_pane("t2")],
            }),
            b: Box::new(tab_pane("plain")),
        };
        let text = toml::to_string_pretty(&cfg).expect("serialize");
        let back: Config = toml::from_str(&text).expect("deserialize");
        assert_eq!(back.workspaces[0].panes().len(), 3, "every tab is a pane");
    }

    #[test]
    fn a_tabs_node_written_without_an_id_gets_one() {
        // Old hand-written configs (and anything produced before the field
        // existed) must still load; the fresh id is fine because the only
        // consumer, the viewer-tab registry, is runtime-only.
        let text = r#"
version = 7
active_workspace = 1

[[workspaces]]
id = 1
name = "main"

[workspaces.root]
kind = "tabs"
active = 0

[[workspaces.root.children]]
kind = "pane"
id = "11111111-1111-4111-8111-111111111111"
shell = "pwsh"

[[workspaces.root.children]]
kind = "pane"
id = "22222222-2222-4222-8222-222222222222"
shell = "cmd"
"#;
        let cfg: Config = toml::from_str(text).expect("deserialize");
        match &cfg.workspaces[0].root {
            LayoutNode::Tabs { id, children, .. } => {
                assert!(!id.is_nil(), "a missing id is filled in, not left nil");
                assert_eq!(children.len(), 2);
            }
            other => panic!("expected a tabs node, got {other:?}"),
        }
    }

    #[test]
    fn removing_a_tab_keeps_the_others() {
        let mut node = LayoutNode::Tabs {
            id: Uuid::new_v4(),
            active: 2,
            children: vec![tab_pane("a"), tab_pane("b"), tab_pane("c")],
        };
        let victim = match &node {
            LayoutNode::Tabs { children, .. } => match &children[0] {
                LayoutNode::Pane(p) => p.id,
                _ => unreachable!(),
            },
            _ => unreachable!(),
        };
        assert_eq!(node.remove_pane(victim), RemoveResult::Removed);
        match &node {
            LayoutNode::Tabs {
                active, children, ..
            } => {
                assert_eq!(children.len(), 2);
                assert!(*active < children.len(), "active stays in range");
            }
            other => panic!("expected a tabs node, got {other:?}"),
        }
    }

    // --- pin_pane_shells -------------------------------------------------

    const MAC_SHELLS: [&str; 3] = ["zsh", "bash", "fish"];
    const WIN_SHELLS: [&str; 3] = ["PowerShell 7", "Windows PowerShell", "Command Prompt"];

    fn profiles(names: &[&str]) -> Vec<ShellProfile> {
        names
            .iter()
            .map(|n| ShellProfile {
                name: (*n).to_string(),
                executable: format!("/bin/{n}"),
                args: Vec::new(),
                icon: None,
                color: None,
                env: Vec::new(),
            })
            .collect()
    }

    fn terminal(shell: &str) -> PaneSpec {
        PaneSpec {
            shell: shell.to_string(),
            ..PaneSpec::new_default()
        }
    }

    /// A workspace with empty-shell terminals at the root of a split and
    /// inside a tab group, next to non-terminal panes that also carry "".
    fn mixed_config(names: &[&str]) -> Config {
        let mut cfg = Config {
            shells: profiles(names),
            ..Config::default()
        };
        cfg.workspace_mut(1).root = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(LayoutNode::Pane(terminal(""))),
            b: Box::new(LayoutNode::Tabs {
                id: Uuid::new_v4(),
                active: 0,
                children: vec![
                    LayoutNode::Pane(terminal("")),
                    LayoutNode::Pane(PaneSpec::new_browser("https://example.com")),
                    LayoutNode::Pane(PaneSpec::new_editor("/tmp/x.txt")),
                    LayoutNode::Pane(PaneSpec::new_files(None)),
                    LayoutNode::Pane(terminal("gone-shell")),
                ],
            }),
        };
        cfg
    }

    fn shells_by_kind(cfg: &Config) -> Vec<(PaneKind, String)> {
        cfg.workspaces
            .iter()
            .flat_map(|w| w.panes())
            .map(|p| (p.pane_kind, p.shell.clone()))
            .collect()
    }

    #[test]
    fn pin_fills_only_empty_terminal_panes() {
        for names in [&MAC_SHELLS[..], &WIN_SHELLS[..]] {
            let mut cfg = mixed_config(names);
            assert!(cfg.pin_pane_shells(), "{names:?}: first call pins");
            let first = names[0].to_string();
            let got = shells_by_kind(&cfg);
            assert!(got.contains(&(PaneKind::Browser, String::new())));
            assert!(got.contains(&(PaneKind::Editor, String::new())));
            assert!(got.contains(&(PaneKind::Files, String::new())));
            assert!(got.contains(&(PaneKind::Terminal, "gone-shell".to_string())));
            let pinned = got
                .iter()
                .filter(|(k, s)| *k == PaneKind::Terminal && *s == first)
                .count();
            assert_eq!(pinned, 2, "{names:?}: both empty terminals pinned");
            assert!(
                !got.iter()
                    .any(|(k, s)| *k == PaneKind::Terminal && s.is_empty()),
                "{names:?}: no empty terminal left"
            );
            assert!(!cfg.pin_pane_shells(), "{names:?}: second call is a no-op");
        }
    }

    #[test]
    fn pin_prefers_existing_default_shell_else_first() {
        for names in [&MAC_SHELLS[..], &WIN_SHELLS[..]] {
            let mut cfg = mixed_config(names);
            cfg.default_shell = names[1].to_string();
            assert_eq!(cfg.resolved_default_shell(), Some(names[1]));
            cfg.pin_pane_shells();
            assert_eq!(cfg.workspaces[0].panes()[0].shell, names[1]);

            let mut cfg = mixed_config(names);
            cfg.default_shell = "not-installed".to_string();
            assert_eq!(cfg.resolved_default_shell(), Some(names[0]));
            cfg.pin_pane_shells();
            assert_eq!(cfg.workspaces[0].panes()[0].shell, names[0]);
        }
    }

    #[test]
    fn pinned_shell_survives_default_change_and_toml_roundtrip() {
        for names in [&MAC_SHELLS[..], &WIN_SHELLS[..]] {
            let mut cfg = mixed_config(names);
            cfg.default_shell = names[0].to_string();
            cfg.pin_pane_shells();
            // The user later picks a different default shell.
            cfg.default_shell = names[1].to_string();
            let toml_str = toml::to_string_pretty(&cfg).unwrap();
            let mut loaded: Config = toml::from_str(&toml_str).unwrap();
            assert!(!loaded.pin_pane_shells(), "{names:?}: nothing left to pin");
            let panes = loaded.workspaces[0].panes();
            assert_eq!(panes[0].shell, names[0], "{names:?}");
            assert_eq!(panes[1].shell, names[0], "{names:?}");
        }
    }

    /// v9 exists to re-detect the zsh profile (whose cached
    /// `YMUX_USER_ZDOTDIR` changed meaning) and v10 to re-detect Git Bash's
    /// real rcfile path, so migrating a v8 config must
    /// drop the shell cache — but leave every pane's pinned shell name alone,
    /// so the names still resolve once detection repopulates the cache.
    #[test]
    fn migrate_v8_to_v9_clears_shells() {
        assert_eq!(CONFIG_VERSION, 10);
        for names in [&MAC_SHELLS[..], &WIN_SHELLS[..]] {
            let mut cfg = mixed_config(names);
            cfg.pin_pane_shells();
            cfg.version = 8;
            let before = shells_by_kind(&cfg);

            cfg.migrate();
            assert_eq!(cfg.version, CONFIG_VERSION, "{names:?}");
            assert!(cfg.shells.is_empty(), "{names:?}: v8 shells cleared");
            assert_eq!(shells_by_kind(&cfg), before, "{names:?}: panes untouched");

            // Re-detection produces the same profile names.
            cfg.shells = profiles(names);
            for (kind, shell) in shells_by_kind(&cfg) {
                if kind == PaneKind::Terminal && shell != "gone-shell" {
                    assert!(cfg.shell(&shell).is_some(), "{names:?}: {shell:?}");
                }
            }
            assert!(!cfg.pin_pane_shells(), "{names:?}: nothing left to pin");
        }
    }

    #[test]
    fn pin_is_noop_without_shells() {
        for names in [&MAC_SHELLS[..], &WIN_SHELLS[..]] {
            let mut cfg = mixed_config(names);
            cfg.default_shell = names[0].to_string();
            cfg.shells.clear();
            assert_eq!(cfg.resolved_default_shell(), None);
            assert!(!cfg.pin_pane_shells());
            assert_eq!(cfg.workspaces[0].panes()[0].shell, "");
        }
    }

    #[test]
    fn workspace_sections_roundtrip_merge_and_old_defaults() {
        let mut config = Config::default();
        let ws = &mut config.workspaces[0];
        ws.category = "Work".into();
        ws.favorite = true;
        ws.archived = true;
        ws.auto_resume = false;
        let toml_str = toml::to_string_pretty(&config).unwrap();
        let loaded: Config = toml::from_str(&toml_str).unwrap();
        let w = &loaded.workspaces[0];
        assert_eq!(w.category, "Work");
        assert!(w.favorite && w.archived && !w.auto_resume);

        // The frontend's layout save carries them through the merge.
        let mut backend = Config::default();
        backend.merge_layouts_from(loaded);
        let w = &backend.workspaces[0];
        assert_eq!(w.category, "Work");
        assert!(w.favorite && w.archived && !w.auto_resume);

        // A config written before the fields existed loads with defaults.
        let mut old = toml::to_string_pretty(&Config::default()).unwrap();
        for key in ["category", "favorite", "archived", "auto_resume"] {
            old = old
                .lines()
                .filter(|l| !l.trim_start().starts_with(key))
                .collect::<Vec<_>>()
                .join("\n");
        }
        let loaded: Config = toml::from_str(&old).unwrap();
        let w = &loaded.workspaces[0];
        assert_eq!(w.category, "");
        assert!(!w.favorite && !w.archived);
        assert!(w.auto_resume, "missing field keeps resuming");
    }

    fn canvas_ws() -> Workspace {
        let mut ws = Workspace::empty(1, "c");
        let mut ed = PaneSpec::new_default();
        ed.pane_kind = PaneKind::Editor;
        ed.file_path = "C:\\a\\b.md".into();
        let mut term = PaneSpec::new_default();
        term.cwd = Some("/srv/x".into());
        ws.panels = vec![
            CanvasPanel {
                x: 10.0,
                y: 20.0,
                w: 800.0,
                h: 500.0,
                z: 2,
                spec: term,
            },
            CanvasPanel {
                x: 30.0,
                y: 40.0,
                w: 300.0,
                h: 200.0,
                z: 1,
                spec: ed,
            },
        ];
        ws.links = vec![AgentLink {
            id: Uuid::new_v4(),
            from: ws.panels[0].spec.id,
            to: ws.panels[1].spec.id,
            max_rounds: 3,
            enabled: false,
            instruction: "Be terse".into(),
        }];
        ws.view = CanvasView {
            pan_x: -120.5,
            pan_y: 40.0,
            zoom: 0.5,
        };
        ws
    }

    #[test]
    fn canvas_fields_toml_roundtrip() {
        let cfg = Config {
            workspaces: vec![canvas_ws()],
            ..Default::default()
        };
        let s = toml::to_string_pretty(&cfg).unwrap();
        let back: Config = toml::from_str(&s).unwrap();
        let w = &back.workspaces[0];
        assert_eq!(w.panels.len(), 2);
        assert_eq!(w.panels[1].spec.file_path, "C:\\a\\b.md");
        assert_eq!(w.panels[0].spec.cwd.as_deref(), Some("/srv/x"));
        let p = &w.panels[0];
        assert_eq!((p.x, p.y, p.w, p.h, p.z), (10.0, 20.0, 800.0, 500.0, 2));
        assert_eq!(w.links[0].max_rounds, 3);
        assert!(!w.links[0].enabled);
        assert_eq!(w.links[0].instruction, "Be terse");
        assert_eq!(
            w.view,
            CanvasView {
                pan_x: -120.5,
                pan_y: 40.0,
                zoom: 0.5
            }
        );
    }

    #[test]
    fn legacy_workspace_without_canvas_fields_loads() {
        let cfg: Config = toml::from_str(
            "version = 11\nactive_workspace = 1\n\n[[workspaces]]\nid = 1\nname = \"m\"\n\n[workspaces.root]\nkind = \"pane\"\nid = \"00000000-0000-0000-0000-000000000001\"\n",
        )
        .unwrap();
        assert!(cfg.workspaces[0].panels.is_empty() && cfg.workspaces[0].links.is_empty());
        assert_eq!(cfg.workspaces[0].view.zoom, 1.0);
    }

    #[test]
    fn agent_link_unlimited_rounds_survive_toml() {
        let mut ws = canvas_ws();
        ws.links[0].max_rounds = 0;
        let cfg = Config {
            workspaces: vec![ws],
            ..Default::default()
        };
        let back: Config = toml::from_str(&toml::to_string_pretty(&cfg).unwrap()).unwrap();
        assert_eq!(back.workspaces[0].links[0].max_rounds, 0);
    }

    #[test]
    fn agent_link_defaults() {
        let l: AgentLink = toml::from_str(
            "id = \"00000000-0000-0000-0000-000000000001\"\nfrom = \"00000000-0000-0000-0000-000000000002\"\nto = \"00000000-0000-0000-0000-000000000003\"\n",
        )
        .unwrap();
        assert_eq!(l.max_rounds, 10);
        assert!(l.enabled);
        assert_eq!(l.instruction, "");
    }

    #[test]
    fn panes_fall_back_to_root_until_panels_exist() {
        let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut ws = Workspace::empty(1, "w");
        ws.root = LayoutNode::Split {
            direction: SplitDir::Horizontal,
            ratio: 0.5,
            a: Box::new(pane_with_id(a)),
            b: Box::new(pane_with_id(b)),
        };
        let ids: Vec<Uuid> = ws.panes().iter().map(|p| p.id).collect();
        assert_eq!(ids, vec![a, b]);
        let mut spec = PaneSpec::new_default();
        spec.id = c;
        ws.panels = vec![CanvasPanel {
            x: 0.0,
            y: 0.0,
            w: 400.0,
            h: 300.0,
            z: 0,
            spec,
        }];
        let ids: Vec<Uuid> = ws.panes().iter().map(|p| p.id).collect();
        assert_eq!(ids, vec![c]);
        let mut n = 0;
        ws.for_each_pane_mut(&mut |p| {
            assert_eq!(p.id, c);
            n += 1;
        });
        assert_eq!(n, 1);
    }

    #[test]
    fn patch_cwds_and_pin_shells_touch_panels_not_root() {
        let mut cfg = Config {
            shells: vec![shell_named("sh")],
            default_shell: "sh".into(),
            ..Default::default()
        };
        let mut ws = Workspace::empty(1, "w");
        let root_id = match &ws.root {
            LayoutNode::Pane(p) => p.id,
            _ => unreachable!(),
        };
        let mut spec = PaneSpec::new_default();
        spec.shell = String::new();
        let panel_id = spec.id;
        ws.panels = vec![CanvasPanel {
            x: 0.0,
            y: 0.0,
            w: 400.0,
            h: 300.0,
            z: 0,
            spec,
        }];
        cfg.workspaces = vec![ws];
        assert!(cfg.pin_pane_shells());
        let mut cwds = std::collections::HashMap::new();
        cwds.insert(panel_id, "/p".to_string());
        cwds.insert(root_id, "/r".to_string());
        cfg.patch_cwds(&cwds);
        let ws = &cfg.workspaces[0];
        assert_eq!(ws.panels[0].spec.shell, "sh");
        assert_eq!(ws.panels[0].spec.cwd.as_deref(), Some("/p"));
        match &ws.root {
            LayoutNode::Pane(p) => {
                assert_eq!(p.shell, "");
                assert_ne!(p.cwd.as_deref(), Some("/r"));
            }
            _ => unreachable!(),
        }
    }

    #[test]
    fn merge_layouts_carries_canvas_fields() {
        let mut cfg = Config::default();
        let incoming = Config {
            workspaces: vec![canvas_ws()],
            ..Default::default()
        };
        let want = incoming.workspaces[0].clone();
        cfg.merge_layouts_from(incoming);
        let got = &cfg.workspaces[0];
        assert_eq!(got.panels.len(), want.panels.len());
        assert_eq!(got.panels[0].spec.id, want.panels[0].spec.id);
        assert_eq!(got.links[0].id, want.links[0].id);
        assert_eq!(got.links[0].instruction, want.links[0].instruction);
        assert_eq!(got.view, want.view);
    }

    #[test]
    fn canvas_view_sanitized_on_migrate() {
        let mut cfg = Config::default();
        let mut ws = canvas_ws();
        ws.view = CanvasView {
            pan_x: f64::NAN,
            pan_y: f64::INFINITY,
            zoom: 9.0,
        };
        ws.panels[0].w = f64::NAN;
        let mut ws2 = Workspace::empty(2, "z");
        ws2.view.zoom = 0.0;
        cfg.workspaces = vec![ws, ws2];
        cfg.migrate();
        assert_eq!(
            cfg.workspaces[0].view,
            CanvasView {
                pan_x: 0.0,
                pan_y: 0.0,
                zoom: 2.0
            }
        );
        assert!(cfg.workspaces[0].panels[0].w.is_nan());
        assert_eq!(cfg.workspaces[1].view.zoom, 0.25);
    }

    #[test]
    fn manager_config_roundtrips_and_merges() {
        let cfg = Config {
            manager: ManagerConfig {
                agent: "codex".into(),
                flags: "--model x".into(),
                workspace_id: 3,
                work_root: "D:\\Work".into(),
            },
            ..Config::default()
        };
        let text = toml::to_string_pretty(&cfg).unwrap();
        let loaded: Config = toml::from_str(&text).unwrap();
        assert_eq!(loaded.manager, cfg.manager);

        let mut backend = loaded;
        let incoming = Config {
            manager: ManagerConfig {
                agent: "claude".into(),
                flags: "-x".into(),
                workspace_id: 9,
                work_root: "C:\\".into(),
            },
            ..Config::default()
        };
        backend.merge_layouts_from(incoming);
        assert_eq!(backend.manager.agent, "claude");
        assert_eq!(backend.manager.flags, "-x");
        assert_eq!(backend.manager.workspace_id, 9);
        assert_eq!(backend.manager.work_root, "D:\\Work");

        let bare: Config = toml::from_str("").unwrap();
        assert_eq!(bare.manager.agent, "claude");
        assert_eq!(bare.manager.flags, "");
        assert_eq!(bare.manager.workspace_id, 0);
        assert_eq!(bare.manager.work_root, "");
    }
}
