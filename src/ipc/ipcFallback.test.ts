import { describe, expect, it, vi } from "vitest";
import {
  isIpcFallbackWarning,
  registerResubscriber,
  reportWriteFailure,
  resubscribeAll,
  watchIpcFallback,
} from "./ipcFallback";

const NOTICE = "IPC custom protocol failed, Tauri will now use the postMessage interface instead";

describe("ipcFallback", () => {
  it("recognises Tauri's notice only", () => {
    expect(isIpcFallbackWarning([NOTICE, new Error("x")])).toBe(true);
    expect(isIpcFallbackWarning(["something else"])).toBe(false);
    expect(isIpcFallbackWarning([])).toBe(false);
    expect(isIpcFallbackWarning([{ a: 1 }])).toBe(false);
  });

  it("fires once with the error and always calls the original warn", () => {
    const orig = vi.fn();
    const target = { warn: orig as Console["warn"] };
    const on = vi.fn();
    const restore = watchIpcFallback(target, on);
    const err = new Error("boom");
    target.warn(NOTICE, err);
    target.warn(NOTICE, err);
    target.warn("other");
    expect(on).toHaveBeenCalledTimes(1);
    expect(on).toHaveBeenCalledWith(err);
    expect(orig).toHaveBeenCalledTimes(3);
    restore();
    expect(target.warn).toBe(orig);
  });

  it("a throwing handler does not break warn", () => {
    const orig = vi.fn();
    const target = { warn: orig as Console["warn"] };
    watchIpcFallback(target, () => {
      throw new Error("x");
    });
    expect(() => target.warn(NOTICE)).not.toThrow();
  });

  it("resubscribeAll runs every registered pane, surviving a failure", async () => {
    const a = vi.fn().mockRejectedValue(new Error("no"));
    const b = vi.fn().mockResolvedValue(undefined);
    const ua = registerResubscriber(a);
    const ub = registerResubscriber(b);
    await expect(resubscribeAll()).resolves.toBeUndefined();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    ua();
    ub();
    await resubscribeAll();
    expect(a).toHaveBeenCalledTimes(1);
  });

  it("reports a write failure once per pane and message", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    reportWriteFailure("p1", new Error("e1"));
    reportWriteFailure("p1", new Error("e1"));
    reportWriteFailure("p1", new Error("e2"));
    reportWriteFailure("p2", new Error("e1"));
    expect(spy).toHaveBeenCalledTimes(3);
    spy.mockRestore();
  });

  it("postMessage wire shape: bytes become a number array, headers survive", () => {
    // The replacer of tauri-2.13.0/scripts/process-ipc-message-fn.js (the
    // fallback path's JSON encoding), copied here.
    const replacer = (_k: string, val: unknown): unknown => {
      if (val instanceof Map) return Object.fromEntries(val.entries());
      if (val instanceof Uint8Array) return Array.from(val);
      if (val instanceof ArrayBuffer) return Array.from(new Uint8Array(val));
      return val;
    };
    const id = "11111111-1111-4111-8111-111111111111";
    const wire = JSON.parse(
      JSON.stringify(
        { cmd: "write_pane", payload: new Uint8Array([1, 2]), options: { headers: { "x-ymux-pane": id } } },
        replacer,
      ),
    );
    expect(wire.payload).toEqual([1, 2]);
    expect(wire.options.headers["x-ymux-pane"]).toBe(id);
  });
});
