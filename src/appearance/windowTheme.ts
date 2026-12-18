// The native title bar follows the chosen appearance (main window only: the
// permission `core:window:allow-set-theme` is granted to the `main`
// capability alone, never to an embedded browser webview). Dark / light force
// the window theme; system hands it back to the OS (null).

export type WindowTheme = "dark" | "light" | null;

export function windowThemeFor(pref: "dark" | "light" | "system"): WindowTheme {
  return pref === "system" ? null : pref;
}

/// Best effort: outside Tauri (tests, a plain browser) or on failure it does nothing.
export async function setWindowTheme(theme: WindowTheme): Promise<void> {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTheme(theme);
  } catch (e) {
    console.warn("setTheme failed:", e);
  }
}
