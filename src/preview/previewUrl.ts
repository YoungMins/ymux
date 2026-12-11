import { t } from "../i18n/i18n";

// The URLs of the HTML preview server (src-tauri/src/static_http.rs, rule 20):
// `http://127.0.0.1:<port>/<token>/<file>`. Pure helpers.

/// Is `url` served by a preview server (loopback IPv4 with an explicit port)?
export function isPreviewUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port !== "";
  } catch {
    return false;
  }
}

/// The note shown when a preview cannot be offered (and why).
export function previewUnavailableText(reason: string): string {
  return t("preview.unavailable").replace("{reason}", reason);
}
