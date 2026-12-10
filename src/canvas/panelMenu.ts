// Registry of context-menu contributions for a canvas panel. Plan 3 (agent
// links) registers its entries here; the canvas host appends them to the menu.
import type { ContextMenuEntry } from "../menu/ContextMenu";
import type { Uuid } from "../types";

export type PanelMenuProvider = (paneId: Uuid) => ContextMenuEntry[];

const providers: PanelMenuProvider[] = [];

export function registerPanelMenu(provider: PanelMenuProvider): () => void {
  providers.push(provider);
  return () => {
    const i = providers.indexOf(provider);
    if (i >= 0) providers.splice(i, 1);
  };
}

/** Providers in registration order; each non-empty group is preceded by a separator. */
export function panelMenuEntries(paneId: Uuid): ContextMenuEntry[] {
  const out: ContextMenuEntry[] = [];
  for (const p of providers.slice()) {
    const group = p(paneId);
    if (group.length === 0) continue;
    out.push("separator", ...group);
  }
  return out;
}
