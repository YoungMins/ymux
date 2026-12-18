// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

const published: { links?: unknown }[][] = [];
const publishedManager: unknown[] = [];
let runCb: (() => void) | undefined;

vi.mock("../manager/managerWiring", () => ({
  onManagerRunChange: (cb: () => void) => {
    runCb = cb;
    return () => {};
  },
}));

vi.mock("../ipc/bridge", () => {
  const unlisten = () => Promise.resolve(() => {});
  return {
    onAutoAnswer: unlisten,
    onRemotePairConflict: unlisten,
    onRemotePairRequest: unlisten,
    onRemoteRequest: unlisten,
    onRemoteStatus: unlisten,
    remoteApi: {
      status: () => Promise.resolve({ state: "online" }),
      publishPanes: (panes: { links?: unknown }[], manager?: unknown) => {
        published.push(panes);
        publishedManager.push(manager);
        return Promise.resolve();
      },
      reply: () => Promise.resolve(),
    },
  };
});

import { startRemote } from "./remoteWiring";
import { PUBLISH_DEBOUNCE_MS } from "./remotePublisher";

describe("startRemote", () => {
  it("pushes the pane list when a link changes on the desktop", async () => {
    vi.useFakeTimers();
    let links: { out: number; active: boolean } = { out: 0, active: false };
    let linksCb: (() => void) | undefined;
    const noOff = () => () => {};
    const fake = {
      remoteHost: () => ({
        managerState: () => ({ state: "off", pane: "", agent: "claude", error: "" }),
        menus: { keepOnly: () => {} },
        observe: () => [],
        listInput: () => ({
          workspaces: [{ label: "1", panes: [{ id: "a", pane_kind: "terminal" }] }],
          agents: {},
          paneStatus: () => undefined,
          title: () => "t",
          since: () => 0,
          dialog: () => false,
          queued: () => 0,
          live: () => true,
          links: () => links,
        }),
      }),
      onTreeChange: noOff,
      onInboxChange: noOff,
      onRemoteWake: noOff,
      onLinksChange: (cb: () => void) => {
        linksCb = cb;
        return () => {};
      },
    };
    const stop = startRemote(fake as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(linksCb).toBeDefined();
    published.length = 0;
    links = { out: 1, active: true };
    linksCb?.();
    await vi.advanceTimersByTimeAsync(PUBLISH_DEBOUNCE_MS);
    expect(published.at(-1)?.[0]?.links).toEqual({ out: 1, active: true });
    stop();
    vi.useRealTimers();
  });

  it("pushes the manager state when the manager starts or stops, even with no other change", async () => {
    vi.useFakeTimers();
    let manager = { state: "off", pane: "", agent: "claude", error: "" };
    const noOff = () => () => {};
    const fake = {
      remoteHost: () => ({
        managerState: () => manager,
        menus: { keepOnly: () => {} },
        observe: () => [],
        listInput: () => ({
          workspaces: [{ label: "1", panes: [{ id: "a", pane_kind: "terminal" }] }],
          agents: {},
          paneStatus: () => undefined,
          title: () => "t",
          since: () => 0,
          dialog: () => false,
          queued: () => 0,
          live: () => true,
        }),
      }),
      onTreeChange: noOff,
      onInboxChange: noOff,
      onRemoteWake: noOff,
      onLinksChange: noOff,
    };
    const stop = startRemote(fake as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(runCb).toBeDefined();
    publishedManager.length = 0;
    manager = { state: "starting", pane: "", agent: "claude", error: "" };
    runCb?.();
    await vi.advanceTimersByTimeAsync(PUBLISH_DEBOUNCE_MS);
    expect(publishedManager.at(-1)).toEqual(manager);
    manager = { state: "failed", pane: "", agent: "claude", error: "agent_missing" };
    runCb?.();
    await vi.advanceTimersByTimeAsync(PUBLISH_DEBOUNCE_MS);
    expect(publishedManager.at(-1)).toEqual(manager);
    stop();
    vi.useRealTimers();
  });});
