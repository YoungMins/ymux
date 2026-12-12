// Tauri's page IPC (`ipc-protocol.js`) switches to `window.ipc.postMessage`
// for good after ANY one failed custom-protocol fetch, and says so with a
// `console.warn("IPC custom protocol failed, Tauri will now use the
// postMessage interface instead", error)`. A channel message that rode the
// failed fetch may be lost, and Tauri delivers a channel's messages strictly
// in order, so that pane's output can freeze. Watching for the warning lets
// us re-subscribe every pane's output channel once.

const FALLBACK_MARKER = "IPC custom protocol failed";

/// Is this `console.warn` argument list Tauri's fallback notice?
export function isIpcFallbackWarning(args: readonly unknown[]): boolean {
  return typeof args[0] === "string" && args[0].includes(FALLBACK_MARKER);
}

/// Wrap `target.warn` so the first fallback notice calls `onFallback(error)`.
/// The original `warn` still runs, always. Returns a function that restores it.
export function watchIpcFallback(
  target: Pick<Console, "warn">,
  onFallback: (error: unknown) => void,
): () => void {
  const original = target.warn;
  let fired = false;
  const wrapped = (...args: unknown[]): void => {
    original.apply(target, args as []);
    if (fired || !isIpcFallbackWarning(args)) return;
    fired = true;
    try {
      onFallback(args[1]);
    } catch (e) {
      original.call(target, "ipc fallback handler failed", e);
    }
  };
  target.warn = wrapped;
  return () => {
    if (target.warn === wrapped) target.warn = original;
  };
}

const resubscribers = new Set<() => Promise<void>>();

/// A live pane registers how to re-subscribe its output channel.
/// Returns the unregister function.
export function registerResubscriber(fn: () => Promise<void>): () => void {
  resubscribers.add(fn);
  return () => {
    resubscribers.delete(fn);
  };
}

/// Re-subscribe every registered pane. Never rejects.
export async function resubscribeAll(): Promise<void> {
  await Promise.allSettled([...resubscribers].map((f) => f()));
}

/// Start watching `console.warn` for Tauri's fallback notice: log the error
/// and re-subscribe every pane's output once.
export function startIpcFallbackWatch(): () => void {
  return watchIpcFallback(console, (error) => {
    console.error("Tauri IPC fell back to postMessage; re-subscribing pane output", error);
    // Tauri warns before it sets its fallback flag: go out after the switch.
    setTimeout(() => void resubscribeAll(), 0);
  });
}

const reportedWrites = new Set<string>();

/// A terminal write nobody awaits failed: log it, once per pane and message.
export function reportWriteFailure(paneId: string, error: unknown): void {
  const msg = error instanceof Error ? error.message : String(error);
  const key = `${paneId}|${msg}`;
  if (reportedWrites.has(key)) return;
  if (reportedWrites.size >= 256) reportedWrites.clear();
  reportedWrites.add(key);
  console.error(`terminal write failed (pane ${paneId})`, error);
}
