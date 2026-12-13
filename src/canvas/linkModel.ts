// Pure edits of a workspace's agent links.
import type { AgentLink, Uuid } from "../types";

export const DEFAULT_MAX_ROUNDS = 10;
export const MAX_ROUNDS_LIMIT = 99;
export const INSTRUCTION_MAX = 500;

export type LinkRefusal = "self" | "duplicate" | "not-terminal";

/** Why a link from -> to cannot be added. The reverse direction is not a duplicate. */
export function linkRefusal(
  links: readonly AgentLink[],
  from: Uuid,
  to: Uuid,
  isTerminal: (id: Uuid) => boolean,
): LinkRefusal | null {
  if (from === to) return "self";
  if (links.some((l) => l.from === from && l.to === to)) return "duplicate";
  if (!isTerminal(from) || !isTerminal(to)) return "not-terminal";
  return null;
}

export function withLink(links: readonly AgentLink[], from: Uuid, to: Uuid, id: string): AgentLink[] {
  return [...links, { id, from, to, max_rounds: DEFAULT_MAX_ROUNDS, enabled: true }];
}

export function withoutLink(links: readonly AgentLink[], id: string): AgentLink[] {
  return links.filter((l) => l.id !== id);
}

export function patchLink(
  links: readonly AgentLink[],
  id: string,
  patch: { enabled?: boolean; max_rounds?: number; instruction?: string },
): AgentLink[] {
  return links.map((l) => {
    if (l.id !== id) return l;
    const next = { ...l };
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (patch.max_rounds !== undefined) {
      next.max_rounds = Math.min(MAX_ROUNDS_LIMIT, Math.max(1, Math.round(patch.max_rounds)));
    }
    if (patch.instruction !== undefined) {
      next.instruction = [...patch.instruction.trim()].slice(0, INSTRUCTION_MAX).join("");
    }
    return next;
  });
}

/** Why "start conversation" is unavailable for `paneId`, or null when it can start. */
export function startBlocker(hasAgent: boolean, links: readonly AgentLink[], paneId: Uuid): "no-link" | "no-agent" | null {
  if (outgoing(links, paneId).length === 0) return "no-link";
  return hasAgent ? null : "no-agent";
}

export function outgoing(links: readonly AgentLink[], paneId: Uuid): AgentLink[] {
  return links.filter((l) => l.enabled && l.from === paneId);
}
