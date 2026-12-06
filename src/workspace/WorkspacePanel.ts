import type { WorkspaceManager } from "./WorkspaceManager";
import {
  editableWorkspaceName,
  formatWorkspaceLabel,
  nextWorkspaceName,
} from "./workspaceLabel";
import { insertIndexFromMidpoints } from "./reorder";
import {
  cleanCategory,
  knownCategories,
  sectionKey,
  sections as listSections,
  visibleCount,
  type DropTarget,
  type SectionRef,
} from "./sections";
import {
  toggle as toggleNotes,
  hasNotes,
  onNotesChange,
} from "../notes/NotesOverlay";
import { t, onLangChange } from "../i18n/i18n";
import { askConfirm, askText } from "../ui/Dialog";
import { showContextMenu, type ContextMenuEntry } from "../menu/ContextMenu";
import { describeAge } from "../terminal/resumePlan";
import { agentDisplayName } from "./closeConfirm";
import { fill } from "../git/worktreeFlow";
import { inboxSummary, type InboxItem } from "./inbox";
import { describeError } from "../ipc/bridge";
import type { Uuid } from "../types";
import {
  buildAgentTree,
  isExpanded,
  parseExpanded,
  showsAgentTrackingHint,
  EXPANDED_KEY,
  type AgentRow,
  type ExpandedMap,
  type PaneRow,
  type TabRow,
  type TreeLabels,
} from "./agentTree";
import { agentBadges } from "./agentTiming";

const COLLAPSE_KEY = "ymux:workspace-panel:collapsed";

/// Collapsed sections (a JSON array of `sectionKey`s) and whether the archive
/// footer is open; each its own key, like the panel collapse above.
const SECTIONS_COLLAPSED_KEY = "ymux:workspace-panel:sections-collapsed";
const ARCHIVE_OPEN_KEY = "ymux:workspace-panel:archive-open";

/// Class that hides the whole panel. Also the second input to
/// `showsAgentTrackingHint` — a hidden panel shows no hint either.
const COLLAPSED_CLASS = "workspace-panel--collapsed";

/// Vertical travel (px) before a press turns into a reorder drag. Below this a
/// press is still a plain click, so switching workspaces stays a single tap.
const DRAG_THRESHOLD_PX = 4;

const noteIconSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>`;

function wsTooltip(id: number, manager: WorkspaceManager): string {
  const name = manager.getWorkspaceName(id);
  const pos = manager.workspacePosition(id);
  const base = name ? `${pos}: ${name}` : `Workspace ${pos}`;
  return `${base} (Ctrl+Alt+${pos}) — ${t("workspace.dblclickRename")}, ${t("workspace.dragReorder")}`;
}

/// Read the persisted collapsed flag (default: expanded). localStorage may
/// throw in some webview contexts, so treat any failure as "expanded".
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
  } catch {
    /* localStorage unavailable — collapse just won't persist */
  }
}

function readCollapsedSections(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(SECTIONS_COLLAPSED_KEY) ?? "[]") as unknown;
    return new Set(Array.isArray(raw) ? raw.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

function writeCollapsedSections(set: Set<string>): void {
  try {
    localStorage.setItem(SECTIONS_COLLAPSED_KEY, JSON.stringify([...set]));
  } catch {
    /* localStorage unavailable — section collapse just won't persist */
  }
}

function readArchiveOpen(): boolean {
  try {
    return localStorage.getItem(ARCHIVE_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeArchiveOpen(open: boolean): void {
  try {
    localStorage.setItem(ARCHIVE_OPEN_KEY, open ? "1" : "0");
  } catch {
    /* localStorage unavailable — the archive just starts closed */
  }
}

/// Where a context menu opens: the pointer, or under the element when the
/// ContextMenu key / Shift+F10 fired it (those carry no coordinates).
function menuPoint(ev: MouseEvent, el: HTMLElement): { x: number; y: number } {
  if (ev.clientX === 0 && ev.clientY === 0) {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.bottom };
  }
  return { x: ev.clientX, y: ev.clientY };
}

/// Per-workspace tree expansion, persisted under `ymux.workspaceTree.expanded`.
function readExpanded(): ExpandedMap {
  try {
    return parseExpanded(localStorage.getItem(EXPANDED_KEY));
  } catch {
    return {};
  }
}

function writeExpanded(map: ExpandedMap): void {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(map));
  } catch {
    /* localStorage unavailable — expansion just won't persist */
  }
}

function treeLabels(): TreeLabels {
  return {
    terminal: t("terminal.defaultTitle"),
    browser: t("tree.browser"),
    subagent: t("tree.subagent"),
    git: t("git.title"),
    token_usage: t("usage.title"),
  };
}

export function mountWorkspacePanel(
  host: HTMLElement,
  manager: WorkspaceManager,
): () => void {
  const panel = document.createElement("div");
  panel.className = "workspace-panel";
  if (readCollapsed()) panel.classList.add(COLLAPSED_CLASS);

  const header = document.createElement("div");
  header.className = "workspace-panel__header";
  const headerTitle = document.createElement("span");
  headerTitle.textContent = t("workspace.panelTitle");
  header.appendChild(headerTitle);
  panel.appendChild(header);

  // ── Attention inbox bell ───────────────────────────────────────────
  const bell = document.createElement("button");
  bell.type = "button";
  bell.className = "workspace-panel__bell";
  const bellIcon = document.createElement("span");
  bellIcon.textContent = "\u{1F514}";
  bellIcon.setAttribute("aria-hidden", "true");
  const badge = document.createElement("span");
  badge.className = "workspace-panel__bell-badge";
  bell.append(bellIcon, badge);
  header.appendChild(bell);

  const ageText = (since: number): string => {
    const { unit, count } = describeAge((Date.now() - since) / 1000);
    return unit === "now"
      ? t("terminal.agentAgeNow")
      : `${count}${t(unit === "minutes" ? "terminal.agentAgeMinutes" : "terminal.agentAgeHours")}`;
  };
  const itemText = (i: Pick<InboxItem, "wsLabel" | "paneLabel" | "agentKind">): string =>
    `${i.wsLabel} \u203A ${i.paneLabel}${i.agentKind ? ` \u2014 ${i.agentKind}` : ""}`;

  function renderBell(): void {
    const items = manager.inboxItems();
    const quota = manager.quotaInboxItems().length;
    badge.textContent = String(items.length + quota);
    badge.classList.toggle("workspace-panel__bell-badge--hidden", items.length + quota === 0);
    badge.classList.toggle(
      "workspace-panel__bell-badge--attention",
      quota > 0 || items.some((i) => i.status === "attention"),
    );
    // A quota alert needs the user like an attention item does.
    const attention = items.filter((i) => i.status === "attention").length + quota;
    const label = inboxSummary(
      { attention, done: items.length + quota - attention },
      { none: t("inbox.title"), summary: t("inbox.summary") },
    );
    bell.title = label;
    bell.setAttribute("aria-label", label);
  }

  bell.addEventListener("click", () => {
    const items = manager.inboxItems();
    const read = manager.readHistory();
    const entries: ContextMenuEntry[] = [{ header: t("inbox.title") }];
    const quotaItems = manager.quotaInboxItems();
    if (items.length === 0 && quotaItems.length === 0) {
      entries.push({ label: t("inbox.empty"), disabled: true, onSelect: () => {} });
    }
    for (const q of quotaItems) {
      const what = fill(t(q.level === "limit" ? "quota.inboxLimit" : "quota.inboxNear"), {
        agent: agentDisplayName(q.agentKind),
        n: String(Math.round(q.used)),
      });
      entries.push({
        label: `${q.wsLabel} › ${q.paneLabel} — ${what} · ${t("quota.switchAction")}`,
        className: "context-menu__item--strong",
        onSelect: () => void manager.switchAccountFor(q.paneId),
      });
    }
    for (const i of items) {
      entries.push({
        label: `${itemText(i)} \u00B7 ${t(`status.${i.status}`)} \u00B7 ${ageText(i.since)}`,
        className: i.status === "attention" ? "context-menu__item--strong" : undefined,
        onSelect: () => void manager.focusPane(i.paneId),
      });
    }
    if (read.length > 0) {
      entries.push("separator", { header: t("inbox.read") });
      for (const r of read) {
        entries.push({
          label: `${itemText(r)} \u00B7 ${ageText(r.readAt)}`,
          className: "context-menu__item--dim",
          onSelect: () => void manager.focusPane(r.paneId),
        });
      }
    }
    const rect = bell.getBoundingClientRect();
    showContextMenu(rect.left, rect.bottom + 2, entries);
  });

  const list = document.createElement("div");
  list.className = "workspace-panel__list";
  panel.appendChild(list);

  // ── "Agent tracking is off" hint ───────────────────────────────────
  // One row for the whole panel, and a sibling of the list rather than a
  // member of it, for two separate reasons: `rebuild()` empties the list, and
  // a pointerdown inside a `.workspace-panel__row` starts a workspace drag. Being a child of
  // `.workspace-panel` also means the collapsed panel hides it for free.
  const hint = document.createElement("div");
  hint.className = "workspace-panel__hint";
  const hintText = document.createElement("div");
  hintText.className = "workspace-panel__hint-text";
  hint.appendChild(hintText);
  const hintAction = document.createElement("button");
  hintAction.type = "button";
  hintAction.className = "workspace-panel__hint-action";
  hint.appendChild(hintAction);
  const hintError = document.createElement("div");
  hintError.className = "workspace-panel__hint-error";
  hint.appendChild(hintError);
  // Same path as the Settings toggle: the backend installs the hooks, and
  // only once that write succeeded does `agent_tracking` flip — so a failure
  // needs no revert, the hint simply stays and says what went wrong.
  hintAction.addEventListener("click", () => {
    hintAction.disabled = true;
    hintError.textContent = "";
    manager
      .setAgentTracking(true) // → notifyTree() → renderHint() hides this row
      .catch((e) => {
        hintError.textContent = `${t("settings.general.agentTrackingFailed")} ${describeError(e)}`;
      })
      .finally(() => {
        hintAction.disabled = false;
      });
  });
  panel.appendChild(hint);

  /// Show or hide the hint, re-reading `t(...)` every time: a language change
  /// calls `rebuild()`, which never touches panel-level children, so copy set
  /// once at mount would go stale.
  function renderHint(): void {
    const show = showsAgentTrackingHint({
      agentTracking: manager.agentTracking,
      panelCollapsed: panel.classList.contains(COLLAPSED_CLASS),
    });
    hint.style.display = show ? "" : "none";
    if (!show) {
      hintError.textContent = "";
      return;
    }
    hintText.textContent = t("tree.trackingOffShort");
    hint.title = t("tree.trackingOff");
    hintAction.textContent = t("tree.trackingOffEnable");
    hintAction.title = t("settings.general.agentTracking");
  }

  // ── Archive footer ─────────────────────────────────────────────────
  // Fixed above "+ add": "Archive (n)", hidden when nothing is archived. Its
  // rows are not in `rowIds` (no drag, no pane tree): an archived workspace's
  // panes keep running, it is only out of the list.
  const archiveBox = document.createElement("div");
  archiveBox.className = "workspace-panel__archive";
  const archiveHead = document.createElement("button");
  archiveHead.type = "button";
  archiveHead.className = "workspace-panel__archive-head";
  archiveHead.dataset.focus = "archive";
  const archiveCaret = document.createElement("span");
  archiveCaret.setAttribute("aria-hidden", "true");
  const archiveTitle = document.createElement("span");
  archiveTitle.className = "workspace-panel__archive-title";
  const archiveDot = document.createElement("span");
  archiveDot.className = "workspace-panel__section-dot";
  archiveHead.append(archiveCaret, archiveTitle, archiveDot);
  const archiveList = document.createElement("div");
  archiveList.className = "workspace-panel__archive-list";
  archiveBox.append(archiveHead, archiveList);
  archiveHead.addEventListener("click", () => {
    archiveOpen = !archiveOpen;
    writeArchiveOpen(archiveOpen);
    renderArchive();
  });
  panel.appendChild(archiveBox);

  /// Strongest status of the archived workspaces (attention > done > running).
  function strongest(ids: readonly number[]): string {
    let best = "idle";
    for (const id of ids) {
      const st = manager.workspaceStatus(id);
      if (st === "attention") return st;
      if (st === "done" || (st === "running" && best === "idle")) best = st;
    }
    return best;
  }

  function renderArchive(): void {
    const archived = manager.workspaces.filter((w) => w.archived);
    archiveBox.style.display = archived.length === 0 ? "none" : "";
    archiveButtons.clear();
    archiveList.replaceChildren();
    const open = archiveOpen && archived.length > 0;
    archiveHead.setAttribute("aria-expanded", String(open));
    archiveCaret.textContent = open ? "▾" : "▸";
    archiveTitle.textContent = `${t("workspace.archive")} (${archived.length})`;
    archiveList.style.display = open ? "" : "none";
    if (open) {
      for (const ws of archived) {
        const id = ws.id;
        const row = document.createElement("div");
        row.className = "workspace-panel__row workspace-panel__row--archived";
        const name = document.createElement("button");
        name.type = "button";
        name.className = "workspace-panel__ws";
        name.textContent = formatWorkspaceLabel(id, manager.getWorkspaceName(id), 0);
        name.title = t("workspace.restore");
        // Opening one restores it (activate() does that).
        name.addEventListener("click", () => void manager.activate(id));
        const restore = document.createElement("button");
        restore.type = "button";
        restore.className = "workspace-panel__note-btn";
        restore.textContent = "↺";
        restore.title = t("workspace.restore");
        restore.setAttribute("aria-label", t("workspace.restore"));
        restore.addEventListener("click", () => manager.restoreWorkspace(id));
        const del = document.createElement("button");
        del.type = "button";
        del.className = "workspace-panel__del";
        del.textContent = "×";
        del.title = t("workspace.deleteWorkspace");
        del.setAttribute("aria-label", t("workspace.deleteWorkspace"));
        del.addEventListener("click", () => {
          const label = formatWorkspaceLabel(id, manager.getWorkspaceName(id), 0);
          void askConfirm(t("workspace.deleteConfirm").replace("{name}", label)).then((ok) => {
            if (ok) void manager.deleteWorkspace(id);
          });
        });
        row.append(name, restore, del);
        archiveList.appendChild(row);
        archiveButtons.set(id, name);
      }
    }
    patchArchiveStatus();
  }

  function patchArchiveStatus(): void {
    for (const [id, btn] of archiveButtons) btn.dataset.status = manager.workspaceStatus(id);
    const hidden = manager.workspaces.filter((w) => w.archived).map((w) => w.id);
    const st = archiveOpen ? "idle" : strongest(hidden);
    archiveDot.dataset.status = st;
  }

  const addBtn = document.createElement("button");
  addBtn.className = "workspace-panel__add";
  addBtn.type = "button";
  const addLabel = document.createElement("span");
  addLabel.textContent = t("workspace.addWorkspace");
  const addPlus = document.createElement("span");
  addPlus.className = "workspace-panel__add-plus";
  addPlus.textContent = "+";
  addPlus.setAttribute("aria-hidden", "true");
  addBtn.append(addPlus, addLabel);
  addBtn.title = t("workspace.addWorkspace");
  addBtn.setAttribute("aria-label", t("workspace.addWorkspace"));
  addBtn.addEventListener("click", () => {
    void manager.addWorkspace(); // fires onWorkspacesChange → rebuild()
  });
  panel.appendChild(addBtn);

  const buttons = new Map<number, HTMLButtonElement>();
  /// The in-place rename box of each row, hidden until a double-click.
  const editors = new Map<number, HTMLInputElement>();
  const noteButtons = new Map<number, HTMLButtonElement>();
  /// Per-workspace container for pane + agent rows. A *sibling* after the
  /// workspace row, never inside it: a press inside a
  /// `.workspace-panel__row` would start a workspace drag.
  const childHosts = new Map<number, HTMLElement>();
  /// Per-workspace wrapper around the row *and* its child host, so the active
  /// workspace can be outlined as one region. It is only a box: the drag
  /// pointerdown stays on the row, so a press on a pane/agent row inside a
  /// block never starts a workspace reorder.
  const blocks = new Map<number, HTMLElement>();
  const carets = new Map<number, HTMLButtonElement>();
  let expanded: ExpandedMap = readExpanded();
  /// Sections laid out by the last `rebuild()`, top to bottom: the box a drag
  /// resolves its target section from, and the rows inside it.
  interface SectionBox {
    ref: SectionRef;
    key: string;
    el: HTMLElement;
    head: HTMLButtonElement | null;
    rows: HTMLElement[];
  }
  let sectionBoxes: SectionBox[] = [];
  const rowIds = new Map<HTMLElement, number>();
  const starButtons = new Map<number, HTMLButtonElement>();
  /// Header + status dot of each section, patched by `highlight()`.
  const sectionHeads = new Map<string, { head: HTMLElement; dot: HTMLElement; ids: number[] }>();
  const archiveButtons = new Map<number, HTMLButtonElement>();
  const collapsedSections = readCollapsedSections();
  let archiveOpen = readArchiveOpen();

  // ── Drag-to-reorder ────────────────────────────────────────────────
  // Pointer events, not the HTML5 drag-and-drop API: Tauri's native
  // drag-drop is enabled (main.ts's `onDragDropEvent` powers file-drop-onto-
  // terminal), and on Windows/WebView2 that disables HTML5 DnD inside the
  // webview entirely. Pointer events are unaffected by it.
  let drag: {
    id: number;
    row: HTMLElement;
    startY: number;
    started: boolean;
    /// Resolved by workspace id, never by index: a rebuild mid-drag cancels
    /// the drag, and nothing here can name a row that no longer exists.
    target: DropTarget | null;
    beforeId: number | null;
  } | null = null;
  /// Set when a real drag ends so the trailing `click` doesn't also read as a
  /// press that switches workspaces. Cleared on the next pointerdown rather
  /// than a timer — the click/timer ordering isn't guaranteed, the next
  /// pointerdown always is. Only matters when the drop was a no-op (no
  /// rebuild, so the pressed button is still in the DOM to receive the click).
  let dragJustEnded = false;

  // ── In-place rename ────────────────────────────────────────────────
  /// Finisher of the open rename editor, or null when none is open. Held at
  /// panel level so `rebuild()` can close an editor whose row is about to be
  /// destroyed, and so a second double-click can't open two at once.
  let endEdit: ((commit: boolean) => void) | null = null;

  /// The block wrapping a workspace row — its parent, always, since
  /// `rebuild()` builds the two together. The drop line is drawn on the
  /// *block* so it lands in the gap between workspaces instead of inside one
  /// (and, at the end of the list, below a workspace's children rather than
  /// between the workspace and its own children).
  function blockOf(row: HTMLElement): HTMLElement | null {
    return row.parentElement;
  }

  function clearDropMarkers(): void {
    for (const r of rowIds.keys()) {
      blockOf(r)?.classList.remove(
        "workspace-panel__block--drop-above",
        "workspace-panel__block--drop-below",
      );
    }
    for (const { head } of sectionHeads.values()) head.classList.remove("workspace-panel__section-head--drop");
  }

  function targetOf(ref: SectionRef): DropTarget | null {
    if (ref.kind === "favorites") return { kind: "favorites" };
    if (ref.kind === "category") return { kind: "category", name: ref.name ?? "" };
    if (ref.kind === "none") return { kind: "none" };
    return null;
  }

  /// The section whose box the pointer is in (or the nearest one above/below
  /// it). A workspace's pane tree is inside its section's box, so it never
  /// changes which section is meant.
  function sectionAt(y: number): SectionBox | null {
    for (const b of sectionBoxes) {
      if (y < b.el.getBoundingClientRect().bottom) return b;
    }
    return sectionBoxes[sectionBoxes.length - 1] ?? null;
  }

  /// Recompute where the dragged row would land from the pointer's Y: the
  /// section under it, then the row midpoints inside that section. Over a
  /// collapsed section's header the drop appends and the header lights up.
  function updateDropTarget(y: number): void {
    if (!drag) return;
    clearDropMarkers();
    const box = sectionAt(y);
    drag.target = box ? targetOf(box.ref) : null;
    drag.beforeId = null;
    if (!box) return;
    if (box.rows.length === 0) {
      box.head?.classList.add("workspace-panel__section-head--drop");
      return;
    }
    const midpoints = box.rows.map((r) => {
      const rect = r.getBoundingClientRect();
      return rect.top + rect.height / 2;
    });
    const at = insertIndexFromMidpoints(midpoints, y);
    if (at < box.rows.length) {
      drag.beforeId = rowIds.get(box.rows[at]) ?? null;
      blockOf(box.rows[at])?.classList.add("workspace-panel__block--drop-above");
    } else {
      blockOf(box.rows[box.rows.length - 1])?.classList.add("workspace-panel__block--drop-below");
    }
  }

  const onDragMove = (ev: PointerEvent): void => {
    if (!drag) return;
    if (!drag.started) {
      if (Math.abs(ev.clientY - drag.startY) < DRAG_THRESHOLD_PX) return;
      drag.started = true;
      drag.row.classList.add("workspace-panel__row--dragging");
    }
    ev.preventDefault();
    updateDropTarget(ev.clientY);
  };

  function stopDrag(): void {
    window.removeEventListener("pointermove", onDragMove);
    window.removeEventListener("pointerup", onDragEnd);
    window.removeEventListener("pointercancel", onDragEnd);
    drag?.row.classList.remove("workspace-panel__row--dragging");
    drag = null;
    clearDropMarkers();
  }

  function onDragEnd(): void {
    const d = drag;
    stopDrag();
    if (!d || !d.started) return;
    dragJustEnded = true;
    // Fires onWorkspacesChange → rebuild() when it actually moved something.
    if (d.target) manager.dropWorkspace(d.id, d.target, d.beforeId);
  }

  /// The second menu of "Category…": every category in use, none, a new one.
  function showCategoryMenu(id: number, x: number, y: number): void {
    const ws = manager.workspaces.find((w) => w.id === id);
    if (!ws) return;
    const current = ws.category ?? "";
    const mark = (on: boolean, label: string): string => (on ? `● ${label}` : `    ${label}`);
    const entries: ContextMenuEntry[] = [{ header: t("workspace.category") }];
    for (const name of knownCategories(manager.workspaces)) {
      entries.push({ label: mark(name === current, name), onSelect: () => manager.setCategory(id, name) });
    }
    entries.push(
      { label: mark(current === "", t("workspace.categoryNone")), onSelect: () => manager.setCategory(id, "") },
      "separator",
      {
        label: t("workspace.categoryNew"),
        onSelect: () => {
          void askText(t("workspace.categoryPrompt"), "").then((v) => {
            if (v !== null) manager.setCategory(id, v);
          });
        },
      },
    );
    showContextMenu(x, y, entries);
  }

  /// Right-click on a workspace row.
  function showWorkspaceMenu(id: number, x: number, y: number): void {
    const ws = manager.workspaces.find((w) => w.id === id);
    if (!ws) return;
    const entries: ContextMenuEntry[] = [
      {
        label: ws.favorite ? t("workspace.favRemove") : t("workspace.favAdd"),
        onSelect: () => manager.toggleFavorite(id),
      },
      { label: `${t("workspace.category")}…`, onSelect: () => showCategoryMenu(id, x, y) },
      {
        label: t("workspace.archiveAction"),
        disabled: visibleCount(manager.workspaces) <= 1,
        onSelect: () => void manager.archiveWorkspace(id),
      },
    ];
    if (manager.accounts.length > 0) {
      // The workspace's default account (CLAUDE_CONFIG_DIR / CODEX_HOME for
      // terminals started in it that don't pick their own).
      const current = manager.getWorkspaceAccount(id);
      const mark = (on: boolean, label: string): string => (on ? `● ${label}` : `    ${label}`);
      entries.push(
        "separator",
        { header: t("account.workspaceDefault") },
        {
          label: mark(!manager.accounts.some((a) => a.id === current), t("account.noneDefault")),
          onSelect: () => manager.chooseWorkspaceAccount(id, ""),
        },
        ...manager.accounts.map((a) => ({
          label: mark(a.id === current, a.name || a.id),
          onSelect: () => manager.chooseWorkspaceAccount(id, a.id),
        })),
        "separator" as const,
        { header: t("account.appliesToNew") },
      );
    }
    showContextMenu(x, y, entries);
  }

  function toggleSection(key: string): void {
    if (!collapsedSections.delete(key)) collapsedSections.add(key);
    writeCollapsedSections(collapsedSections);
    rebuild();
  }

  /// Right-click (or the ContextMenu key) on a category's header.
  function showCategoryHeadMenu(name: string, x: number, y: number): void {
    const order = listSections(manager.workspaces)
      .filter((sec) => sec.kind === "category")
      .map((sec) => sec.name);
    const at = order.indexOf(name);
    showContextMenu(x, y, [
      {
        label: t("workspace.categoryRename"),
        onSelect: () => {
          void askText(t("workspace.categoryPrompt"), name).then((v) => {
            if (v === null) return;
            const next = cleanCategory(v);
            // The collapse state follows the rename; put back if it did nothing.
            const was = collapsedSections.delete(`category:${name}`);
            if (was) collapsedSections.add(`category:${next}`);
            if (manager.renameCategory(name, v)) {
              writeCollapsedSections(collapsedSections);
            } else if (was) {
              collapsedSections.delete(`category:${next}`);
              collapsedSections.add(`category:${name}`);
            }
          });
        },
      },
      { label: t("workspace.categoryUp"), disabled: at <= 0, onSelect: () => manager.moveCategory(name, -1) },
      {
        label: t("workspace.categoryDown"),
        disabled: at < 0 || at >= order.length - 1,
        onSelect: () => manager.moveCategory(name, 1),
      },
      {
        label: t("workspace.categoryNewHere"),
        onSelect: () => {
          if (collapsedSections.delete(`category:${name}`)) writeCollapsedSections(collapsedSections);
          void manager.addWorkspace().then((id) => manager.setCategory(id, name));
        },
      },
      "separator",
      {
        label: t("workspace.categoryRemove"),
        onSelect: () => {
          if (collapsedSections.delete(`category:${name}`)) writeCollapsedSections(collapsedSections);
          manager.removeCategory(name);
        },
      },
    ]);
  }

  /// Build one vertical row: switch button (label + status tint) with a note
  /// button and a delete button trailing it.
  function makeRow(id: number): HTMLElement {
    const row = document.createElement("div");
    row.className = "workspace-panel__row";
    row.addEventListener("pointerdown", (ev) => {
      dragJustEnded = false; // a fresh press always re-arms clicking
      if (ev.button !== 0) return;
      // Never start a drag off the delete button — that click must stay exact.
      // The rename box is excluded for a second reason: `onDragMove` calls
      // `preventDefault()`, which would kill drag-selecting text inside it, and
      // a vertical wiggle while selecting would reorder the workspace.
      if (
        (ev.target as HTMLElement | null)?.closest(
          ".workspace-panel__del, .workspace-panel__caret, .workspace-panel__ws-edit, .workspace-panel__star",
        )
      ) {
        return;
      }
      drag = { id, row, startY: ev.clientY, started: false, target: null, beforeId: null };
      window.addEventListener("pointermove", onDragMove);
      window.addEventListener("pointerup", onDragEnd);
      window.addEventListener("pointercancel", onDragEnd);
    });

    const caret = document.createElement("button");
    caret.className = "workspace-panel__caret";
    caret.type = "button";
    caret.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (dragJustEnded) return;
      expanded = { ...expanded, [String(id)]: !isExpanded(expanded, id) };
      writeExpanded(expanded);
      renderTree();
    });
    row.appendChild(caret);
    carets.set(id, caret);

    const btn = document.createElement("button");
    btn.className = "workspace-panel__ws";
    btn.dataset.focus = `w:${id}`;
    btn.textContent = formatWorkspaceLabel(id, manager.getWorkspaceName(id), manager.workspacePosition(id));
    btn.title = wsTooltip(id, manager);
    btn.addEventListener("click", () => {
      if (dragJustEnded) return;
      void manager.activate(id);
      highlight();
    });
    // Rename in place. The 4px threshold already means a stationary
    // double-click never became a drag, but a *shaky* one did — and a no-op
    // drop leaves the button in the DOM to receive the trailing dblclick, so
    // this checks the same flag the click handler does.
    btn.addEventListener("dblclick", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (dragJustEnded) return;
      beginEdit(id);
    });
    row.appendChild(btn);
    buttons.set(id, btn);

    // A sibling `<input>`, not `contenteditable` on the button: `highlight()`
    // rewrites `btn.textContent` on every pane-status / notes change and would
    // wipe an edit mid-typing, Space and Enter activate a `<button>`, and the
    // button reads `1: name` while the edit value is the bare name. It takes
    // the button's flex slot while visible, so the row never changes size.
    const edit = document.createElement("input");
    edit.type = "text";
    edit.className = "workspace-panel__ws-edit";
    edit.spellcheck = false;
    edit.style.display = "none";
    // What the row will read if the name is left empty — costs no i18n key.
    edit.placeholder = String(manager.workspacePosition(id));
    edit.setAttribute("aria-label", t("workspace.renamePrompt"));
    row.appendChild(edit);
    editors.set(id, edit);

    const noteBtn = document.createElement("button");
    noteBtn.className = "workspace-panel__note-btn";
    noteBtn.type = "button";
    noteBtn.innerHTML = noteIconSvg;
    noteBtn.title = `${t("notes.title")} — ${manager.workspacePosition(id)}`;
    noteBtn.setAttribute("aria-label", `${t("notes.title")} — ${manager.workspacePosition(id)}`);
    noteBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (dragJustEnded) return;
      toggleNotes(id, manager.getWorkspaceName(id), manager.workspacePosition(id));
    });
    row.appendChild(noteBtn);
    noteButtons.set(id, noteBtn);

    const starBtn = document.createElement("button");
    starBtn.className = "workspace-panel__star";
    starBtn.type = "button";
    starBtn.dataset.focus = `s:${id}`;
    starBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (dragJustEnded) return;
      manager.toggleFavorite(id); // → onWorkspacesChange → rebuild()
    });
    row.appendChild(starBtn);
    starButtons.set(id, starBtn);

    // Right-click anywhere on the row (not in the rename box): favourite,
    // category, archive and the workspace's default account.
    row.addEventListener("contextmenu", (ev) => {
      if ((ev.target as HTMLElement | null)?.closest(".workspace-panel__ws-edit")) return;
      ev.preventDefault();
      const { x, y } = menuPoint(ev, row);
      showWorkspaceMenu(id, x, y);
    });
    rowIds.set(row, id);

    const delBtn = document.createElement("button");
    delBtn.className = "workspace-panel__del";
    delBtn.type = "button";
    delBtn.textContent = "×";
    delBtn.title = t("workspace.deleteWorkspace");
    delBtn.setAttribute("aria-label", t("workspace.deleteWorkspace"));
    if (visibleCount(manager.workspaces) <= 1) delBtn.style.display = "none";
    delBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (visibleCount(manager.workspaces) <= 1) return;
      const label = formatWorkspaceLabel(id, manager.getWorkspaceName(id), manager.workspacePosition(id));
      const msg = t("workspace.deleteConfirm").replace("{name}", label);
      void askConfirm(msg).then((ok) => {
        if (ok) void manager.deleteWorkspace(id); // → onWorkspacesChange → rebuild()
      });
    });
    row.appendChild(delBtn);

    return row;
  }

  /// Swap the workspace button for its rename box and drive one edit to its
  /// end. Enter commits, Escape cancels, blur commits; an empty, whitespace-
  /// only or unchanged value is rejected by `nextWorkspaceName` and the old
  /// name survives. Renaming goes through `manager.renameWorkspace` — the same
  /// method the command palette uses — so there is still one writer of a
  /// workspace name.
  function beginEdit(id: number): void {
    const btn = buttons.get(id);
    const edit = editors.get(id);
    if (!btn || !edit) return;
    endEdit?.(false); // one open editor at a time
    const current = editableWorkspaceName(id, manager.getWorkspaceName(id));
    edit.value = current;
    btn.style.display = "none";
    edit.style.display = "";

    // Enter and Escape each remove the input, which fires `blur` — without
    // this guard an Escape would be followed by a blur that commits the very
    // text the user just cancelled.
    let finished = false;
    const finish = (commit: boolean): void => {
      if (finished) return;
      finished = true;
      edit.removeEventListener("keydown", onKey);
      edit.removeEventListener("blur", onBlur);
      endEdit = null;
      edit.style.display = "none";
      btn.style.display = "";
      if (!commit) return;
      const next = nextWorkspaceName(edit.value, current);
      if (next === null) return; // empty / whitespace / no-op → keep the name
      manager.renameWorkspace(id, next); // persists only; nothing re-renders
      highlight();
    };

    const onKey = (ev: KeyboardEvent): void => {
      // ymux's global shortcut handler sits on `window` and does not skip
      // text inputs, so without this `?` would open Help and Ctrl+Shift+W
      // would close a pane while a name is being typed.
      ev.stopPropagation();
      // Mid-composition, Enter belongs to the IME — it commits a Hangul
      // syllable, not the rename — and Escape cancels the candidate.
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === "Enter") {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        finish(false);
      }
    };
    const onBlur = (): void => finish(true);

    edit.addEventListener("keydown", onKey);
    edit.addEventListener("blur", onBlur);
    endEdit = finish;
    edit.focus();
    edit.select();
  }

  function statusTitle(label: string, key: string | null): string {
    return key === null ? label : `${label} — ${t(key)}`;
  }

  // Tree rows, kept across renders by key so an agent update only patches
  // the rows that changed (hover and a half-done double-click survive).
  const treeRows = new Map<string, HTMLButtonElement>();

  /// The row for `key`, made once with a click that focuses `paneId`.
  function treeRow(key: string, paneId: Uuid): HTMLButtonElement {
    let btn = treeRows.get(key);
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.addEventListener("click", () => {
        void manager.focusPane(paneId).then(highlight);
      });
      treeRows.set(key, btn);
    }
    return btn;
  }

  function paneRow(pane: PaneRow): HTMLElement {
    const btn = treeRow(`p:${pane.paneId}`, pane.paneId);
    btn.className = "workspace-panel__pane";
    fillRow(btn, pane.label, pane.status, pane.status === "idle" ? null : `status.${pane.status}`);
    return btn;
  }

  /// A tab row; a click shows the tab first (it may be hidden), then focuses it.
  function tabRow(tab: TabRow): HTMLElement {
    const btn = treeRow(`t:${tab.paneId}`, tab.paneId);
    btn.className = tab.active ? "workspace-panel__tab workspace-panel__tab--active" : "workspace-panel__tab";
    fillRow(btn, tab.label, tab.status, tab.status === "idle" ? null : `status.${tab.status}`);
    return btn;
  }

  function fillRow(btn: HTMLButtonElement, label: string, status: string, key: string | null): void {
    if (btn.dataset.status !== status) btn.dataset.status = status;
    if (btn.textContent !== label) btn.textContent = label;
    const title = statusTitle(label, key);
    if (btn.title !== title) btn.title = title;
  }

  function agentRow(paneId: Uuid, agent: AgentRow): HTMLElement {
    const btn = treeRow(`a:${paneId}:${agent.key}`, paneId);
    btn.className = `workspace-panel__agent workspace-panel__agent--depth${agent.depth}`;
    btn.dataset.status = agent.status;
    btn.dataset.pane = paneId;
    if (agent.lead) btn.dataset.lead = "1";
    else delete btn.dataset.lead;
    if (agent.tool) btn.dataset.tool = agent.tool;
    else delete btn.dataset.tool;
    if (btn.childElementCount !== 6) {
      const mk = (cls: string): HTMLSpanElement => {
        const el = document.createElement("span");
        el.className = `workspace-panel__agent-${cls}`;
        return el;
      };
      btn.replaceChildren(mk("dot"), mk("name"), mk("tool"), mk("stuck"), mk("elapsed"), mk("state"));
    }
    const [dot, name, , , , state] = btn.children as unknown as HTMLElement[];
    const glyph = agent.status === "done" ? "✓" : "●";
    if (dot.textContent !== glyph) dot.textContent = glyph;
    // A lead agent with prompts lined up for it says so on its row.
    const queued = agent.lead ? manager.queuedCount(paneId) : 0;
    const nameText = queued > 0 ? `${agent.label} · ${t("queue.badge").replace("{n}", String(queued))}` : agent.label;
    if (name.textContent !== nameText) name.textContent = nameText;
    const stateText = t(`agent.status.${agent.status}`);
    if (state.textContent !== stateText) state.textContent = stateText;
    const base = statusTitle(agent.label, `agent.status.${agent.status}`);
    const title = agent.tool ? `${base} (${agent.tool})` : base;
    if (btn.title !== title) btn.title = title;
    patchTiming(btn);
    syncTimingTimer();
    return btn;
  }

  /// Patch the tool / stuck / elapsed text of one lead-agent row in place.
  /// Subagent rows carry no timing and stay blank.
  function patchTiming(btn: HTMLElement): void {
    const [, , toolEl, stuckEl, elapsedEl] = btn.children as unknown as HTMLElement[];
    if (!toolEl || !elapsedEl || !stuckEl) return;
    const set = (el: HTMLElement, text: string): void => {
      if (el.textContent !== text) el.textContent = text;
    };
    if (btn.dataset.lead !== "1" || !btn.dataset.pane) {
      set(toolEl, "");
      set(stuckEl, "");
      set(elapsedEl, "");
      return;
    }
    const status = (btn.dataset.status ?? "idle") as AgentRow["status"];
    const b = agentBadges(status, btn.dataset.tool ?? null, manager.agentClock(btn.dataset.pane), Date.now());
    set(toolEl, b.tool ?? "");
    set(elapsedEl, b.elapsed ?? "");
    set(stuckEl, b.stuck ? t("agent.stuck") : "");
    const why = b.stuck ? t(b.stuck === "silent" ? "agent.stuckSilent" : "agent.stuckTool") : "";
    if (stuckEl.title !== why) stuckEl.title = why;
  }

  /// One shared low-frequency timer for every row's elapsed text. It runs only
  /// while there are lead-agent rows, the panel is shown and the window is
  /// visible, and patches text nodes in place (no re-render).
  const TIMING_TICK_MS = 5000;
  let timingTimer: number | undefined;
  function syncTimingTimer(): void {
    const wanted =
      !panel.classList.contains(COLLAPSED_CLASS) &&
      !document.hidden &&
      [...treeRows.values()].some((b) => b.dataset.lead === "1");
    if (wanted && timingTimer === undefined) {
      const tick = (): void => {
        for (const btn of treeRows.values()) if (btn.dataset.lead === "1") patchTiming(btn);
      };
      timingTimer = window.setInterval(tick, TIMING_TICK_MS);
      tick();
    } else if (!wanted && timingTimer !== undefined) {
      window.clearInterval(timingTimer);
      timingTimer = undefined;
    }
  }
  document.addEventListener("visibilitychange", syncTimingTimer);

  /// Several tree changes in one frame (agent events, statuses, saves) are
  /// one render.
  let treeQueued = false;
  function scheduleTree(): void {
    if (treeQueued) return;
    treeQueued = true;
    requestAnimationFrame(() => {
      treeQueued = false;
      renderTree();
    });
  }

  /// Re-render only the pane/agent rows under each workspace. Workspace rows
  /// are left alone, so an agent update mid-drag never detaches the row
  /// being dragged. Collapsed workspaces are not built at all.
  function renderTree(): void {
    // Only workspaces that were built: not archived, not in a collapsed section.
    const open = manager.workspaces.filter((ws) => childHosts.has(ws.id) && isExpanded(expanded, ws.id));
    for (const ws of manager.workspaces) {
      const isOpen = isExpanded(expanded, ws.id);
      const caret = carets.get(ws.id);
      if (caret) {
        caret.textContent = isOpen ? "▾" : "▸";
        caret.title = t(isOpen ? "tree.collapse" : "tree.expand");
        caret.setAttribute("aria-label", caret.title);
        caret.setAttribute("aria-expanded", String(isOpen));
      }
      const host = childHosts.get(ws.id);
      if (host) host.style.display = isOpen ? "" : "none";
    }
    const tree = buildAgentTree(
      open,
      manager.agents,
      (id) => manager.paneStatus.get(id) ?? "idle",
      treeLabels(),
      manager.paneLabels,
    );
    const used = new Set<HTMLElement>();
    for (const ws of tree) {
      const host = childHosts.get(ws.wsId);
      if (!host) continue;
      const want: HTMLElement[] = [];
      for (const pane of ws.panes) {
        want.push(paneRow(pane));
        for (const agent of pane.agents) want.push(agentRow(pane.paneId, agent));
        for (const tab of pane.tabs) {
          want.push(tabRow(tab));
          for (const agent of tab.agents) want.push(agentRow(tab.paneId, agent));
        }
      }
      for (const el of want) used.add(el);
      const have = host.children;
      if (have.length !== want.length || want.some((el, i) => have[i] !== el)) host.replaceChildren(...want);
    }
    // Rows of panes that left (or of collapsed workspaces) are made afresh
    // next time.
    for (const [key, el] of treeRows) if (!used.has(el)) treeRows.delete(key);
    for (const ws of manager.workspaces) if (!isExpanded(expanded, ws.id)) childHosts.get(ws.id)?.replaceChildren();
    syncTimingTimer();
  }

  function rebuild(): void {
    // A language change / add / delete can land mid-edit. Cancel rather than
    // commit: the row is about to be replaced, and detaching a focused input
    // does not reliably fire `blur`, which would otherwise leave `endEdit`
    // pointing at a dead row and block every later rename.
    endEdit?.(false);
    // The same goes for a drag in progress: its row is about to be replaced.
    stopDrag();
    const scrollTop = list.scrollTop;
    const focusKey = list.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).closest<HTMLElement>("[data-focus]")?.dataset.focus
      : undefined;
    buttons.clear();
    editors.clear();
    blocks.clear();
    noteButtons.clear();
    starButtons.clear();
    childHosts.clear();
    carets.clear();
    rowIds.clear();
    sectionHeads.clear();
    sectionBoxes = [];
    while (list.firstChild) list.removeChild(list.firstChild);
    // Render in section order — `config.workspaces` is kept in display order
    // (sections.ts), so the sections are runs of that array. A list with no
    // favourites and no categories has no headers: it looks like it always did.
    const secs = listSections(manager.workspaces).filter((sec) => sec.kind !== "archived");
    const headers = !(secs.length === 1 && secs[0].kind === "none");
    for (const sec of secs) {
      const key = sectionKey(sec);
      const collapsed = headers && collapsedSections.has(key);
      let el: HTMLElement = list;
      let body: HTMLElement = list;
      let head: HTMLButtonElement | null = null;
      if (headers) {
        el = document.createElement("div");
        el.className = "workspace-panel__section";
        head = makeSectionHead(sec, key, collapsed);
        body = document.createElement("div");
        body.className = "workspace-panel__section-body";
        el.append(head, body);
        list.appendChild(el);
      }
      const box: SectionBox = { ref: { kind: sec.kind, name: sec.name }, key, el, head, rows: [] };
      sectionBoxes.push(box);
      if (collapsed) {
        body.style.display = "none";
        continue;
      }
      for (const ws of sec.items) {
        const block = document.createElement("div");
        block.className = "workspace-panel__block";
        const row = makeRow(ws.id);
        // Only expanded sections' workspace rows are in `box.rows` — its
        // boxes feed the drop-target midpoints.
        box.rows.push(row);
        block.appendChild(row);
        const children = document.createElement("div");
        children.className = "workspace-panel__children";
        childHosts.set(ws.id, children);
        block.appendChild(children);
        blocks.set(ws.id, block);
        body.appendChild(block);
      }
    }
    renderArchive();
    highlight();
    renderTree();
    list.scrollTop = scrollTop;
    if (focusKey && (document.activeElement === document.body || !document.activeElement)) {
      [...list.querySelectorAll<HTMLElement>("[data-focus]")]
        .find((el) => el.dataset.focus === focusKey)
        ?.focus({ preventScroll: true });
    }
  }

  /// The header button of one section: caret, title, count and a status dot
  /// that shows only while it is collapsed.
  function makeSectionHead(
    sec: { kind: string; name?: string; items: { id: number }[] },
    key: string,
    collapsed: boolean,
  ): HTMLButtonElement {
    const head = document.createElement("button");
    head.type = "button";
    head.className = "workspace-panel__section-head";
    head.dataset.focus = `h:${key}`;
    head.setAttribute("aria-expanded", String(!collapsed));
    const caret = document.createElement("span");
    caret.className = "workspace-panel__section-caret";
    caret.textContent = collapsed ? "▸" : "▾";
    caret.setAttribute("aria-hidden", "true");
    const title = document.createElement("span");
    title.className = "workspace-panel__section-title";
    title.textContent =
      sec.kind === "favorites"
        ? `★ ${t("workspace.favorites")}`
        : sec.kind === "none"
          ? t("workspace.uncategorized")
          : (sec.name ?? "");
    const count = document.createElement("span");
    count.className = "workspace-panel__section-count";
    count.textContent = String(sec.items.length);
    const dot = document.createElement("span");
    dot.className = "workspace-panel__section-dot";
    head.append(caret, title, count, dot);
    head.title = title.textContent;
    head.addEventListener("click", () => toggleSection(key));
    if (sec.kind === "category") {
      head.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        const { x, y } = menuPoint(ev, head);
        showCategoryHeadMenu(sec.name ?? "", x, y);
      });
    }
    sectionHeads.set(key, {
      head,
      dot,
      ids: collapsed ? sec.items.map((w) => w.id) : [],
    });
    return head;
  }

  function highlight(): void {
    for (const [id, btn] of buttons) {
      const status = manager.workspaceStatus(id);
      const active = id === manager.activeIdValue;
      btn.classList.toggle("workspace-panel__ws--active", active);
      // The outline belongs to the whole block (row + pane/tab/agent rows), so
      // the active workspace reads as one region. Driven from here so every
      // path that re-highlights — click, Ctrl+Alt+N, panel toggle via
      // refreshWorkspacePanel — keeps it in sync.
      blocks.get(id)?.classList.toggle("workspace-panel__block--active", active);
      btn.textContent = formatWorkspaceLabel(id, manager.getWorkspaceName(id), manager.workspacePosition(id));
      // The whole row is tinted by status (idle = no tint); CSS keys off this.
      btn.dataset.status = status;
      if (manager.isBroadcasting(id)) btn.dataset.broadcast = "1";
      else delete btn.dataset.broadcast;
      // "idle" has no i18n key — it's the resting state, so no status suffix.
      btn.title =
        status === "idle"
          ? wsTooltip(id, manager)
          : `${wsTooltip(id, manager)} — ${t(`status.${status}`)}`;
    }
    for (const [id, noteBtn] of noteButtons) {
      const label = formatWorkspaceLabel(id, manager.getWorkspaceName(id), manager.workspacePosition(id));
      noteBtn.title = `${t("notes.title")} — ${label}`;
      noteBtn.setAttribute("aria-label", `${t("notes.title")} — ${label}`);
      noteBtn.classList.toggle("workspace-panel__note-btn--has-notes", hasNotes(id));
    }
    for (const [id, star] of starButtons) {
      const fav = !!manager.workspaces.find((w) => w.id === id)?.favorite;
      const label = fav ? t("workspace.favRemove") : t("workspace.favAdd");
      star.textContent = fav ? "★" : "☆";
      star.title = label;
      star.setAttribute("aria-label", label);
      star.setAttribute("aria-pressed", String(fav));
      star.classList.toggle("workspace-panel__star--on", fav);
    }
    // A collapsed section shows its strongest status and, if it holds the
    // active workspace, says so.
    for (const { head, dot, ids } of sectionHeads.values()) {
      dot.dataset.status = ids.length > 0 ? strongest(ids) : "idle";
      head.classList.toggle(
        "workspace-panel__section-head--has-active",
        ids.includes(manager.activeIdValue),
      );
    }
    patchArchiveStatus();
    renderHint();
    // Runs on every panel collapse/expand: stops the elapsed-time timer while
    // the panel is hidden.
    syncTimingTimer();
  }

  manager.onWorkspacesChange(rebuild);
  const cleanupBroadcast = manager.onBroadcastChange(highlight);
  manager.onPaneStatusChange = () => {
    highlight();
    scheduleTree();
  };
  const cleanupTree = manager.onTreeChange(() => {
    scheduleTree();
    renderHint(); // the Settings toggle reaches the panel through here
  });
  const cleanupInbox = manager.onInboxChange(renderBell);
  renderBell();
  const cleanupNotesSub = onNotesChange(() => highlight());
  const cleanupLang = onLangChange(() => {
    headerTitle.textContent = t("workspace.panelTitle");
    renderBell();
    addBtn.title = t("workspace.addWorkspace");
    addBtn.setAttribute("aria-label", t("workspace.addWorkspace"));
    addLabel.textContent = t("workspace.addWorkspace");
    rebuild();
  });

  host.appendChild(panel);
  rebuild();

  (panel as unknown as { __ymuxHighlight: () => void }).__ymuxHighlight = highlight;

  return () => {
    window.clearInterval(timingTimer);
    timingTimer = undefined;
    document.removeEventListener("visibilitychange", syncTimingTimer);
    cleanupTree();
    cleanupInbox();
    cleanupBroadcast();
    cleanupLang();
    cleanupNotesSub();
    window.removeEventListener("pointermove", onDragMove);
    window.removeEventListener("pointerup", onDragEnd);
    window.removeEventListener("pointercancel", onDragEnd);
    panel.remove();
  };
}

/// Re-run the panel's highlight pass (active state, labels, status tint,
/// has-notes) — mirrors the old refreshWorkspaceBar so main.ts's keyboard
/// paths can force an update.
export function refreshWorkspacePanel(host: HTMLElement): void {
  const panel = host.querySelector<HTMLElement>(".workspace-panel");
  if (!panel) return;
  (panel as unknown as { __ymuxHighlight?: () => void }).__ymuxHighlight?.();
}

/// Collapse/expand the panel and persist the choice. The width change is
/// instant (CSS toggles display), so on the next animation frame we refit the
/// active workspace's terminals — the same fit + ConPTY-resize path a window
/// resize uses — preventing mis-sized / garbled TUI redraws.
export const PANEL_TOGGLED_EVENT = "ymux:workspace-panel-toggled";

/// Whether the left panel is currently collapsed (live DOM state).
export function isWorkspacePanelCollapsed(): boolean {
  return document.querySelector(".workspace-panel")?.classList.contains(COLLAPSED_CLASS) ?? false;
}

export function toggleWorkspacePanel(manager: WorkspaceManager): void {
  const panel = document.querySelector<HTMLElement>(".workspace-panel");
  if (!panel) return;
  const collapsed = panel.classList.toggle(COLLAPSED_CLASS);
  writeCollapsed(collapsed);
  // Re-runs renderHint(), so the hint agrees with the panel it lives in.
  (panel as unknown as { __ymuxHighlight?: () => void }).__ymuxHighlight?.();
  requestAnimationFrame(() => manager.refitActive());
  document.dispatchEvent(new Event(PANEL_TOGGLED_EVENT));
}
