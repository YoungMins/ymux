//! Loopback static file server behind the HTML preview (CLAUDE.md rule 20).
//!
//! Pure `std` and not desktop-gated, like [`crate::hook_http`], so the
//! request decision and a real-socket round trip run on Linux CI.
//!
//! It serves exactly the folders a user opened an HTML file from, to a browser
//! panel, so the page's relative CSS/JS/images work. Everything here is
//! defensive: any local process can connect, and the served page runs scripts.
//!
//! * binds `127.0.0.1:0` only, started lazily, port in memory only;
//! * the first URL segment is a 128-bit CSPRNG token naming one root folder;
//! * `Host` must be exactly `127.0.0.1:<port>` (DNS rebinding);
//! * GET and HEAD only; no listings, no writes, no CORS headers;
//! * the decoded path may not contain `..`, NUL, `\`, `:` or an empty segment,
//!   and the canonical result must stay inside the canonical root
//!   (`fsx::is_within`, rule 15), so a symlink out of the root is refused;
//! * bounded in time (head and whole connection), in connections and in file
//!   size; nothing in the path may panic.

use std::fs;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use uuid::Uuid;

use crate::fsx;
use crate::hook_http::{bind_loopback, parse_head, remaining, tokens_equal, ConnSlot, RequestHead};

/// Largest file served; above this the answer is 413.
pub const MAX_FILE: u64 = 64 * 1024 * 1024;

/// Largest request head read.
pub const MAX_HEAD: usize = 16 * 1024;

/// Registered roots kept at once; the oldest is dropped past this.
pub const MAX_ROOTS: usize = 256;

/// Time and concurrency bounds of the listener.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Time to receive the request head. A browser's speculative empty
    /// connection is closed after this.
    pub head: Duration,
    /// Whole-connection budget, accept to close, including streaming the file.
    pub total: Duration,
    /// Connections served at once; more are closed on accept.
    pub max_conns: usize,
}

pub const LIMITS: Limits = Limits {
    head: Duration::from_secs(3),
    total: Duration::from_secs(60),
    max_conns: 32,
};

const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(50);

/// Why a preview URL could not be made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    /// Not a regular file, or it cannot be resolved.
    NotAFile,
    /// The folder is a filesystem root or the home folder itself.
    TooBroad,
    /// The server could not start.
    Server,
}

// ---------------------------------------------------------------------------
// Roots
// ---------------------------------------------------------------------------

/// Registered `(token, canonical root)` pairs. Memory only.
#[derive(Debug, Default)]
pub struct Roots {
    entries: Mutex<Vec<(String, PathBuf)>>,
}

impl Roots {
    /// The token of `root` (already canonical), reusing the folder's token.
    pub fn register(&self, root: &Path) -> String {
        let Ok(mut e) = self.entries.lock() else {
            return String::new();
        };
        let key = root.to_string_lossy();
        if let Some((t, _)) = e
            .iter()
            .find(|(_, r)| ypath::same_path(&r.to_string_lossy(), &key))
        {
            return t.clone();
        }
        if e.len() >= MAX_ROOTS {
            e.remove(0);
        }
        let token = format!("{}", Uuid::new_v4().simple());
        e.push((token.clone(), root.to_path_buf()));
        token
    }

    /// The root for `token`. Every entry is compared (constant time each), so
    /// the time does not tell where a match sat.
    pub fn lookup(&self, token: &str) -> Option<PathBuf> {
        let e = self.entries.lock().ok()?;
        let mut found = None;
        for (t, r) in e.iter() {
            if tokens_equal(t, token) {
                found = Some(r.clone());
            }
        }
        found
    }
}

/// Is `root` (canonical) too broad to expose: a filesystem root, or the home
/// folder itself?
pub fn is_refused_root(root: &Path, home: Option<&Path>) -> bool {
    if root.parent().is_none() {
        return true;
    }
    home.is_some_and(|h| ypath::same_path(&root.to_string_lossy(), &h.to_string_lossy()))
}

// ---------------------------------------------------------------------------
// Pure request decision
// ---------------------------------------------------------------------------

/// Percent-decode `s` to bytes. `None` for a malformed escape.
pub fn percent_decode(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = b.get(i + 1..i + 3)?;
            let v = u8::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()?;
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    Some(out)
}

/// Percent-encode one path segment (everything but unreserved characters).
pub fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &c in s.as_bytes() {
        if c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.' | b'_' | b'~') {
            out.push(c as char);
        } else {
            out.push_str(&format!("%{c:02X}"));
        }
    }
    out
}

/// The decoded relative path (`/`-separated, may be empty or end in `/`), or
/// `None` when it could escape or name something odd.
pub fn clean_rel(rest: &str) -> Option<String> {
    let decoded = String::from_utf8(percent_decode(rest)?).ok()?;
    if decoded.contains(['\0', '\\', ':']) || decoded.contains("..") {
        return None;
    }
    let trimmed = decoded.strip_suffix('/').unwrap_or(&decoded);
    if trimmed.split('/').any(|seg| seg.is_empty()) && !trimmed.is_empty() {
        return None;
    }
    // A leading `/` would be an empty first segment, caught above.
    Some(decoded)
}

/// Content type by extension.
pub fn content_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        "map" => "application/json; charset=utf-8",
        "wasm" => "application/wasm",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// What to do with a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Answer this status with an empty body.
    Status(u16),
    /// Serve this file (canonical, inside its root, regular, size checked).
    File { path: PathBuf, head_only: bool },
}

/// The whole decision for one request head. `port` is the listener's.
pub fn decide(head: &RequestHead, port: u16, roots: &Roots) -> Decision {
    let head_only = match head.method.as_str() {
        "GET" => false,
        "HEAD" => true,
        _ => return Decision::Status(405),
    };
    if head.header("host") != Some(format!("127.0.0.1:{port}").as_str()) {
        return Decision::Status(403);
    }
    let target = head.path.split(['?', '#']).next().unwrap_or("");
    let Some(target) = target.strip_prefix('/') else {
        return Decision::Status(404);
    };
    let (token, rest) = target.split_once('/').unwrap_or((target, ""));
    let Some(root) = roots.lookup(token) else {
        return Decision::Status(404);
    };
    let Some(rel) = clean_rel(rest) else {
        return Decision::Status(404);
    };
    match resolve(&root, &rel) {
        Ok(path) => Decision::File { path, head_only },
        Err(status) => Decision::Status(status),
    }
}

/// Join `rel` to `root`, canonicalise and check containment, folder ->
/// `index.html`, regular file, size cap.
fn resolve(root: &Path, rel: &str) -> Result<PathBuf, u16> {
    let mut path = fs::canonicalize(root.join(rel)).map_err(|_| 404u16)?;
    let inside = |p: &Path| fsx::is_within(&root.to_string_lossy(), &p.to_string_lossy());
    if !inside(&path) {
        return Err(404);
    }
    if path.is_dir() {
        path = fs::canonicalize(path.join("index.html")).map_err(|_| 404u16)?;
        if !inside(&path) {
            return Err(404);
        }
    }
    let md = fs::metadata(&path).map_err(|_| 404u16)?;
    if !md.is_file() {
        return Err(404);
    }
    if md.len() > MAX_FILE {
        return Err(413);
    }
    Ok(path)
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Content Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Bad Request",
    }
}

/// An empty-bodied answer.
pub fn status_response(status: u16) -> String {
    format!(
        "HTTP/1.1 {status} {}\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        reason(status)
    )
}

/// The head of a 200 for a file of `len` bytes.
pub fn file_head(path: &Path, len: u64) -> String {
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {len}\r\n\
         Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\
         Connection: close\r\n\r\n",
        content_type(path)
    )
}

// ---------------------------------------------------------------------------
// Listener
// ---------------------------------------------------------------------------

/// A running preview server.
#[derive(Debug)]
pub struct PreviewServer {
    port: u16,
    roots: Arc<Roots>,
}

impl PreviewServer {
    /// Bind `127.0.0.1:0` and serve on background threads for the process.
    pub fn start(limits: Limits) -> io::Result<Self> {
        let listener = bind_loopback(0)?;
        Self::serve(listener, limits)
    }

    /// Serve on an existing listener (tests).
    pub fn serve(listener: TcpListener, limits: Limits) -> io::Result<Self> {
        let port = listener.local_addr()?.port();
        let roots = Arc::new(Roots::default());
        let live = Arc::new(AtomicUsize::new(0));
        let shared = roots.clone();
        std::thread::Builder::new()
            .name("ymux-preview-http".into())
            .spawn(move || {
                for stream in listener.incoming() {
                    let Ok(stream) = stream else {
                        std::thread::sleep(ACCEPT_ERROR_BACKOFF);
                        continue;
                    };
                    let Some(slot) = ConnSlot::acquire(&live, limits.max_conns) else {
                        continue;
                    };
                    let now = Instant::now();
                    let head_by = now.checked_add(limits.head).unwrap_or(now);
                    let total_by = now.checked_add(limits.total).unwrap_or(now);
                    let roots = shared.clone();
                    let _ = std::thread::Builder::new()
                        .name("ymux-preview-conn".into())
                        .spawn(move || {
                            let _slot = slot;
                            let _ = handle(stream, port, &roots, head_by, total_by);
                        });
                }
            })?;
        Ok(Self { port, roots })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn roots(&self) -> &Roots {
        &self.roots
    }

    /// The URL that shows `html` (a path), registering its folder.
    pub fn open(&self, html: &str, home: Option<&Path>) -> Result<String, OpenError> {
        let file = fs::canonicalize(html).map_err(|_| OpenError::NotAFile)?;
        if !fs::metadata(&file).map(|m| m.is_file()).unwrap_or(false) {
            return Err(OpenError::NotAFile);
        }
        let root = file.parent().ok_or(OpenError::TooBroad)?.to_path_buf();
        if is_refused_root(&root, home) {
            return Err(OpenError::TooBroad);
        }
        let name = file
            .file_name()
            .ok_or(OpenError::NotAFile)?
            .to_string_lossy();
        let token = self.roots.register(&root);
        Ok(format!(
            "http://127.0.0.1:{}/{token}/{}",
            self.port,
            percent_encode(&name)
        ))
    }
}

static GLOBAL: OnceLock<Mutex<Option<Arc<PreviewServer>>>> = OnceLock::new();

/// The process-wide server, started on first use.
pub fn global() -> io::Result<Arc<PreviewServer>> {
    let cell = GLOBAL.get_or_init(|| Mutex::new(None));
    let mut g = cell
        .lock()
        .map_err(|_| io::Error::other("preview server lock poisoned"))?;
    if let Some(s) = g.as_ref() {
        return Ok(s.clone());
    }
    let s = Arc::new(PreviewServer::start(LIMITS)?);
    *g = Some(s.clone());
    Ok(s)
}

/// Read the request head within `deadline`; `Ok(None)` for a client that
/// closed first, `Err(status)` for an oversized head.
fn read_head(
    stream: &mut TcpStream,
    deadline: Instant,
) -> io::Result<Result<Option<Vec<u8>>, u16>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            if i > MAX_HEAD {
                return Ok(Err(431));
            }
            buf.truncate(i);
            return Ok(Ok(Some(buf)));
        }
        if buf.len() > MAX_HEAD {
            return Ok(Err(431));
        }
        let left = remaining(deadline, Instant::now()).ok_or(io::ErrorKind::TimedOut)?;
        stream.set_read_timeout(Some(left))?;
        let n = stream.read(&mut chunk)?;
        if n == 0 {
            return Ok(Ok(None));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

fn write_by(stream: &mut TcpStream, bytes: &[u8], deadline: Instant) -> io::Result<()> {
    let left = remaining(deadline, Instant::now()).ok_or(io::ErrorKind::TimedOut)?;
    stream.set_write_timeout(Some(left))?;
    stream.write_all(bytes)
}

fn handle(
    mut stream: TcpStream,
    port: u16,
    roots: &Roots,
    head_by: Instant,
    total_by: Instant,
) -> io::Result<()> {
    let head_by = head_by.min(total_by);
    let bytes = match read_head(&mut stream, head_by)? {
        Ok(Some(b)) => b,
        Ok(None) => return Ok(()),
        Err(status) => return answer(&mut stream, status, total_by),
    };
    let Some(head) = parse_head(&bytes) else {
        return answer(&mut stream, 400, total_by);
    };
    match decide(&head, port, roots) {
        Decision::Status(s) => answer(&mut stream, s, total_by),
        Decision::File { path, head_only } => send_file(&mut stream, &path, head_only, total_by),
    }
}

fn answer(stream: &mut TcpStream, status: u16, deadline: Instant) -> io::Result<()> {
    write_by(stream, status_response(status).as_bytes(), deadline)?;
    let _ = stream.shutdown(std::net::Shutdown::Write);
    Ok(())
}

fn send_file(
    stream: &mut TcpStream,
    path: &Path,
    head_only: bool,
    deadline: Instant,
) -> io::Result<()> {
    let Ok(mut f) = fs::File::open(path) else {
        return answer(stream, 404, deadline);
    };
    let len = f.metadata()?.len();
    if len > MAX_FILE {
        return answer(stream, 413, deadline);
    }
    write_by(stream, file_head(path, len).as_bytes(), deadline)?;
    if !head_only {
        let mut chunk = [0u8; 64 * 1024];
        let mut left = len;
        while left > 0 {
            let want = chunk.len().min(left as usize);
            let n = f.read(&mut chunk[..want])?;
            if n == 0 {
                // The file shrank under us; the length promised is unmet, so
                // close and let the client see the short body.
                break;
            }
            write_by(stream, &chunk[..n], deadline)?;
            left -= n as u64;
        }
    }
    let _ = stream.shutdown(std::net::Shutdown::Write);
    Ok(())
}

/// The address a started server listens on (tests, diagnostics).
pub fn loopback(port: u16) -> SocketAddr {
    SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head(method: &str, path: &str, host: &str) -> RequestHead {
        RequestHead {
            method: method.into(),
            path: path.into(),
            headers: vec![("host".into(), host.into())],
        }
    }

    /// A temp tree: `<root>/site/{index.html,a.css,sub/index.html,sub/p.js}`
    /// and `<root>/secret.txt` outside the served folder.
    struct Fixture {
        _dir: tempfile::TempDir,
        site: PathBuf,
        #[cfg_attr(not(unix), allow(dead_code))]
        outside: PathBuf,
        roots: Roots,
        token: String,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(dir.path()).unwrap();
        let site = base.join("site");
        fs::create_dir_all(site.join("sub")).unwrap();
        fs::write(site.join("index.html"), "<h1>hi</h1>").unwrap();
        fs::write(site.join("a.css"), "body{}").unwrap();
        fs::write(site.join("sub").join("index.html"), "sub").unwrap();
        fs::write(site.join("sub").join("p.js"), "1").unwrap();
        fs::write(site.join("no-index-dir.txt"), "x").unwrap();
        fs::create_dir_all(site.join("empty")).unwrap();
        let outside = base.join("secret.txt");
        fs::write(&outside, "secret").unwrap();
        let roots = Roots::default();
        let token = roots.register(&site);
        Fixture {
            _dir: dir,
            site,
            outside,
            roots,
            token,
        }
    }

    const PORT: u16 = 4242;
    const HOST: &str = "127.0.0.1:4242";

    fn get(f: &Fixture, rest: &str) -> Decision {
        decide(
            &head("GET", &format!("/{}/{rest}", f.token), HOST),
            PORT,
            &f.roots,
        )
    }

    #[test]
    fn decoding_roundtrips_and_rejects_bad_escapes() {
        assert_eq!(percent_decode("a%20b").unwrap(), b"a b");
        assert_eq!(percent_decode("%ED%95%9C").unwrap(), "한".as_bytes());
        assert!(percent_decode("%zz").is_none());
        assert!(percent_decode("%2").is_none());
        assert_eq!(percent_encode("a b한.html"), "a%20b%ED%95%9C.html");
    }

    #[test]
    fn clean_rel_refuses_every_escape_spelling() {
        for bad in [
            "../x",
            "a/../x",
            "%2e%2e/x",
            "%2E%2E%2Fx",
            "a%2f..%2fb",
            "a\\b",
            "a%5Cb",
            "%00",
            "a%00b",
            "C:/x",
            "C%3A/x",
            "a/b:stream",
            "//x",
            "a//b",
            "..",
            "x/%2e%2e",
        ] {
            assert!(clean_rel(bad).is_none(), "{bad}");
        }
        // Invalid UTF-8 after decoding.
        assert!(clean_rel("%FF").is_none());
        for ok in ["", "a.css", "sub/", "sub/p.js", "a%20b.js"] {
            assert!(clean_rel(ok).is_some(), "{ok}");
        }
    }

    #[test]
    fn absolute_and_drive_spellings_are_refused() {
        let f = fixture();
        // The first rest segment would be empty: `/token//etc/passwd`.
        assert_eq!(get(&f, "/etc/passwd"), Decision::Status(404));
        assert_eq!(get(&f, "C:/Windows/win.ini"), Decision::Status(404));
        assert_eq!(get(&f, "%2e%2e/secret.txt"), Decision::Status(404));
        assert_eq!(get(&f, "..%2fsecret.txt"), Decision::Status(404));
    }

    #[test]
    fn serves_a_file_a_folder_index_and_never_a_listing() {
        let f = fixture();
        let Decision::File { path, head_only } = get(&f, "a.css") else {
            panic!("a.css")
        };
        assert_eq!(path, f.site.join("a.css"));
        assert!(!head_only);
        // Folder with index.html, with and without the trailing slash.
        assert!(matches!(get(&f, ""), Decision::File { .. }));
        let Decision::File { path, .. } = get(&f, "sub/") else {
            panic!("sub/")
        };
        assert_eq!(path, f.site.join("sub").join("index.html"));
        assert!(matches!(get(&f, "sub"), Decision::File { .. }));
        // A folder without an index is a 404, not a listing.
        assert_eq!(get(&f, "empty/"), Decision::Status(404));
        assert_eq!(get(&f, "missing.js"), Decision::Status(404));
    }

    #[test]
    fn method_host_and_token_checks() {
        let f = fixture();
        let url = format!("/{}/a.css", f.token);
        for m in ["POST", "PUT", "DELETE", "OPTIONS", "PATCH"] {
            assert_eq!(
                decide(&head(m, &url, HOST), PORT, &f.roots),
                Decision::Status(405),
                "{m}"
            );
        }
        let h = decide(&head("HEAD", &url, HOST), PORT, &f.roots);
        assert!(matches!(
            h,
            Decision::File {
                head_only: true,
                ..
            }
        ));
        for host in [
            "localhost:4242",
            "127.0.0.1",
            "127.0.0.1:1",
            "evil.example:4242",
            "127.0.0.1:4242.evil",
            "",
        ] {
            assert_eq!(
                decide(&head("GET", &url, host), PORT, &f.roots),
                Decision::Status(403),
                "{host}"
            );
        }
        // No Host header at all.
        let mut no_host = head("GET", &url, HOST);
        no_host.headers.clear();
        assert_eq!(decide(&no_host, PORT, &f.roots), Decision::Status(403));
        // Unknown, empty and near-miss tokens.
        let near = format!("{}0", f.token);
        for bad in ["nope", "", near.as_str(), &f.token[1..]] {
            let u = format!("/{bad}/a.css");
            assert_eq!(
                decide(&head("GET", &u, HOST), PORT, &f.roots),
                Decision::Status(404),
                "{bad}"
            );
        }
        assert_eq!(
            decide(&head("GET", "/", HOST), PORT, &f.roots),
            Decision::Status(404)
        );
        assert_eq!(
            decide(&head("GET", "a.css", HOST), PORT, &f.roots),
            Decision::Status(404)
        );
    }

    #[test]
    fn query_and_fragment_are_ignored() {
        let f = fixture();
        assert!(matches!(get(&f, "a.css?v=1"), Decision::File { .. }));
        assert!(matches!(get(&f, "a.css#x"), Decision::File { .. }));
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_out_of_the_root_is_refused() {
        let f = fixture();
        std::os::unix::fs::symlink(&f.outside, f.site.join("link.txt")).unwrap();
        std::os::unix::fs::symlink(f.outside.parent().unwrap(), f.site.join("linkdir")).unwrap();
        assert_eq!(get(&f, "link.txt"), Decision::Status(404));
        assert_eq!(get(&f, "linkdir/secret.txt"), Decision::Status(404));
        // A link that stays inside is fine.
        std::os::unix::fs::symlink(f.site.join("a.css"), f.site.join("ok.css")).unwrap();
        assert!(matches!(get(&f, "ok.css"), Decision::File { .. }));
    }

    #[test]
    fn content_types() {
        let t = |n: &str| content_type(Path::new(n));
        assert_eq!(t("a.HTML"), "text/html; charset=utf-8");
        assert_eq!(t("a.htm"), "text/html; charset=utf-8");
        assert_eq!(t("a.css"), "text/css; charset=utf-8");
        assert_eq!(t("a.mjs"), "text/javascript; charset=utf-8");
        assert_eq!(t("a.js"), "text/javascript; charset=utf-8");
        assert_eq!(t("a.json"), "application/json; charset=utf-8");
        assert_eq!(t("a.svg"), "image/svg+xml");
        assert_eq!(t("a.jpeg"), "image/jpeg");
        assert_eq!(t("a.woff2"), "font/woff2");
        assert_eq!(t("a.wasm"), "application/wasm");
        assert_eq!(t("a.mp4"), "video/mp4");
        assert_eq!(t("a.exe"), "application/octet-stream");
        assert_eq!(t("noext"), "application/octet-stream");
    }

    #[test]
    fn size_cap_is_413() {
        let f = fixture();
        let big = f.site.join("big.bin");
        let file = fs::File::create(&big).unwrap();
        file.set_len(MAX_FILE + 1).unwrap();
        drop(file);
        assert_eq!(get(&f, "big.bin"), Decision::Status(413));
        let ok = f.site.join("edge.bin");
        let file = fs::File::create(&ok).unwrap();
        file.set_len(MAX_FILE).unwrap();
        drop(file);
        assert!(matches!(get(&f, "edge.bin"), Decision::File { .. }));
    }

    #[test]
    fn roots_reuse_the_token_per_folder_and_refuse_broad_ones() {
        let f = fixture();
        assert_eq!(f.roots.register(&f.site), f.token);
        assert_ne!(f.roots.register(&f.site.join("sub")), f.token);
        assert_eq!(f.token.len(), 32);

        assert!(is_refused_root(
            Path::new(if cfg!(windows) { "C:\\" } else { "/" }),
            None
        ));
        assert!(is_refused_root(&f.site, Some(&f.site)));
        assert!(!is_refused_root(&f.site, Some(f.site.parent().unwrap())));
        assert!(!is_refused_root(&f.site, None));
    }

    #[test]
    fn open_builds_an_encoded_url_and_refuses_broad_roots() {
        let f = fixture();
        let listener = bind_loopback(0).unwrap();
        let server = PreviewServer::serve(listener, LIMITS).unwrap();
        let html = f.site.join("my page.html");
        fs::write(&html, "x").unwrap();
        let url = server.open(&html.to_string_lossy(), None).unwrap();
        let prefix = format!("http://127.0.0.1:{}/", server.port());
        assert!(url.starts_with(&prefix), "{url}");
        assert!(url.ends_with("/my%20page.html"), "{url}");
        // Same folder, same token.
        let again = server
            .open(&f.site.join("index.html").to_string_lossy(), None)
            .unwrap();
        assert_eq!(
            url.rsplit_once('/').unwrap().0,
            again.rsplit_once('/').unwrap().0
        );
        // Home folder itself is refused.
        assert_eq!(
            server.open(&html.to_string_lossy(), Some(&f.site)),
            Err(OpenError::TooBroad)
        );
        assert_eq!(
            server.open(&f.site.to_string_lossy(), None),
            Err(OpenError::NotAFile)
        );
        assert_eq!(
            server.open(&f.site.join("none.html").to_string_lossy(), None),
            Err(OpenError::NotAFile)
        );
    }

    /// One raw exchange with the live listener.
    fn exchange(port: u16, raw: &str) -> (String, Vec<u8>) {
        let mut s = TcpStream::connect(loopback(port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s.write_all(raw.as_bytes()).unwrap();
        let mut all = Vec::new();
        let _ = s.read_to_end(&mut all);
        let split = all
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|i| i + 4)
            .unwrap_or(all.len());
        (
            String::from_utf8_lossy(&all[..split]).into_owned(),
            all[split..].to_vec(),
        )
    }

    #[test]
    fn real_socket_round_trip() {
        let f = fixture();
        let server = PreviewServer::serve(bind_loopback(0).unwrap(), LIMITS).unwrap();
        let port = server.port();
        let url = server
            .open(&f.site.join("index.html").to_string_lossy(), None)
            .unwrap();
        let path = url
            .strip_prefix(&format!("http://127.0.0.1:{port}"))
            .unwrap();
        let token = path.split('/').nth(1).unwrap().to_string();

        let req =
            |m: &str, p: &str, host: &str| format!("{m} {p} HTTP/1.1\r\nHost: {host}\r\n\r\n");
        let h = format!("127.0.0.1:{port}");

        let (head, body) = exchange(port, &req("GET", path, &h));
        assert!(head.starts_with("HTTP/1.1 200 OK"), "{head}");
        assert!(head.contains("Content-Type: text/html; charset=utf-8"));
        assert!(head.contains("Cache-Control: no-store"));
        assert!(head.contains("X-Content-Type-Options: nosniff"));
        assert!(!head.to_ascii_lowercase().contains("access-control"));
        assert_eq!(body, b"<h1>hi</h1>");

        let (head, body) = exchange(port, &req("HEAD", path, &h));
        assert!(head.starts_with("HTTP/1.1 200 OK") && head.contains("Content-Length: 11"));
        assert!(body.is_empty());

        let (head, _) = exchange(port, &req("POST", path, &h));
        assert!(head.starts_with("HTTP/1.1 405"), "{head}");
        let (head, _) = exchange(port, &req("GET", path, "evil.example"));
        assert!(head.starts_with("HTTP/1.1 403"), "{head}");
        let (head, _) = exchange(
            port,
            &req("GET", &format!("/{token}/%2e%2e/secret.txt"), &h),
        );
        assert!(head.starts_with("HTTP/1.1 404"), "{head}");
        let (head, _) = exchange(port, &req("GET", "/deadbeef/index.html", &h));
        assert!(head.starts_with("HTTP/1.1 404"), "{head}");
        let (head, body) = exchange(port, &req("GET", &format!("/{token}/empty/"), &h));
        assert!(head.starts_with("HTTP/1.1 404") && body.is_empty());
        let (head, _) = exchange(port, "garbage\r\n\r\n");
        assert!(head.starts_with("HTTP/1.1 400"), "{head}");
    }

    #[test]
    fn a_silent_client_is_dropped_at_the_head_deadline() {
        let limits = Limits {
            head: Duration::from_millis(200),
            total: Duration::from_secs(2),
            max_conns: 4,
        };
        let server = PreviewServer::serve(bind_loopback(0).unwrap(), limits).unwrap();
        let mut s = TcpStream::connect(loopback(server.port())).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let t = Instant::now();
        let mut buf = [0u8; 8];
        // The server closes without a byte: EOF (or a reset) well inside 3 s.
        let r = s.read(&mut buf);
        assert!(matches!(r, Ok(0) | Err(_)));
        assert!(t.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn an_oversized_head_is_431() {
        let server = PreviewServer::serve(bind_loopback(0).unwrap(), LIMITS).unwrap();
        let big = format!(
            "GET / HTTP/1.1\r\nX: {}\r\n\r\n",
            "a".repeat(MAX_HEAD + 100)
        );
        let (head, _) = exchange(server.port(), &big);
        assert!(head.starts_with("HTTP/1.1 431"), "{head}");
    }

    #[test]
    fn hostile_requests_never_panic() {
        let f = fixture();
        let nasty = [
            "/",
            "//",
            "/%",
            "/%zz/%",
            "/\0",
            "/token/\u{1F600}/..",
            "/a/b/c/../../..",
            "/%00/%00",
            "/\\\\",
            "/token",
            "/token/",
            "/token//",
            "",
        ];
        for p in nasty {
            for m in ["GET", "HEAD", "X"] {
                let _ = decide(&head(m, p, HOST), PORT, &f.roots);
            }
        }
        assert!(parse_head(b"GET /\xff HTTP/1.1").is_none());
    }
}
