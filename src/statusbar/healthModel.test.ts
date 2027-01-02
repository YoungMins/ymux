import { describe, expect, it } from "vitest";
import { healthItems } from "./healthModel";

const base = { trackingOn: true, remote: null, updateVersion: null };

describe("healthItems", () => {
  it("always shows agent tracking, muted when off, and points at Security & automation", () => {
    expect(healthItems(base)).toEqual([
      {
        id: "tracking", tone: "ok", labelKey: "status.health.tracking",
        detailKey: "status.health.trackingOn", section: "security",
      },
    ]);
    const off = healthItems({ ...base, trackingOn: false })[0];
    expect(off.tone).toBe("off");
    expect(off.detailKey).toBe("status.health.trackingOff");
  });

  it("shows the remote link only while it is enabled, with the tone of its state", () => {
    expect(healthItems({ ...base, remote: { enabled: false, state: "off", error: "" } })).toHaveLength(1);
    const tone = (state: "online" | "connecting" | "error" | "unavailable") =>
      healthItems({ ...base, remote: { enabled: true, state, error: "bad_token" } })[1];
    expect(tone("online")).toMatchObject({ tone: "ok", detailKey: "settings.remote.state.online", section: "remote" });
    expect(tone("connecting").tone).toBe("warn");
    expect(tone("unavailable").tone).toBe("warn");
    expect(tone("error").tone).toBe("error");
  });

  it("adds a waiting update and sends it to About", () => {
    const items = healthItems({ ...base, updateVersion: "2.5.0" });
    expect(items[1]).toMatchObject({ id: "update", tone: "warn", version: "2.5.0", section: "about" });
  });

  it("warns about agent files over the size and sends the click to Storage", () => {
    expect(healthItems({ ...base, storageOver: true })[1]).toMatchObject({ id: "storage", tone: "warn", section: "storage" });
  });
});
