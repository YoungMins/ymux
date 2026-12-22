// Claude Code stopped with Escape fires no hook (no `Stop`), so the backend
// keeps its lead at "working" until the next prompt. The screen says it: the
// last thing above the input box is `⎿ Interrupted · What should Claude do
// instead?`. Pure.

import { POINTER_RULE } from "../terminal/logicalLines";
import type { AgentSnapshot, Uuid } from "../types";

const MARK = /^\s*[⎿└]\s*Interrupted\b/;
const BOX = /^\s*[─━═╭╰][─━═╭╮╰╯\s]*$/;

/// `rows`: the bottom rows of the screen. True only when nothing but blank
/// rows (or the wrapped rest of the mark) stands between the mark and the
/// input box: a spinner, output or a new message there means a live turn.
export function screenInterrupted(rows: readonly string[]): boolean {
  let at = rows.length - 1;
  while (at >= 0 && !MARK.test(rows[at])) at--;
  if (at < 0) return false;
  for (let i = at + 1; i < rows.length; i++) {
    if (POINTER_RULE.test(rows[i])) return true;
    if (BOX.test(rows[i])) return /^\s*[│┃]?\s*[❯>]/.test(rows[i + 1] ?? "");
    if (rows[i].trim() !== "" && !/^ {4,}[^\s✻✽✶✳✢·*]/.test(rows[i])) return false;
  }
  return false;
}

export const SPINNER = /^\s*[✻✽✶✳✢·*]\s+\S[^…]*…/;

/// A turn is running: the proof that one began after a stop. The mark being
/// gone is none: `/model` writes below it, a long draft pushes it away.
export function screenRunning(rows: readonly string[]): boolean {
  return rows.some((r) => SPINNER.test(r) || /\besc to interrupt\b/i.test(r));
}

/// Whether the screen has a say: a hook-fed Claude the backend calls working.
export function mayBeInterrupted(snapshot: AgentSnapshot, id: Uuid): boolean {
  const lead = snapshot[id]?.lead;
  return lead?.kind === "claude" && lead.source === "hook" && lead.status === "working";
}

/// The backend's snapshot with interrupted leads at rest. `idle`, not `done`:
/// a stopped turn has no answer to announce or to hand to a linked agent.
export function settleInterrupted(raw: AgentSnapshot, interrupted: ReadonlySet<Uuid>): AgentSnapshot {
  let out = raw;
  for (const id of interrupted) {
    const lead = raw[id]?.lead;
    if (!lead || !mayBeInterrupted(raw, id)) continue;
    if (out === raw) out = { ...raw };
    out[id] = { ...raw[id], lead: { ...lead, status: "idle", tool: null } };
  }
  return out;
}
