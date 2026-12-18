// Settings -> "About": the app text, version, a waiting update, and the
// support / GitHub / star links that used to sit in the main toolbar.

import { getVersion } from "@tauri-apps/api/app";

import { t } from "../i18n/i18n";
import { api } from "../ipc/bridge";
import { STAR_URL } from "../workspace/starLink";
import { createStoreRateRow } from "../feedback/storeRateRow";
import { latestUpdate } from "../update/updateState";

const SUPPORT_URL = "https://ko-fi.com/youngminkim";
const GITHUB_URL = "https://github.com/youngmins/ymux";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function linkButton(label: string, url: string): HTMLButtonElement {
  const b = el("button", "settings-btn", label);
  b.type = "button";
  b.addEventListener("click", () => {
    void api.openUrl(url).catch((e) => console.warn("openUrl failed:", e));
  });
  return b;
}

export function renderAboutSection(host: HTMLElement, showGettingStarted: () => void): void {
  host.appendChild(el("h3", "", t("settings.about.heading")));
  host.appendChild(el("p", "", t("settings.general.aboutText")));

  // Version row — mirrors the other rows' layout. Tauri's getVersion() reads
  // straight from tauri.conf.json so the value stays in sync with the shipped
  // MSI without any manual wiring on this side.
  const row = el("div", "settings-row");
  row.appendChild(el("div", "settings-row__label", t("settings.general.version")));
  const value = el("div");
  value.style.fontFamily = "var(--font-mono)";
  value.style.color = "var(--accent, #7fdbca)";
  value.textContent = "…";
  getVersion().then((v) => {
    value.textContent = `v${v}`;
  });
  row.append(value, el("div"));
  host.appendChild(row);

  const update = latestUpdate();
  if (update) {
    const line = el("div", "settings-row");
    line.appendChild(el("div", "settings-row__label", `v${update.version} ${t("update.available")}`));
    line.append(linkButton(t("update.releaseNotes"), update.url), el("div"));
    host.appendChild(line);
  }

  // Reopens the first-run card (dismissed or not): the settings window closes
  // first so the card is not hidden behind it.
  const start = el("div", "settings-row");
  start.appendChild(el("div", "settings-row__label", t("onboard.title")));
  const startBtn = el("button", "settings-btn", t("onboard.show"));
  startBtn.type = "button";
  startBtn.addEventListener("click", showGettingStarted);
  start.append(startBtn, el("div"));
  host.appendChild(start);

  const links = el("div", "settings-about__links");
  links.append(
    linkButton(t("workspace.supportTitle"), SUPPORT_URL),
    linkButton("GitHub", GITHUB_URL),
    linkButton(`★ ${t("workspace.star")}`, STAR_URL),
  );
  host.appendChild(links);
  host.appendChild(createStoreRateRow());
}
