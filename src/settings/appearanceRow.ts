// Settings -> General: the Appearance row (dark / light / match system).
// Kept out of SettingsOverlay.ts so that file only gains one call.

import { normalizeAppearance, type Appearance } from "../appearance/appearance";
import { t } from "../i18n/i18n";

const CHOICES: readonly [Appearance, string][] = [
  ["dark", "settings.appearance.dark"],
  ["light", "settings.appearance.light"],
  ["system", "settings.appearance.system"],
];

/// A settings row: label, a select of the three choices, a one-line hint.
/// `set` saves and applies the choice (WorkspaceManager.setAppearance).
export function appearanceRow(current: unknown, set: (value: Appearance) => void): HTMLElement {
  const row = document.createElement("div");
  row.className = "settings-row";
  const label = document.createElement("div");
  label.className = "settings-row__label";
  label.textContent = t("settings.appearance.label");
  const sel = document.createElement("select");
  sel.className = "settings-hex-input";
  sel.style.width = "auto";
  sel.title = t("settings.appearance.hint");
  const now = normalizeAppearance(current);
  for (const [value, key] of CHOICES) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = t(key);
    opt.selected = value === now;
    sel.appendChild(opt);
  }
  sel.addEventListener("change", () => set(normalizeAppearance(sel.value)));
  row.append(label, sel, document.createElement("div"));
  return row;
}
