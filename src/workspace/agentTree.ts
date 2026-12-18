// Pure model behind the workspace panel's Workspace › Pane › Agent tree.
// No DOM, no IPC: WorkspacePanel renders whatever `buildAgentTree` returns.

import { noteTitle } from "../note/noteModel";
import type {
  AgentSnapshot,
  AgentSource,
  AgentStatus,
  PaneAgents,
  PaneSpec,
  Uuid,
  Workspace,
} from "../types";
import type { PaneStatus } from "../terminal/paneStatus";
import { findPanelSpec, panelSpecs } from "../canvas/panels";
import { fileName } from "../editor/editorModel";

/// localStorage key for per-workspace expansion (spec §1).
export const EXPANDED_KEY = "ymux.workspaceTree.expanded";

/// Workspace id (as string) → expanded. Missing ids count as expanded.
export type ExpandedMap = Record<string, boolean>;

export interface AgentRow {
  /// Stable per-row key: `${paneId}:lead` / `${paneId}:sub:${id}`.
  key: string;
  /// Lead: agent kind ("claude"). Subagent: its agent_type.
  label: string;
  status: AgentStatus;
  /// 1 = lead (or a subagent with no lead), 2 = subagent nested under the lead.
  depth: 1 | 2;
  tool: string | null;
  /// The pane's lead agent (the only row with timing data), not a subagent.
  lead: boolean;
}

export interface PaneRow {
  paneId: Uuid;
  label: string;
  status: PaneStatus;
  agents: AgentRow[];
}

export interface WorkspaceTree {
  wsId: number;
  panes: PaneRow[];
}

/// Localised fallbacks, passed in so this module stays free of i18n state.
export interface TreeLabels {
  terminal: string;
  browser: string;
  subagent: string;
  /// A git pane with no repository yet (`git.title`).
  git: string;
  token_usage?: string;
  /// A memo with no text (`memo.title`).
  memo?: string;
  /// A Files panel with no title and no folder (`files.title`).
  files?: string;
  /// An editor panel with no file yet (`launcher.editor`).
  editor?: string;
}

/// The backend can't know a process-only agent's status; the pane's own
/// PaneStatusMachine is the best evidence (spec §1, "Process scan").
export function paneStatusToAgentStatus(s: PaneStatus): AgentStatus {
  switch (s) {
    case "running":
      return "working";
    case "attention":
      return "waiting";
    case "done":
      return "done";
    default:
      return "idle";
  }
}

/// A lead's status as the UI and the prompt queue should read it: the
/// backend's own for a hook-fed lead, the pane's for a process-scan lead.
export function effectiveLeadStatus(
  lead: { source: AgentSource; status: AgentStatus },
  paneStatus: PaneStatus,
): AgentStatus {
  return lead.source === "process" ? paneStatusToAgentStatus(paneStatus) : lead.status;
}

export function paneLabel(spec: PaneSpec, labels: TreeLabels): string {
  if (spec.pane_kind === "token_usage") return spec.title || labels.token_usage || "AI token usage";
  if (spec.pane_kind === "note") return spec.title || noteTitle(spec.note_text ?? "", labels.memo ?? "Memo");
  if ((spec.pane_kind ?? "terminal") === "terminal") {
    return spec.title || spec.shell || labels.terminal;
  }
  if (spec.pane_kind === "image" && spec.file_path) return spec.title || fileName(spec.file_path);
  // A preview browser is named by the HTML file it shows.
  if (spec.preview_path && spec.pane_kind !== "terminal") return spec.title || fileName(spec.preview_path);
  // An editor pane is named by its file, like its tab.
  if (spec.pane_kind === "editor" && spec.file_path) {
    return spec.title || fileName(spec.file_path);
  }
  // A git pane keeps its repository root in `cwd`: named by that folder.
  if (spec.pane_kind === "git") {
    return spec.title || (spec.cwd ? fileName(spec.cwd) : labels.git);
  }
  // A Files panel is named by its folder, like its own title row.
  if (spec.pane_kind === "files") {
    return spec.title || (spec.cwd ? fileName(spec.cwd) : labels.files ?? "Files");
  }
  if (spec.pane_kind === "editor") return spec.title || labels.editor || "Editor";
  return spec.title || spec.url || labels.browser;
}

export function agentRows(
  paneId: Uuid,
  entry: PaneAgents | undefined,
  paneStatus: PaneStatus,
  labels: TreeLabels,
): AgentRow[] {
  if (!entry) return [];
  const rows: AgentRow[] = [];
  const lead = entry.lead;
  if (lead) {
    rows.push({
      key: `${paneId}:lead`,
      label: lead.kind,
      status: effectiveLeadStatus(lead, paneStatus),
      depth: 1,
      tool: lead.tool,
      lead: true,
    });
  }
  const subDepth: 1 | 2 = lead ? 2 : 1;
  for (const s of entry.subagents) {
    rows.push({
      key: `${paneId}:sub:${s.id}`,
      label: s.agent_type || labels.subagent,
      status: s.status,
      depth: subDepth,
      tool: null,
      lead: false,
    });
  }
  return rows;
}

/// Every pane of every workspace (config order, panel order within a
/// workspace), each with its agents. Agent entries for pane ids that are in no
/// workspace are simply never looked up.
export function buildAgentTree(
  workspaces: Workspace[],
  agents: AgentSnapshot,
  statusOf: (paneId: Uuid) => PaneStatus,
  labels: TreeLabels,
): WorkspaceTree[] {
  return workspaces.map((ws) => ({
    wsId: ws.id,
    panes: panelSpecs(ws).map((spec) => {
      const status = statusOf(spec.id);
      return {
        paneId: spec.id,
        label: paneLabel(spec, labels),
        status,
        agents: agentRows(spec.id, agents[spec.id], status, labels),
      };
    }),
  }));
}

/// Owning workspace of `paneId` across *all* workspaces, hydrated or not.
export function workspaceIdOfPane(workspaces: Workspace[], paneId: Uuid): number | null {
  for (const ws of workspaces) {
    if (findPanelSpec(ws, paneId)) return ws.id;
  }
  return null;
}

/// Panes whose lead agent just entered `waiting` — each raises the pane's
/// attention status once, on the transition.
export function newlyWaitingPanes(prev: AgentSnapshot, next: AgentSnapshot): Uuid[] {
  return Object.keys(next).filter(
    (id) => next[id].lead?.status === "waiting" && prev[id]?.lead?.status !== "waiting",
  );
}

/// Panes whose lead agent was waiting and no longer is (answered, interrupted,
/// gone): each takes back the attention `newlyWaitingPanes` raised.
export function noLongerWaitingPanes(prev: AgentSnapshot, next: AgentSnapshot): Uuid[] {
  return Object.keys(prev).filter(
    (id) => prev[id].lead?.status === "waiting" && next[id]?.lead?.status !== "waiting",
  );
}

export function parseExpanded(raw: string | null): ExpandedMap {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: ExpandedMap = {};
    for (const [k, b] of Object.entries(v as Record<string, unknown>)) {
      if (typeof b === "boolean") out[k] = b;
    }
    return out;
  } catch {
    return {};
  }
}

export function isExpanded(map: ExpandedMap, wsId: number): boolean {
  return map[String(wsId)] ?? true;
}

/// Inputs to the panel's single "agent tracking is off" hint row.
export interface AgentTrackingHintInput {
  /// `Config.agent_tracking` — off by default.
  agentTracking: boolean;
  /// The whole left panel is hidden (Ctrl+B); nothing in it may show.
  panelCollapsed: boolean;
}

/// Whether the workspace panel shows its one hint row saying agent tracking
/// is off.
///
/// With `agent_tracking` off the backend never installs the Claude Code
/// hooks, so the tree has no agent rows to show and nothing on screen says
/// why — the v0.10.0 discoverability hole. The hint belongs to the *panel*,
/// not to a workspace: exactly one row, no matter how many workspaces exist.
export function showsAgentTrackingHint({
  agentTracking,
  panelCollapsed,
}: AgentTrackingHintInput): boolean {
  return !agentTracking && !panelCollapsed;
}
