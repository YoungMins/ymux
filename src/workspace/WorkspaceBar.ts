import type { ShellProfile } from "../types";
import type { WorkspaceManager } from "./WorkspaceManager";
import { mountSettings } from "../settings/SettingsOverlay";
import { isWorkspacePanelCollapsed, PANEL_TOGGLED_EVENT, toggleWorkspacePanel } from "./WorkspacePanel";
import { t, onLangChange } from "../i18n/i18n";
import { toggleSidePanel } from "../sidepanel/SidePanel";
import { openPalette, PALETTE_SHORTCUT } from "../palette/CommandPalette";
import { shortcutLabel } from "../platform";
import { openNewPanelMenu, scanAgents } from "./newPanel";

const panelToggleSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/></svg>`;
const fileDockSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="15" y1="4" x2="15" y2="20"/></svg>`;

const launcherSvg = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`;

/// Delay of the one-off shell list refresh after startup.
const SHELL_REFRESH_DELAY_MS = 5000;

export function mountWorkspaceBar(
  host: HTMLElement,
  manager: WorkspaceManager,
  shells: ShellProfile[],
): () => void {
  const bar = document.createElement("div");
  bar.className = "workspace-bar";

  // Panel toggle — far left, single source of truth for show/hide.
  const toggleBtn = document.createElement("button");
  toggleBtn.className = "workspace-bar__icon-btn";
  toggleBtn.type = "button";
  toggleBtn.innerHTML = panelToggleSvg;
  toggleBtn.title = t("workspace.togglePanel");
  toggleBtn.setAttribute("aria-label", t("workspace.togglePanel"));
  toggleBtn.addEventListener("click", () => toggleWorkspacePanel(manager));
  // Unread count, only while the panel is collapsed (its own bell is hidden then).
  const toggleBadge = document.createElement("span");
  toggleBadge.className = "workspace-panel__bell-badge workspace-bar__badge workspace-panel__bell-badge--hidden";
  toggleBtn.appendChild(toggleBadge);
  const refreshToggleBadge = (): void => {
    const items = isWorkspacePanelCollapsed() ? manager.inboxItems() : [];
    toggleBadge.textContent = String(items.length);
    toggleBadge.classList.toggle("workspace-panel__bell-badge--hidden", items.length === 0);
    toggleBadge.classList.toggle(
      "workspace-panel__bell-badge--attention",
      items.some((i) => i.status === "attention"),
    );
  };
  const cleanupBadge = manager.onInboxChange(refreshToggleBadge);
  document.addEventListener(PANEL_TOGGLED_EVENT, refreshToggleBadge);
  bar.appendChild(toggleBtn);

  // Broadcast input badge: shown while the active workspace mirrors typing to
  // its other terminals; a click turns it off.
  const broadcastBadge = document.createElement("button");
  broadcastBadge.type = "button";
  broadcastBadge.className = "workspace-bar__broadcast";
  broadcastBadge.hidden = true;
  broadcastBadge.addEventListener("click", () => manager.toggleBroadcast());
  const refreshBroadcast = (): void => {
    broadcastBadge.hidden = !manager.isBroadcasting();
    broadcastBadge.textContent = t("broadcast.badge");
    broadcastBadge.title = t("broadcast.badgeTitle");
  };
  const cleanupBroadcast = manager.onBroadcastChange(refreshBroadcast);
  refreshBroadcast();
  bar.appendChild(broadcastBadge);

  const spacer = document.createElement("div");
  spacer.className = "workspace-bar__spacer";
  bar.appendChild(spacer);

  // "+" launcher: a dropdown of agents, shells and panes.
  const launchBtn = document.createElement("button");
  launchBtn.className = "workspace-bar__icon-btn";
  launchBtn.type = "button";
  launchBtn.innerHTML = launcherSvg;
  launchBtn.title = t("launcher.button");
  launchBtn.setAttribute("aria-label", t("launcher.button"));
  launchBtn.setAttribute("aria-haspopup", "menu");
  const openLauncherSoon = (): void => {
    // Measured here: the bar may have moved since it was mounted.
    const r = launchBtn.getBoundingClientRect();
    void openNewPanelMenu(manager, { x: r.left, y: r.bottom + 2, rescan: true });
  };
  launchBtn.addEventListener("click", openLauncherSoon);
  bar.appendChild(launchBtn);
  void scanAgents();

  // Command palette: the only visible way to find the commands that have no
  // button of their own.
  const paletteBtn = document.createElement("button");
  paletteBtn.className = "workspace-bar__icon-btn";
  paletteBtn.type = "button";
  paletteBtn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`;
  const refreshPaletteBtn = (): void => {
    const label = `${t("palette.title")} (${shortcutLabel(PALETTE_SHORTCUT)})`;
    paletteBtn.title = label;
    paletteBtn.setAttribute("aria-label", label);
  };
  refreshPaletteBtn();
  paletteBtn.addEventListener("click", () => openPalette());
  bar.appendChild(paletteBtn);

  const shellPicker = document.createElement("select");
  shellPicker.className = "workspace-bar__shell";
  shellPicker.title = t("workspace.shellTitle");
  const fillShellPicker = (): void => {
    shellPicker.replaceChildren();
    for (const s of manager.allShells) {
      const opt = document.createElement("option");
      opt.value = s.name;
      opt.textContent = s.name;
      shellPicker.appendChild(opt);
    }
    if (manager.allShells.length > 0) shellPicker.value = manager.defaultShell;
  };
  fillShellPicker();
  // A shell installed after startup shows up when the picker is touched, and
  // once shortly after boot (the backend rescans in the background).
  manager.onShellsChange = fillShellPicker;
  shellPicker.addEventListener("pointerdown", () => void manager.refreshShells());
  shellPicker.addEventListener("focus", () => void manager.refreshShells());
  window.setTimeout(() => void manager.refreshShells(), SHELL_REFRESH_DELAY_MS);
  shellPicker.addEventListener("change", () => {
    manager.setDefaultShell(shellPicker.value);
  });
  // Reflect the persisted default, and follow along when Settings → General
  // changes it — the two controls edit the same value.
  if (shells.length > 0) shellPicker.value = manager.defaultShell;
  manager.onDefaultShellChange = (name) => {
    shellPicker.value = name;
  };
  bar.appendChild(shellPicker);

  // Side panel toggle: the mirror image of the workspace-panel toggle.
  const dockBtn = document.createElement("button");
  dockBtn.className = "workspace-bar__icon-btn";
  dockBtn.type = "button";
  dockBtn.innerHTML = fileDockSvg;
  dockBtn.title = t("sidepanel.toggle");
  dockBtn.setAttribute("aria-label", t("sidepanel.toggle"));
  dockBtn.addEventListener("click", () => toggleSidePanel());
  bar.appendChild(dockBtn);

  const cleanupHelp = mountSettings(bar, manager);

  host.appendChild(bar);

  const cleanupLang = onLangChange(() => {
    refreshBroadcast();
    toggleBtn.title = t("workspace.togglePanel");
    toggleBtn.setAttribute("aria-label", t("workspace.togglePanel"));
    launchBtn.title = t("launcher.button");
    launchBtn.setAttribute("aria-label", t("launcher.button"));
    refreshPaletteBtn();
    shellPicker.title = t("workspace.shellTitle");
    dockBtn.title = t("sidepanel.toggle");
    dockBtn.setAttribute("aria-label", t("sidepanel.toggle"));
  });

  return () => {
    cleanupLang();
    cleanupBadge();
    cleanupBroadcast();
    document.removeEventListener(PANEL_TOGGLED_EVENT, refreshToggleBadge);
    cleanupHelp();
    bar.remove();
  };
}
