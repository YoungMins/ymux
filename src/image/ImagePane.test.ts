// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const readImage = vi.fn();
vi.mock("../ipc/bridge", () => ({
  fsApi: { readImage: (p: string) => readImage(p) },
  errorKind: (e: unknown) => (e as { kind?: string }).kind ?? "other",
}));
vi.mock("../files/FilesPane", () => ({ describeFsError: (e: unknown) => String((e as Error).message ?? e) }));

import { ImagePane } from "./ImagePane";

let live: Set<string>;
let n: number;

beforeEach(() => {
  live = new Set();
  n = 0;
  readImage.mockReset();
  (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = () => {
    const u = `blob:t/${++n}`;
    live.add(u);
    return u;
  };
  (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = (u) => {
    live.delete(u);
  };
});
afterEach(() => vi.restoreAllMocks());

const bytes = (b: number) => new Uint8Array([b]);

describe("ImagePane blob URL lifecycle", () => {
  it("shows the image and keeps one live URL across reload and reuse", async () => {
    readImage.mockResolvedValue(bytes(1));
    const p = new ImagePane({ id: "i", filePath: "/a.png" });
    await p.spawn();
    const img = p.element.querySelector("img")!;
    expect(img.hidden).toBe(false);
    expect(live.size).toBe(1);
    await p.load();
    expect(live.size).toBe(1);
    await p.openFile("/b.png");
    expect(readImage).toHaveBeenLastCalledWith("/b.png");
    expect(live.size).toBe(1);
    expect(p.currentPath()).toBe("/b.png");
  });

  it("revokes the URL on dispose", async () => {
    readImage.mockResolvedValue(bytes(1));
    const p = new ImagePane({ id: "i", filePath: "/a.png" });
    await p.spawn();
    p.dispose();
    expect(live.size).toBe(0);
  });

  it("a failed read shows a note and holds no URL", async () => {
    readImage.mockResolvedValueOnce(bytes(1));
    const p = new ImagePane({ id: "i", filePath: "/a.png" });
    await p.spawn();
    readImage.mockRejectedValueOnce(new Error("gone"));
    await p.load();
    expect(live.size).toBe(0);
    expect(p.element.querySelector("img")!.hidden).toBe(true);
    expect(p.element.querySelector(".image-pane__note")!.textContent).toContain("gone");
  });

  it("a slow older read never replaces a newer one, and none lands after dispose", async () => {
    let first!: (v: Uint8Array) => void;
    readImage.mockImplementationOnce(() => new Promise<Uint8Array>((r) => (first = r)));
    const p = new ImagePane({ id: "i", filePath: "/a.png" });
    const slow = p.spawn();
    readImage.mockResolvedValueOnce(bytes(2));
    await p.openFile("/b.png");
    expect(live.size).toBe(1);
    first(bytes(9));
    await slow;
    expect(live.size).toBe(1);

    let late!: (v: Uint8Array) => void;
    readImage.mockImplementationOnce(() => new Promise<Uint8Array>((r) => (late = r)));
    const pending = p.load();
    p.dispose();
    late(bytes(3));
    await pending;
    expect(live.size).toBe(0);
  });

  it("too large or not-an-image falls back to the OS app with image wording", async () => {
    const seen: string[] = [];
    const p = new ImagePane({ id: "i", filePath: "/big.png", onUnsupported: (x) => seen.push(x) });
    readImage.mockRejectedValueOnce(Object.assign(new Error("x"), { kind: "too_large" }));
    await p.spawn();
    readImage.mockRejectedValueOnce(Object.assign(new Error("x"), { kind: "not_image" }));
    await p.load();
    expect(seen).toEqual(["/big.png", "/big.png"]);
    expect(p.element.querySelector(".image-pane__note")!.textContent).toContain("default app");
    // Other failures are shown, not handed to the OS.
    readImage.mockRejectedValueOnce(Object.assign(new Error("gone"), { kind: "not_found" }));
    await p.load();
    expect(seen.length).toBe(2);
    expect(live.size).toBe(0);
  });

  it("the fit toggle flips the mode", async () => {
    readImage.mockResolvedValue(bytes(1));
    const p = new ImagePane({ id: "i", filePath: "/a.png" });
    expect(p.element.classList.contains("image-pane--fit")).toBe(true);
    (p.element.querySelectorAll("button")[0] as HTMLButtonElement).click();
    expect(p.element.classList.contains("image-pane--fit")).toBe(false);
  });
});
