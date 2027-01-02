// The status bar's health indicator: what to show for agent tracking, the
// remote link and a pending update, from state the page already holds. Pure;
// StatusBar.ts paints it and sends a click to the matching Settings section.

import type { RemoteStatus } from "../types";
import type { SettingsSection } from "../settings/types";
import { statusLine } from "../remote/remoteModel";

export type HealthTone = "off" | "ok" | "warn" | "error";

export interface HealthInput {
  trackingOn: boolean;
  /// Null until the first `remote_status` answer (or when it failed).
  remote: Pick<RemoteStatus, "enabled" | "state" | "error"> | null;
  /// Version of an available update, or null.
  updateVersion: string | null;
  /// The agents' files are over the warning size.
  storageOver?: boolean;
}

export interface HealthItem {
  id: "tracking" | "remote" | "update" | "storage";
  tone: HealthTone;
  /// Translation key of the short label.
  labelKey: string;
  /// Translation key of the long description, with the version for the update.
  detailKey: string;
  version?: string;
  /// Where a click goes: a Settings section, or the Storage view.
  section: SettingsSection | "storage";
}

/// Agent tracking always (a lot depends on it); the remote link while it is
/// enabled; the update only while one is waiting.
export function healthItems(input: HealthInput): HealthItem[] {
  const items: HealthItem[] = [
    {
      id: "tracking",
      tone: input.trackingOn ? "ok" : "off",
      labelKey: "status.health.tracking",
      detailKey: input.trackingOn ? "status.health.trackingOn" : "status.health.trackingOff",
      section: "security",
    },
  ];
  if (input.remote?.enabled) {
    const line = statusLine(input.remote);
    items.push({
      id: "remote",
      tone: line.tone === "" ? "off" : line.tone,
      labelKey: "status.health.remote",
      detailKey: `settings.remote.${line.key}`,
      section: "remote",
    });
  }
  if (input.updateVersion !== null) {
    items.push({
      id: "update",
      tone: "warn",
      labelKey: "status.health.update",
      detailKey: "update.available",
      version: input.updateVersion,
      section: "about",
    });
  }
  if (input.storageOver) {
    items.push({
      id: "storage",
      tone: "warn",
      labelKey: "status.health.storage",
      detailKey: "status.health.storageOver",
      section: "storage",
    });
  }
  return items;
}
