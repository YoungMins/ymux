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

  const footer = document.createElement("div");
  footer.className = "hotkey-modal__footer";
  modal.appendChild(footer);

  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "hotkey-modal__btn";
  addBtn.textContent = t("hotkey.add");
  addBtn.addEventListener("click", () => {
    draft.push({ label: "", command: "", batch: false });
    renderList();
  });
  footer.appendChild(addBtn);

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
  saveBtn.addEventListener("click", () => {
    const cleaned = draft
      .map((h) => ({
        label: h.label.trim(),
        command: h.command,
        batch: !!h.batch,
      }))
      .filter((h) => h.command.trim().length > 0);
    onCommit(cleaned);
    close();
  });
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

  function close(): void {
    if (closed) return;
    closed = true;
    popPopup();
    window.removeEventListener("keydown", onKey);
    backdrop.remove();
    if (opener?.isConnected) opener.focus();
  }

  function renderList(): void {
    while (list.firstChild) list.removeChild(list.firstChild);
    if (draft.length === 0) {
      const empty = document.createElement("p");
      empty.className = "hotkey-modal__empty";
      empty.textContent = t("hotkey.empty");
      list.appendChild(empty);
      return;
    }
    draft.forEach((def, idx) => {
      list.appendChild(renderRow(def, idx));
    });
  }

  function renderRow(def: HotKeyDef, idx: number): HTMLElement {
    const row = document.createElement("div");
    row.className = "hotkey-modal__row";

    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.placeholder = t("hotkey.labelPlaceholder");
    labelInput.value = def.label;
    labelInput.className = "hotkey-modal__label-input";
    labelInput.addEventListener("input", () => {
      draft[idx].label = labelInput.value;
    });

    const cmdInput = document.createElement("textarea");
    cmdInput.placeholder = t("hotkey.commandPlaceholder");
    cmdInput.value = def.command;
    cmdInput.rows = 2;
    cmdInput.className = "hotkey-modal__cmd-input";
    cmdInput.addEventListener("input", () => {
      draft[idx].command = cmdInput.value;
    });

    const batchLabel = document.createElement("label");
    batchLabel.className = "hotkey-modal__batch";
    const batchInput = document.createElement("input");
    batchInput.type = "checkbox";
    batchInput.checked = !!def.batch;
    batchInput.addEventListener("change", () => {
      draft[idx].batch = batchInput.checked;
    });
    batchLabel.appendChild(batchInput);
    batchLabel.appendChild(document.createTextNode(` ${t("hotkey.batch")}`));

    const controls = document.createElement("div");
    controls.className = "hotkey-modal__controls";

    const upBtn = rowBtn("arrowUp", t("hotkey.moveUp"), () => {
      if (idx === 0) return;
      [draft[idx - 1], draft[idx]] = [draft[idx], draft[idx - 1]];
      renderList();
    });
    const downBtn = rowBtn("arrowDown", t("hotkey.moveDown"), () => {
      if (idx === draft.length - 1) return;
      [draft[idx + 1], draft[idx]] = [draft[idx], draft[idx + 1]];
      renderList();
    });
    const delBtn = rowBtn("close", t("hotkey.delete"), () => {
      draft.splice(idx, 1);
      renderList();
    });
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
