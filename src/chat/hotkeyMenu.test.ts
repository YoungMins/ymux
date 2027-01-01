// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { t } from "../i18n/i18n";
import { clearDrafts } from "./composer";
import { createChatView } from "./ChatView";
import type { ChatViewHandle, SendOutcome } from "./host";
import { FakeHost } from "./fakeHost";

let host: FakeHost;
let view: ChatViewHandle;
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => view.element.querySelector<T>(sel)!;
const rows = (): string[] => [...view.element.querySelectorAll(".chat-hotkeys__row")].map((r) => r.textContent!);
const pick = async (label: string): Promise<void> => {
  $(".chat-composer__hotkeys").click();
  [...view.element.querySelectorAll<HTMLElement>(".chat-hotkeys__row")].find((r) => r.textContent === label)!.click();
  await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  clearDrafts();
  host = new FakeHost();
  host.hotkeyList = {
    shared: [{ label: "review", command: "review\nplease\n" }, { label: "dup", command: "d" }],
    own: [{ label: "dup", command: "d" }, { label: "mine", command: "m" }],
  };
  view = createChatView("p1", host);
  document.body.appendChild(view.element);
  view.setShown(true);
});
afterEach(() => {
  view.dispose();
  document.body.replaceChildren();
});

describe("composer hotkey list", () => {
  it("sends the chosen one and leaves the draft and attachments alone", async () => {
    const input = $<HTMLTextAreaElement>("textarea");
    input.value = "half written";
    input.dispatchEvent(new Event("input"));
    view.attach(["/tmp/a.png"]);
    for (const outcome of ["sent", "blocked"] as SendOutcome[]) {
      host.outcome = outcome;
      host.calls.length = 0;
      await pick("review");
      expect(host.calls.filter((c) => c[0] === "send")).toEqual([["send", "review\nplease", []]]);
      expect(input.value).toBe("half written");
      expect($(".chat-chips--files").textContent).toContain("a.png");
    }
    expect($(".chat-hotkeys").hidden).toBe(true);
  });

  it("says so when the chosen one cannot go out or into the box", async () => {
    host.agentName = null;
    host.change();
    await new Promise((r) => setTimeout(r, 200));
    const input = $<HTMLTextAreaElement>("textarea");
    input.value = "draft";
    input.dispatchEvent(new Event("input"));
    await pick("review");
    expect(input.value).toBe("draft");
    expect($(".chat-composer__note").hidden).toBe(false);
  });

  it("keeps saying nothing was sent when chosen while a message is on its way", async () => {
    let done!: (o: SendOutcome) => void;
    host.outcome = new Promise<SendOutcome>((r) => (done = r));
    const input = $<HTMLTextAreaElement>("textarea");
    input.value = "review\nplease and more";
    input.dispatchEvent(new Event("input"));
    $(".chat-composer__send").click();
    await pick("review");
    const note = $(".chat-composer__note");
    expect(note.textContent).toContain(t("hotkeyLib.blocked"));
    done("sent");
    await new Promise((r) => setTimeout(r, 0));
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain(t("hotkeyLib.blocked"));
  });

  it("lists shared then own, closes with Escape and opens the manager", async () => {
    const trigger = $(".chat-composer__hotkeys");
    trigger.click();
    expect(rows()).toEqual(["review", "dup", "mine", "Manage hotkeys"]);
    $(".chat-hotkeys").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect($(".chat-hotkeys").hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    await pick("Manage hotkeys");
    expect(host.calls).toContainEqual(["manageHotkeys"]);
  });
});
