// What a terminal sends for the Left / Right arrow: the same bytes xterm
// writes for the key, which depend on the application cursor-keys mode
// (DECCKM, `\x1b[?1h`) an agent's TUI may have switched on.

export function arrowKeyBytes(key: "left" | "right", applicationCursor: boolean): string {
  const final = key === "right" ? "C" : "D";
  return (applicationCursor ? "\x1bO" : "\x1b[") + final;
}
