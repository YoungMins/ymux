// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SyncStatus } from "../types";

const calls: string[] = [];
let status: SyncStatus;
const CODE = "AAAA-BBBB-CCCC-DDDD-EEEE-FFFF-GGGG";

const answer = (name: string, patch: Partial<SyncStatus>) => () => {
  calls.push(name);
  status = { ...status, ...patch };
  return Promise.resolve(status);
};

vi.mock("../ipc/bridge", () => ({
  onSyncStatus: () => Promise.resolve(() => {}),
  syncApi: {
    start: () => {
      calls.push("start");
      return new Promise(() => {});
    },
    status: () => Promise.resolve(status),
    showCode: () => {
      calls.push("showCode");
      return Promise.resolve(CODE);
    },
    join: (code: string) =>
      answer(`join:${code}`, {
        phase: "joining",
        state: "confirm",
        preview: { hotkeys: 3, memos: 2, merged: 1, over_limit: false, fresh: false, unreadable: 0 },
      })(),
    joinConfirm: () => answer("confirm", { phase: "on", state: "on", preview: null })(),
  },
}));

import { renderSyncBlock } from "./SyncBlock";

const flush = () => new Promise((r) => setTimeout(r, 0));
const button = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === label)!;

beforeEach(() => {
  calls.length = 0;
  status = {
    phase: "off",
    state: "off",
    code: null,
    last_sync_ms: null,
    waiting: 0,
    unverifiable: 0,
    pcs: [],
    preview: null,
    replacing: false,
    settings_sync: true,
    phones: [],
  };
});

describe("SyncBlock", () => {
  it("fetches the code only on a click and forgets it on close", async () => {
    status = { ...status, phase: "on", state: "on" };
    const host = document.createElement("div");
    const dispose = renderSyncBlock(host);
    await flush();
    expect(host.innerHTML).not.toContain(CODE);
    expect(calls).toEqual([]);
    button(host, "Show code").click();
    await flush();
    expect(host.textContent).toContain(CODE);
    dispose();
    expect(host.innerHTML).not.toContain(CODE);
  });

  it("takes one action at a time", async () => {
    const host = document.createElement("div");
    const dispose = renderSyncBlock(host);
    await flush();
    button(host, "Start").click();
    button(host, "Start").click();
    button(host, "Next").click();
    expect(calls).toEqual(["start"]);
    dispose();
  });

  it("previews a join before connecting", async () => {
    const host = document.createElement("div");
    const dispose = renderSyncBlock(host);
    await flush();
    host.querySelector("input")!.value = "typed";
    button(host, "Next").click();
    await flush();
    expect(host.textContent).toContain("You will have 3 hotkeys and 2 memos. 1 were the same.");
    button(host, "Connect").click();
    await flush();
    expect(calls).toEqual(["join:typed", "confirm"]);
    dispose();
  });
});
