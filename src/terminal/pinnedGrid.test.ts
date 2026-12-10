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
});
