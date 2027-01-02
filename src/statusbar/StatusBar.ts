import { listen as tauriListen } from "@tauri-apps/api/event";
import { getLang, setLang, onLangChange, ALL_LANGS, type Lang } from "../i18n/i18n";
import { t } from "../i18n/i18n";
import { IS_MAC } from "../platform";
import { onRemoteStatus, remoteApi, storageApi } from "../ipc/bridge";
import { openStorageView } from "../sidepanel/SidePanel";
import { overAlert } from "../storage/storageModel";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { openSettingsSection } from "../settings/SettingsOverlay";
import { latestUpdate, onUpdateState } from "../update/updateState";
import { healthItems, type HealthInput } from "./healthModel";
import { syncHealth } from "./healthView";
import type { RemoteStatus } from "../types";

interface GpuInfo {
  name: string;
  usage: number;
}

interface DiskInfo {
  name: string;
  total_gb: number;
  used_gb: number;
  usage: number;
}

interface NetInfo {
  upload_bytes_sec: number;
  download_bytes_sec: number;
}

interface SystemSnapshot {
  cpu_usage: number;
  ram_total_mb: number;
  ram_used_mb: number;
  ram_usage: number;
  gpus: GpuInfo[];
  disks: DiskInfo[];
  net: NetInfo;
}

function formatBytes(bytesPerSec: number): string {
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

function usageColor(pct: number): string {
  if (pct >= 90) return "var(--status-critical)";
  if (pct >= 70) return "var(--status-warn)";
  return "var(--status-ok)";
}

export async function mountStatusBar(parent: HTMLElement, manager: WorkspaceManager): Promise<() => void> {
  const bar = document.createElement("div");
  bar.className = "status-bar";

  // Health: agent tracking, the remote link and a waiting update, each a
  // button that opens the Settings section that explains or fixes it.
  const health = document.createElement("div");
  health.className = "status-bar__health";
  health.setAttribute("role", "group");
  let remote: Pick<RemoteStatus, "enabled" | "state" | "error"> | null = null;
  let storageBytes = 0;
  const paintHealth = (): void => {
    const input: HealthInput = {
      trackingOn: manager.agentTrackingOn(),
      remote,
      updateVersion: latestUpdate()?.version ?? null,
      storageOver: overAlert(storageBytes, manager.storageAlertGb),
    };
    health.setAttribute("aria-label", t("status.health.title"));
    syncHealth(health, healthItems(input), t, (section) =>
      section === "storage" ? openStorageView() : openSettingsSection(section),
    );
  };
  const refreshRemote = (): void => {
    void remoteApi
      .status()
      .then((s) => (remote = s))
      .catch(() => (remote = null))
      .finally(paintHealth);
  };
  const offHealth: (() => void)[] = [manager.onTreeChange(paintHealth), onUpdateState(paintHealth)];
  let disposed = false;
  // The last scan's size, for the warning; a new one announces itself.
  const refreshStorage = (): void => {
    void storageApi
      .total()
      .then((total) => (storageBytes = total ?? storageBytes))
      .catch(() => {})
      .finally(paintHealth);
  };
  void tauriListen("storage://changed", refreshStorage)
    .then((off) => (disposed ? off() : offHealth.push(off)))
    .catch((e) => console.warn("storage://changed listen failed:", e));
  window.addEventListener("ymux:storage-alert", paintHealth);
  offHealth.push(() => window.removeEventListener("ymux:storage-alert", paintHealth));
  refreshStorage();
  void onRemoteStatus(refreshRemote)
    .then((off) => (disposed ? off() : offHealth.push(off)))
    .catch((e) => console.warn("remote://status listen failed:", e));
  refreshRemote();
  paintHealth();
  bar.appendChild(health);
  bar.appendChild(makeSep());

  const cpuEl = makeSegment("CPU", "—");
  const ramEl = makeSegment("RAM", "—");
  const gpuEl = makeSegment("GPU", "—");
  const diskEl = makeSegment("DISK", "—");
  const netUpEl = makeSegment("↑", "—");
  const netDownEl = makeSegment("↓", "—");

  bar.appendChild(cpuEl.root);
  bar.appendChild(ramEl.root);
  bar.appendChild(gpuEl.root);
  bar.appendChild(diskEl.root);
  bar.appendChild(makeSep());
  bar.appendChild(netUpEl.root);
  bar.appendChild(netDownEl.root);

  const langSep = makeSep();
  bar.appendChild(langSep);

  const langSel = document.createElement("select");
  langSel.className = "status-bar__lang";
  langSel.title = t("help.langLabel");
  const cur = getLang();
  for (const { code, label } of ALL_LANGS) {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = label;
    if (code === cur) opt.selected = true;
    langSel.appendChild(opt);
  }
  langSel.addEventListener("change", () => {
    setLang(langSel.value as Lang);
  });
  bar.appendChild(langSel);

  const cleanupLang = onLangChange(() => {
    paintHealth();
    langSel.value = getLang();
    langSel.title = t("help.langLabel");
  });

  parent.appendChild(bar);

  const unlisten = await tauriListen<SystemSnapshot>(
    "app:sysmonitor",
    (ev) => {
      const s = ev.payload;

      cpuEl.update(`${s.cpu_usage.toFixed(0)}%`, usageColor(s.cpu_usage));
      ramEl.update(
        `${s.ram_used_mb.toLocaleString()}/${s.ram_total_mb.toLocaleString()} MB (${s.ram_usage.toFixed(0)}%)`,
        usageColor(s.ram_usage),
      );

      // macOS has no GPU source in the backend, so the list is always empty
      // there: drop the segment rather than show a permanent N/A. On Windows
      // an empty list means the PDH or DXGI query failed, which N/A reports.
      gpuEl.root.style.display = IS_MAC && s.gpus.length === 0 ? "none" : "";
      if (s.gpus.length === 0) {
        gpuEl.update("N/A", "var(--fg-muted)");
      } else {
        const text = s.gpus
          .map((g, i) =>
            s.gpus.length > 1
              ? `GPU${i}: ${g.usage.toFixed(0)}%`
              : `${g.usage.toFixed(0)}%`,
          )
          .join("  ");
        const maxUsage = Math.max(...s.gpus.map((g) => g.usage));
        gpuEl.update(text, usageColor(maxUsage));
        gpuEl.root.title = s.gpus.map((g) => `${g.name}: ${g.usage.toFixed(1)}%`).join("\n");
      }

      if (s.disks.length === 0) {
        diskEl.update("N/A", "var(--fg-muted)");
      } else if (s.disks.length <= 3) {
        const text = s.disks
          .map((d) => `${d.name} ${d.usage.toFixed(0)}%`)
          .join("  ");
        const maxUsage = Math.max(...s.disks.map((d) => d.usage));
        diskEl.update(text, usageColor(maxUsage));
        diskEl.root.title = s.disks
          .map((d) => `${d.name} ${d.used_gb}/${d.total_gb} GB (${d.usage.toFixed(1)}%)`)
          .join("\n");
      } else {
        const maxUsage = Math.max(...s.disks.map((d) => d.usage));
        diskEl.update(
          `${s.disks.length} ${t("status.disksMax")} ${maxUsage.toFixed(0)}%`,
          usageColor(maxUsage),
        );
        diskEl.root.title = s.disks
          .map((d) => `${d.name} ${d.used_gb}/${d.total_gb} GB (${d.usage.toFixed(1)}%)`)
          .join("\n");
      }

      netUpEl.update(formatBytes(s.net.upload_bytes_sec), "var(--fg)");
      netDownEl.update(formatBytes(s.net.download_bytes_sec), "var(--fg)");
    },
  );

  return () => {
    disposed = true;
    cleanupLang();
    for (const off of offHealth) off();
    unlisten();
    bar.remove();
  };
}

interface SegmentHandle {
  root: HTMLElement;
  update: (text: string, color?: string) => void;
}

function makeSegment(label: string, initial: string): SegmentHandle {
  const el = document.createElement("div");
  el.className = "status-bar__seg";

  const lbl = document.createElement("span");
  lbl.className = "status-bar__label";
  lbl.textContent = label;

  const val = document.createElement("span");
  val.className = "status-bar__value";
  val.textContent = initial;

  el.appendChild(lbl);
  el.appendChild(val);

  return {
    root: el,
    update(text: string, color?: string) {
      val.textContent = text;
      if (color) val.style.color = color;
    },
  };
}

function makeSep(): HTMLElement {
  const sep = document.createElement("div");
  sep.className = "status-bar__sep";
  return sep;
}
