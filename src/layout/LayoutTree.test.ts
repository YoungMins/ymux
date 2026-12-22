import { describe, it, expect } from "vitest";
import { newPane, paneNode, panes, nodeToSpec } from "./LayoutTree";
import type { LayoutNode, PaneSpec } from "../types";

// Rule 2 / spec risk 8: every PaneSpec field is copied by hand in two places
// on this side (paneNode, nodeToSpec; panels store specs whole). A TOML round-trip
// alone never caught the historical misses — this walks the frontend path a
// field actually takes between a pane edit and save_config.
describe("editor_file_path_survives_save_load", () => {
  function editorSpec(path: string): PaneSpec {
    const spec = newPane("", null);
    spec.pane_kind = "editor";
    spec.file_path = path;
    return spec;
  }

  it("paneNode -> nodeToSpec keeps file_path and the editor kind", () => {
    const path = "D:\\작업\\src\\main.rs";
    // The literal must really hold backslashes (an unescaped "\작" silently
    // drops them and the test would pass on a path with none).
    expect(path.split("\\")).toHaveLength(4);
    const spec = editorSpec(path);
    const back = nodeToSpec(paneNode(spec) as LayoutNode & { kind: "pane" });
    expect(back.file_path).toBe(path);
    expect(back.pane_kind).toBe("editor");
  });

  it("paneNode -> nodeToSpec keeps view_mode", () => {
    const spec = { ...newPane("bash"), view_mode: "chat" };
    expect(nodeToSpec(paneNode(spec) as LayoutNode & { kind: "pane" }).view_mode).toBe("chat");
  });

  it("survives a JSON round-trip of the tree inside tabs (the save_config payload)", () => {
    const spec = editorSpec("/w/in-tabs.rs");
    const tree: LayoutNode = {
      kind: "tabs",
      id: "g1",
      active: 1,
      children: [paneNode(newPane("bash")), paneNode(spec)],
    };
    const loaded = JSON.parse(JSON.stringify(tree)) as LayoutNode;
    expect(panes(loaded).find((p) => p.id === spec.id)?.file_path).toBe("/w/in-tabs.rs");
  });

  it("a pane written before file_path existed reads back as empty, not undefined", () => {
    const node = paneNode(newPane("bash")) as LayoutNode & { kind: "pane" };
    delete (node as { file_path?: string }).file_path;
    expect(nodeToSpec(node).file_path).toBe("");
  });
});

// Same hand-written copies (rule 2) for the memo fields.
describe("note_fields_survive_save_load", () => {
  it("paneNode -> nodeToSpec keeps note_text, note_color and the kind", () => {
    const spec = newPane("", null);
    spec.pane_kind = "note";
    spec.note_text = "한글 memo\nline \"two\"";
    spec.note_color = "pink";
    const back = nodeToSpec(paneNode(spec) as LayoutNode & { kind: "pane" });
    expect(back.note_text).toBe(spec.note_text);
    expect(back.note_color).toBe("pink");
    expect(back.pane_kind).toBe("note");
  });

  it("a pane written before the memo fields existed reads back as empty, not undefined", () => {
    const node = paneNode(newPane("bash")) as LayoutNode & { kind: "pane" };
    delete (node as { note_text?: string }).note_text;
    delete (node as { note_color?: string }).note_color;
    const back = nodeToSpec(node);
    expect(back.note_text).toBe("");
    expect(back.note_color).toBe("");
  });
});

// Same hand-written copies (rule 2) for `preview_path` (a browser panel's HTML file).
describe("preview_path_survives_save_load", () => {
  it("paneNode -> nodeToSpec keeps preview_path", () => {
    const spec = newPane("", null);
    spec.pane_kind = "embedded_browser";
    spec.preview_path = "C:\\사이트\\index.html";
    const back = nodeToSpec(paneNode(spec) as LayoutNode & { kind: "pane" });
    expect(back.preview_path).toBe("C:\\사이트\\index.html");
    expect(back.pane_kind).toBe("embedded_browser");
  });

  it("an image pane keeps its kind and file_path", () => {
    const spec = newPane("", null);
    spec.pane_kind = "image";
    spec.file_path = "/pics/a.png";
    const back = nodeToSpec(paneNode(spec) as LayoutNode & { kind: "pane" });
    expect(back.pane_kind).toBe("image");
    expect(back.file_path).toBe("/pics/a.png");
  });

  it("a pane written before preview_path existed reads back as empty, not undefined", () => {
    const node = paneNode(newPane("bash")) as LayoutNode & { kind: "pane" };
    delete (node as { preview_path?: string }).preview_path;
    expect(nodeToSpec(node).preview_path).toBe("");
  });
});

// Same three hand-written copies (rule 2) for `account`: a miss here makes a
// pane silently lose its account on the next save.
describe("account_survives_save_load", () => {
  it("paneNode -> nodeToSpec keeps account", () => {
    const spec = newPane("bash");
    spec.account = "a1b2c3d4";
    const back = nodeToSpec(paneNode(spec) as LayoutNode & { kind: "pane" });
    expect(back.account).toBe("a1b2c3d4");
  });

  it("survives a JSON round-trip inside tabs, and an old pane reads back as empty", () => {
    const spec = newPane("bash");
    spec.account = "in-tabs";
    const tree: LayoutNode = {
      kind: "tabs",
      id: "g1",
      active: 0,
      children: [paneNode(spec)],
    };
    const loaded = JSON.parse(JSON.stringify(tree)) as LayoutNode;
    expect(panes(loaded)[0].account).toBe("in-tabs");

    const node = paneNode(newPane("bash")) as LayoutNode & { kind: "pane" };
    delete (node as { account?: string }).account;
    expect(nodeToSpec(node).account).toBe("");
  });
});

describe("token usage pane persistence", () => {
  it("paneNode -> nodeToSpec keeps the token_usage kind", () => {
    const spec = newPane("", null);
    spec.pane_kind = "token_usage";
    const node = paneNode(spec);
    if (node.kind !== "pane") throw new Error("Expected pane leaf");
    expect(nodeToSpec(node).pane_kind).toBe("token_usage");
  });
});
