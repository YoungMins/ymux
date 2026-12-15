// What a terminal sends for the Left / Right arrow: the same bytes xterm
// writes for the key, which depend on the application cursor-keys mode
// (DECCKM, `\x1b[?1h`) an agent's TUI may have switched on.

export type ArrowKey = "up" | "down" | "left" | "right";

const FINALS: Record<ArrowKey, string> = { up: "A", down: "B", right: "C", left: "D" };

export function arrowKeyBytes(key: ArrowKey, applicationCursor: boolean): string {
  const final = FINALS[key];
  return (applicationCursor ? "\x1bO" : "\x1b[") + final;
}
