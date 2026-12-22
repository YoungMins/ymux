// File references in assistant text: which link targets and inline code spans
// name a file the host may open. Pure. Relative paths stay relative (the host
// resolves them). The README preview's rules (editor/markdown.ts) are stricter
// on purpose and are not used for files here.

const SUFFIX = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?|\(\d+(?:,\d+)?\))$/;
const DRIVE = /^[A-Za-z]:[\\/]/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/// Never part of a path worth linking in inline code.
const CODE_NOISE = /[*?<>|{}$=;,"'`]/;
const EXTENSION = /[^\\/]\.[A-Za-z0-9_-]*[A-Za-z][A-Za-z0-9_-]*$/;
/// Spelled as a place on disk, or as a folder: needs no extension.
const ANCHORED = /^(?:\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])|[\\/]$/;
/// What makes a name without a separator a file ("console.log" and
/// "process.env" are not).
const KNOWN =
  /[^\\/]\.(?:tsx?|jsx?|mjs|cjs|jsonc?|toml|ya?ml|md|markdown|txt|rs|go|py|rb|java|kt|swift|cc?|cpp|hpp|h|cs|php|html?|s?css|less|vue|svelte|sh|bash|zsh|ps1|bat|cmd|sql|xml|ini|cfg|conf|lock|csv|svg|png|jpe?g|gif|webp|pdf|gradle|properties|wxs)$/i;

/// A local path: no UNC, no URL scheme, no other colon, no control character.
function local(path: string): boolean {
  if (CONTROL.test(path) || /^[\\/]{2}/.test(path)) return false;
  if ((DRIVE.test(path) ? path.slice(2) : path).includes(":")) return false;
  return /[^\\/.]/.test(path);
}

/// The path of a markdown link target, without its position suffix, or null.
export function fileLink(href: string): string | null {
  const raw = href.trim();
  if (raw.startsWith("#")) return null;
  let text: string;
  try {
    text = decodeURIComponent(raw.replace(/[?#](?!L\d).*$/, ""));
  } catch {
    return null;
  }
  // "./" changes nothing, and is how a drive path or `a.ts:12` gets past the
  // sanitiser (markdownView).
  if (text.startsWith("./")) text = text.slice(2);
  const path = text.replace(SUFFIX, "");
  if (!local(path)) return null;
  // "localhost:3000" and "tel:123" are not a file with a line number.
  if (path !== text && !/[\\/]/.test(path) && !EXTENSION.test(path)) return null;
  return path;
}

/// The path when inline code is entirely one file reference, or null.
export function codePath(code: string): string | null {
  let text = code.trim();
  const quoted = /^(["'])(.+)\1((?::\d+){0,2})$/.exec(text);
  if (quoted) text = quoted[2] + quoted[3];
  else if (/\s/.test(text)) return null;
  const path = text.replace(SUFFIX, "");
  // Parentheses, brackets: names like `(group)/page.tsx` pass, calls do not.
  if (CODE_NOISE.test(path) || /\(\)|^-/.test(path) || !local(path)) return null;
  // `origin/main`, `text/html` and `and/or` have a separator but are no file.
  if (/[\\/]/.test(path) ? !(EXTENSION.test(path) || ANCHORED.test(path)) : !KNOWN.test(path)) return null;
  return path;
}
