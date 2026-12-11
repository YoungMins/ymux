// Where double-click / Enter on a file goes (pure). Images get the image
// panel, HTML the editor + live preview pair; everything else keeps the old
// route (binary -> OS default app, text -> editor).

export type FileOpenTarget = "image" | "html" | "default";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif"]);
const HTML_EXTS = new Set(["html", "htm"]);

/// Lower-cased extension of the last path segment, without the dot. "" for
/// none (`.gitignore` has none: a leading dot is a hidden name).
export function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function fileOpenTarget(path: string): FileOpenTarget {
  const ext = extensionOf(path);
  if (IMAGE_EXTS.has(ext)) return "image";
  if (HTML_EXTS.has(ext)) return "html";
  return "default";
}

/// The `Blob` type for an image's bytes. Only SVG needs it (a blob URL with no
/// type is not drawn as SVG); raster types are sniffed by the browser.
export function imageBlobType(path: string): string {
  return extensionOf(path) === "svg" ? "image/svg+xml" : "";
}
