import { describe, it, expect } from "vitest";
import { BlobUrlHolder, type BlobApi } from "./blobUrl";

function fake(): { api: BlobApi; live: Set<string>; types: string[] } {
  const live = new Set<string>();
  const types: string[] = [];
  let n = 0;
  return {
    live,
    types,
    api: {
      create: (b) => {
        const u = `blob:test/${++n}`;
        live.add(u);
        types.push(b.type);
        return u;
      },
      revoke: (u) => {
        live.delete(u);
      },
    },
  };
}

describe("BlobUrlHolder", () => {
  it("keeps exactly one live URL across replacements", () => {
    const f = fake();
    const h = new BlobUrlHolder(f.api);
    const a = h.set(new Uint8Array([1]), "");
    expect(f.live.size).toBe(1);
    const b = h.set(new Uint8Array([2]), "image/svg+xml");
    expect(b).not.toBe(a);
    expect([...f.live]).toEqual([b]);
    expect(h.current()).toBe(b);
    expect(f.types).toEqual(["", "image/svg+xml"]);
  });

  it("dispose revokes the live URL and refuses to make more", () => {
    const f = fake();
    const h = new BlobUrlHolder(f.api);
    h.set(new Uint8Array([1]), "");
    h.dispose();
    expect(f.live.size).toBe(0);
    expect(h.current()).toBeNull();
    expect(h.set(new Uint8Array([2]), "")).toBeNull();
    expect(f.live.size).toBe(0);
  });

  it("clear is idempotent", () => {
    const f = fake();
    const h = new BlobUrlHolder(f.api);
    h.clear();
    h.set(new Uint8Array([1]), "");
    h.clear();
    h.clear();
    expect(f.live.size).toBe(0);
  });
});
