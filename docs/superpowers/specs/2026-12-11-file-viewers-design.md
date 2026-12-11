# File viewers: images and HTML from the file browser (design)

Owner request (2026-12-11): double-clicking an image or an HTML file in yMux's
file browser places it on the canvas. HTML shows both its source and the
rendered page, with its JavaScript running. Owner answers: scripts run;
double-click (and Enter) opens, single click keeps selecting/previewing.

## Today
- `FilesPane.openFile` (src/files/FilesPane.ts ~1002): NUL-sniffed binary goes
  to the OS default app; everything else to `manager.openFileInViewerTab`
  (an editor panel, reused per anchor via `viewerTabs`, EditorPane only).
- No pane shows local images; CSP has no `img-src` (falls back to `'self'`),
  `frame-src http: https: about:`. Browser panes only take http(s) URLs.
- Rule 16: every page can `invoke`; `guard_local` checks label `main` and an
  `Origin` derived from config, so a page served from `http://127.0.0.1:<p>`
  is refused by every command.

## Design

### Routing (frontend)
`FilesPane.openFile` routes by extension before the binary sniff:
- image (`png jpg jpeg gif webp bmp ico svg avif`) -> `manager.openImageViewer(path)`
- `html htm` -> `manager.openHtmlPreview(path)`
- anything else: unchanged.
A pure function `fileOpenTarget(path) -> "image" | "html" | "default"` holds
the table (tested). Both the Files pane and the side-panel dock use it.

### Image panel
- New pane kind `image` (`PaneKind`, Rust model, `createPane`), using the
  existing `file_path` field; title = file name.
- Bytes come from a new command `fs_read_image(path) -> bytes` (guard_local
  first, rule 16): regular file, at most 32 MiB, type decided by file
  signature (PNG, JPEG, GIF, WebP, BMP, ICO, AVIF) or, for `.svg`, a text
  check that it is XML containing `<svg`. Anything else is refused.
- Shown with an `<img>` from a `blob:` URL (revoked on change/dispose); CSP
  gains `img-src 'self' blob: data:`. SVG in `<img>` runs no script.
- Fit to panel by default; a toolbar toggle shows 100 % with scrolling.
  A file-watch is not required: a "reload" button re-reads.
- Reuse: opening another image from the same anchor reuses the image panel
  (`viewerTabs` reuse is generalised to "same pane kind").

### HTML preview (two panels)
`openHtmlPreview(path)` opens (or reuses) an editor panel with the file and,
to its right, a browser panel showing the rendered page. The browser panel
uses the platform's default browser pane kind (the one "+ Browser" creates).

The page is served by a loopback static server in Rust:
- `src-tauri/src/static_http.rs`, pure std (like `hook_http.rs`, so it is
  tested on Linux CI with a real socket). Started lazily on first use, bound
  to `127.0.0.1:0` (never `0.0.0.0`), port kept in memory only.
- Roots: `html_preview_open(path) -> url` (guarded command) registers the
  HTML file's parent folder (canonical) under a fresh 128-bit CSPRNG token and
  returns `http://127.0.0.1:<port>/<token>/<file name, percent-encoded>`. The
  same folder reuses its token for the run. Memory only.
- Refused roots: a filesystem root (`C:\`, `/`) and the user's home folder
  itself (too broad to expose); the command returns an error the page shows.
- Requests: GET and HEAD only (405 otherwise). `Host` must be exactly
  `127.0.0.1:<port>` (DNS-rebinding guard; 403 otherwise). The first path
  segment must be a registered token (404 otherwise, constant-time compare).
  The rest is percent-decoded and refused (404) if it contains `..`, a NUL,
  a backslash, a drive or an absolute path; joined to the root, the result is
  canonicalised and must be inside the root (`fsx::is_within`, rule 15) and a
  regular file (a folder serves its `index.html` if present, never a
  listing). Symlinks pointing out of the root are therefore refused.
- Responses: content type by extension (html, css, js/mjs, json, svg, png,
  jpg, gif, webp, ico, woff/woff2, ttf, txt, map, wasm, mp4, webm, mp3, wav;
  otherwise `application/octet-stream`), `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, no CORS headers, files up to 64 MiB
  (413 above). Bounded like `hook_http`: whole-request deadline, at most 32
  connections at once, nothing in the path may panic.
- The served page's origin is `http://127.0.0.1:<port>`, so `guard_local`
  refuses all its `invoke`s (add a test asserting that origin is not
  accepted).
- Live reload: when an editor panel saves a file inside a registered root,
  every browser panel whose URL is under that root's prefix reloads.
- Restart: the browser panel's spec stores the HTML path in a new PaneSpec
  field `preview_path` (String, `#[serde(default)]`; rule 2: Rust model, TS
  type, `paneNode`/`nodeToSpec`, the two field-survival tests). On spawn a
  browser panel with `preview_path` asks `html_preview_open` for a fresh URL
  instead of using the stored one.

### Review amendments (2026-12-11)
- Requests with any path segment starting with `.` are refused (404), so
  `.git`, `.env`, `.ssh` never leave a served folder. The `..`/`:` rule is now:
  segments starting with `.` (covers `.` and `..`; `notes..v2.html` is fine),
  `:` only on Windows.
- Refused roots also include every ancestor of the home folder and the user's
  Downloads, Desktop and Documents folders themselves.
- The served file is opened without following a link and its real path is
  checked from the handle (TOCTOU); a folder without a trailing slash gets a 301.
- A refused or failed preview still opens the source with a note; a panel whose
  `preview_path` cannot be resolved at spawn shows a note.
- An image that is too large or not a picture opens in the OS default app.

## Non-goals
Directory listings, uploads or any write over the server; serving outside the
opened file's folder; a built-in image editor; rendering HTML without scripts.

## Docs
CLAUDE.md: project-structure lines for `static_http.rs` and the image pane,
and a short rule (next number) for the preview server's invariants (loopback,
token, Host check, root containment, GET/HEAD, memory only). README x3: the
file browser section mentions image and HTML viewing. i18n for every new
string in 13 languages.

## Tests
- Rust: path decoding and containment (`..`, encoded `%2e%2e`, backslash,
  absolute, drive, NUL, symlink escape on Unix), Host check, unknown token,
  method, folder -> index.html, no listing, content types, size cap, a real
  socket round trip, refused roots, origin not accepted by `guard_local`.
- TS: `fileOpenTarget` table, viewer reuse by kind, `preview_path` survives
  `paneNode`/`nodeToSpec` and migration, image panel blob URL lifecycle.
