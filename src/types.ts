// TypeScript mirror of the Rust serde model in src-tauri/src/config/model.rs.
// Keep in sync when Rust structs change. Types use snake_case fields to match
// the TOML schema, except BootstrapPayload which uses camelCase because
// commands.rs renames it via #[serde(rename_all = "camelCase")].

export type Uuid = string;

export interface ShellProfile {
  name: string;
  executable: string;
  args: string[];
  icon?: string | null;
  color?: string | null;
  /// Env vars applied to the PTY before the pane's own `env`. Used by the
  /// macOS zsh profile to point ZDOTDIR at ymux's shell-integration shim.
  env?: [string, string][];
}

/// `files` is a GUI file manager with no PTY; its directory is `cwd`.
/// `editor` is a GUI text editor with no PTY; its file is `file_path`.
/// `note` is a sticky memo with no PTY; its text is `note_text`, its colour `note_color`.
/// `image` is a picture viewer with no PTY; its file is `file_path`.
/// `git` is a GUI log / branch / worktree view with no PTY; its repo is found from `cwd`.
export type PaneKind =
  | "terminal"
  | "browser"
  | "native_browser"
  | "embedded_browser"
  | "files"
  | "editor"
  | "git"
  | "token_usage"
  | "note"
  | "image";

export interface HotKeyDef {
  label: string;
  command: string;
  batch?: boolean;
}

/// An item of the app-wide library (`library.rs`): a shared hotkey or memo.
/// Owned by the backend; the page changes it only through `libraryApi`.
export interface LibraryItem {
  /// Lowercase UUID, minted by the page for a new item.
  id: Uuid;
  kind: "hotkey" | "memo";
  /// A hotkey's button text; "" for a memo.
  label: string;
  /// A hotkey's command, or the memo.
  text: string;
  /// Hotkey: send line by line, like `HotKeyDef.batch`.
  batch: boolean;
  /// Memo: a `NoteColor`; "" for a hotkey.
  color: string;
  updated_ms: number;
  /// A phone added or changed this hotkey and the owner has not answered: it
  /// must not run or be sent.
  ask?: {
    /// The phone's own name: unverified text.
    from: string;
    /// What putting back restores; null: putting back removes it.
    prev: HotKeyText | null;
  };
}

/// What `libraryApi.accept` / `reject` say the owner was shown.
export interface HotKeyText {
  label: string;
  text: string;
  batch: boolean;
}

/// What `libraryApi.put` takes.
export type LibraryPut = Omit<LibraryItem, "updated_ms" | "ask"> & {
  /// Memo: the text this edit started from, so a change made elsewhere is kept.
  base?: string;
};

export interface LibrarySnapshot {
  /// Rises with every change in this run; an older snapshot is ignored.
  rev: number;
  /// Hotkeys first, then memos, each in display order.
  items: LibraryItem[];
  /// The file could not be read or is from a newer yMux: nothing is saved.
  read_only: boolean;
}

export interface PaneSpec {
  id: Uuid;
  title?: string | null;
  /// A ShellProfile name. "" is a sentinel ("the default shell") that the
  /// backend pins to a concrete name at boot (`Config::pin_pane_shells` in
  /// load_bootstrap), so a restored terminal pane keeps its shell even if
  /// `default_shell` changes later.
  shell: string;
  cwd?: string | null;
  startup_cmd?: string | null;
  env: [string, string][];
  /// Renamed from `kind` on the Rust side to avoid colliding with the
  /// `LayoutNode` tagged-enum discriminator (also called `kind`).
  pane_kind?: PaneKind;
  url?: string | null;
  hotkeys?: HotKeyDef[];
  bg_color?: string;
  worktree_path?: string;
  /// The file an `editor` pane has open. Empty = untitled. A plain string,
  /// not `Option`, for the TOML reason rule 3 gives (see model.rs).
  file_path?: string;
  /// An `AccountProfile.id`. "" = inherit the workspace's account; "none" =
  /// no account even if the workspace has one. Plain string for the TOML
  /// reason rule 3 gives.
  account?: string;
  /// The text of a `note` pane (clipped to 20 000 chars). Plain string, rule 3.
  note_text?: string;
  /// A `note` pane's colour name; "" = yellow. Plain string, rule 3.
  note_color?: string;
  /// A browser panel showing a local HTML file through the preview server: that
  /// file's path (the URL's token is per run, so a fresh one is asked for on
  /// spawn). "" = an ordinary browser panel. Plain string, rule 3.
  preview_path?: string;
  /// Chat view (experimental): "" = the default for its agent, "chat" or
  /// "terminal". Plain string, rule 3.
  view_mode?: string;
}

/// One AI-CLI account: where Claude Code (`CLAUDE_CONFIG_DIR`) and Codex
/// (`CODEX_HOME`) keep their login. An empty dir leaves that tool on its
/// default. Mirrors `AccountProfile` in src-tauri/src/config/model.rs.
export interface AccountProfile {
  id: string;
  name: string;
  claude_config_dir: string;
  codex_home: string;
  /// "#rrggbb" or "".
  color: string;
}

export type SplitDir = "horizontal" | "vertical";

export type LayoutNode =
  | ({ kind: "pane" } & PaneSpec)
  | { kind: "split"; direction: SplitDir; ratio: number; a: LayoutNode; b: LayoutNode }
  /// `id` mirrors `LayoutNode::Tabs.id` in src-tauri/src/config/model.rs: the
  /// stable handle of a tab group; since the canvas it is only read when old
  /// layouts are migrated.
  | { kind: "tabs"; id: Uuid; active: number; children: LayoutNode[] };

/// A pane floating on the workspace canvas. World px at zoom 1. Mirrors
/// `CanvasPanel` in src-tauri/src/config/model.rs.
export interface CanvasPanel {
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  spec: PaneSpec;
}

/// A Codex turn ended in the rollout (`codex-turn-ended`); no message text.
export interface CodexTurnEndedEvent {
  pane_id: Uuid;
  session_id: string;
  turn_id: string;
}

/// Directed agent-to-agent hand-off between two panels (by pane id).
export interface AgentLink {
  id: Uuid;
  from: Uuid;
  to: Uuid;
  max_rounds: number;
  enabled: boolean;
  /** Sent with every delivery along this link; absent or empty = none. */
  instruction?: string;
}

/// Canvas pan (screen px) and zoom (0.25-2), saved per workspace.
export interface CanvasView {
  pan_x: number;
  pan_y: number;
  zoom: number;
}

export interface Workspace {
  id: number;
  name: string;
  root: LayoutNode;
  /// Canvas panels; empty/absent = the workspace has not been migrated yet
  /// and `root` still describes the layout.
  panels?: CanvasPanel[];
  links?: AgentLink[];
  view?: CanvasView;
  /// Default `AccountProfile.id` for the workspace's panes; "" = none.
  account?: string;
  /// Panel section name; "" / absent = uncategorised.
  category?: string;
  /// Pinned to the favourites section (keeps its category).
  favorite?: boolean;
  /// Hidden in the archive; panes keep running.
  archived?: boolean;
  /// Resume the agents the panes held when the workspace is first opened;
  /// undefined = true. Archiving turns it off (`WorkspaceManager.archiveWorkspace`).
  auto_resume?: boolean;
  /// "" / absent = follow `Config.default_layout_mode`; else "canvas" | "split".
  layout_mode?: string;
  /// Split mode's tile tree as JSON (`src/canvas/splitTree.ts`); "" = none yet.
  split_layout?: string;
}

export interface Config {
  version: number;
  active_workspace: number;
  shells: ShellProfile[];
  workspaces: Workspace[];
  notify_on_bell: boolean;
  persist_scrollback: boolean;
  /// Draw short terminal content against the pane's bottom edge (the prompt
  /// sits on the last row). See `src/terminal/bottomAnchor.ts`.
  bottom_anchor: boolean;
  /// Show the canvas minimap. Absent means true (Rust serde default).
  canvas_minimap?: boolean;
  /// Status bar warning when the agents' files pass this many GB; 0 = off.
  storage_alert_gb?: number;
  /// The first-run card was dismissed. Absent means dismissed: a config from before the field existed is an existing user's (Rust serde default `true`; only a new profile starts `false`).
  first_run_dismissed?: boolean;
  /// Canvas surface colour `#rrggbb`; empty or absent = derived from the theme.
  canvas_bg?: string;
  /// Draw the canvas dot grid. Absent means true.
  canvas_grid?: boolean;
  /// Dot grid colour `#rrggbb`; empty or absent = derived from the surface.
  canvas_grid_color?: string;
  /// Draw the panel drop shadow. Absent means true.
  canvas_shadow?: boolean;
  /// Chrome appearance: "dark" (also "" / absent), "light" or "system".
  appearance?: string;
  /// Layout mode of a workspace with no choice of its own: "canvas" (also "" / absent) or "split".
  default_layout_mode?: string;
  paste_image_retention_hours: number;
  worktree_base_dir: string;
  /// Terminal font size in CSS pixels, shared by every pane.
  font_size?: number;
  /// `ShellProfile.name` used for new panes and workspaces. Empty (or a name
  /// that no longer exists) means "the first detected shell".
  default_shell: string;
  /// Claude Code hooks installed in ~/.claude/settings.json (agent tree).
  /// Optional: absent in configs written before the setting existed.
  agent_tracking?: boolean;
  /// Account profiles panes and workspaces can pick. Absent in older configs.
  accounts?: AccountProfile[];
  /// Activity log settings; absent in older configs (backend defaults apply).
  activity?: ActivityConfig;
  /// Turn-summary provider settings; absent in older configs.
  summarizer?: SummarizerConfig;
  /// Webhook destinations; absent in older configs. URL and secret are never here.
  webhooks?: WebhookDestination[];
  /// Manager agent settings; absent in older configs. `work_root` is backend-owned.
  manager?: ManagerConfig;
  /// The experimental chat view switch. Absent means off.
  chat_ui?: boolean;
  /// Agents ("claude", "codex", "agy") whose panels open as chat.
  chat_default_agents?: string[];
  /// The user's own chat colours (`#rrggbb`), "" = the design's.
  chat_color_user?: string;
  chat_color_agent?: string;
  chat_color_command?: string;
  chat_color_code?: string;
}

export interface ManagerConfig {
  agent: string;
  flags: string;
  workspace_id: number;
  work_root: string;
}

/// Mirror of `ActivityConfig` in `config/model.rs`.
export interface ActivityConfig {
  enabled: boolean;
  retention_days: number;
  max_total_mb: number;
  record_prompts: boolean;
  report_dir: string;
  /// UI language code; the backend uses it for the rule-based summary.
  language: string;
  /// Local hour (0-23) the daily webhook digest goes out; absent in older configs (18).
  digest_hour?: number;
}

/// One line of the activity log (`activity::store::Record`). `kind` is
/// "prompt" | "tool" | "permission" | "turn_end" | "summary"; `data` depends on it.
export interface ActivityRecord {
  v: number;
  id: string;
  /// Unix milliseconds.
  ts: number;
  ws: number;
  pane: Uuid;
  agent: string;
  account: string;
  session: string;
  turn: string;
  cwd: string;
  branch: string;
  kind: string;
  data: Record<string, unknown>;
}

/// Mirror of `webhooks::WebhookDestination`. `id` is a uuidv4 made by the
/// frontend (the backend drops anything else). `url_hint` (scheme+host) is
/// computed by the backend; whatever the frontend sends is overwritten.
export interface WebhookDestination {
  id: string;
  name: string;
  enabled: boolean;
  /// "json" | "slack" | "discord" | "teams".
  format: string;
  url_hint: string;
  /// "turn_end" | "attention".
  events: string[];
  /// "summary" | "full".
  detail: string;
  include_prompts: boolean;
  debounce_secs: number;
  attach: boolean;
  attach_types: string[];
  max_file_mb: number;
  max_total_mb: number;
  max_files: number;
  /// Also receive the daily digest; absent in older configs (false).
  daily_digest?: boolean;
}

/// Mirror of `runtime::DigestTestResult` (the "Send digest now" test send).
export interface DigestTestResult {
  destinations: number;
  turns: number;
  empty: boolean;
}

/// Mirror of `delivery::DestStatus`: kinds and counts only.
export interface WebhookDestStatus {
  queued: number;
  last_ok_at: number | null;
  last_error: string | null;
  dropped: number;
}

/// Mirror of `runtime::WebhookPreview`. `payload` is the JSON body that would
/// be sent (no URL, secret or signature).
export interface WebhookPreview {
  format: string;
  payload: unknown;
  attachments: { name: string; size: number; mime: string }[];
  listed: { name: string; size: number; reason: string }[];
}

/// Mirror of `SummarizerConfig`. `provider`: "rule" | "ollama" | "openai".
export interface SummarizerConfig {
  provider: string;
  endpoint: string;
  model: string;
  timeout_secs: number;
  max_input_chars: number;
  allow_remote: boolean;
}

export interface BootstrapPayload {
  config: Config;
  shells: ShellProfile[];
  configPath: string;
}

export interface SpawnedPane {
  id: Uuid;
  shell: string;
}

/// Agent-tree snapshot — mirror of `src-tauri/src/agents.rs` (serde
/// lowercase enums, snake_case fields).
export type AgentStatus = "working" | "waiting" | "done" | "idle";
export type AgentSource = "hook" | "process";

export interface Agent {
  kind: string;
  status: AgentStatus;
  source: AgentSource;
  tool: string | null;
}

export interface Subagent {
  id: string;
  agent_type: string;
  status: AgentStatus;
}

export interface PaneAgents {
  lead: Agent | null;
  subagents: Subagent[];
}

/// Pane id → agents. Panes with no agents are absent.
export type AgentSnapshot = Record<Uuid, PaneAgents>;

/// A path the backend resolved and confirmed exists (mirrors
/// `src-tauri/src/fspath.rs::ResolvedPath`). Produced by `resolve_paths`
/// for the terminal's path linkifier.
export interface ResolvedPath {
  /// Absolute, with Windows' verbatim `\?\` prefix stripped.
  absolute: string;
  /// Directories open in the OS file manager rather than an application.
  is_dir: boolean;
}

/// An installed agent CLI for the top bar's "+" launcher (mirrors
/// `src-tauri/src/agent_launch.rs::DetectedAgent`, returned by `detect_agents`).
export interface DetectedAgent {
  id: string;
  name: string;
  /// Bare executable name, typed as-is when the agent is on PATH.
  program: string;
  /// Absolute path, set only when the agent is not on PATH.
  path: string | null;
  /// Empty when the agent has no bypass flag (opencode).
  bypass_args: string[];
  /// An extra tooltip caveat, as an i18n key.
  note: string | null;
  /// Only a `.ps1` shim was found: runnable from PowerShell only.
  powershell_only: boolean;
}

/// UUID v4 generator that doesn't need a `crypto` subtle fallback polyfill.
export function uuidv4(): Uuid {
  // Prefer `crypto.randomUUID` — available in WebView2 and all modern browsers.
  const c = (globalThis as unknown as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID();
  }
  // Fallback: RFC 4122 v4 from crypto.getRandomValues.
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
}

/// A Claude config dir whose hooks could not be written or removed by
/// `set_agent_tracking`. Mirrors `HookDirIssue` in src-tauri/src/agent_hooks.rs.
export interface HookDirIssue {
  dir: string;
  error: string;
}

// ── Remote server (src-tauri remote module; protocol: yMux-Server PROTOCOL.md) ──

export type RemoteCap = "view" | "respond" | "prompt";
export type RemoteState = "off" | "connecting" | "online" | "error" | "unavailable";

export interface RemoteDevice {
  id: string;
  name: string;
  cap: RemoteCap;
  added_ms: number;
  online: boolean;
  /** `secret_store` while the device's link key could not be read; "" otherwise. */
  error?: string;
}

export interface RemotePairing {
  url: string;
  expires_ms: number;
}

/** Reply of `canvas_last_answer`: a pane's last agent answer (local only, unredacted). */
export type LastAnswerReply =
  | { kind: "answer"; text: string; at_ms: number; id: string; truncated: boolean }
  | { kind: "stale" }
  | { kind: "none" }
  | { kind: "unbound" };

/// `sync_status` and `sync://changed` (src-tauri/src/sync/control.rs). No key,
/// code or item text.
export interface SyncStatus {
  phase: "off" | "starting" | "joining" | "on";
  state:
    | "off"
    | "no_server"
    | "connecting"
    | "server_too_old"
    | "syncing"
    | "on"
    | "confirm"
    | "paused"
    | "ended";
  code: string | null;
  last_sync_ms: number | null;
  waiting: number;
  unverifiable: number;
  pcs: { name: string; me: boolean; online: boolean; seen: number }[];
  preview: {
    hotkeys: number;
    memos: number;
    merged: number;
    over_limit: boolean;
    fresh: boolean;
    unreadable: number;
  } | null;
  replacing: boolean;
  /// Display settings follow too; null: their file cannot be used.
  settings_sync: boolean | null;
  /// Names of the phones paired with this PC that get hotkeys and memos.
  phones: string[];
}

/// `remote_status`. The setup token never comes back: only `has_token`.
export interface RemoteStatus {
  enabled: boolean;
  server_url: string;
  name: string;
  registered: boolean;
  has_token: boolean;
  state: RemoteState;
  /// A server error code (`bad_token`, ...) or free text; "" when none.
  error: string;
  /// `identity_reset` after the identity key was lost and the pairing state
  /// started afresh (enter the setup token if asked, pair again); else "".
  notice: string;
  notify_waiting: boolean;
  notify_done: boolean;
  /// A paired device may read agent conversations (`chat`).
  share_chat: boolean;
  /// ...and the pictures in them (`image`); off by default, a picture cannot
  /// be redacted.
  share_images: boolean;
  /// A device with the prompt capability may upload pictures to attach to a
  /// prompt (`upload`); off by default.
  accept_images: boolean;
  /// ...and any file (`file`, which implies pictures); off by default.
  accept_files: boolean;
  /// A device with the prompt capability may start the manager agent; off by
  /// default (it runs with permission prompts off). Stopping always works.
  allow_manager: boolean;
  /// A device with the prompt capability may start an agent in a bare terminal;
  /// off by default (it runs with permission prompts off).
  allow_start_agent: boolean;
  /// The server's version from its `ready` (display only, never stored); "" when
  /// the server sent none or the link is down.
  server_version: string;
  devices: RemoteDevice[];
  pairing: RemotePairing | null;
}

/// `remote://pair-request` payload.
export interface RemotePairRequest {
  device_id: string;
  name: string;
}

/// `remote_pair_decide`'s answer. The number the user types is the one the
/// phone shows; it is never sent to the page.
export interface RemotePairDecision {
  /// `approved`; `rejected`; `wrong` (try again); `refused` (too many wrong
  /// numbers: the request is gone and the window closed).
  result: "approved" | "rejected" | "wrong" | "refused";
  /// Tries left after a `wrong` one (0 otherwise).
  tries_left: number;
  status: RemoteStatus;
}

export type RemoteOp =
  | "list"
  | "peek"
  | "answer"
  | "form"
  | "fill"
  | "interrupt"
  | "prompt"
  | "link"
  | "manager"
  | "models"
  | "set_model"
  | "subagents"
  | "commands"
  | "start_agent"
  | "usage";

/// `manager://request` payload: one tool call from the manager agent. It is
/// answered with `manager_reply({ id, data })`; `deadline_ms` is an epoch time.
export interface ManagerRequest {
  id: number;
  tool: string;
  args: Record<string, unknown>;
  deadline_ms: number;
}

/// `remote://request` payload: one authorised command to carry out. It is
/// answered with `remote_reply({ id, data })`.
/// The `usage` op's reply.
export interface RemoteUsage {
  ready: boolean;
  /// When the limits were read; 0 while not ready.
  at_ms: number;
  accounts: {
    kind: "default" | "home" | "account";
    /// "" for default and home: the phone names those.
    name: string;
    color: string;
    also: string[];
    clis: RemoteUsageCli[];
  }[];
}

export interface RemoteUsageCli {
  id: "claude" | "codex" | "agy";
  stale: boolean;
  /// `used` is a percentage; `resets_ms` 0 = unknown.
  limits: { group: string; minutes: number; used: number; resets_ms: number }[];
}

export interface RemoteRequest {
  id: number;
  op: RemoteOp;
  pane?: string;
  lines?: number;
  n?: number;
  label?: string;
  /// `answer`: the menu id `peek` handed out; the pane's current one or stale.
  menu_id?: string;
  text?: string;
  /// `link`: start a chain with `text`, or stop the pane's chains.
  action?: "start" | "stop" | "stop_all" | "next" | "back";
  /// `manager` / `start`: resume the saved conversation, or begin a new one.
  resume?: boolean;
  queue?: boolean;
  /// `prompt`: absolute paths of the pictures the phone attached, saved by the
  /// desktop itself (never a path the phone chose). Typed before the text.
  images?: string[];
  /// `prompt`: absolute paths of the files the phone attached, kept by the
  /// desktop itself. Typed after the pictures.
  files?: string[];
  /// Epoch ms at which the backend answers the phone `timeout` and ignores a
  /// later reply: a `prompt` must not press Enter after it.
  deadline_ms?: number;
  /// `set_model`: the agent the phone saw, what to change, the model and the
  /// level ("" with `model` = none).
  agent?: string;
  what?: "model" | "effort";
  model?: string;
  effort?: string;
  /// `commands`: the phone's language; `builtin_only` = sharing is off.
  lang?: string;
  builtin_only?: boolean;
}

/// The manager agent as the phone sees it. llowed is not here: the backend
/// adds its own switch, whatever a page says.
export interface RemoteManagerState {
  state: "off" | "starting" | "on" | "failed";
  /// The manager's pane while it runs or starts; "" otherwise.
  pane: string;
  agent: "claude" | "codex";
  /// Why a start failed (fixed words); "" unless ailed.
  error: "" | "tracking" | "agent_missing" | "workspace_limit" | "other";
}

/// A bare terminal as the protocol shows it (only while the owner lets a phone
/// start agents).
export interface RemoteTerminalPane {
  pane: string;
  ws: string;
  title: string;
  /// The shell is at an empty prompt.
  free: boolean;
}

/// A pane as the protocol shows it (PROTOCOL.md 5.2).
export interface RemotePane {
  pane: string;
  ws: string;
  title: string;
  kind: string;
  status: "working" | "waiting" | "done" | "idle" | "none";
  since_ms: number;
  queued: number;
  /// Account profile name the pane's agent runs under; omitted when none.
  account?: string;
  /// "#rrggbb" of that account; omitted when none or not a valid colour.
  account_color?: string;
  /// Agent links out of this pane: enabled outgoing count, and whether a
  /// chain runs through it. Omitted when the host does not report links.
  links?: { out: number; active: boolean };
}
