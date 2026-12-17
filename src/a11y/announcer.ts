// One polite live region for the whole app (WCAG 4.1.3 status messages).
//
// Agent status changes and manager replies happen with no focus change, so a
// screen reader says nothing about them. They are queued here and spoken a
// batch at a time: an identical message inside DEDUPE_MS is dropped, one flush
// speaks at most MAX_PER_FLUSH messages, and a flush happens at most once per
// FLUSH_MS, so a burst of agents finishing together is not a torrent.

export const FLUSH_MS = 1000;
export const DEDUPE_MS = 5000;
export const MAX_PER_FLUSH = 3;

let region: HTMLElement | null = null;
let queue: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
const lastSpoken = new Map<string, number>();

function ensureRegion(): HTMLElement {
  if (region?.isConnected) return region;
  region = document.createElement("div");
  region.className = "sr-only";
  region.setAttribute("role", "status");
  region.setAttribute("aria-live", "polite");
  region.setAttribute("aria-atomic", "true");
  document.body.appendChild(region);
  return region;
}

function flush(): void {
  timer = null;
  const batch = queue.slice(-MAX_PER_FLUSH);
  queue = [];
  if (batch.length === 0) return;
  ensureRegion().textContent = batch.join(". ");
}

/// Queue `text` for the live region. Blank text and a repeat of a message
/// spoken in the last DEDUPE_MS are ignored.
export function announce(text: string, now: number = Date.now()): void {
  const msg = text.trim();
  if (msg === "") return;
  const last = lastSpoken.get(msg);
  if (last !== undefined && now - last < DEDUPE_MS) return;
  lastSpoken.set(msg, now);
  // Keep the memo from growing for the whole session.
  if (lastSpoken.size > 200) {
    for (const [k, at] of lastSpoken) if (now - at >= DEDUPE_MS) lastSpoken.delete(k);
  }
  queue.push(msg);
  timer ??= setTimeout(flush, FLUSH_MS);
}

/// Test hook: forget the region, the queue and the memo.
export function resetAnnouncer(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  queue = [];
  lastSpoken.clear();
  region?.remove();
  region = null;
}

/// A reply can be pages long; the live region gets its opening only.
export function clipForSpeech(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
