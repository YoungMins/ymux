// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { healthItems } from "./healthModel";
import { syncHealth } from "./healthView";

const t = (k: string): string => k;
const input = (trackingOn: boolean, updateVersion: string | null = null) => ({ trackingOn, remote: null, updateVersion });

describe("syncHealth", () => {
  it("leaves unchanged buttons alone so a focused one keeps focus", () => {
    const host = document.createElement("div");
    document.body.append(host);
    syncHealth(host, healthItems(input(true)), t, () => {});
    const button = host.querySelector("button")!;
    button.focus();
    syncHealth(host, healthItems(input(true)), t, () => {});
    expect(host.querySelector("button")).toBe(button);
    expect(document.activeElement).toBe(button);
  });

  it("patches a changed button in place and adds or removes the others", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const open = vi.fn();
    syncHealth(host, healthItems(input(true)), t, open);
    const button = host.querySelector("button")!;
    button.focus();
    syncHealth(host, healthItems(input(false, "2.5.0")), t, open);
    expect(host.children).toHaveLength(2);
    expect(host.firstElementChild).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.className).toContain("--off");
    (host.children[1] as HTMLElement).click();
    expect(open).toHaveBeenCalledWith("about");
    syncHealth(host, healthItems(input(false)), t, open);
    expect(host.children).toHaveLength(1);
  });
});
