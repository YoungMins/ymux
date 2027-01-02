// @vitest-environment jsdom
// What the view lets the owner send for deletion.
import { describe, expect, test, vi } from "vitest";

const entry = (id: string, over: object = {}) => ({
  id, parent: null, tool: "claude", kind: "claude_temp", size: 10, files: 1, newest_ms: 0,
  label: id, from: "C:/proj", title: "", session: "", workspaces: [], protected: null, has_work: false, ...over,
});
const api = vi.hoisted(() => ({ get: vi.fn(), refresh: vi.fn(async () => {}), delete: vi.fn(async () => ({ freed: 10, deleted: [], failed: [] })) }));
const ask = vi.hoisted(() => vi.fn(async (_message: string) => true));
vi.mock("../ipc/bridge", () => ({ storageApi: api }));
vi.mock("../ui/Dialog", () => ({ askConfirm: ask }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { StorageView } from "./StorageView";

describe("StorageView", () => {
  test("protected items cannot be ticked, and a git folder is confirmed twice and sent alone", async () => {
    api.get.mockResolvedValue({
      scanning: false,
      can_delete: true,
      scan: { scanned_at_ms: 1, total: 30, unreadable: 0, kinds: [], workspaces: [], entries: [entry("free"), entry("busy", { protected: "live" }), entry("repo", { has_work: true })] },
    });
    // The mocked scan keeps listing it, as the backend does until it rescans.
    api.delete.mockResolvedValueOnce({ freed: 10, deleted: ["free"] as never[], failed: [] });
    const view = new StorageView((id) => id);
    document.body.append(view.element);
    view.show();
    const box = (id: string) => view.element.querySelector<HTMLInputElement>(`[data-key="row:${id}"]`)!;
    const press = (key: string) => view.element.querySelector<HTMLButtonElement>(`[data-key="${key}"]`)!.click();
    await vi.waitFor(() => expect(box("free")).toBeTruthy());
    expect([box("free").disabled, box("busy").disabled, box("repo").disabled]).toEqual([false, true, true]);

    box("free").click();
    const filter = view.element.querySelector<HTMLSelectElement>('[data-key="unused"]')!;
    filter.value = "7";
    filter.dispatchEvent(new Event("change"));
    expect(view.element.querySelector<HTMLButtonElement>('[data-key="delete"]')!.disabled).toBe(true);

    // A temp row is titled by its own folder, the project is only where from.
    expect(view.element.querySelector(".storage-row-title")!.textContent).not.toContain("C:/proj");
    box("free").click();
    press("delete");
    await vi.waitFor(() => expect(api.delete).toHaveBeenLastCalledWith(["free"], false));
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(api.get.mock.calls.length).toBeGreaterThan(1));
    await vi.waitFor(() => expect(box("free")).toBeNull());

    await vi.waitFor(() => expect(view.element.querySelector<HTMLButtonElement>('[data-key="work:repo"]')!.disabled).toBe(false));
    ask.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    press("work:repo");
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(3));
    expect(api.delete).toHaveBeenCalledTimes(1);

    press("work:repo");
    await vi.waitFor(() => expect(api.delete).toHaveBeenLastCalledWith(["repo"], true));
    expect(ask.mock.calls.at(-1)![0]).toContain("repo");
    expect(ask.mock.calls.at(-1)![0]).toContain("C:/proj");
  });
});

describe("StorageView while a scan runs", () => {
  test("shows the totals at once and offers nothing to delete", async () => {
    api.get.mockResolvedValue({
      scanning: true,
      can_delete: true,
      scan: { scanned_at_ms: 1, total: 2048, unreadable: 0, partial: true, kinds: [], workspaces: [], entries: [] },
    });
    const view = new StorageView((id) => id);
    document.body.append(view.element);
    view.show();
    await vi.waitFor(() => expect(view.element.querySelector(".storage-total")!.textContent).toBe("2 KB"));
    expect(view.element.querySelector('[data-key="delete"]')).toBeNull();
    expect(view.element.querySelector(".storage-note")).toBeTruthy();
  });
});
