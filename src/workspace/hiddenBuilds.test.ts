import { describe, expect, it } from "vitest";
import { HiddenBuilds } from "./hiddenBuilds";

describe("HiddenBuilds", () => {
  it("is registered before the build's synchronous first step (the first pane's spawn)", async () => {
    const b = new HiddenBuilds();
    let seenFirst: boolean | null = null;
    const run = b.begin(3, async () => {
      seenFirst = b.has(3); // read before any await, like the first pane's spawn
      await Promise.resolve();
    });
    expect(seenFirst).toBe(true);
    expect(b.has(3)).toBe(true);
    await run;
    expect(b.has(3)).toBe(false);
  });

  it("clears the entry when the build fails, and lets waiters continue", async () => {
    const b = new HiddenBuilds();
    const run = b.begin(1, async () => {
      await Promise.resolve();
      throw new Error("boom");
    });
    const waiter = b.pending(1)!;
    await expect(run).rejects.toThrow("boom");
    await waiter;
    expect(b.has(1)).toBe(false);
  });
});
