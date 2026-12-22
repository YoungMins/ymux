// The sizes the app itself gave area-filling panels, so that one the user has
// not resized is still known after the window (and so the area) changed.

import type { Size } from "../canvas/geometry";
import type { Uuid } from "../types";

const KEY = "ymux.givenPanels";
const MAX = 100;

function load(): [Uuid, number, number][] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? (v as [Uuid, number, number][]) : [];
  } catch {
    return [];
  }
}

export function noteGivenPanel(id: Uuid, size: Size): void {
  const rest = load().filter(([other]) => other !== id);
  try {
    localStorage.setItem(KEY, JSON.stringify([...rest, [id, size.w, size.h]].slice(-MAX)));
  } catch {
    // Without storage only the current area is compared.
  }
}

export function givenPanelSize(id: Uuid): Size | null {
  const hit = load().find(([other]) => other === id);
  return hit ? { w: hit[1], h: hit[2] } : null;
}
