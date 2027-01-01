import { iconSvg, type IconName } from "../ui/icons";
import type { HotKeyDef } from "../types";
import { t } from "../i18n/i18n";
import { trapTab } from "../ui/trapTab";
import { pushPopup, popPopup } from "../browser/popupBlur";
import { ACCOUNT_NONE, getAccounts } from "../accounts/accountModel";
import { isAutoContinue } from "../autocontinue/model";
import { setAutoContinue } from "../autocontinue/control";
import type { Uuid } from "../types";
import { resolvedAppearance } from "../appearance/appearance";
import { defaultTerminalBg } from "../appearance/palette";
import { describeError } from "../ipc/bridge";
import { diffHotkeys, type SharedRow } from "../library/hotkeyDiff";
import { sameHotkey } from "../library/hotkeys";
import { reviewHotkey } from "../library/askDialog";
import { libraryReadOnly, putItem, removeItem, reorderHotkeys, sharedHotkeys } from "../library/store";

export function openHotKeyManager(
  initial: HotKeyDef[],
  initialBgColor: string | null,
  onCommit: (next: HotKeyDef[]) => void,
  onBgColorChange: (color: string | null) => void,
  account?: { current: string; onChange: (account: string) => void },
  paneId?: Uuid,
): void {
  let draft: HotKeyDef[] = initial.map((h) => ({ ...h }));
  let closed = false;
  let saving = false;
  // The shared list as the dialog opened, kept up to date with what this save
  // has already written so a retry does not repeat or lose anything.
  let opened = sharedHotkeys();
  /// The shared rows that stand for a question still open.
  const asked = new Set<Uuid>(opened.filter((i) => i.ask).map((i) => i.id));
  const readOnly = libraryReadOnly();
  const shared: SharedRow[] = opened.map((i) => ({ id: i.id, label: i.label, command: i.text, batch: i.batch }));
  // The colour a pane has when the user chose none (follows the appearance).
  const defaultBg = defaultTerminalBg(resolvedAppearance());
  pushPopup();

  const backdrop = document.createElement("div");
  backdrop.className = "help-backdrop";

  const modal = document.createElement("div");
  modal.className = "help-modal hotkey-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-labelledby", "hotkey-modal-title");
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const modalTitle = document.createElement("h2");
  modalTitle.id = "hotkey-modal-title";
  modalTitle.textContent = t("hotkey.title");
  modal.appendChild(modalTitle);

  // ── Background Color Section ──
  const colorTitle = document.createElement("h2");
  colorTitle.textContent = t("hotkey.bgColor") || "Background Color";
  modal.appendChild(colorTitle);

  const colorRow = document.createElement("div");
  colorRow.style.display = "flex";
  colorRow.style.gap = "8px";
  colorRow.style.alignItems = "center";
  colorRow.style.marginBottom = "12px";

  const colorPicker = document.createElement("input");
  colorPicker.type = "color";
  colorPicker.value = initialBgColor || defaultBg;
  colorPicker.style.width = "40px";
  colorPicker.style.height = "28px";
  colorPicker.style.border = "1px solid var(--border)";
  colorPicker.style.borderRadius = "4px";
  colorPicker.style.cursor = "pointer";
  colorPicker.style.background = "transparent";
  colorPicker.style.padding = "0";
  colorPicker.addEventListener("input", () => {
    const v = colorPicker.value;
    hexInput.value = v;
    onBgColorChange(v === defaultBg ? "" : v);
  });
  colorRow.appendChild(colorPicker);

  const hexInput = document.createElement("input");
  hexInput.type = "text";
  hexInput.className = "hotkey-modal__label-input";
  hexInput.value = initialBgColor || defaultBg;
  hexInput.placeholder = defaultBg;
  hexInput.style.width = "80px";
  hexInput.addEventListener("change", () => {
    const v = hexInput.value.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(v)) {
      colorPicker.value = v;
      onBgColorChange(v === defaultBg ? "" : v);
    }
  });
  colorRow.appendChild(hexInput);

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "hotkey-modal__btn";
  resetBtn.textContent = t("hotkey.reset");
  resetBtn.addEventListener("click", () => {
    colorPicker.value = defaultBg;
    hexInput.value = defaultBg;
    onBgColorChange("");
  });
  colorRow.appendChild(resetBtn);

  modal.appendChild(colorRow);

  // ── Account Section ──
  // Applies immediately like the colour. Only newly started terminals pick up
  // the change, which the hint says.
  if (account) {
    const accTitle = document.createElement("h2");
    accTitle.textContent = t("account.title");
    modal.appendChild(accTitle);

    const accSelect = document.createElement("select");
    accSelect.className = "hotkey-modal__label-input";
    accSelect.style.width = "auto";
    accSelect.style.marginBottom = "4px";
    const addOption = (value: string, label: string): void => {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      accSelect.appendChild(opt);
    };
    addOption("", t("account.inherit"));
    for (const a of getAccounts()) addOption(a.id, a.name || a.id);
    addOption(ACCOUNT_NONE, t("account.none"));
    // A deleted account falls back to inherit, same as the backend ignoring it.
    const known =
      account.current === ACCOUNT_NONE || getAccounts().some((a) => a.id === account.current);
    accSelect.value = known ? account.current : "";
    accSelect.addEventListener("change", () => account.onChange(accSelect.value));
    modal.appendChild(accSelect);

    const accHint = document.createElement("p");
    accHint.className = "hotkey-modal__hint";
    accHint.textContent = t("account.paneHint");
    modal.appendChild(accHint);
  }

  // ── Auto-continue Section ──
  // Runtime only (the backend forgets it on restart), so it applies at once
  // and is never part of the saved layout.
  if (paneId) {
    const autoTitle = document.createElement("h2");
    autoTitle.textContent = t("autoContinue.title");
    modal.appendChild(autoTitle);

    const autoLabel = document.createElement("label");
    autoLabel.style.display = "flex";
    autoLabel.style.gap = "8px";
    autoLabel.style.alignItems = "center";
    const autoBox = document.createElement("input");
    autoBox.type = "checkbox";
    autoBox.checked = isAutoContinue(paneId);
    autoBox.addEventListener("change", () => {
      const want = autoBox.checked;
      setAutoContinue(paneId, want).catch((e) => {
        console.warn("set_auto_continue failed:", e);
        autoBox.checked = !want;
      });
    });
    autoLabel.appendChild(autoBox);
    autoLabel.appendChild(document.createTextNode(t("autoContinue.toggle")));
    modal.appendChild(autoLabel);

    const autoHint = document.createElement("p");
    autoHint.className = "hotkey-modal__hint";
    autoHint.textContent = t("autoContinue.hint");
    modal.appendChild(autoHint);
  }

  // ── HotKey Section ──
  const title = document.createElement("h2");
  title.textContent = t("hotkey.section");
  modal.appendChild(title);

  const hint = document.createElement("p");
  hint.className = "hotkey-modal__hint";
  hint.textContent = t("hotkey.hint");
  modal.appendChild(hint);

  const list = document.createElement("div");
  list.className = "hotkey-modal__list";
  modal.appendChild(list);

  function addButton(onClick: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "hotkey-modal__btn";
    b.textContent = t("hotkey.add");
    b.addEventListener("click", onClick);
    return b;
  }

  const addBtn = addButton(() => {
    draft.push({ label: "", command: "", batch: false });
    renderList();
  });
  addBtn.classList.add("hotkey-modal__add");
  modal.appendChild(addBtn);

  // ── Shared HotKey Section ──
  const sharedTitle = document.createElement("h2");
  sharedTitle.textContent = t("hotkeyLib.shared");
  modal.appendChild(sharedTitle);
  if (readOnly) {
    const note = document.createElement("p");
    note.className = "hotkey-modal__hint";
    note.textContent = t("hotkeyLib.readOnly");
    modal.appendChild(note);
  }
  const sharedList = document.createElement("div");
  sharedList.className = "hotkey-modal__list hotkey-modal__list--shared";
  modal.appendChild(sharedList);
  const sharedAdd = addButton(() => {
    shared.push({ id: crypto.randomUUID(), label: "", command: "", batch: false });
    renderShared();
  });
  sharedAdd.classList.add("hotkey-modal__add");
  sharedAdd.disabled = readOnly;
  modal.appendChild(sharedAdd);

  const error = document.createElement("p");
  error.className = "hotkey-modal__error";
  error.setAttribute("role", "alert");
  error.hidden = true;
  modal.appendChild(error);

  const footer = document.createElement("div");
  footer.className = "hotkey-modal__footer";
  modal.appendChild(footer);

  const spacer = document.createElement("div");
  spacer.style.flex = "1";
  footer.appendChild(spacer);

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "hotkey-modal__btn";
  cancelBtn.textContent = t("hotkey.cancel");
  cancelBtn.addEventListener("click", close);
  footer.appendChild(cancelBtn);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "hotkey-modal__btn hotkey-modal__btn--primary";
  saveBtn.textContent = t("hotkey.save");
  saveBtn.addEventListener("click", () => void save());
  footer.appendChild(saveBtn);

  backdrop.appendChild(modal);
  document.body.appendChild(backdrop);
  backdrop.classList.add("help-backdrop--visible");
  modal.classList.add("help-modal--visible");
  modal.querySelector<HTMLElement>("input, button, select")?.focus();

  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) close();
  });
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") close();
    else if (ev.key === "Tab") trapTab(modal, ev);
  };
  window.addEventListener("keydown", onKey);

  async function save(): Promise<void> {
    if (saving) return;
    const cleaned = draft
      .map((h) => ({
        label: h.label.trim(),
        command: h.command,
        batch: !!h.batch,
      }))
      .filter((h) => h.command.trim().length > 0);
    reloadAnswered();
    const ops = readOnly ? { remove: [], put: [], reorder: null } : diffHotkeys(opened, shared);
    if (ops.remove.length > 0 || ops.put.length > 0 || ops.reorder) {
      setSaving(true);
      error.hidden = true;
      try {
        // Removals first: they make room under the backend's limit.
        for (const id of ops.remove) {
          await removeItem(id);
          opened = opened.filter((i) => i.id !== id);
        }
        for (const item of ops.put) {
          await putItem(item);
          const next = { ...item, updated_ms: 0 };
          opened = opened.some((i) => i.id === item.id)
            ? opened.map((i) => (i.id === item.id ? next : i))
            : [...opened, next];
        }
        if (ops.reorder) await reorderHotkeys(ops.reorder);
      } catch (e) {
        error.textContent = `${t("hotkeyLib.saveFailed")} ${describeError(e)}`;
        error.hidden = false;
        setSaving(false);
        return;
      }
      setSaving(false);
    }
    // After the shared list: a row moved there must not vanish from both.
    onCommit(cleaned);
    close();
  }

  function setSaving(on: boolean): void {
    saving = on;
    saveBtn.disabled = cancelBtn.disabled = on;
    modal.classList.toggle("hotkey-modal--saving", on);
  }

  function close(): void {
    if (closed || saving) return;
    closed = true;
    popPopup();
    window.removeEventListener("keydown", onKey);
    backdrop.remove();
    if (opener?.isConnected) opener.focus();
  }

  function renderList(): void {
    fill(list, draft, renderList, (def) => {
      if (readOnly) return null;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "hotkey-modal__row-btn hotkey-modal__row-btn--text";
      b.textContent = b.title = t("hotkeyLib.share");
      b.addEventListener("click", () => {
        draft.splice(draft.indexOf(def), 1);
        // The same hotkey moved from several panels is one shared hotkey.
        if (!shared.some((s) => !asking(s.id) && sameHotkey(s, def))) {
          shared.push({ id: crypto.randomUUID(), label: def.label, command: def.command, batch: !!def.batch });
        }
        renderList();
        renderShared();
      });
      return b;
    });
  }

  function asking(id: Uuid): boolean {
    return sharedHotkeys().some((i) => i.id === id && !!i.ask);
  }

  /// A hotkey a phone wrote is not edited in a two-line field: it is answered
  /// in the dialog that shows all of it.
  function askRow(def: SharedRow): HTMLElement {
    const row = document.createElement("div");
    row.className = "hotkey-modal__row hotkey-modal__row--ask";
    const name = document.createElement("span");
    name.className = "hotkey-modal__ask-name";
    name.textContent = `${def.label || def.command.slice(0, 16)} · ${t("hotkeyAsk.waiting")}`;
    const review = document.createElement("button");
    review.type = "button";
    review.className = "hotkey-modal__row-btn hotkey-modal__row-btn--text";
    review.textContent = t("hotkeyAsk.review");
    review.addEventListener("click", () => void answer(def.id));
    const del = rowBtn("close", t("hotkey.delete"), () => {
      shared.splice(shared.indexOf(def), 1);
      renderShared();
    });
    row.append(name, review, del);
    return row;
  }

  async function answer(id: Uuid): Promise<void> {
    await reviewHotkey(id);
    if (!closed && !asking(id)) renderShared();
  }

  /// A row shown as a question holds the phone's text. Once it is answered,
  /// here or on another PC, it is read again before it can be edited or saved.
  function reloadAnswered(): void {
    for (const id of [...asked]) {
      if (asking(id)) continue;
      asked.delete(id);
      const now = sharedHotkeys().find((i) => i.id === id);
      const at = shared.findIndex((s) => s.id === id);
      if (now) {
        opened = opened.map((i) => (i.id === id ? now : i));
        if (at >= 0) shared[at] = { id, label: now.label, command: now.text, batch: now.batch };
      } else {
        opened = opened.filter((i) => i.id !== id);
        if (at >= 0) shared.splice(at, 1);
      }
    }
  }

  function renderShared(): void {
    reloadAnswered();
    fill(sharedList, shared, renderShared);
    for (const [i, def] of shared.entries()) {
      if (!asking(def.id)) continue;
      asked.add(def.id);
      sharedList.children[i].replaceWith(askRow(def));
    }
    if (!readOnly) return;
    sharedList
      .querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>("input, textarea, button")
      .forEach((el) => (el.disabled = true));
  }

  function fill<T extends HotKeyDef>(
    into: HTMLElement,
    rows: T[],
    again: () => void,
    extra?: (def: T) => HTMLButtonElement | null,
  ): void {
    while (into.firstChild) into.removeChild(into.firstChild);
    if (rows.length === 0) {
      const empty = document.createElement("p");
      empty.className = "hotkey-modal__empty";
      empty.textContent = t("hotkey.empty");
      into.appendChild(empty);
      return;
    }
    rows.forEach((def, idx) => {
      into.appendChild(renderRow(rows, def, idx, again, extra?.(def) ?? null));
    });
  }

  function renderRow<T extends HotKeyDef>(
    rows: T[],
    def: T,
    idx: number,
    again: () => void,
    extra: HTMLButtonElement | null,
  ): HTMLElement {
    const row = document.createElement("div");
    row.className = "hotkey-modal__row";

    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.placeholder = t("hotkey.labelPlaceholder");
    labelInput.value = def.label;
    labelInput.className = "hotkey-modal__label-input";
    labelInput.addEventListener("input", () => {
      def.label = labelInput.value;
    });

    const cmdInput = document.createElement("textarea");
    cmdInput.placeholder = t("hotkey.commandPlaceholder");
    cmdInput.value = def.command;
    cmdInput.rows = 2;
    cmdInput.className = "hotkey-modal__cmd-input";
    cmdInput.addEventListener("input", () => {
      def.command = cmdInput.value;
    });

    const batchLabel = document.createElement("label");
    batchLabel.className = "hotkey-modal__batch";
    const batchInput = document.createElement("input");
    batchInput.type = "checkbox";
    batchInput.checked = !!def.batch;
    batchInput.addEventListener("change", () => {
      def.batch = batchInput.checked;
    });
    batchLabel.appendChild(batchInput);
    batchLabel.appendChild(document.createTextNode(` ${t("hotkey.batch")}`));

    const controls = document.createElement("div");
    controls.className = "hotkey-modal__controls";

    const upBtn = rowBtn("arrowUp", t("hotkey.moveUp"), () => {
      if (idx === 0) return;
      [rows[idx - 1], rows[idx]] = [rows[idx], rows[idx - 1]];
      again();
    });
    const downBtn = rowBtn("arrowDown", t("hotkey.moveDown"), () => {
      if (idx === rows.length - 1) return;
      [rows[idx + 1], rows[idx]] = [rows[idx], rows[idx + 1]];
      again();
    });
    const delBtn = rowBtn("close", t("hotkey.delete"), () => {
      rows.splice(idx, 1);
      again();
    });
    if (extra) controls.appendChild(extra);
    controls.appendChild(upBtn);
    controls.appendChild(downBtn);
    controls.appendChild(delBtn);

    row.appendChild(labelInput);
    row.appendChild(cmdInput);
    row.appendChild(batchLabel);
    row.appendChild(controls);
    return row;
  }

  renderList();
  renderShared();
}

function rowBtn(
  icon: IconName,
  title: string,
  onClick: () => void,
): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "hotkey-modal__row-btn";
  b.innerHTML = iconSvg(icon, 14);
  b.setAttribute("aria-label", title);
  b.title = title;
  b.addEventListener("click", (ev) => {
    ev.preventDefault();
    onClick();
  });
  return b;
}
