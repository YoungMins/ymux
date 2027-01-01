// Display settings that follow the owner's PCs (CLAUDE.md rule 23). The page
// reports the values after every save and applies what the backend says is
// waiting, through the setters the Settings panel uses. Every step runs in one
// chain, so two quick changes cannot pass each other.

import { normalizeAppearance } from "../appearance/appearance";
import { validColour } from "../canvas/surface";
import { chatColor } from "../chat/chatColors";
import { onSyncSettings, syncApi } from "../ipc/bridge";
import type { Config } from "../types";
import type { WorkspaceManager } from "../workspace/WorkspaceManager";
import { refreshOpenSettings } from "./SettingsOverlay";

type Value = string | boolean;
export type SyncedValues = Record<string, unknown>;
export type SettingsHost = Pick<
  WorkspaceManager,
  | "canvasSettings"
  | "flush"
  | "onSaved"
  | "setAppearance"
  | "setNotifyOnBell"
  | "setBottomAnchor"
  | "setCanvasMinimap"
  | "setCanvasSettings"
  | "setDefaultLayoutMode"
  | "setChatSettings"
>;

interface Setting {
  /// The value as both PCs spell it.
  read(c: Readonly<Config>): Value;
  /// Exactly what the Settings panel can produce.
  valid(v: unknown): boolean;
  apply(m: SettingsHost, v: Value): void;
}

const bool = (read: Setting["read"], apply: (m: SettingsHost, v: boolean) => void): Setting => ({
  read,
  valid: (v) => typeof v === "boolean",
  apply: (m, v) => apply(m, v === true),
});
const colour = (
  get: (c: Readonly<Config>) => string | undefined,
  clean: (s: string | undefined) => string,
  apply: (m: SettingsHost, v: string) => void,
): Setting => ({
  read: (c) => clean(get(c)),
  valid: (v) => typeof v === "string" && clean(v) === v,
  apply: (m, v) => apply(m, String(v)),
});
const chat = (key: "chat_color_user" | "chat_color_agent" | "chat_color_command" | "chat_color_code"): Setting =>
  colour(
    (c) => c[key],
    chatColor,
    (m, v) => m.setChatSettings({ [key]: v }),
  );
const oneOf = (
  choices: readonly string[],
  read: (c: Readonly<Config>) => string,
  apply: (m: SettingsHost, v: string) => void,
): Setting => ({
  read,
  valid: (v) => typeof v === "string" && choices.includes(v),
  apply: (m, v) => apply(m, String(v)),
});

const SETTINGS: Record<string, Setting> = {
  appearance: oneOf(
    ["dark", "light", "system"],
    (c) => normalizeAppearance(c.appearance),
    (m, v) => m.setAppearance(normalizeAppearance(v)),
  ),
  notify_on_bell: bool((c) => c.notify_on_bell, (m, v) => m.setNotifyOnBell(v)),
  bottom_anchor: bool((c) => c.bottom_anchor, (m, v) => m.setBottomAnchor(v)),
  canvas_minimap: bool((c) => c.canvas_minimap !== false, (m, v) => m.setCanvasMinimap(v)),
  canvas_bg: colour((c) => c.canvas_bg, validColour, (m, v) => m.setCanvasSettings({ canvas_bg: v })),
  canvas_grid: bool((c) => c.canvas_grid !== false, (m, v) => m.setCanvasSettings({ canvas_grid: v })),
  canvas_grid_color: colour(
    (c) => c.canvas_grid_color,
    validColour,
    (m, v) => m.setCanvasSettings({ canvas_grid_color: v }),
  ),
  canvas_shadow: bool((c) => c.canvas_shadow !== false, (m, v) => m.setCanvasSettings({ canvas_shadow: v })),
  default_layout_mode: oneOf(
    ["canvas", "split"],
    (c) => (c.default_layout_mode === "split" ? "split" : "canvas"),
    (m, v) => m.setDefaultLayoutMode(v === "split" ? "split" : "canvas"),
  ),
  chat_color_user: chat("chat_color_user"),
  chat_color_agent: chat("chat_color_agent"),
  chat_color_command: chat("chat_color_command"),
  chat_color_code: chat("chat_color_code"),
};

export function startSettingsSync(host: SettingsHost): void {
  /// The values last reported; `null` until the first report.
  let told: Record<string, Value> | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const run = (step: () => Promise<unknown>): void => {
    chain = chain.then(step).catch((e) => console.warn("settings sync failed:", e));
  };

  const read = (): Record<string, Value> =>
    Object.fromEntries(Object.entries(SETTINGS).map(([k, s]) => [k, s.read(host.canvasSettings)]));

  /// Report what the config holds, but for keys that could not be saved.
  const report = async (unsaved: readonly string[] = []): Promise<SyncedValues> => {
    const now = read();
    for (const key of unsaved) delete now[key];
    const pending = await syncApi.settingsReport(now);
    const next = { ...now };
    // Refused because something newer waits: still unreported.
    for (const key of Object.keys(pending)) {
      if (told && key in told && key in next && pending[key] !== next[key]) next[key] = told[key];
    }
    told = next;
    return pending;
  };

  const take = async (pending: SyncedValues): Promise<void> => {
    const now = read();
    const confirm: Record<string, unknown> = {};
    const applied: string[] = [];
    for (const [key, value] of Object.entries(pending)) {
      const setting = Object.prototype.hasOwnProperty.call(SETTINGS, key) ? SETTINGS[key] : null;
      if (!setting) continue;
      // Changed here and not yet reported: confirm the incoming one so that
      // the report below counts this PC's as the later edit.
      const edited = told !== null && key in told && told[key] !== now[key];
      if (!edited) {
        if (!setting.valid(value)) continue;
        if (now[key] !== value) {
          setting.apply(host, value as Value);
          if (told) told[key] = value as Value;
          applied.push(key);
        }
      }
      confirm[key] = value;
    }
    let unsaved: string[] = [];
    if (applied.length) {
      refreshOpenSettings();
      // Confirmed only once saved: else a restart would report the old value
      // as a new edit.
      if (!(await host.flush())) unsaved = applied;
      for (const key of unsaved) delete confirm[key];
    }
    if (Object.keys(confirm).length) await syncApi.settingsReport(confirm);
    await report(unsaved);
  };

  host.onSaved(() =>
    run(async () => {
      const now = read();
      if (told && Object.keys(now).every((k) => told![k] === now[k])) return;
      await report();
    }),
  );
  // The event is only a nudge: what it carried may be stale by its turn. An
  // empty report changes nothing and answers what waits now.
  onSyncSettings(() => run(async () => take(await syncApi.settingsReport({})))).catch((e) => console.warn("sync://settings listen failed:", e));
  run(async () => take(await report()));
}
