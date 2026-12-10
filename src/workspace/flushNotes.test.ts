// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { WorkspaceManager } from "./WorkspaceManager";
import { NotePane } from "../note/NotePane";

describe("WorkspaceManager.flushNotes", () => {
  it("flushes every memo's pending text, in every workspace, and nothing else", () => {
    const flush = vi.fn();
    const note = Object.create(NotePane.prototype) as NotePane;
    note.flush = flush;
    const other = { flush: vi.fn() };
    const mgr = Object.create(WorkspaceManager.prototype) as { paneCaches: Map<number, Map<string, unknown>> };
    mgr.paneCaches = new Map([
      [1, new Map<string, unknown>([["a", note], ["b", other]])],
      [2, new Map<string, unknown>([["c", note]])],
    ]);
    (mgr as unknown as WorkspaceManager).flushNotes();
    expect(flush).toHaveBeenCalledTimes(2);
    expect(other.flush).not.toHaveBeenCalled();
  });
});
