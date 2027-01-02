import type { TokenUsage } from "../tokenmonitor/model";
// Typed wrappers around Tauri's `invoke` + `listen` so the rest of the app
// never touches the raw IPC surface. This also makes it trivial to swap in a
// mock during browser-only development.

import { invoke as tauriInvoke, Channel } from "@tauri-apps/api/core";
import { listen as tauriListen, type UnlistenFn } from "@tauri-apps/api/event";

import type { StorageReport, StorageViewData } from "../storage/storageModel";
import type {
  CodexTurnEndedEvent,
  ActivityRecord,
  DigestTestResult,
  WebhookDestStatus,
  WebhookPreview,
  AgentSnapshot,
  BootstrapPayload,
  Config,
  DetectedAgent,
  HookDirIssue,
  RemoteCap,
  RemotePairing,
  RemotePairDecision,
  RemotePairRequest,
  RemoteManagerState,
  RemotePane,
  RemoteTerminalPane,
  ManagerRequest,
  RemoteRequest,
  LastAnswerReply,
  HotKeyText,
  LibraryItem,
  LibraryPut,
  LibrarySnapshot,
  SyncStatus,
  RemoteStatus,
  ResolvedPath,
  ShellProfile,
  SpawnedPane,
  Uuid,
} from "../types";
import type { YTheme, ConfigPathKind } from "../settings/types";
import type { SelfTestReport } from "../settings/selfTestModel";
import type { ResumeOutcome } from "../terminal/resumePlan";
import type { FileEntry } from "../files/fileModel";
import type { Eol } from "../editor/eol";
import type { DiffSummary, FileDiff } from "../diff/types";
import { forgetPane, type AutoAnswerEvent } from "../autocontinue/model";
import { bumpInput } from "../remote/inputGen";
import { noteWrite } from "../terminal/inputDraft";
import type { ChatCommand, ChatDetail, ChatPicture, ChatReply, ChatSession, ChatSubagent, ModelState } from "../chat/host";

export interface SpawnArgs {
  id: Uuid;
  shell: string;
  cwd?: string | null;
  rows: number;
  cols: number;
  /// The pane's `PaneSpec.env`; wins over account-injected variables.
  env?: [string, string][];
  /// `PaneSpec.account` ("" = inherit the workspace's).
  account?: string;
  /// `Workspace.account` of the workspace owning the pane.
  workspaceAccount?: string;
}

export interface ResizeArgs {
  id: Uuid;
  rows: number;
  cols: number;
  pixelWidth: number;
  pixelHeight: number;
}

/// A single entry from `git worktree list --porcelain` (mirrors
/// `src-tauri/src/git/mod.rs::WorktreeEntry`).
export interface WorktreeEntry {
  /// git's spelling (forward slashes on Windows). Open it, never compare it:
  /// `current` is the comparison, done in Rust (rule 15).
  path: string;
  /// Empty on a detached HEAD.
  branch: string;
  head: string;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  /// The main worktree (git lists it first). Never removable.
  main: boolean;
  /// The worktree the list was asked from.
  current: boolean;
}

/// `git::CommitInfo`.
export interface CommitInfo {
  hash: string;
  short: string;
  subject: string;
  author: string;
  date_ms: number;
  parents: string[];
  /// `%D` decorations, split: `HEAD -> main`, `tag: v1`, `origin/main`, …
  refs: string[];
}

/// `git::BranchList`.
export interface BranchList {
  /// Empty on a detached HEAD.
  current: string;
  local: string[];
  /// `origin/main`, … (no `origin/HEAD` alias).
  remote: string[];
  /// Local branch → path of the *other* worktree it is checked out in.
  held: Record<string, string>;
  /// The repository's remote names (`git remote`), which may contain `/`.
  remotes: string[];
}

/// `git::StatusEntry`: one path of `git status --porcelain=v1 -z`.
export interface StatusEntry {
  code: string;
  path: string;
  /// A rename's or copy's old path; empty otherwise.
  orig: string;
}

/// `git::KeepRequest` (camelCase on the wire).
export interface KeepRequest {
  repo: string;
  baseBranch: string;
  runId: string;
  keepBranch: string;
  others: string[];
  removeKeptWorktree: boolean;
  discardDirtyOthers: boolean;
  dryRun: boolean;
  /// Skip the merge, run only the cleanup (refused with `not-merged` unless
  /// the kept branch is already in the base branch).
  cleanupOnly: boolean;
}

/// `git::KeepReport`. `outcome`: ok (dry run passed) | would-conflict (dry
/// run) | merged | cleaned (`cleanupOnly` done) | refused | conflict | failed.
export interface KeepReport {
  outcome: "ok" | "would-conflict" | "merged" | "cleaned" | "refused" | "conflict" | "failed";
  reason: string;
  files: string[];
  detail: string;
  left_mid_merge: boolean;
  merged_commit: string;
  removed_worktrees: { branch: string; path: string }[];
  deleted_branches: string[];
  kept_worktree_removed: boolean;
  skipped: { branch: string; path: string; reason: string; files: string[] }[];
  errors: { step: string; branch: string; detail: string }[];
  /// Dry run: git is too old to check for conflicts (a warning).
  conflict_check_unavailable: boolean;
}

/// `git::WorkStatus`: what a checkout or worktree removal would touch.
export interface WorkStatus {
  detached: boolean;
  changes: StatusEntry[];
  ignored: string[];
  /// Detached-HEAD commits no branch, tag or remote reaches.
  orphans: CommitInfo[];
  more_orphans: boolean;
}

/// Best-effort conversion of any thrown / rejected value into a human
/// readable string. Tauri can reject with strings, plain objects, Errors,
/// or `undefined` (the last one happens when a permission is denied without a
/// payload). Always returning *something* keeps the on-screen error from
/// turning into the literal text "undefined".
export function describeError(e: unknown): string {
  if (e == null) return "unknown error (no payload)";
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message || e.name || "Error";
  if (typeof e === "object") {
    const obj = e as Record<string, unknown>;
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.kind === "string" && typeof obj.detail === "string") {
      return `${obj.kind}: ${obj.detail}`;
    }
    try {
      return JSON.stringify(e);
    } catch {
      return Object.prototype.toString.call(e);
    }
  }
  return String(e);
}

/// Call a Tauri command and surface its error as a plain `Error`.
/// Call-order stamp for editor draft saves/deletes (see `drafts::DraftOrder`).
/// Seeded from the clock so a reloaded page never restarts below the backend's
/// newest stamp.
let draftSeq = Date.now() * 1000;
function nextDraftSeq(): number {
  return ++draftSeq;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return (await tauriInvoke(cmd, args)) as T;
  } catch (e) {
    throw new Error(`${cmd}: ${describeError(e)}`);
  }
}

/// A rejected fs/git command, keeping the backend's machine-readable `kind`
/// (`YmuxError::kind()` in src-tauri/src/error.rs: `not_found`,
/// `permission_denied`, `already_exists`, …). `call()` flattens errors to a
/// string, which is fine for a log line but not for a pane that has to tell
/// "already exists" (ask to overwrite) from "permission denied" (say so).
export class YmuxCallError extends Error {
  constructor(
    readonly cmd: string,
    readonly kind: string,
    message: string,
  ) {
    super(message);
    this.name = "YmuxCallError";
  }
}

/// The backend error kind of `e`, or `"other"` for anything that is not a
/// `YmuxCallError`.
export function errorKind(e: unknown): string {
  return e instanceof YmuxCallError ? e.kind : "other";
}

/// Like `call`, but rejects with a `YmuxCallError` carrying the error kind.
async function callKind<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return (await tauriInvoke(cmd, args)) as T;
  } catch (e) {
    const kind =
      e && typeof e === "object" && typeof (e as { kind?: unknown }).kind === "string"
        ? (e as { kind: string }).kind
        : "other";
    throw new YmuxCallError(cmd, kind, describeError(e));
  }
}

/// `textfile::ContentStamp`: a file's mtime and the SHA-256 of its bytes.
export interface ContentStamp {
  modified_ms: number;
  sha256: string;
}

/// `textfile::TextFile`.
export interface TextFile {
  text: string;
  eol: Eol;
  bom: boolean;
  stamp: ContentStamp;
  /// Over `MAX_EDIT_BYTES`: `text` is only the head, and the editor opens
  /// read-only.
  truncated: boolean;
}

/// `fsops::WriteTextArgs`.
export interface WriteTextArgs {
  path: string;
  text: string;
  eol: Eol;
  bom: boolean;
  expect: ContentStamp | null;
}

/// A bounded directory look for the preview (`fsops::DirPeek`).
export interface DirPeek {
  entries: { name: string; is_dir: boolean }[];
  more: boolean;
}

/// The guarded filesystem surface (src-tauri/src/fsops.rs). Every call
/// rejects with a `YmuxCallError`. Paths are raw strings: open them, never
/// compare them (rule 15).
export const fsApi = {
  listDir: (path: string, showHidden: boolean): Promise<FileEntry[]> =>
    callKind("fs_list_dir", { path, showHidden }),
  roots: (): Promise<string[]> => callKind("fs_roots"),
  homeDir: (): Promise<string> => callKind("fs_home_dir"),
  stat: (path: string): Promise<FileEntry> => callKind("fs_stat", { path }),
  /// For each of `paths`, whether it is `dir` or inside it — decided in Rust
  /// with `ypath` (rule 15), never by comparing strings here.
  pathsWithin: (dir: string, paths: string[]): Promise<boolean[]> =>
    callKind("fs_paths_within", { dir, paths }),
  createDir: (path: string): Promise<void> => callKind("fs_create_dir", { path }),
  createFile: (path: string): Promise<void> => callKind("fs_create_file", { path }),
  rename: (from: string, to: string): Promise<void> => callKind("fs_rename", { from, to }),
  copy: (from: string, to: string, overwrite: boolean): Promise<void> =>
    callKind("fs_copy", { from, to, overwrite }),
  move: (from: string, to: string, overwrite: boolean): Promise<void> =>
    callKind("fs_move", { from, to, overwrite }),
  delete: (paths: string[], toTrash: boolean): Promise<void> =>
    callKind("fs_delete", { paths, toTrash }),
  /// At most 64 KiB from the start of a file, as raw bytes.
  readHead: async (path: string, maxBytes: number): Promise<Uint8Array> => {
    const buf = await callKind<ArrayBuffer | number[]>("fs_read_head", { path, maxBytes });
    return buf instanceof ArrayBuffer ? new Uint8Array(buf) : Uint8Array.from(buf);
  },
  /// A whole image file (at most 32 MiB), refused unless its signature (or,
  /// for `.svg`, its text) says image.
  readImage: async (path: string): Promise<Uint8Array> => {
    const buf = await callKind<ArrayBuffer | number[]>("fs_read_image", { path });
    return buf instanceof ArrayBuffer ? new Uint8Array(buf) : Uint8Array.from(buf);
  },
  /// The loopback URL that shows an HTML file (rule 20); registers its
  /// folder with the preview server. Rejects `too_broad` for a drive root or
  /// the home folder.
  htmlPreviewOpen: (path: string): Promise<string> => callKind("html_preview_open", { path }),
  peekDir: (path: string, showHidden: boolean): Promise<DirPeek> =>
    callKind("fs_peek_dir", { path, showHidden }),
  /// A text file for the editor: `\n`-only text, its line ending, BOM and
  /// content stamp (`textfile::TextFile`). Rejects `not_utf8` for binary or
  /// non-UTF-8 content, never lossy-decodes.
  readText: (path: string): Promise<TextFile> => callKind("fs_read_text", { path }),
  /// Write `text` back with `eol`/`bom` restored. With `expect`, refuses with
  /// kind `conflict` unless the file on disk still hashes to that stamp.
  writeText: (args: WriteTextArgs): Promise<ContentStamp> => callKind("fs_write_text", { args }),
  reveal: (path: string): Promise<void> => callKind("fs_reveal", { path }),
  /// Open with the OS default app; executables are revealed, never run.
  openDefault: (path: string): Promise<void> => callKind("fs_open_default", { path }),
};

/// The guarded git surface (src-tauri/src/git/mod.rs via commands.rs), for
/// the git pane. Every call rejects with a `YmuxCallError`, so the pane can
/// tell `not_a_repo` (its empty state) from a real git failure (`git`).
/// Every argument reaches git as one argv entry; nothing is a shell string.
export const gitApi = {
  repoRoot: (cwd: string): Promise<string> => callKind("git_repo_root", { cwd }),
  log: (cwd: string, limit: number, skip: number): Promise<CommitInfo[]> =>
    callKind("git_log", { cwd, limit, skip }),
  branches: (cwd: string): Promise<BranchList> => callKind("git_branches", { cwd }),
  worktrees: (cwd: string): Promise<WorktreeEntry[]> => callKind("git_worktree_list", { cwd }),
  checkout: (cwd: string, branch: string): Promise<void> =>
    callKind("git_checkout", { cwd, branch }),
  /// `git checkout --track <remote>`: a local branch from `origin/x`.
  checkoutTrack: (cwd: string, remoteBranch: string): Promise<void> =>
    callKind("git_checkout_track", { cwd, remoteBranch }),
  workStatus: (cwd: string, includeIgnored: boolean): Promise<WorkStatus> =>
    callKind("git_work_status", { cwd, includeIgnored }),
  /// Returns the new worktree's path. An empty `base` puts it in a sibling
  /// `.ymux-worktrees` folder.
  worktreeAdd: (cwd: string, branch: string, base: string): Promise<string> =>
    callKind("git_worktree_add", { cwd, branch, base }),
  /// Fan-out lane: a worktree on NEW branch `branch` started at `start`
  /// (errors if the branch exists). Stores the start sha and `runId`
  /// (`[A-Za-z0-9-]{1,64}`) as branch config. Returns the worktree path.
  worktreeAddFrom: (
    cwd: string,
    branch: string,
    baseDir: string,
    start: string,
    runId: string,
  ): Promise<string> =>
    callKind("git_worktree_add_from", { cwd, branch, baseDir, start, runId }),
  /// Full commit sha of `rev` (a branch or sha).
  resolveCommit: (cwd: string, rev: string): Promise<string> =>
    callKind("git_resolve_commit", { cwd, rev }),
  /// Commits in HEAD that `base` (a hex sha) lacks: `git rev-list --count`.
  commitsAhead: (cwd: string, base: string): Promise<number> =>
    callKind("git_commits_ahead", { cwd, base }),
  /// Lane metadata of the branch checked out at `cwd`; empty strings when absent.
  laneMeta: (cwd: string): Promise<{ base: string; fanout: string }> =>
    callKind("git_lane_meta", { cwd }),
  /// `git branch -d` only (merged branches); refuses the current branch.
  branchDelete: (cwd: string, branch: string): Promise<void> =>
    callKind("git_branch_delete", { cwd, branch }),
  /// Files differing from `base` (empty = HEAD, a branch = its merge-base
  /// with HEAD), untracked ones included. `base_rev` in the result is what
  /// `diffFile` wants back.
  diffFiles: (cwd: string, base: string, ignoreCr: boolean): Promise<DiffSummary> =>
    callKind("git_diff_files", { cwd, base, ignoreCr }),
  /// One file's hunks. `orig` is a rename's old path (else empty).
  diffFile: (
    cwd: string,
    baseRev: string,
    path: string,
    orig: string,
    untracked: boolean,
    ignoreCr: boolean,
  ): Promise<FileDiff> =>
    callKind("git_diff_file", { cwd, baseRev, path, orig, untracked, ignoreCr }),
  /// Panes running an agent with their shell in worktree `root` (not in a
  /// worktree nested under it).
  agentPanesForRoot: (root: string): Promise<Uuid[]> =>
    callKind("agent_panes_for_root", { root }),
  /// Fan-out "keep this lane": check, merge into the base branch, clean up.
  keepLane: (keep: KeepRequest): Promise<KeepReport> => callKind("git_keep_lane", { keep }),
  worktreeRemove: (path: string, force: boolean): Promise<void> =>
    callKind("git_worktree_remove", { path, force }),
};

/// Wrap a `tauriListen` call so that listen failures (typically capability /
/// permission denials in Tauri 2) surface as proper Errors instead of bare
/// undefined rejections.
async function safeListen<T>(
  channel: string,
  handler: (payload: T) => void,
): Promise<UnlistenFn> {
  try {
    return await tauriListen<T>(channel, (ev) => handler(ev.payload));
  } catch (e) {
    throw new Error(`listen ${channel}: ${describeError(e)}`);
  }
}

/// The activity log (src-tauri/src/activity/runtime.rs). Records are
/// redacted before they reach disk, so nothing here is sensitive.
export const activityApi = {
  /// Newest `n` records (the backend caps it at 1000), oldest first.
  read: (n: number): Promise<ActivityRecord[]> => call("activity_read", { n }),
  /// Delete every daily log file; resolves with how many were removed.
  clear: (): Promise<{ files: number }> => call("activity_clear"),
  /// Open the log folder in the OS file manager.
  openDir: (): Promise<void> => call("activity_open_dir"),
};

/// Webhook destinations and LLM summaries (src-tauri/src/webhooks/runtime.rs).
/// Secrets are write-only: nothing here ever returns a URL, HMAC secret or key.
export const webhookApi = {
  /// Store (empty clears) a destination's "url" or "secret". The destination
  /// must already be saved. Resolves with the new display hint (scheme+host).
  setSecret: (id: string, field: "url" | "secret", value: string): Promise<string> =>
    call("webhook_set_secret", { id, field, value }),
  secretStatus: (id: string): Promise<{ url: boolean; secret: boolean; insecure: boolean }> =>
    call("webhook_secret_status", { id }),
  /// Sends a synthetic event through the real path; `error` is a kind only.
  test: (id: string): Promise<{ ok: boolean; status: number | null; error: string | null }> =>
    call("webhook_test", { id }),
  /// What the latest turn_end would send (null when there is none yet).
  preview: (id: string): Promise<WebhookPreview | null> => call("webhook_preview", { id }),
  status: (): Promise<Record<string, WebhookDestStatus>> => call("webhook_status"),
  /// A test send of today's digest so far to every enabled destination with the
  /// daily digest on. Does not count as the day's digest.
  sendDigestTest: (): Promise<DigestTestResult> => call("webhook_send_digest_test"),
};

/// Agent tracking diagnostics (src-tauri/src/activity/runtime.rs).
export const agentApi = {
  /// The "Test agent tracking" checklist. Read-only for settings.json; the
  /// report carries no token, secret or prompt.
  selfTest: (): Promise<SelfTestReport> => call("agent_tracking_selftest"),
};

export const summarizerApi = {
  listModels: (): Promise<string[]> =>
    call("summarizer_list_models"),
  /// `used_llm` false means the model failed and `text` is the rule summary.
  test: (): Promise<{ used_llm: boolean; text: string }> => call("summarizer_test"),
  setApiKey: (value: string): Promise<void> => call("summarizer_set_api_key", { value }),
  keyStatus: (): Promise<{ set: boolean }> => call("summarizer_key_status"),
};

/// The chat view (experimental): a pane's own agent conversation, read by the
/// desktop from the transcript. Local only.
export const chatApi = {
  /// `sub`: a subagent's own conversation instead of the pane's.
  read: (paneId: Uuid, pos: { conv: string; after?: number; before?: number }, sub?: string): Promise<ChatReply> =>
    call("agent_chat", { paneId, conv: pos.conv, after: pos.after ?? null, before: pos.before ?? null, sub: sub ?? null }),
  detail: (paneId: Uuid, conv: string, id: string, sub?: string): Promise<ChatDetail> =>
    call("agent_chat_detail", { paneId, conv, id, sub: sub ?? null }),
  image: (paneId: Uuid, conv: string, id: string, sub?: string): Promise<ChatPicture> =>
    call("agent_chat_image", { paneId, conv, id, sub: sub ?? null }),
  subagents: (paneId: Uuid): Promise<ChatSubagent[]> => call("agent_chat_subagents", { paneId }),
  /// Past conversations of the pane's folder that can be resumed.
  sessions: (paneId: Uuid): Promise<ChatSession[]> => call("agent_chat_sessions", { paneId }),
  /// The slash commands the pane's agent CLI offers.
  commands: (paneId: Uuid, agent: string): Promise<ChatCommand[]> => call("agent_chat_commands", { paneId, agent }),
  /// The models the pane's agent CLI offers and what it runs now.
  models: (paneId: Uuid, agent: string): Promise<ModelState | null> =>
    call("agent_chat_models", { paneId, agent }),
  /// Files to attach; empty when the dialog was cancelled.
  pickFiles: (): Promise<string[]> => call("agent_chat_pick_files"),
};

export const api = {
  getTokenUsage: (refreshQuota = false): Promise<TokenUsage> => call("get_token_usage", { refreshQuota }),
  loadBootstrap: (): Promise<BootstrapPayload> => call("load_bootstrap"),

  detectShells: (): Promise<ShellProfile[]> => call("detect_shells_cmd"),

  /// Installed agent CLIs for the "+" launcher. Detection only — no agent is
  /// started; the launcher types the command into a tab it creates. `refresh`
  /// re-probes the login shell's PATH (macOS/Linux; the launcher's Rescan).
  detectAgents: (refresh = false): Promise<DetectedAgent[]> =>
    call("detect_agents", { refresh }),

  saveConfig: (config: Config): Promise<void> =>
    call("save_config", { config }),

  spawnPane: (args: SpawnArgs): Promise<SpawnedPane> =>
    // Ids start with auto-continue off (the backend resets it on spawn), so
    // drop any stale AUTO state a previous pane with this id left behind.
    call<SpawnedPane>("spawn_pane", { args }).then((p) => {
      forgetPane(args.id);
      return p;
    }),

  /// The bytes go as the raw request body (pane id in a header), not as a
  /// JSON number array (`pty::routes::PANE_HEADER` in Rust).
  writePane: async (id: Uuid, data: Uint8Array): Promise<void> => {
    // The one place every write to a terminal passes through: advance the
    // pane's input generation first (remote menu ids, src/remote/inputGen.ts).
    bumpInput(id);
    noteWrite(id, new TextDecoder().decode(data));
    try {
      await tauriInvoke("write_pane", data, { headers: { [PANE_HEADER]: id } });
    } catch (e) {
      throw new Error(`write_pane: ${describeError(e)}`);
    }
  },

  resizePane: (args: ResizeArgs): Promise<void> =>
    call("resize_pane", { args }),

  /// Kill and say whether it worked: a pane the backend no longer knows is
  /// already gone (fine); any other failure rejects.
  killPaneChecked: (id: Uuid): Promise<void> =>
    callKind<void>("kill_pane", { id })
      .catch((e) => {
        if (errorKind(e) !== "unknown_pane") throw e;
      })
      .finally(() => forgetPane(id)),

  killPane: (id: Uuid): Promise<void> =>
    call<void>("kill_pane", { id }).finally(() => forgetPane(id)),

  /// Turn auto-continue (ymux answers Claude Code's AskUserQuestion from its
  /// hook) on or off for one pane. Runtime only; the backend clears it when
  /// the pane is killed.
  setAutoContinue: (id: Uuid, enabled: boolean): Promise<void> =>
    call("set_auto_continue", { id, enabled }),

  setActiveWorkspace: (id: number): Promise<void> =>
    call("set_active_workspace", { id }),

  /// Show an OS desktop notification with the given title and body.
  notify: (title: string, body: string): Promise<void> =>
    call("notify", { title, body }),

  /// Get the most recently reported working directory for a pane (via OSC 7).
  /// Returns `null` if the pane has not yet emitted a cwd sequence.
  getPaneCwd: (id: Uuid): Promise<string | null> =>
    call("get_pane_cwd", { id }),

  /// Open a URL in the system default browser. Only http/https are allowed.
  openUrl: (url: string): Promise<void> => call("open_url", { url }),

  /// Feedback banner: counts today (when isible) and answers "store" / "github" / null
  /// (the backend decides and records the ask itself).
  feedbackPromptCheck: (visible: boolean): Promise<string | null> =>
    call("feedback_prompt_check", { visible }),
  /// Rate or star clicked, or "Don't ask again": never ask again.
  feedbackPromptDone: (): Promise<void> => call("feedback_prompt_done"),
  /// Whether this is the Microsoft Store build.
  isStoreBuild: (): Promise<boolean> => call("is_store_build"),
  /// Open yMux's Store review page (no argument; refused outside the Store build).
  openStoreReview: (): Promise<void> => call("open_store_review"),

  /// Which of these terminal-output path candidates actually exist,
  /// resolved against `cwd`. Answers align with `paths` by index; `null`
  /// means "not a path we will link". One call per hovered row — see
  /// `src/terminal/pathProbe.ts` for the cache in front of it.
  resolvePaths: (
    paths: readonly string[],
    cwd: string | null,
  ): Promise<Array<ResolvedPath | null>> =>
    call("resolve_paths", { paths, cwd }),

  /// Open an absolute local path with the OS default handler. Directories
  /// open in the file manager; executables and scripts are revealed there
  /// rather than run. Rejected unless the path is absolute and exists.
  openPath: (path: string): Promise<void> => call("open_path", { path }),

  /// Create an embedded child webview (Window::add_child). Position and size
  /// are in physical pixels relative to the main window's content area.
  createEmbeddedBrowser: (
    id: string,
    url: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ): Promise<void> => call("create_embedded_browser", { id, url, x, y, width, height }),

  /// Destroy (close) an embedded child webview.
  destroyEmbeddedBrowser: (id: string): Promise<void> =>
    call("destroy_embedded_browser", { id }),

  /// Navigate an embedded child webview to a new URL.
  navigateEmbeddedBrowser: (id: string, url: string): Promise<void> =>
    call("navigate_embedded_browser", { id, url }),

  /// Reposition and resize an embedded child webview. Coordinates are in
  /// physical pixels relative to the main window's content area.
  setEmbeddedBrowserBounds: (
    id: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ): Promise<void> => call("set_embedded_browser_bounds", { id, x, y, width, height }),

  /// Page zoom of an embedded child webview (the backend clamps it to 0.25..5).
  setEmbeddedBrowserZoom: (id: string, zoom: number): Promise<void> =>
    call("set_embedded_browser_zoom", { id, zoom }),

  /// Show or hide an embedded child webview. `visible: false` hides it (and
  /// parks it off-screen at 2×2); `visible: true` shows it again (the
  /// frontend must re-emit real bounds via setEmbeddedBrowserBounds).
  setEmbeddedBrowserVisible: (id: string, visible: boolean): Promise<void> =>
    call("set_embedded_browser_visible", { id, visible }),

  /// Move OS keyboard focus to the main webview (before an embedded browser
  /// child that holds it is hidden or destroyed).
  focusMainWebview: (): Promise<void> => call("focus_main_webview"),

  /// What a pane should do as it comes up: resume its agent, say that a
  /// recent session's transcript is gone, or nothing.
  /// Asked before `spawn()` decides whether to replay scrollback: a pane that
  /// resumes its agent skips the replay entirely (spec §4/§5). `startupCmd` is
  /// the pane's own saved startup command, whose provably safe flags carry
  /// over; `shell` is the pane's shell profile name, because the command is
  /// typed into that shell and quoted by its rules. `env`, `account` and
  /// `workspaceAccount` are what the spawn will get: they decide which config
  /// directory the pane's agents will use, and a record from another one
  /// (another account) resumes nothing.
  getAgentSession: (
    id: Uuid,
    startupCmd?: string,
    shell?: string,
    env?: [string, string][],
    account?: string,
    workspaceAccount?: string,
  ): Promise<ResumeOutcome | null> =>
    call("get_agent_session", {
      paneId: id,
      startupCmd: startupCmd ?? null,
      shell: shell ?? null,
      env: env ?? null,
      account: account ?? null,
      workspaceAccount: workspaceAccount ?? null,
    }),

  /// Forget a pane's agent session. Called when the user closes a pane for
  /// good, mirroring `deleteScrollback`.
  clearAgentSession: (id: Uuid): Promise<void> =>
    call("clear_agent_session", { paneId: id }),

  /// Load the ymux color palette from `<config_dir>/theme.toml`.
  /// Returns the default Night Owl-inspired palette if no file exists yet.
  loadSyntaxTheme: (): Promise<YTheme> => call("load_syntax_theme"),

  /// Persist the palette back to `theme.toml`. The editor pane reads it once
  /// per session — no live reload yet.
  saveSyntaxTheme: (theme: YTheme): Promise<void> =>
    call("save_syntax_theme", { theme }),

  /// Open the theme.toml file or the ymux config directory with the OS
  /// default app. Path is selected on the Rust side from a known set so
  /// the frontend can't smuggle in arbitrary paths.
  openConfigPath: (kind: ConfigPathKind): Promise<void> =>
    call("open_config_path", { kind }),

  /// Pick and create the login folders of a new account
  /// (`<config_dir>/accounts/<id>/{claude,codex}`), so adding one never asks
  /// the user for a path.
  prepareAccountDirs: (
    id: string,
  ): Promise<{ claude_config_dir: string; codex_home: string }> =>
    call("prepare_account_dirs", { id }),

  /// Delete ymux's managed `<config>/accounts/<id>` folder (the login a
  /// deleted account was signed in with). The backend refuses invalid ids.
  removeAccountDirs: (id: string): Promise<void> => call("remove_account_dirs", { id }),

  /// Persist `blob` (serialized terminal scrollback) for a pane to disk.
  saveScrollback: (id: Uuid, blob: string): Promise<void> =>
    call("save_scrollback", { paneId: id, blob }),

  /// Whether `saveScrollback` would write this pane's blob now (false for a
  /// live agent pane or a resume still unconfirmed), so the page can skip
  /// serialising. The backend still re-decides on the save itself.
  scrollbackWanted: (id: Uuid): Promise<boolean> =>
    call("scrollback_wanted", { paneId: id }),

  /// Load the persisted scrollback for a pane, or "" if none was saved.
  loadScrollback: (id: Uuid): Promise<string> =>
    call("load_scrollback", { paneId: id }),

  /// Delete the persisted scrollback for a pane, if any.
  deleteScrollback: (id: Uuid): Promise<void> =>
    call("delete_scrollback", { paneId: id }),

  /// An editor pane's local draft of unsaved content. `src/editor/draft.ts`
  /// owns the format; `src-tauri/src/drafts.rs` stores it opaquely. Rejects
  /// with a `YmuxCallError` so `too_large` (over the cap) is distinguishable.
  /// Every save/delete carries a call-order stamp so the backend can drop a
  /// save that an async command start reordered behind a later delete.
  saveEditorDraft: (id: Uuid, blob: string): Promise<void> =>
    callKind("save_editor_draft", { paneId: id, seq: nextDraftSeq(), blob }),

  loadEditorDraft: (id: Uuid): Promise<string> => call("load_editor_draft", { paneId: id }),

  deleteEditorDraft: (id: Uuid): Promise<void> =>
    call("delete_editor_draft", { paneId: id, seq: nextDraftSeq() }),

  /// Pane ids with a draft on disk (the startup sweep).
  listEditorDrafts: (): Promise<Uuid[]> => call("list_editor_drafts"),

  /// If the OS clipboard holds an image, save it as a PNG and return that
  /// file's path; `null` means there is no image and the caller should paste
  /// text instead. Rejects when an image was found but could not be saved.
  ///
  /// Reading the clipboard in Rust rather than with `navigator.clipboard.read()`
  /// is the fix for pasted screenshots landing on disk as 0-byte PNGs: the
  /// webview's async image read handed us empty buffers.
  pasteClipboardImage: (): Promise<string | null> =>
    call("paste_clipboard_image"),

  /// Clipboard text read in Rust, `""` when there is none. Used on macOS,
  /// where `navigator.clipboard.readText()` pops WKWebView's "Paste" callout.
  readClipboardText: (): Promise<string> => call("read_clipboard_text"),

  /// Check whether `cwd` is inside a git repository.
  gitIsRepo: (cwd: string): Promise<boolean> => call("git_is_repo", { cwd }),

  /// Create a new git worktree for `branch` (based on `base`) under the
  /// repo rooted at `cwd`. Returns the absolute path of the new worktree.
  gitWorktreeAdd: (cwd: string, branch: string, base: string): Promise<string> =>
    call("git_worktree_add", { cwd, branch, base }),

  /// Current agent-tree snapshot (pane id → agents).
  getAgents: (): Promise<AgentSnapshot> => call("get_agents"),

  /// Current tab labels (pane id → the deepest process running under it).
  getPaneLabels: (): Promise<Record<Uuid, string>> => call("get_pane_labels"),

  /// Install (true) or remove (false) ymux's Claude Code hooks in
  /// every account's Claude config dir and persist the setting. Resolves
  /// with the dirs (other than the default and home) that could not be
  /// updated; rejects, setting unchanged, when the default or home one fails.
  setAgentTracking: (enabled: boolean): Promise<HookDirIssue[]> =>
    call("set_agent_tracking", { enabled }),

  // Close-to-tray (src-tauri/src/tray.rs).
  setTrayLabels: (open: string, quit: string, tooltip: string): Promise<void> =>
    call("set_tray_labels", { open, quit, tooltip }),
  quitGuardReady: (): Promise<void> => call("quit_guard_ready"),
  ackQuit: (): Promise<void> => call("ack_quit"),
  /// Resolves whether the app is now exiting (false: cancelled or stale).
  answerQuit: (proceed: boolean): Promise<boolean> => call("answer_quit", { proceed }),
  quitApp: (): Promise<void> => call("quit_app"),
  showMainWindow: (): Promise<void> => call("show_main_window"),
};

/// Header naming the pane of a raw-body `write_pane`.
const PANE_HEADER = "X-Ymux-Pane";

/// A channel message as bytes. Large chunks arrive as an `ArrayBuffer`; a
/// runtime that falls back to JSON hands over a number array.
export function channelBytes(msg: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (msg instanceof Uint8Array) return msg;
  if (msg instanceof ArrayBuffer) return new Uint8Array(msg);
  return Uint8Array.from(msg);
}

/// Subscribe to PTY stdout for a single pane. Returns an unlisten handle.
///
/// The backend sends the bytes through a `Channel` (an `ArrayBuffer` here)
/// rather than an event, whose JSON payload would spell every byte out as a
/// number. Resolves once the backend routes the pane to this channel, so
/// awaiting it before `spawnPane` misses none of the shell's first output.
export async function onPaneData(
  id: Uuid,
  handler: (data: Uint8Array) => void,
): Promise<UnlistenFn> {
  const channel = new Channel<ArrayBuffer | number[]>();
  let live = true;
  channel.onmessage = (msg) => {
    if (live) handler(channelBytes(msg));
  };
  await call("subscribe_pane_data", { id, channel });
  return () => {
    live = false;
    void call("unsubscribe_pane_data", { id, channelId: channel.id }).catch(() => {});
  };
}

/// Subscribe to the child exit event for a single pane.
export function onPaneExit(
  id: Uuid,
  handler: (code: number) => void,
): Promise<UnlistenFn> {
  return safeListen<number>(`pty:exit:${id}`, handler);
}

/// Subscribe to a pane's working-directory changes. The backend emits these
/// only when the OSC 7 cwd actually changes.
export function onPaneCwd(
  id: Uuid,
  handler: (cwd: string) => void,
): Promise<UnlistenFn> {
  return safeListen<string>(`pty:cwd:${id}`, handler);
}

/// Subscribe to agent-tree snapshots pushed after every registry change.
export function onAgentsChanged(
  handler: (snapshot: AgentSnapshot) => void,
): Promise<UnlistenFn> {
  return safeListen<AgentSnapshot>("agents:changed", handler);
}

/// Subscribe to the heartbeat the backend sends after every agent process
/// scan, changed or not (the snapshot itself arrives only on a change). The
/// handler gets when the scan sampled the process list (epoch ms).
export function onAgentsScanned(handler: (sampledAtMs: number) => void): Promise<UnlistenFn> {
  return safeListen<number>("agents:scanned", (ms) => handler(Number(ms)));
}

/// Subscribe to exact Codex turn ends read from the rollout.
export function onCodexTurnEnded(handler: (e: CodexTurnEndedEvent) => void): Promise<UnlistenFn> {
  return safeListen<CodexTurnEndedEvent>("codex-turn-ended", handler);
}

/// Subscribe to a pane leaving the rollout tail (gone or rebound).
export function onCodexTailEnded(handler: (paneId: Uuid) => void): Promise<UnlistenFn> {
  return safeListen<{ pane_id: Uuid }>("codex-tail-ended", (e) => handler(e.pane_id));
}

/// Subscribe to auto-continue decisions (one event per answered question set).
export function onAutoAnswer(
  handler: (ev: AutoAnswerEvent) => void,
): Promise<UnlistenFn> {
  return safeListen<AutoAnswerEvent>("auto-continue:answered", handler);
}

/// Subscribe to tab-label snapshots pushed by the 2 s process scan.
export function onPaneLabels(
  handler: (labels: Record<Uuid, string>) => void,
): Promise<UnlistenFn> {
  return safeListen<Record<Uuid, string>>("panes:labels", handler);
}

/// Canvas agent links (src-tauri links.rs).
export const canvasApi = {
  lastAnswer: (paneId: Uuid, sinceMs: number): Promise<LastAnswerReply> =>
    call("canvas_last_answer", { paneId, sinceMs }),
};

/// Remote server (src-tauri remote module). The setup token is write-only.
/// Library sync between PCs (src-tauri/src/sync/runtime.rs). A refusal rejects
/// with a short code as its message.
export const syncApi = {
  status: (): Promise<SyncStatus> => callKind("sync_status"),
  start: (): Promise<SyncStatus> => callKind("sync_start"),
  join: (code: string): Promise<SyncStatus> => callKind("sync_join", { code }),
  joinConfirm: (): Promise<SyncStatus> => callKind("sync_join_confirm"),
  joinCancel: (): Promise<SyncStatus> => callKind("sync_join_cancel"),
  /// The only call that returns the sync code.
  showCode: (): Promise<string> => callKind("sync_show_code"),
  stop: (): Promise<SyncStatus> => callKind("sync_stop"),
  replace: (): Promise<SyncStatus> => callKind("sync_replace"),
  /// Report display settings; the answer is what is still to be applied.
  settingsReport: (values: Record<string, unknown>): Promise<Record<string, unknown>> =>
    callKind("sync_settings_report", { values }),
  settingsEnable: (on: boolean): Promise<SyncStatus> => callKind("sync_settings_enable", { on }),
};

export function onSyncStatus(handler: (s: SyncStatus) => void): Promise<UnlistenFn> {
  return safeListen<SyncStatus>("sync://changed", handler);
}

export function onSyncSettings(handler: (e: { values: Record<string, unknown> }) => void) {
  return safeListen<{ values: Record<string, unknown> }>("sync://settings", handler);
}

export const storageApi = {
  get: (): Promise<StorageViewData> => call("storage_get"),
  /// The size alone, for the status bar; `measure` also starts measuring it.
  total: (measure = false): Promise<number | null> => call("storage_total", { measure }),
  /// `force` false: only when the last scan is missing or old.
  refresh: (force: boolean): Promise<void> => call("storage_refresh", { force }),
  delete: (ids: string[], confirmWork: boolean): Promise<StorageReport> => call("storage_delete", { ids, confirmWork }),
};

export const remoteApi = {
  status: (): Promise<RemoteStatus> => call("remote_status"),
  /// Rejects with a message on a bad address.
  configure: (c: {
    serverUrl: string;
    name: string;
    enabled: boolean;
    notifyWaiting: boolean;
    notifyDone: boolean;
    shareChat: boolean;
    shareImages: boolean;
    acceptImages: boolean;
    acceptFiles: boolean;
    allowManager: boolean;
    allowStartAgent: boolean;
  }): Promise<RemoteStatus> => call("remote_configure", c),
  /// Empty clears the stored token.
  setToken: (token: string): Promise<RemoteStatus> => call("remote_set_token", { token }),
  pairStart: (): Promise<RemotePairing> => call("remote_pair_start"),
  pairCancel: (): Promise<void> => call("remote_pair_cancel"),
  /// `check` is the six digits the user typed from the phone's screen.
  pairDecide: (
    deviceId: string,
    approve: boolean,
    cap: RemoteCap,
    check: string,
  ): Promise<RemotePairDecision> => call("remote_pair_decide", { deviceId, approve, cap, check }),
  deviceSetCap: (deviceId: string, cap: RemoteCap): Promise<RemoteStatus> =>
    call("remote_device_set_cap", { deviceId, cap }),
  deviceRemove: (deviceId: string): Promise<RemoteStatus> => call("remote_device_remove", { deviceId }),
  /// Answer a `remote://request`. `data` is the protocol's reply data for the op.
  reply: (id: number, data: unknown): Promise<void> => call("remote_reply", { id, data }),
  /// The pane list, with the manager state beside it (an older backend takes
  /// the plain list only, so `manager` is left out when there is none).
  publishPanes: (
    panes: RemotePane[],
    manager?: RemoteManagerState,
    extra?: { terminals: RemoteTerminalPane[]; start: string[] },
  ): Promise<void> =>
    call("remote_publish_panes", { panes: manager ? { panes, manager, ...extra } : panes }),
};

/// Manager agent (src-tauri manager module). `start` / `setRoot` keep the
/// error `kind` (`tracking_off`, `agent_missing`, work-folder codes).
export const managerApi = {
  start: (paneId: Uuid, resume: boolean): Promise<{ argv: string[]; cwd: string }> =>
    callKind("manager_start", { paneId, resume }),
  stop: (): Promise<void> => call("manager_stop"),
  /// Answer a `manager://request`. `data` is the tool's reply data.
  reply: (id: number, data: unknown): Promise<void> => call("manager_reply", { id, data }),
  chat: (conv: string, after: number | null, before: number | null, logSince: number): Promise<unknown> =>
    call("manager_chat", { conv, after, before, logSince }),
  setRoot: (path: string): Promise<string> => callKind("manager_set_root", { path }),
  pickRoot: (): Promise<string | null> => call("manager_pick_root"),
  getRoot: (): Promise<string> => call("manager_get_root"),
};

export function onManagerRequest(handler: (req: ManagerRequest) => void): Promise<UnlistenFn> {
  return safeListen<ManagerRequest>("manager://request", handler);
}

export function onRemoteRequest(handler: (req: RemoteRequest) => void): Promise<UnlistenFn> {
  return safeListen<RemoteRequest>("remote://request", handler);
}

export function onRemotePairRequest(handler: (req: RemotePairRequest) => void): Promise<UnlistenFn> {
  return safeListen<RemotePairRequest>("remote://pair-request", handler);
}

/// Two devices used one pairing code: nothing was paired. No payload.
export function onRemotePairConflict(handler: () => void): Promise<UnlistenFn> {
  return safeListen<unknown>("remote://pair-conflict", () => handler());
}

/// No payload: re-read `remoteApi.status()`.
export function onRemoteStatus(handler: () => void): Promise<UnlistenFn> {
  return safeListen<unknown>("remote://status", () => handler());
}

/// App-wide hotkeys and memos (src-tauri/src/library.rs). Every change answers
/// with the whole list and is also announced as `library://changed`.
export const libraryApi = {
  list: (): Promise<LibrarySnapshot> => call("library_list"),
  /// Adds `item`, or replaces the one with its id (keeping its place). A new
  /// hotkey goes last, a new memo first.
  put: (item: LibraryPut): Promise<LibrarySnapshot> => call("library_put", { item }),
  remove: (id: Uuid): Promise<LibrarySnapshot> => call("library_remove", { id }),
  /// The hotkeys' new order: all of their ids.
  reorder: (kind: LibraryItem["kind"], ids: Uuid[]): Promise<LibrarySnapshot> =>
    call("library_reorder", { kind, ids }),
  /// The owner's answers to a phone's hotkey; nothing happens unless it still
  /// reads as `seen`.
  accept: (id: Uuid, seen: HotKeyText): Promise<LibrarySnapshot> => call("library_accept", { id, seen }),
  reject: (id: Uuid, seen: HotKeyText): Promise<LibrarySnapshot> => call("library_reject", { id, seen }),
};

export function onLibraryChanged(handler: (snap: LibrarySnapshot) => void): Promise<UnlistenFn> {
  return safeListen<LibrarySnapshot>("library://changed", handler);
}
