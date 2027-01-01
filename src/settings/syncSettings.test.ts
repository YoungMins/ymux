// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import type { Config } from "../types";

const reports: Record<string, unknown>[] = [];
let signal: () => void = () => {};
let waiting: Record<string, unknown> = {};

vi.mock("../ipc/bridge", () => ({
  onSyncSettings: (h: typeof signal) => {
    signal = h;
    return Promise.resolve(() => {});
  },
  syncApi: {
    settingsReport: (values: Record<string, unknown>) => {
      reports.push({ ...values });
      // As the backend: a report of the waiting value settles it.
      for (const [k, v] of Object.entries(values)) if (waiting[k] === v) delete waiting[k];
      return Promise.resolve({ ...waiting });
    },
  },
}));
vi.mock("./SettingsOverlay", () => ({ refreshOpenSettings: () => {} }));

import { startSettingsSync, type SettingsHost } from "./syncSettings";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("syncSettings", () => {
  it("applies only usable values, confirms them after the save, and keeps a local edit", async () => {
    const config = { appearance: "", bottom_anchor: false, canvas_bg: "" } as Config;
    const applied: unknown[] = [];
    let saved = () => {};
    const set = (patch: Partial<Config>): void => {
      applied.push(patch);
      Object.assign(config, patch);
    };
    startSettingsSync({
      canvasSettings: config,
      onSaved: (cb: () => void) => (saved = cb),
      flush: () => Promise.resolve(true),
      setAppearance: (appearance: string) => set({ appearance }),
      setCanvasSettings: set,
    } as unknown as SettingsHost);
    await flush();
    expect(reports[0]).toMatchObject({ appearance: "dark", canvas_bg: "" });

    // A click that has not been saved yet.
    config.bottom_anchor = true;
    reports.length = 0;
    waiting = { appearance: "light", canvas_bg: "url(x)", canvas_grid: 0, bottom_anchor: false, toString: 1 };
    signal();
    await flush();
    expect(applied).toEqual([{ appearance: "light" }]);
    expect(reports[1]).toEqual({ appearance: "light", bottom_anchor: false });
    expect(reports[2]).toMatchObject({ appearance: "light", bottom_anchor: true });

    // The save that follows says nothing new.
    reports.length = 0;
    saved();
    await flush();
    expect(reports).toEqual([]);
  });

  it("does not let a second nudge undo a click made while the first was saving", async () => {
    const config = { appearance: "" } as Config;
    let click = (): void => {};
    reports.length = 0;
    waiting = { appearance: "light" };
    startSettingsSync({
      canvasSettings: config,
      onSaved: () => {},
      flush: () => {
        click();
        return Promise.resolve(true);
      },
      setAppearance: (appearance: string) => (config.appearance = appearance),
    } as unknown as SettingsHost);
    click = () => (config.appearance = "system");
    signal();
    await flush();
    expect(config.appearance).toBe("system");
    expect(reports.filter((r) => "appearance" in r).at(-1)).toMatchObject({ appearance: "system" });
  });
});
