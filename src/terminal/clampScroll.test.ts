// @vitest-environment jsdom
// The scroll jump: output that clears the scrollback (CSI 3 J) and reprints in
// chunks, as Claude Code does on a resize. Runs the real xterm; jsdom has no
// layout, so the browser's clamp (scrollTop forced to the new maximum, one
// unflagged scroll event later) is played by hand.
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { guardClampScroll } from "./viewportSync";

const ROW = 15;
const ROWS = 10;
let term: Terminal;

beforeAll(() => {
  window.matchMedia ??= (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })) as any;
  HTMLCanvasElement.prototype.getContext = (() => null) as any;
});
afterEach(() => term.dispose());

const write = (s: string): Promise<void> => new Promise((r) => term.write(s, r));
const lines = (n: number): string => "row\r\n".repeat(n);

async function open(guard: boolean) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  term = new Terminal({ rows: ROWS, cols: 40, scrollback: 1000 });
  term.open(host);
  if (guard) guardClampScroll(term, host);
  const vp = host.querySelector<HTMLElement>(".xterm-viewport")!;
  const dom = { top: 0, max: 0, shown: true };
  Object.defineProperties(vp, {
    scrollTop: { get: () => dom.top, set: (v: number) => void (dom.top = v) },
    scrollHeight: { get: () => dom.max + ROWS * ROW },
    clientHeight: { get: () => ROWS * ROW },
    offsetParent: { get: () => (dom.shown ? host : null) },
  });
  const viewport = (term as any)._core.viewport;
  viewport._innerRefresh = () => {};
  const scrollTo = (top: number, max: number): void => {
    dom.top = top;
    dom.max = max;
    viewport._currentRowHeight = ROW;
    viewport._ignoreNextScrollEvent = false;
    vp.dispatchEvent(new Event("scroll"));
  };
  await write(lines(100));
  return { scrollTo, dom, viewport, buf: () => term.buffer.active };
}

/// ED3 and 20 rows; the browser clamps to that; 30 more rows; then the event.
async function clearAndReprint(guard: boolean) {
  const t = await open(guard);
  await write("\x1b[2J\x1b[3J\x1b[H" + lines(20));
  const max = t.buf().baseY * ROW;
  await write(lines(30));
  t.scrollTo(max, max);
  await write(lines(50));
  return t;
}

describe("a clamp scroll event during a clear and reprint", () => {
  it("pins xterm mid-buffer without the guard (the bug this guards against)", async () => {
    const { buf } = await clearAndReprint(false);
    expect(buf().viewportY).toBeLessThan(buf().baseY);
  });

  it("keeps following the output with the guard", async () => {
    const { buf, viewport } = await clearAndReprint(true);
    expect(buf().viewportY).toBe(buf().baseY);
    expect(viewport._ignoreNextScrollEvent).toBe(false);
  });
});

describe("scrolls the guard must leave alone", () => {
  it("the user scrolling up from the bottom", async () => {
    const { scrollTo, buf } = await open(true);
    const base = buf().baseY;
    scrollTo((base - 5) * ROW, base * ROW);
    expect(buf().viewportY).toBe(base - 5);
    await write(lines(20));
    expect(buf().viewportY).toBe(base - 5);
  });

  it("a user who is already scrolled up, dragging to the bottom", async () => {
    const { scrollTo, buf } = await open(true);
    term.scrollLines(-20);
    scrollTo(buf().baseY * ROW, buf().baseY * ROW);
    expect(buf().viewportY).toBe(buf().baseY);
  });

  it("an event while hidden, which xterm would not consume the flag for", async () => {
    const { scrollTo, dom, viewport, buf } = await open(true);
    dom.shown = false;
    scrollTo(buf().baseY * ROW, buf().baseY * ROW);
    expect(viewport._ignoreNextScrollEvent).toBe(false);
  });
});
