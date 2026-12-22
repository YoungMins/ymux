// The model an agent's own screen says it runs (chat view, experimental), for
// the time before a turn records one. Pure. Only a name that equals a listed
// label counts.

import type { ModelState } from "../chat/host";

/// Rows of scrollback to read: Claude prints its header once, at the start.
export const MODEL_HISTORY_ROWS = 200;
/// agy's status row is live: only this close to the bottom.
const STATUS_ROWS = 3;

/// `Opus 5.6 with high effort · Claude Max`, after nothing but the logo. A
/// user's own row starts with `>` or `❯` and does not match.
const CLAUDE_HEADER = /^[\s▀-▟]*(.+?)(?: with (low|medium|high|xhigh|max) effort)? · (?:Claude \w+|API Usage Billing)\s*$/;
/// Claude changed it since the header was printed.
const CLAUDE_CHANGED = /^\s*⎿\s*Set (?:model|effort level) to /;
/// `   auto · Gemini Neon · high`, at the right end of the status row.
const AGY_STATUS = /(?:^|\s{2})(?:[a-z][a-z ]* · )?([^·]+?) · (low|medium|high|xhigh|max)\s*$/;
/// `   Gemini Neon (High)`, after nothing but the logo.
const AGY_HEADER = /^[^\p{L}>❯›]*(.+?) \((Low|Medium|High)\)\s*$/u;

type Current = NonNullable<ModelState["current"]>;

/// The lowest match on the screen, or null.
function onScreen(agent: string, rows: readonly string[], models: ModelState["models"]): Current | null {
  let end = rows.length;
  while (end > 0 && rows[end - 1].trim() === "") end--;
  for (let y = end - 1; y >= 0; y--) {
    const row = rows[y];
    let m: RegExpExecArray | null = null;
    if (agent === "claude") {
      if (CLAUDE_CHANGED.test(row)) return null;
      m = CLAUDE_HEADER.exec(row);
    } else if (agent === "agy") {
      if (end - y <= STATUS_ROWS && !/^\s*[>❯›]/.test(row)) m = AGY_STATUS.exec(row);
      m ??= AGY_HEADER.exec(row);
    }
    const name = m?.[1].trim();
    const model = models.find((x) => x.label === name);
    if (m && model) {
      const effort = m[2]?.toLowerCase() ?? "";
      return { id: model.id, label: model.label, effort, source: "conversation" };
    }
  }
  return null;
}

/// `state` with `current` taken from the screen where no turn has said it.
export function withScreenModel(state: ModelState, rows: readonly string[]): ModelState {
  if (state.current && state.current.source !== "config") return state;
  const seen = onScreen(state.agent, rows, state.models);
  if (!seen) return state;
  const effort = seen.effort || (state.current?.id === seen.id ? state.current.effort : "");
  return { ...state, current: { ...seen, effort } };
}
