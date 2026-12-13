// Pure edits of a workspace's agent links.
import type { AgentLink, Uuid } from "../types";

export const DEFAULT_MAX_ROUNDS = 10;
/** `max_rounds` of 0 means no cap; any other value is clamped to 1..=MAX_ROUNDS_LIMIT. */
export const UNLIMITED_ROUNDS = 0;
export const MAX_ROUNDS_LIMIT = 1_000_000;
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
    if (patch.max_rounds !== undefined && Number.isFinite(patch.max_rounds)) {
      const n = Math.round(patch.max_rounds);
      next.max_rounds = n === UNLIMITED_ROUNDS ? UNLIMITED_ROUNDS : Math.min(MAX_ROUNDS_LIMIT, Math.max(1, n));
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
