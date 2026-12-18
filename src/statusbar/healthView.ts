import type { HealthItem } from "./healthModel";
import type { SettingsSection } from "../settings/types";

/// The text, tone and target of one health button, as a comparable key.
function signature(item: HealthItem, t: (key: string) => string): string {
  return [item.id, item.tone, t(item.labelKey), t(item.detailKey), item.version ?? "", item.section].join("\u0001");
}

/// Bring the health group in line with `items` touching as little as possible:
/// a button whose content did not change is left alone (so a focused one keeps
/// its focus), a changed one is patched in place, and only a different set of
/// items adds or removes buttons.
export function syncHealth(
  host: HTMLElement,
  items: HealthItem[],
  t: (key: string) => string,
  open: (section: SettingsSection) => void,
): void {
  const existing = new Map<string, HTMLButtonElement>();
  for (const child of Array.from(host.children)) {
    if (child instanceof HTMLButtonElement && child.dataset.health) existing.set(child.dataset.health, child);
  }
  const wanted = new Set<string>(items.map((i) => i.id));
  for (const [id, b] of existing) if (!wanted.has(id)) b.remove();

  items.forEach((item, index) => {
    let b = existing.get(item.id);
    if (!b) {
      b = document.createElement("button");
      b.type = "button";
      b.dataset.health = item.id;
      const dot = document.createElement("span");
      dot.className = "status-bar__dot";
      dot.setAttribute("aria-hidden", "true");
      b.append(dot, document.createElement("span"));
    }
    const sig = signature(item, t);
    if (b.dataset.sig !== sig) {
      b.dataset.sig = sig;
      b.className = `status-bar__health-item status-bar__health-item--${item.tone}`;
      (b.children[1] as HTMLElement).textContent = t(item.labelKey);
      const detail = item.version ? `v${item.version} ${t(item.detailKey)}` : t(item.detailKey);
      b.title = `${t(item.labelKey)}: ${detail} — ${t("status.health.open")}`;
      b.setAttribute("aria-label", b.title);
      b.onclick = () => open(item.section);
    }
    if (host.children[index] !== b) host.insertBefore(b, host.children[index] ?? null);
  });
}
