// "One viewer tab per pane, reused" (spec §4). The dock's second Enter must
// replace the file in the tab that is already open, not pile tabs up — but
// the user can close that tab at any time, so the registry is advisory and
// every decision is re-validated against the group's current members.

import type { Uuid } from "../types";

export type ViewerAction = { kind: "reuse"; paneId: Uuid } | { kind: "create" };

/// `registered` is the viewer tab remembered for this group (if any),
/// `members` the group's tab ids right now.
export function viewerTabAction(
  registered: Uuid | undefined,
  members: readonly Uuid[],
): ViewerAction {
  if (registered && members.includes(registered)) {
    return { kind: "reuse", paneId: registered };
  }
  return { kind: "create" };
}

/// The registry key of an anchor's viewer of one kind: an editor, an image
/// panel and an HTML preview browser can all sit beside the same anchor.
export function viewerKey(anchor: Uuid, kind: string): string {
  return `${anchor}|${kind}`;
}

/// Does registry key `key` belong to `anchor`?
export function viewerKeyIsOf(key: string, anchor: Uuid): boolean {
  return key.startsWith(`${anchor}|`);
}

/// `viewerTabAction` that also insists the registered panel is still of the
/// wanted `kind`: a panel re-pointed to another kind is not a viewer of this one.
export function viewerAction(
  registered: Uuid | undefined,
  members: readonly Uuid[],
  kindOf: (id: Uuid) => string | undefined,
  kind: string,
): ViewerAction {
  const action = viewerTabAction(registered, members);
  if (action.kind === "reuse" && kindOf(action.paneId) !== kind) return { kind: "create" };
  return action;
}
