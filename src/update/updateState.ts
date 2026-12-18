// The update the backend last announced (`app:update-available`), kept so the
// status bar and Settings -> About can show it after the banner is dismissed.

export interface UpdateInfo {
  version: string;
  url: string;
  notes: string;
}

let latest: UpdateInfo | null = null;
const listeners = new Set<() => void>();

export function latestUpdate(): UpdateInfo | null {
  return latest;
}

export function setLatestUpdate(info: UpdateInfo): void {
  latest = info;
  for (const cb of listeners) cb();
}

export function onUpdateState(cb: () => void): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}
