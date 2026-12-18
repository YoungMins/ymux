// The empty canvas: a workspace with no panels shows the most useful items of
// the shared New panel list as buttons, plus one line about the right-click
// menu and the command palette. It lives inside each canvas, never covers a
// panel (it exists only while there are none), and starts nothing by itself.

import { panelList } from "../canvas/panels";
import { fill } from "../git/worktreeFlow";
import { onLangChange, t } from "../i18n/i18n";
import { PALETTE_SHORTCUT } from "../palette/CommandPalette";
import { shortcutLabel } from "../platform";
import type { WorkspaceCanvas } from "../canvas/WorkspaceCanvas";
import {
  newPanelItemLabel,
  newPanelItemsFor,
  newPanelItemTitle,
  openNewPanelMenu,
  runNewPanelItem,
  scanAgents,
} from "../workspace/newPanel";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { emptyActions, emptyStateVisible } from "./onboardModel";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  parent?.appendChild(e);
  return e;
}

/// Put an empty-state overlay in every canvas, now and for each created later.
export function mountEmptyStates(manager: WorkspaceManager): void {
  const refreshers = new Set<(force?: boolean) => void>();
  manager.onTreeChange(() => refreshers.forEach((r) => r()));
  onLangChange(() => refreshers.forEach((r) => r(true)));

  manager.onCanvasCreated((wsId, canvas) => {
    const refresh = attach(manager, wsId, canvas);
    refreshers.add(refresh);
    canvas.onDispose(() => refreshers.delete(refresh));
  });
}

function attach(manager: WorkspaceManager, wsId: number, canvas: WorkspaceCanvas): (force?: boolean) => void {
  const root = el("div", "empty-state", canvas.element);
  root.hidden = true;
  let shown = false;
  /// Bumped per render so a detection that finishes late cannot repaint a stale box.
  let token = 0;

  const panelCount = (): number => {
    const ws = manager.workspaces.find((w) => w.id === wsId);
    return ws ? panelList(ws).length : 1;
  };

  const render = async (): Promise<void> => {
    const mine = ++token;
    const [agents] = await Promise.all([scanAgents(), manager.refreshShells()]);
    if (mine !== token || !shown) return;
    const box = el("div", "empty-state__box");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", t("onboard.empty.title"));
    el("div", "empty-state__title", box).textContent = t("onboard.empty.title");
    const row = el("div", "empty-state__actions", box);
    const centre = canvas.isSplit() ? undefined : canvas.viewportCenterWorld();
    emptyActions(newPanelItemsFor(manager, agents)).forEach((item, i) => {
      const b = el("button", i === 0 ? "btn btn--lg btn--ghost" : "btn btn--lg", row);
      b.type = "button";
      b.textContent = newPanelItemLabel(item);
      const tip = newPanelItemTitle(item);
      if (tip) b.title = tip;
      b.addEventListener("click", () => {
        const r = b.getBoundingClientRect();
        runNewPanelItem(manager, item, { x: r.left, y: r.bottom }, centre);
      });
    });
    const more = el("button", "btn btn--lg", row);
    more.type = "button";
    more.textContent = t("onboard.empty.more");
    more.addEventListener("click", () => {
      const r = more.getBoundingClientRect();
      void openNewPanelMenu(manager, { x: r.left, y: r.bottom, center: centre });
    });
    el("div", "empty-state__hint", box).textContent = fill(t("onboard.empty.hint"), {
      key: shortcutLabel(PALETTE_SHORTCUT),
    });
    root.replaceChildren(box);
  };

  const refresh = (force = false): void => {
    const visible = emptyStateVisible({
      panelCount: panelCount(),
      isManager: wsId !== 0 && wsId === manager.managerWorkspaceId(),
    });
    if (!visible) {
      shown = false;
      token++;
      root.hidden = true;
      root.replaceChildren();
      return;
    }
    if (shown && !force) return;
    shown = true;
    root.hidden = false;
    void render();
  };

  canvas.onGeometryChange(refresh);
  refresh();
  return refresh;
}
