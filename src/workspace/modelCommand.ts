// The CLI's own command that changes an agent's model or effort (chat view,
// experimental). Pure. The result is typed into a terminal: both parts are
// checked against a narrow alphabet first.

import type { ModelChange } from "../chat/host";

const ID = /^[A-Za-z0-9][A-Za-z0-9._\-[\]]{0,79}$/;
const EFFORT = /^[a-z]{1,16}$/;

/// Null when the agent has no such command or a part is not fit to be typed.
export function modelCommand(agent: string, change: ModelChange): string | null {
  const { what, id, effort } = change;
  if (effort !== "" && !EFFORT.test(effort)) return null;
  if (agent === "claude" && what === "effort") return effort ? `/effort ${effort}` : null;
  if (!ID.test(id)) return null;
  switch (agent) {
    case "claude":
      return `/model ${id}`;
    case "codex":
      return effort ? `/model ${id} --reasoning=${effort}` : `/model ${id}`;
    case "agy":
      // The levels are part of the CLI's own id; `id` is the base.
      return effort ? `/model ${id}-${effort}` : `/model ${id}`;
    default:
      return null;
  }
}
