import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { t } from "../i18n/i18n";
import { askText } from "../ui/Dialog";
import { openTokenDock, toggleFileDock } from "../sidepanel/SidePanel";
import { api, errorKind, gitApi } from "../ipc/bridge";
import { openDiffReview } from "../diff/DiffReview";
import { openFanoutCompare } from "../fanout/FanoutCompare";
import { toggleAutoContinue } from "../autocontinue/control";
import { ALIGN_ACTIONS } from "../canvas/align";

export interface CommandDef {
  id: string;
  label: () => string;
  keybinding?: string;
  action: () => void | Promise<void>;
}

export function builtinCommands(manager: WorkspaceManager): CommandDef[] {
  return [
    { id: "usage.add", label: () => t("usage.title"), action: () => openTokenDock() },
    {
      id: "pane.splitH",
      label: () => t("shortcut.splitH"),
      keybinding: "Ctrl+Shift+H",
      action: () => void manager.splitFocused("horizontal"),
    },
    {
      id: "pane.splitV",
      label: () => t("shortcut.splitV"),
      keybinding: "Ctrl+Shift+V",
      action: () => void manager.splitFocused("vertical"),
    },
    {
      id: "canvas.splitToggle",
      label: () => t("canvas.splitToggle"),
      action: () => manager.toggleSplitLayout(),
    },
    {
      id: "canvas.arrange",
      label: () => t("arrange.menu"),
      action: () => manager.startArrange("arrange"),
    },
    {
      id: "canvas.linkTo",
      label: () => t("arrange.linkCommand"),
      action: () => manager.startArrange("link"),
    },
    {
      id: "diff.review",
      label: () => t("diff.command"),
      action: async () => {
        const notify = (body: string) => void api.notify(t("diff.command"), body).catch(() => {});
        const cwd = await manager.focusedCwd();
        if (!cwd) return notify(t("diff.noCwd"));
        try {
          await openDiffReview(await gitApi.repoRoot(cwd));
        } catch (e) {
          notify(errorKind(e) === "not_a_repo" ? t("diff.notRepo") : t("diff.noCwd"));
        }
      },
    },
    {
      id: "fanout.start",
      label: () => t("fanout.command"),
      action: () => void manager.openFanout(),
    },
    {
      id: "fanout.compare",
      label: () => t("fanoutCmp.command"),
      action: () => void openFanoutCompare(),
    },
    {
      id: "pane.worktree",
      label: () => t("worktree.command"),
      action: () => void manager.openWorktreePane("horizontal"),
    },
    {
      id: "pane.settings",
      label: () => t("hotkey.title"),
      action: () => {
        const id = manager.activePaneId();
        if (!id) return;
        // The terminal pane's own ⚙ button opens the modal with that pane's
        // hotkeys, colour and account wired up, so go through it.
        document
          .querySelector<HTMLElement>(`.pane[data-pane-id="${id}"] .hotkey-bar__btn--manage`)
          ?.click();
      },
    },
    {
      id: "pane.close",
      label: () => t("shortcut.close"),
      keybinding: "Ctrl+Shift+W",
      action: () => void manager.closeFocused(),
    },
    {
      id: "pane.reopen",
      label: () => t("shortcut.reopenPane"),
      keybinding: "Ctrl+Shift+Y",
      action: () => void manager.reopenClosedPane(),
    },
    {
      id: "pane.queuePrompt",
      label: () => t("shortcut.queuePrompt"),
      keybinding: "Ctrl+Shift+K",
      action: () => manager.queuePromptFocused(),
    },
    {
      id: "pane.restartTerminal",
      label: () => t("account.restartTerminal"),
      action: () => manager.restartTerminalFocused(),
    },
    {
      id: "workspace.broadcast",
      label: () => t(manager.isBroadcasting() ? "broadcast.stop" : "shortcut.broadcast"),
      keybinding: "Ctrl+Shift+B",
      action: () => manager.toggleBroadcast(),
    },
    {
      id: "links.start",
      label: () => t("links.start"),
      action: () => manager.startLinkConversationFocused(),
    },
    {
      id: "links.stopAll",
      label: () => t("links.stopAll"),
      action: () => manager.stopAllLinks(),
    },
    {
      id: "pane.autoContinue",
      label: () => t("autoContinue.command"),
      action: async () => {
        const id = manager.activePaneId();
        if (!id) return;
        try {
          await toggleAutoContinue(id);
        } catch (e) {
          console.warn("set_auto_continue failed:", e);
        }
      },
    },
    {
      id: "pane.newTab",
      label: () => t("shortcut.newTab"),
      keybinding: "Ctrl+Shift+T",
      action: () => void manager.newPanel(),
    },
    {
      id: "pane.zoom",
      label: () => t("shortcut.zoom"),
      keybinding: "Ctrl+Shift+Z",
      action: () => manager.toggleFullscreenFocused(),
    },
    {
      id: "inbox.next",
      label: () => t("shortcut.inboxNext"),
      keybinding: "Ctrl+Shift+U",
      action: () => {
        manager.focusNextAttention();
      },
    },
    {
      id: "pane.rename",
      label: () => t("shortcut.rename"),
      keybinding: "Ctrl+Shift+R",
      action: async () => {
        const current = manager.getFocusedTitle() ?? "";
        const next = await askText(t("app.paneTitle"), current);
        if (next !== null) manager.renameFocused(next);
      },
    },
    {
      id: "font.increase",
      label: () => t("shortcut.fontIncrease"),
      keybinding: "Ctrl++",
      action: () => manager.bumpFontSize(1),
    },
    {
      id: "font.decrease",
      label: () => t("shortcut.fontDecrease"),
      keybinding: "Ctrl+-",
      action: () => manager.bumpFontSize(-1),
    },
    {
      id: "font.reset",
      label: () => t("shortcut.fontReset"),
      keybinding: "Ctrl+0",
      action: () => manager.resetZoomOrFont(),
    },
    ...ALIGN_ACTIONS.map((action): CommandDef => ({
      id: `canvas.align.${action}`,
      label: () => t(`canvas.align.${action}`),
      action: () => manager.alignSelection(action),
    })),
    {
      id: "canvas.zoomReset",
      label: () => t("canvas.zoomReset"),
      action: () => manager.resetZoomOrFont(),
    },
    {
      id: "pane.search",
      label: () => t("shortcut.search"),
      keybinding: "Ctrl+F",
      action: () => manager.toggleSearchOnFocused(),
    },
    {
      id: "pane.focusNext",
      label: () => t("shortcut.nextPane"),
      keybinding: "Ctrl+Tab",
      action: () => manager.cycleFocus(1),
    },
    {
      id: "pane.focusPrev",
      label: () => t("shortcut.prevPane"),
      keybinding: "Ctrl+Shift+Tab",
      action: () => manager.cycleFocus(-1),
    },
    {
      id: "pane.swapPrev",
      label: () => t("shortcut.swapPane"),
      keybinding: "Ctrl+Shift+←",
      action: () => manager.swapFocused(-1),
    },
    {
      id: "pane.swapNext",
      label: () => t("shortcut.swapPane"),
      keybinding: "Ctrl+Shift+→",
      action: () => manager.swapFocused(1),
    },
    {
      id: "memo.new",
      label: () => t("memo.new"),
      keybinding: "Ctrl+Alt+N",
      action: () => void manager.addMemo(),
    },
    {
      id: "pane.splitFiles",
      label: () => t("files.splitCommand"),
      action: () => void manager.splitFocusedFiles("horizontal"),
    },
    {
      id: "pane.splitGit",
      label: () => t("git.splitCommand"),
      action: () => void manager.splitFocusedGit("horizontal"),
    },
    {
      id: "pane.splitEditor",
      label: () => t("editor.split"),
      action: () => void manager.splitFocusedEditor("horizontal"),
    },
    {
      id: "filedock.toggle",
      label: () => t("filedock.toggle"),
      keybinding: "Ctrl+Shift+E",
      action: () => toggleFileDock(),
    },
    {
      id: "workspace.rename",
      label: () => t("workspace.renamePrompt"),
      action: async () => {
        const wsId = manager.activeIdValue;
        const current = manager.getWorkspaceName(wsId) ?? "";
        const next = await askText(t("workspace.renamePrompt"), current);
        if (next !== null) manager.renameWorkspace(wsId, next);
      },
    },
    {
      id: "workspace.new",
      label: () => t("workspace.addWorkspace"),
      action: () => void manager.addWorkspace(),
    },
    {
      id: "workspace.delete",
      label: () => t("workspace.deleteWorkspace"),
      action: () => void manager.deleteWorkspace(manager.activeIdValue),
    },
    {
      id: "workspace.favorite",
      label: () => t("workspace.favToggle"),
      action: () => void manager.toggleFavorite(manager.activeIdValue),
    },
    {
      id: "workspace.category",
      label: () => t("workspace.categorySet"),
      action: async () => {
        const wsId = manager.activeIdValue;
        const next = await askText(t("workspace.categoryPrompt"), manager.active.category ?? "");
        if (next !== null) manager.setCategory(wsId, next);
      },
    },
    {
      id: "workspace.archive",
      label: () => t("workspace.archiveAction"),
      action: () => void manager.archiveWorkspace(manager.activeIdValue),
    },
    ...Array.from({ length: 9 }, (_, i) => ({
      id: `workspace.${i + 1}`,
      label: () => `${t("shortcut.switchWs")} ${i + 1}`,
      keybinding: `Ctrl+Alt+${i + 1}`,
      action: () => void manager.activateByPosition(i + 1),
    })),
    {
      // The real quit (closing the window only hides it to the tray): the
      // same unsaved-editors prompt as the tray's Quit.
      id: "app.quit",
      label: () => t("app.quit"),
      action: () => void api.quitApp().catch((e) => console.warn("quit_app failed:", e)),
    },
  ];
}

export function fuzzyMatch(query: string, text: string): boolean {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let qi = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) qi++;
  }
  return qi === q.length;
}
