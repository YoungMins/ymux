// Pure model for per-pane AI-CLI accounts (CLAUDE_CONFIG_DIR / CODEX_HOME
// profiles). The backend (`src-tauri/src/accounts.rs`) turns the effective
// account into env vars at spawn; this side decides which profile that is for
// the title badge, and keeps the profile list every UI reads.

import type { AccountProfile, Workspace } from "../types";
import { mutatePanelSpec, panelSpecs } from "../canvas/panels";
import { uuidv4 } from "../types";

/// `PaneSpec.account` value meaning "no account, even if the workspace has
/// one". Mirrors `accounts::ACCOUNT_NONE` in Rust.
export const ACCOUNT_NONE = "none";

export interface AccountBadge {
  id: string;
  name: string;
  /// "#rrggbb" or "" for the default dot colour.
  color: string;
}

/// Short stable id: 8 hex chars, so it can never equal `ACCOUNT_NONE`.
export function newAccountId(): string {
  return uuidv4().replace(/-/g, "").slice(0, 8);
}

/// Badge colours handed out to new accounts in turn.
export const ACCOUNT_COLORS = ["#e5873b", "#4aa3df", "#5cb85c", "#b07cd8", "#e0587a", "#d9b341"];

/// Colour for the account added after `existing`: the first palette colour
/// no account uses yet, else cycling by count.
export function nextAccountColor(existing: readonly AccountProfile[]): string {
  const used = new Set(existing.map((a) => normalizeColor(a.color)));
  return ACCOUNT_COLORS.find((c) => !used.has(c)) ?? ACCOUNT_COLORS[existing.length % ACCOUNT_COLORS.length];
}

/// Name for the account added after `existing` when the user gives none:
/// `"<base> N"` with the smallest N >= count + 1 that is not taken.
export function nextAccountName(existing: readonly AccountProfile[], base: string): string {
  const taken = new Set(existing.map((a) => a.name.trim()));
  let n = existing.length + 1;
  while (taken.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/// Agents (`DetectedAgent.id`) whose login an account switches: Claude Code
/// reads `CLAUDE_CONFIG_DIR`, Codex `CODEX_HOME`. The launcher asks which
/// account to start these under.
export function agentUsesAccounts(agentId: string): boolean {
  return agentId === "claude" || agentId === "codex";
}

/// Whether both of `profile`'s folders are the ones ymux made for it
/// (`<base>/accounts/<id>/claude` and `.../codex` with base `~/.ymux` or the config dir, from
/// `prepare_account_dirs`), so deleting the account may delete them too. A
/// hand-entered folder is someone's real login and must never qualify, so
/// both must match, under this profile's own id. Separators are compared
/// after folding `\` to `/` (Windows paths); the backend re-checks the id.
export function isManagedAccount(profile: AccountProfile): boolean {
  // An id with a separator or `..` could make the suffix match a foreign
  // folder; `newAccountId` only mints hex.
  if (!/^[A-Za-z0-9_-]+$/.test(profile.id)) return false;
  const tail = (dir: string, leaf: string): boolean => {
    const norm = dir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    return norm.endsWith(`/accounts/${profile.id}/${leaf}`);
  };
  return tail(profile.claude_config_dir, "claude") && tail(profile.codex_home, "codex");
}

/// The folder ymux made for a managed account (`.../accounts/<id>`): the
/// parent of its claude folder, in the spelling the profile stores. "" when
/// the profile is not managed.
export function managedAccountRoot(profile: AccountProfile): string {
  if (!isManagedAccount(profile)) return "";
  const dir = profile.claude_config_dir.trim().replace(/[\\/]+$/, "");
  return dir.replace(/[\\/]claude$/, "");
}

/// How many running terminals were started under account `id`, given each
/// pane's `liveAccountId()` (null = no running PTY).
export function countLiveOnAccount(liveIds: readonly (string | null)[], id: string): number {
  return liveIds.filter((x) => x === id).length;
}

/// Same resolution as the backend: the pane's own non-empty choice wins over
/// the workspace default, `ACCOUNT_NONE` opts out, an unknown id is nothing.
export function effectiveAccount(
  accounts: readonly AccountProfile[],
  paneAccount: string | undefined,
  workspaceAccount: string | undefined,
): AccountProfile | null {
  const id = paneAccount || workspaceAccount || "";
  if (id === "" || id === ACCOUNT_NONE) return null;
  return accounts.find((a) => a.id === id) ?? null;
}

export interface AccountChoice {
  /// "" = inherit the workspace's, `ACCOUNT_NONE` = no account, else a profile id.
  id: string;
  /// Profile name (id when unnamed); "" for the two fixed rows.
  name: string;
  current: boolean;
}

/// The rows of a pane's "Switch account" menu: inherit, each profile, none.
/// The pane's own choice is the current one; a deleted account counts as
/// inherit, as in the settings dialog and for the backend.
export function paneAccountChoices(
  accounts: readonly AccountProfile[],
  paneAccount: string | undefined,
): AccountChoice[] {
  const own = paneAccount === ACCOUNT_NONE || accounts.some((a) => a.id === paneAccount) ? paneAccount : "";
  return [
    { id: "", name: "", current: own === "" },
    ...accounts.map((a) => ({ id: a.id, name: a.name || a.id, current: own === a.id })),
    { id: ACCOUNT_NONE, name: "", current: own === ACCOUNT_NONE },
  ];
}

/// The configured account (`badgeId`, null = no account) differs from the one
/// the running PTY was started under (`liveId`: the account id, "" = started
/// with none, null = no PTY running, which nothing can be pending for: the
/// next start reads the config). A running process keeps its environment, so
/// a mismatch needs a respawn to apply, in both directions (to and from "no
/// account").
export function isAccountPending(badgeId: string | null, liveId: string | null): boolean {
  return liveId !== null && liveId !== (badgeId ?? "");
}

/// The panes a changed account choice leaves running under the old account:
/// each pane's configured badge id and `liveAccountId()` (null = no PTY).
export function panesNeedingAccountRestart(
  panes: readonly { id: string; badgeId: string | null; liveId: string | null }[],
): string[] {
  return panes.filter((p) => isAccountPending(p.badgeId, p.liveId)).map((p) => p.id);
}

export function toBadge(a: AccountProfile | null): AccountBadge | null {
  return a ? { id: a.id, name: a.name, color: normalizeColor(a.color) } : null;
}

/// "#rrggbb" (lower-cased) or "" when the text is not a valid colour.
export function normalizeColor(raw: string): string {
  const v = raw.trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(v) ? v : "";
}

/// Remove every reference to account `id` from the workspaces: panes fall
/// back to "inherit" and workspaces to "no default". Returns whether anything
/// changed.
export function clearAccountRefs(workspaces: Workspace[], id: string): boolean {
  let changed = false;
  for (const ws of workspaces) {
    if (ws.account === id) {
      ws.account = "";
      changed = true;
    }
    for (const p of panelSpecs(ws)) {
      if (p.account === id) {
        mutatePanelSpec(ws, p.id, (spec) => {
          spec.account = "";
        });
        changed = true;
      }
    }
  }
  return changed;
}

// ── Shared profile list ──────────────────────────────────────────────────
// The pane settings dialog, the workspace context menu and the title badges
// all need the current list; `WorkspaceManager` owns the config and pushes it
// here.

let current: readonly AccountProfile[] = [];

export function getAccounts(): readonly AccountProfile[] {
  return current;
}

export function setAccountsList(next: readonly AccountProfile[]): void {
  current = next;
}
