// Small DOM builders shared by the Activity & notifications blocks.
// Every dynamic string goes in through textContent / value, never innerHTML.

import { t } from "../i18n/i18n";

export type Tone = "" | "ok" | "warn" | "error";

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function note(text: string, tone: Tone = ""): HTMLElement {
  return el("div", `act-note${tone ? ` act-note--${tone}` : ""}`, text);
}

export function setNote(e: HTMLElement, text: string, tone: Tone = ""): void {
  e.className = `act-note${tone ? ` act-note--${tone}` : ""}`;
  e.textContent = text;
}

/// label | control, with optional hint lines underneath the control.
export function field(label: string, control: HTMLElement, ...hints: HTMLElement[]): HTMLElement {
  const row = el("div", "act-row");
  row.appendChild(el("div", "act-row__label", label));
  const box = el("div", "act-row__control");
  box.appendChild(control);
  for (const h of hints) box.appendChild(h);
  row.appendChild(box);
  return row;
}

export function button(label: string, primary = false): HTMLButtonElement {
  const b = el("button", `hotkey-modal__btn${primary ? " hotkey-modal__btn--primary" : ""}`, label);
  b.type = "button";
  return b;
}

export function textInput(value: string, placeholder = "", wide = true): HTMLInputElement {
  const i = el("input", "settings-hex-input");
  i.type = "text";
  i.spellcheck = false;
  i.value = value;
  i.placeholder = placeholder;
  if (wide) i.style.width = "100%";
  return i;
}

export function numberInput(value: number, min: number, max: number): HTMLInputElement {
  const i = el("input", "settings-hex-input act-num");
  i.type = "number";
  i.min = String(min);
  i.max = String(max);
  i.step = "1";
  i.value = String(value);
  return i;
}

export function secretInput(placeholder: string): HTMLInputElement {
  const i = el("input", "settings-hex-input");
  i.type = "password";
  i.autocomplete = "off";
  i.spellcheck = false;
  i.placeholder = placeholder;
  i.style.width = "100%";
  return i;
}

export function checkbox(checked: boolean, label: string): { wrap: HTMLElement; box: HTMLInputElement } {
  const wrap = el("label", "act-check");
  const box = el("input");
  box.type = "checkbox";
  box.checked = checked;
  wrap.append(box, el("span", "", label));
  return { wrap, box };
}

export function select(
  options: readonly { value: string; label: string }[],
  value: string,
): HTMLSelectElement {
  const s = el("select", "settings-hex-input");
  s.style.width = "auto";
  for (const o of options) {
    const opt = el("option", "", o.label);
    opt.value = o.value;
    s.appendChild(opt);
  }
  s.value = value;
  return s;
}

export function when(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return t("settings.activity.never");
  return new Date(ms).toLocaleString();
}

