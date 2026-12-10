import { expect, it } from "vitest";
import { panelMenuEntries, registerPanelMenu } from "./panelMenu";

it("entries come from providers in order, separated, empty groups skipped", () => {
  const off1 = registerPanelMenu(() => [{ label: "A", onSelect() {} }]);
  const off2 = registerPanelMenu(() => []);
  const off3 = registerPanelMenu((id) => [{ label: id, onSelect() {} }]);
  expect(panelMenuEntries("p1").map((e) => (typeof e === "string" ? e : (e as any).label))).toEqual([
    "separator", "A", "separator", "p1",
  ]);
  off1();
  expect(panelMenuEntries("p1")).toHaveLength(2);
  off2();
  off3();
  expect(panelMenuEntries("p1")).toEqual([]);
});
