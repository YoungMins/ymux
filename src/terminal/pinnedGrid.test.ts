import { describe, expect, it } from "vitest";
import { pinnedHostSize, proposeGrid } from "./pinnedGrid";

describe("pinnedGrid", () => {
  it("pinnedHostSize round-trips through proposeGrid", () => {
    for (const cellW of [5.4, 6.02, 7.8, 9.63, 13.2])
      for (const cellH of [11.5, 14.04, 17, 19.25])
        for (const scrollbar of [0, 14])
          for (const cols of [2, 80, 133, 300])
            for (const rows of [1, 24, 61]) {
              const m = { cellW, cellH, padH: 2, padV: 0, scrollbar };
              const s = pinnedHostSize(cols, rows, m);
              expect(proposeGrid(s.w, s.h, m)).toEqual({ cols, rows });
              if (cols === 2 && rows === 1) continue; // minimums clamp both
              expect(proposeGrid(s.w - 1, s.h - 1, m)).not.toEqual({ cols, rows }); // smallest
            }
  });
  it("proposeGrid honours the FitAddon minimums", () => {
    expect(
      proposeGrid(0, 0, { cellW: 8, cellH: 16, padH: 0, padV: 0, scrollbar: 14 }),
    ).toEqual({ cols: 2, rows: 1 });
  });
  it("round-trips on dpr-derived metrics (220 cols regression)", () => {
    const cw = (fs: number, dpr: number) => Math.round(fs * 0.6 * dpr * 100) / 100 / dpr;
    const ch = (fs: number, dpr: number) => Math.round(fs * 1.2 * dpr * 100) / 100 / dpr;
    for (const dpr of [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5])
      for (let fs = 6; fs <= 28; fs += 0.5)
        for (const scrollbar of [0, 14])
          for (const cols of [2, 40, 80, 120, 133, 220, 300, 411])
            for (const rows of [1, 24, 50, 61]) {
              const m = { cellW: cw(fs, dpr), cellH: ch(fs, dpr), padH: 16, padV: 4, scrollbar };
              const s = pinnedHostSize(cols, rows, m);
              expect(proposeGrid(s.w, s.h, m)).toEqual({ cols, rows });
              if (cols > 2) expect(proposeGrid(s.w - 1, s.h, m).cols).toBeLessThan(cols);
              if (rows > 1) expect(proposeGrid(s.w, s.h - 1, m).rows).toBeLessThan(rows);
            }
  });
  it("the grid a canvas frame leaves the host equals the pinned grid", () => {
    // WorkspaceCanvas sizes a border-box frame as box + 2*border (width) and
    // box + bar + 2*border (height); the host gets what is left after those
    // and the pane chrome. Dropping the border costs a row and a column.
    const BORDER = 1; // WorkspaceCanvas PANEL_BORDER / .canvas-panel border
    const BAR = 22;
    for (const cellH of [15.2, 17, 19.25])
      for (const cols of [40, 133])
        for (const rows of [10, 61]) {
          const m = { cellW: 7.8, cellH, padH: 2, padV: 0, scrollbar: 14 };
          const chrome = { w: 0, h: 26 }; // el minus host: the pane's own title row
          const host = pinnedHostSize(cols, rows, m);
          const frame = { w: host.w + chrome.w + 2 * BORDER, h: host.h + chrome.h + BAR + 2 * BORDER };
          const left = { w: frame.w - 2 * BORDER, h: frame.h - BAR - 2 * BORDER - chrome.h };
          expect(proposeGrid(left.w, left.h, m)).toEqual({ cols, rows });
        }
  });
});
