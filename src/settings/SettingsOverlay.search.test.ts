// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

vi.mock("../ipc/bridge", () => ({
  describeError: (e: unknown) => String(e),
  api: { loadSyntaxTheme: () => Promise.resolve({}) },
  remoteApi: { status: () => Promise.resolve({ enabled: false, state: "off", error: "" }) },
  onRemoteStatus: () => Promise.resolve(() => {}),
  syncApi: {
    status: () => Promise.resolve({ phase: "off", state: "off", code: null, waiting: 0, unverifiable: 0, pcs: [], preview: null }),
  },
  onSyncStatus: () => Promise.resolve(() => {}),
}));
vi.mock("../browser/popupBlur", () => ({ pushPopup: () => {}, popPopup: () => {} }));

import { mountSettings, openSettingsSection } from "./SettingsOverlay";
import { OVERLAY_SELECTOR } from "../canvas/arrange";

const manager = {
  accounts: [{ id: "a1", name: "Work", color: "#ff0000", claude_dir: "", codex_dir: "" }],
  canvasSettings: {},
  setAccounts: () => {},
  setCanvasSettings: () => {},
  notify: () => {},
  agentTrackingOn: () => false,
} as never;

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("settings search", () => {
  it("filters the live section without rebuilding it, and filters rows added later", async () => {
    document.body.innerHTML = "";
    const off = mountSettings(document.body, manager);
    openSettingsSection("accounts");
    await tick();
    const section = document.querySelector<HTMLElement>(".settings-section")!;
    const field = section.querySelector<HTMLInputElement>("input[type=text]")!;
    field.value = "typed but not saved";

    const search = document.querySelector<HTMLInputElement>(".settings-modal__search")!;
    search.value = "name";
    search.dispatchEvent(new Event("input"));
    await tick();

    expect(document.querySelector(".settings-section")).toBe(section);
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("typed but not saved");

    // A row an async fill adds afterwards is filtered by the live query.
    const late = document.createElement("div");
    late.className = "settings-row";
    late.textContent = "zzz unrelated late row";
    section.appendChild(late);
    await tick();
    expect(late.hidden).toBe(true);

    search.value = "";
    search.dispatchEvent(new Event("input"));
    await tick();
    expect(late.hidden).toBe(false);
    off();
  });

  it("never switches or rebuilds the open section while typing; Enter goes to the first match", async () => {
    document.body.innerHTML = "";
    const off = mountSettings(document.body, manager);
    openSettingsSection("accounts");
    await tick();
    const section = document.querySelector<HTMLElement>(".settings-section")!;
    const field = section.querySelector<HTMLInputElement>("input[type=text]")!;
    field.value = "typed but not saved";

    const search = document.querySelector<HTMLInputElement>(".settings-modal__search")!;
    search.value = "version"; // matches About only
    search.dispatchEvent(new Event("input"));
    await tick();

    expect(document.querySelector(".settings-section")).toBe(section);
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("typed but not saved");
    expect(section.querySelector(".settings-noresults")).not.toBeNull();
    expect(document.querySelector<HTMLElement>('[data-section="accounts"]')!.hidden).toBe(false);
    expect(document.querySelector<HTMLElement>('[data-section="about"]')!.hidden).toBe(false);

    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    await tick();
    expect(document.querySelector(".settings-section")).not.toBe(section);
    expect(field.isConnected).toBe(false);
    off();
  });

  it("ignores Enter while an IME composition is being committed", async () => {
    document.body.innerHTML = "";
    const off = mountSettings(document.body, manager);
    openSettingsSection("accounts");
    await tick();
    const section = document.querySelector<HTMLElement>(".settings-section")!;
    const search = document.querySelector<HTMLInputElement>(".settings-modal__search")!;
    search.value = "version";
    search.dispatchEvent(new Event("input"));
    await tick();

    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, cancelable: true }));
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, cancelable: true }));
    await tick();
    expect(document.querySelector(".settings-section")).toBe(section);
    off();
  });
  it("counts as an open overlay for arrange mode only while it is shown", async () => {
    document.body.innerHTML = "";
    expect(document.querySelector(OVERLAY_SELECTOR)).toBeNull();
    const off = mountSettings(document.body, manager);
    await tick();
    expect(document.querySelector(OVERLAY_SELECTOR)).toBeNull(); // mounted, hidden
    openSettingsSection("accounts");
    await tick();
    expect(document.querySelector(OVERLAY_SELECTOR)).not.toBeNull();
    off();
    await tick();
    expect(document.querySelector(OVERLAY_SELECTOR)).toBeNull();
  });
});