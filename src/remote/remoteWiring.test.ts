// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";

const published: { links?: unknown }[][] = [];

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
      publishPanes: (panes: { links?: unknown }[]) => {
        published.push(panes);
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
});
