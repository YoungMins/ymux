// The legacy `root` layout tree. Canvas workspaces store `panels`; `root` is
// only read by the one-time migration (src/canvas/migrate.ts), by the
// fallback readers in src/canvas/panels.ts, and written once for a new
// workspace. `paneNode` / `nodeToSpec` are CLAUDE.md rule 2's third place.

import type { HotKeyDef, LayoutNode, PaneSpec } from "../types";
import { uuidv4 } from "../types";

export function newPane(shell: string, cwd: string | null = null): PaneSpec {
  return {
    id: uuidv4(),
    title: null,
    shell,
    cwd,
    startup_cmd: null,
    env: [],
    pane_kind: "terminal",
    url: null,
    hotkeys: [],
  };
}

export function newBrowserPane(url: string): PaneSpec {
  return {
    id: uuidv4(),
    title: null,
    shell: "",
    cwd: null,
    startup_cmd: null,
    env: [],
    pane_kind: "native_browser",
    url,
    hotkeys: [],
  };
}

export function paneNode(spec: PaneSpec): LayoutNode {
  return {
    kind: "pane",
    id: spec.id,
    title: spec.title,
    shell: spec.shell,
    cwd: spec.cwd,
    startup_cmd: spec.startup_cmd,
    env: spec.env,
    pane_kind: spec.pane_kind ?? "terminal",
    url: spec.url ?? null,
    hotkeys: spec.hotkeys ?? [],
    bg_color: spec.bg_color ?? "",
    worktree_path: spec.worktree_path ?? "",
    file_path: spec.file_path ?? "",
    account: spec.account ?? "",
    note_text: spec.note_text ?? "",
    note_color: spec.note_color ?? "",
    preview_path: spec.preview_path ?? "",
    view_mode: spec.view_mode ?? "",
  };
}

export function nodeToSpec(node: LayoutNode & { kind: "pane" }): PaneSpec {
  return {
    id: node.id,
    title: node.title,
    shell: node.shell,
    cwd: node.cwd,
    startup_cmd: node.startup_cmd,
    env: node.env,
    pane_kind: node.pane_kind ?? "terminal",
    url: node.url ?? null,
    hotkeys: (node.hotkeys ?? []) as HotKeyDef[],
    bg_color: node.bg_color ?? "",
    worktree_path: node.worktree_path ?? "",
    file_path: node.file_path ?? "",
    account: node.account ?? "",
    note_text: node.note_text ?? "",
    note_color: node.note_color ?? "",
    preview_path: node.preview_path ?? "",
    view_mode: node.view_mode ?? "",
  };
}

/// Depth-first list of the panes of a tree (migration and the empty-panels fallback).
export function panes(root: LayoutNode): PaneSpec[] {
  const out: PaneSpec[] = [];
  walk(root, (node) => {
    if (node.kind === "pane") out.push(nodeToSpec(node));
  });
  return out;
}

function walk(node: LayoutNode, visit: (n: LayoutNode) => void): void {
  visit(node);
  if (node.kind === "split") {
    walk(node.a, visit);
    walk(node.b, visit);
  } else if (node.kind === "tabs") {
    for (const c of node.children) walk(c, visit);
  }
}
