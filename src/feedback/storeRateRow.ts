// Settings > About: a permanent "Rate in the Microsoft Store" button, shown
// only in the Store build. Returns the row at once (empty until the build is
// known) so the caller's layout order does not depend on the async answer.

import { api } from "../ipc/bridge";
import { t, onLangChange } from "../i18n/i18n";

export function createStoreRateRow(
  isStore: () => Promise<boolean> = () => api.isStoreBuild(),
  open: () => Promise<void> = () => api.openStoreReview(),
): HTMLElement {
  const row = document.createElement("div");
  row.style.display = "none";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "settings-btn";
  btn.addEventListener("click", () => {
    void open().catch((e) => console.warn("open_store_review failed:", e));
  });
  const refresh = () => {
    btn.textContent = t("settings.general.rateStore");
  };
  refresh();
  onLangChange(refresh);
  row.appendChild(btn);
  void isStore()
    .then((yes) => {
      row.style.display = yes ? "" : "none";
    })
    .catch(() => {});
  return row;
}
