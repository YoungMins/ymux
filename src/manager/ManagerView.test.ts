// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { ManagerView } from "./ManagerView";
import { managerApi } from "../ipc/bridge";

it("selects a manager default and addresses all projects or a particular workspace", async () => {
  const send = vi.fn(async () => "sent");
  const setAgent = vi.fn();
  const view = new ManagerView({
    managerAgentId: () => "codex",
    setManagerAgent: setAgent,
    managerPaneId: () => "manager",
    managerPaneStatus: () => "idle",
    managerWorkspaceId: () => 9,
    agentTrackingOn: () => true,
    workspaces: [{ id: 7, name: "A" }, { id: 8, name: "B" }, { id: 9, name: "Manager" }],
    onTreeChange: () => () => {},
    sendToPane: send,
  } as never);
  const [agent, scope] = view.element.querySelectorAll("select");
  expect(agent.value).toBe("codex");
  expect(Array.from(scope.options, (o) => o.value)).toEqual(["all", "7", "8"]);
  const input = view.element.querySelector("textarea")!;
  const button = view.element.querySelector<HTMLButtonElement>(".manager-view__send")!;
  input.value = "inspect";
  button.click();
  await Promise.resolve();
  expect(send.mock.calls[0]).toContainEqual(expect.stringContaining("workspace=all"));
  scope.value = "8";
  input.value = "check";
  button.click();
  await Promise.resolve();
  expect(send.mock.calls[1]).toContainEqual(expect.stringContaining("workspace=8"));
  input.value = "/compact";
  button.click();
  await Promise.resolve();
  expect((send.mock.calls[2] as unknown[])[1]).toBe("/compact");
  expect(setAgent).not.toHaveBeenCalled();
  view.dispose();
});

it("leaves the work folder unchanged on cancel and validates a selection through setRoot", async () => {
  vi.spyOn(managerApi, "getRoot").mockResolvedValue("/old");
  vi.spyOn(managerApi, "pickRoot").mockResolvedValueOnce(null).mockResolvedValueOnce("/new");
  const save = vi.spyOn(managerApi, "setRoot").mockResolvedValue("/new");
  const setAgent = vi.fn();
  const view = new ManagerView({
    managerAgentId: () => "claude", setManagerAgent: setAgent, managerPaneId: () => null,
    managerPaneStatus: () => null, managerWorkspaceId: () => 0,
    agentTrackingOn: () => true, workspaces: [], onTreeChange: () => () => {},
  } as never);
  await view.spawn();
  const agent = view.element.querySelector("select")!;
  agent.value = "codex";
  agent.dispatchEvent(new Event("change"));
  expect(setAgent).toHaveBeenCalledWith("codex");
  const browse = view.element.querySelector<HTMLButtonElement>(".manager-view__browse")!;
  const root = view.element.querySelector("input")!;
  browse.click();
  await Promise.resolve();
  expect(root.value).toBe("/old");
  expect(save).not.toHaveBeenCalled();
  browse.click();
  await Promise.resolve();
  await Promise.resolve();
  expect(save).toHaveBeenCalledWith("/new");
  expect(root.value).toBe("/new");
  view.dispose();
  vi.restoreAllMocks();
});
