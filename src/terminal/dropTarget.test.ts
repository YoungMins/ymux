// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { dropTargetId } from "./dropTarget";

// The frame `WorkspaceCanvas.createFrame` builds, with its pane mounted.
function frame(): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = `
    <div class="canvas-panel" data-panel-id="p1">
      <div class="canvas-panel__bar"><span class="canvas-panel__title">one</span></div>
      <div class="canvas-panel__body"><div class="pane" data-pane-id="p1"><div class="xterm"></div></div></div>
      <div class="canvas-panel__card"><div class="canvas-panel__card-title">one</div></div>
    </div>
    <div class="canvas__grid"></div>`;
  return root;
}

describe("dropTargetId", () => {
  const at = (sel: string) => dropTargetId(frame().querySelector(sel));

  it("is the pane under the pointer", () => {
    expect(at(".xterm")).toBe("p1");
  });

  it("is the panel when its title bar is hit", () => {
    expect(at(".canvas-panel__title")).toBe("p1");
  });

  it("is nothing on the empty canvas or outside the page", () => {
    expect(at(".canvas__grid")).toBeNull();
    expect(dropTargetId(null)).toBeNull();
  });
});
