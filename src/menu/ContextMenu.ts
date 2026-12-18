// A single shared right-click menu, rendered as DOM rather than through
// Tauri's native menu API so it inherits the app's theme variables and needs
// no per-platform styling.
//
// The element is appended to `document.body`, never inside a `.pane`:
// WorkspaceManager installs a capture-phase `pointerdown` handler on the
// workspace host that force-focuses the terminal under the cursor, and a menu
// living inside a pane would trip it on every click of its own items.

export interface ContextMenuItem {
  label: string;
  /// Not needed for a submenu row.
  onSelect?: () => void;
  /// A group: selecting the row replaces the menu with these entries, opened
  /// beside the row (the account chooser works the same way).
  submenu?: ContextMenuEntry[];
  /// Rendered greyed out and unclickable — used for "Copy" with no selection.
  disabled?: boolean;
  /// Tooltip (the button's `title`).
  title?: string;
  /// Extra class on the button (e.g. a dimmed or emphasised row).
  className?: string;
  /// Marks a row that carries state: `true`/`false` renders as a radio item
  /// (one current choice among its siblings) with `aria-checked`; a visible
  /// check mark comes from CSS, never from the label text.
  checked?: boolean;
  /// With `checked`: a toggle (`menuitemcheckbox`) rather than a radio choice.
  checkbox?: boolean;
}

/// A non-clickable section label (the "+" launcher's Agents / Terminal / …).
export interface ContextMenuHeader {
  header: string;
}

export type ContextMenuEntry = ContextMenuItem | ContextMenuHeader | "separator";

/// Gap kept between the menu and the viewport edge when it has to be nudged
/// back on screen.
const EDGE_MARGIN_PX = 4;

let current: HTMLElement | null = null;
let teardown: (() => void) | null = null;
/// Where focus was when the menu opened; handed back on close.
let opener: HTMLElement | null = null;

/// Menus left open by a submenu, innermost last: what to restore on back.
let stack: { x: number; y: number; entries: ContextMenuEntry[]; focus: number }[] = [];

function removeCurrent(): void {
  teardown?.();
  teardown = null;
  current?.remove();
  current = null;
}

export function closeContextMenu(): void {
  stack = [];
  teardown?.();
  teardown = null;
  const hadFocus = current?.contains(document.activeElement) ?? false;
  current?.remove();
  current = null;
  const back = opener;
  opener = null;
  // Only take focus back if the menu had it: a click that closed the menu by
  // landing elsewhere has already put focus where the user wants it.
  if (hadFocus && back?.isConnected) back.focus();
}

export function isContextMenuOpen(): boolean {
  return current !== null;
}

/// Open the menu at viewport coordinates (`clientX`/`clientY` of the event).
/// Any menu already open is replaced.
export function showContextMenu(
  x: number,
  y: number,
  entries: ContextMenuEntry[],
): void {
  closeContextMenu();
  if (entries.length === 0) return;
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  openMenu(x, y, entries, 0);
}

function openMenu(x: number, y: number, entries: ContextMenuEntry[], focusAt: number): void {

  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.setAttribute("role", "menu");
  // Disabled rows stay in the tab-less list but are skipped by the keys.
  const enabled = (): HTMLElement[] =>
    [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')].filter(
      (el) => el.getAttribute("aria-disabled") !== "true",
    );

  for (const entry of entries) {
    if (entry === "separator") {
      const sep = document.createElement("div");
      sep.className = "context-menu__separator";
      menu.appendChild(sep);
      continue;
    }
    if ("header" in entry) {
      const head = document.createElement("div");
      head.className = "context-menu__header";
      head.setAttribute("role", "presentation");
      head.textContent = entry.header;
      menu.appendChild(head);
      continue;
    }
    const item = document.createElement("button");
    item.type = "button";
    item.className = entry.className ? `context-menu__item ${entry.className}` : "context-menu__item";
    const stateful = entry.checked !== undefined;
    item.setAttribute(
      "role",
      !stateful ? "menuitem" : entry.checkbox ? "menuitemcheckbox" : "menuitemradio",
    );
    if (stateful) item.setAttribute("aria-checked", String(entry.checked));
    item.tabIndex = -1;
    item.textContent = entry.label;
    if (entry.title) item.title = entry.title;
    if (entry.submenu) {
      item.setAttribute("aria-haspopup", "menu");
      item.classList.add("context-menu__item--submenu");
    }
    if (entry.disabled) {
      item.setAttribute("aria-disabled", "true");
      item.classList.add("is-disabled");
    } else {
      item.addEventListener("click", () => {
        const rect = item.getBoundingClientRect();
        if (entry.submenu) {
          // Keep the opener and remember this level so back returns to it.
          stack.push({ x, y, entries, focus: enabled().indexOf(item) });
          removeCurrent();
          openMenu(rect.right, rect.top, entry.submenu, 0);
        } else {
          closeContextMenu();
          entry.onSelect?.();
        }
      });
    }
    menu.appendChild(item);
  }

  // Mount hidden first so the size is measurable before it's positioned —
  // otherwise a menu opened near the right or bottom edge visibly jumps.
  menu.style.visibility = "hidden";
  document.body.appendChild(menu);
  const { width, height } = menu.getBoundingClientRect();
  const left = Math.max(
    EDGE_MARGIN_PX,
    Math.min(x, window.innerWidth - width - EDGE_MARGIN_PX),
  );
  const top = Math.max(
    EDGE_MARGIN_PX,
    Math.min(y, window.innerHeight - height - EDGE_MARGIN_PX),
  );
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.visibility = "";
  current = menu;
  enabled()[Math.max(0, focusAt)]?.focus();

  // Capture phase so a click outside dismisses the menu before the thing
  // under the cursor reacts to it.
  const onPointerDown = (ev: PointerEvent): void => {
    if (!(ev.target instanceof Node) || !menu.contains(ev.target)) {
      closeContextMenu();
    }
  };
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      if (!goBack()) closeContextMenu();
      return;
    }
    const items = enabled();
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next: HTMLElement | undefined;
    switch (ev.key) {
      case "ArrowDown":
        next = items[at < 0 ? 0 : (at + 1) % items.length];
        break;
      case "ArrowUp":
        next = items[at <= 0 ? items.length - 1 : at - 1];
        break;
      case "Home":
        next = items[0];
        break;
      case "End":
        next = items[items.length - 1];
        break;
      case "Enter":
      case " ":
        if (at >= 0) {
          ev.preventDefault();
          ev.stopPropagation();
          items[at].click();
        }
        return;
      case "ArrowLeft":
        if (stack.length === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        goBack();
        return;
      case "ArrowRight":
        if (at >= 0 && items[at].getAttribute("aria-haspopup") === "menu") {
          ev.preventDefault();
          ev.stopPropagation();
          items[at].click();
        }
        return;
      case "Tab":
        // Tab leaves the menu: close it and let focus go back to the opener.
        ev.preventDefault();
        closeContextMenu();
        return;
      default:
        return;
    }
    // Keep the arrows away from the terminal and the global shortcut handler.
    ev.preventDefault();
    ev.stopPropagation();
    next?.focus();
  };
  const onDismiss = (): void => closeContextMenu();

  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", onDismiss);
  window.addEventListener("resize", onDismiss);
  teardown = () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("blur", onDismiss);
    window.removeEventListener("resize", onDismiss);
  };
}

/// One level up from a submenu, with the parent row focused again.
function goBack(): boolean {
  const frame = stack.pop();
  if (!frame) return false;
  removeCurrent();
  openMenu(frame.x, frame.y, frame.entries, frame.focus);
  return true;
}