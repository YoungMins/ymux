import { type CommandDef, fuzzyMatch } from "./commands";
import { t, onLangChange } from "../i18n/i18n";
import { pushPopup, popPopup } from "../browser/popupBlur";
import { shortcutLabel } from "../platform";

/// The canonical form of the shortcut that opens the palette (main.ts).
export const PALETTE_SHORTCUT = "Ctrl+Shift+P";

let paletteEl: HTMLElement | null = null;
let backdropEl: HTMLElement | null = null;
let inputEl: HTMLInputElement | null = null;
let listEl: HTMLElement | null = null;
let commands: CommandDef[] = [];
/// Rebuilds the list each time the palette opens (agents and shells change).
let commandSource: () => CommandDef[] = () => [];
let filtered: CommandDef[] = [];
let selectedIdx = 0;
let visible = false;
/// Where focus was before the palette opened; handed back when it closes.
let opener: HTMLElement | null = null;

export function mountCommandPalette(
  container: HTMLElement,
  cmds: CommandDef[] | (() => CommandDef[]),
): void {
  commandSource = typeof cmds === "function" ? cmds : () => cmds;
  commands = commandSource();

  backdropEl = document.createElement("div");
  backdropEl.className = "palette-backdrop";
  backdropEl.addEventListener("click", hide);

  paletteEl = document.createElement("div");
  paletteEl.className = "palette";
  paletteEl.setAttribute("role", "dialog");
  paletteEl.setAttribute("aria-modal", "true");
  paletteEl.setAttribute("aria-label", t("palette.title"));

  const header = document.createElement("div");
  header.className = "palette__header";

  inputEl = document.createElement("input");
  inputEl.className = "palette__input";
  inputEl.type = "text";
  inputEl.setAttribute("role", "combobox");
  inputEl.setAttribute("aria-expanded", "true");
  inputEl.setAttribute("aria-controls", "palette-list");
  inputEl.setAttribute("aria-autocomplete", "list");
  inputEl.setAttribute("aria-label", t("palette.title"));
  inputEl.addEventListener("input", onInput);
  inputEl.addEventListener("keydown", onKeyDown);
  header.appendChild(inputEl);

  listEl = document.createElement("div");
  listEl.className = "palette__list";
  listEl.id = "palette-list";
  listEl.setAttribute("role", "listbox");
  listEl.setAttribute("aria-label", t("palette.title"));

  paletteEl.appendChild(header);
  paletteEl.appendChild(listEl);
  container.appendChild(backdropEl);
  container.appendChild(paletteEl);

  onLangChange(() => {
    updatePlaceholder();
    paletteEl?.setAttribute("aria-label", t("palette.title"));
    inputEl?.setAttribute("aria-label", t("palette.title"));
    listEl?.setAttribute("aria-label", t("palette.title"));
  });
  updatePlaceholder();
}

function updatePlaceholder(): void {
  if (inputEl) {
    inputEl.placeholder = `${t("palette.placeholder")} (${shortcutLabel(PALETTE_SHORTCUT)})`;
  }
}

export function toggle(): void {
  if (visible) hide();
  else show();
}

function show(): void {
  if (!paletteEl || !backdropEl || !inputEl) return;
  if (visible) return;
  visible = true;
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  pushPopup();
  backdropEl.classList.add("palette-backdrop--visible");
  paletteEl.classList.add("palette--visible");
  inputEl.value = "";
  selectedIdx = 0;
  commands = commandSource();
  filtered = [...commands];
  renderList();
  inputEl.focus();
}

function hide(): void {
  if (!paletteEl || !backdropEl) return;
  if (!visible) return;
  visible = false;
  popPopup();
  backdropEl.classList.remove("palette-backdrop--visible");
  paletteEl.classList.remove("palette--visible");
  const back = opener;
  opener = null;
  if (back?.isConnected) back.focus();
}

/// Open or close from a button (top bar) without going through the keyboard.
export function openPalette(): void {
  show();
}

function onInput(): void {
  if (!inputEl) return;
  const query = inputEl.value.trim();
  if (query === "") {
    filtered = [...commands];
  } else {
    filtered = commands.filter((cmd) => {
      const label = cmd.label();
      const kb = shortcutLabel(cmd.keybinding ?? "");
      return fuzzyMatch(query, label) || fuzzyMatch(query, kb) || fuzzyMatch(query, cmd.id);
    });
  }
  selectedIdx = 0;
  renderList();
}

function onKeyDown(ev: KeyboardEvent): void {
  if (ev.key === "Escape") {
    ev.preventDefault();
    hide();
  } else if (ev.key === "Tab") {
    // The input is the only stop; keep focus from walking into the page behind.
    ev.preventDefault();
  } else if (ev.key === "ArrowDown") {
    ev.preventDefault();
    selectedIdx = Math.min(selectedIdx + 1, filtered.length - 1);
    renderList();
  } else if (ev.key === "ArrowUp") {
    ev.preventDefault();
    selectedIdx = Math.max(selectedIdx - 1, 0);
    renderList();
  } else if (ev.key === "Enter") {
    ev.preventDefault();
    if (filtered[selectedIdx]) {
      hide();
      void filtered[selectedIdx].action();
    }
  }
}

function renderList(): void {
  if (!listEl) return;
  listEl.innerHTML = "";
  if (inputEl) {
    if (filtered.length > 0) {
      inputEl.setAttribute("aria-activedescendant", `palette-opt-${Math.min(selectedIdx, 11)}`);
    } else {
      inputEl.removeAttribute("aria-activedescendant");
    }
  }

  const max = Math.min(filtered.length, 12);
  for (let i = 0; i < max; i++) {
    const cmd = filtered[i];
    const row = document.createElement("div");
    row.className = "palette__item";
    row.id = `palette-opt-${i}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === selectedIdx));
    if (i === selectedIdx) row.classList.add("palette__item--selected");

    const label = document.createElement("span");
    label.className = "palette__label";
    label.textContent = cmd.label();

    row.appendChild(label);

    if (cmd.keybinding) {
      const kb = document.createElement("span");
      kb.className = "palette__keybinding";
      kb.textContent = shortcutLabel(cmd.keybinding);
      row.appendChild(kb);
    }

    row.addEventListener("click", () => {
      hide();
      void cmd.action();
    });
    row.addEventListener("mouseenter", () => {
      selectedIdx = i;
      renderList();
    });

    listEl.appendChild(row);
  }

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "palette__empty";
    empty.setAttribute("role", "status");
    empty.textContent = t("palette.empty") || "No matching commands";
    listEl.appendChild(empty);
  }
}
