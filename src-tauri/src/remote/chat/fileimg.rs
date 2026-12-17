//! Picture files a conversation names, for the `image` op (CLAUDE.md rule 19).
//!
//! An agent's reply often says where it saved a picture ("Saved to
//! C:\proj\shots\home.png", "./out/plot.png"). With picture sharing on, such a
//! path is listed like an embedded picture and served from the file, but only
//! from three places: the pane's LIVE working directory and its subfolders, the
//! system temp folder, and ymux's pasted-images folder. Anything else stays
//! plain text.
//!
//! Every use of a path (listing and serving alike) is checked from scratch:
//! the candidate is resolved against the live cwd and canonicalised, must lie
//! inside an allowed root (`fsx::is_within`, rule 15), is opened without
//! following a link (`attach::open_plain_leaf`, one hard link), its real path
//! is read back from the handle and must still lie inside the root, it must be
//! a file of 1..=[`IMAGE_MAX`] bytes, and its first bytes must be a PNG, JPEG,
//! GIF or WebP signature. The bytes served come from that handle.
//!
//! The paths come from other processes, so they are real paths: in the
//! packaged (Store) build reading them through the merged view works as it is,
//! and no `fspath::real_path` translation is needed here.
//!
//! Ids: `<line offset>.<1000 + n>`, `n` counting the DISTINCT paths a line
//! mentions in text order (so an id does not move when a file appears later).
//! Embedded pictures use `.100..420` and items `.0..40`: no collision.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

use super::pics::{self, IMAGE_MAX};
use crate::attach::{open_plain_leaf, plain_path, real_path_of};

/// `<offset>.<FILE_ID_BASE + n>`.
pub const FILE_ID_BASE: u32 = 1000;
/// Most distinct paths one line may name (ids `1000..1032`).
pub const LINE_MAX: usize = 32;
/// Most file-system checks (canonicalise + open) one request makes; a path past
/// it is simply not listed.
pub const PROBES_MAX: u32 = 24;
/// Longest path looked at.
const PATH_MAX: usize = 1024;

const EXTENSIONS: [&str; 5] = [".png", ".jpg", ".jpeg", ".gif", ".webp"];

/// `<offset>.<1000 + n>` -> `(offset, n)`.
pub fn parse_id(id: &str) -> Option<(u64, usize)> {
    let (off, n) = id.split_once('.')?;
    let digits = |s: &str| !s.is_empty() && s.len() <= 20 && s.bytes().all(|c| c.is_ascii_digit());
    if !digits(off) || !digits(n) {
        return None;
    }
    let n = n.parse::<u32>().ok()?.checked_sub(FILE_ID_BASE)? as usize;
    (n < LINE_MAX).then_some((off.parse().ok()?, n))
}

pub fn make_id(offset: u64, n: usize) -> String {
    format!("{offset}.{}", FILE_ID_BASE as usize + n)
}

fn has_image_ext(s: &str) -> bool {
    let l = s.to_ascii_lowercase();
    EXTENSIONS.iter().any(|e| l.ends_with(e))
}

/// Characters that end a path in running text. Spaces end it too: an unquoted
/// path with a space is not found (a quoted one is, see [`mentions_in`]).
fn is_break(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '"' | '\''
                | '`'
                | '<'
                | '>'
                | '|'
                | '*'
                | '?'
                | '('
                | ')'
                | '['
                | ']'
                | '{'
                | '}'
                | ','
                | ';'
        )
}

/// Image paths named in `text`, in order of appearance (repeats included).
/// Quoted segments are taken whole (they may hold spaces); other candidates are
/// the words of the text. URLs are not paths.
pub fn mentions_in(text: &str) -> Vec<String> {
    let mut found: Vec<(usize, String)> = Vec::new();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    // Quoted: "C:\my shots\a.png", 'a b.png', `a b.png`.
    for q in ['"', '\'', '`'] {
        let mut parts = text.match_indices(q).map(|(i, _)| i);
        while let (Some(a), Some(b)) = (parts.next(), parts.next()) {
            let inner = text.get(a + 1..b).unwrap_or("").trim();
            if inner.contains(char::is_whitespace) && has_image_ext(inner) && ok_shape(inner) {
                found.push((a, inner.to_string()));
                spans.push((a, b));
            }
        }
    }
    let mut start = None;
    for (i, c) in text
        .char_indices()
        .chain(std::iter::once((text.len(), ' ')))
    {
        match (is_break(c), start) {
            (false, None) => start = Some(i),
            (true, Some(s)) => {
                start = None;
                let word = text.get(s..i).unwrap_or("");
                let word = word.trim_end_matches(['.', ':', '!', '\u{3002}']);
                let quoted = spans.iter().any(|(a, b)| (*a..=*b).contains(&s));
                if !quoted && has_image_ext(word) && ok_shape(word) {
                    found.push((s, word.to_string()));
                }
            }
            _ => {}
        }
    }
    found.sort_by_key(|(i, _)| *i);
    found.into_iter().map(|(_, s)| s).collect()
}

fn ok_shape(p: &str) -> bool {
    !p.is_empty() && p.len() <= PATH_MAX && !p.contains("://") && !p.starts_with("~")
}

/// The distinct paths of a line, from the texts of its items in order, each with
/// the index of the item that first names it. At most [`LINE_MAX`].
pub fn collect<'a>(texts: impl Iterator<Item = &'a str>) -> Vec<(usize, String)> {
    let mut out: Vec<(usize, String)> = Vec::new();
    for (i, t) in texts.enumerate() {
        for m in mentions_in(t) {
            if out.len() < LINE_MAX && !out.iter().any(|(_, o)| *o == m) {
                out.push((i, m));
            }
        }
    }
    out
}

/// The places a picture file may be served from, and the live cwd that relative
/// paths mean. One per request; it also keeps that request's probe budget.
pub struct Files {
    /// The live cwd as given, when it is a local path that is allowed as a root.
    cwd: Option<String>,
    /// Canonical roots: the only spellings a real path is compared with.
    roots: Vec<String>,
    /// Every spelling of a root (as given and canonical): the lexical
    /// pre-filter that keeps a path no root could hold away from the disk.
    lexical: Vec<String>,
    probes: Cell<u32>,
    memo: RefCell<HashMap<String, Option<(&'static str, u64)>>>,
}

/// A path that passed every check, opened.
pub struct Checked {
    pub kind: &'static str,
    pub size: u64,
    pub file: File,
    /// File identity and modification time (ns), for the cache stamp.
    pub stamp: (u64, u64, u64),
}

fn canon_plain(p: &Path) -> Option<String> {
    Some(plain_path(&p.canonicalize().ok()?.to_string_lossy()))
}

/// The canonical form of `p`, or of its deepest existing ancestor with the
/// missing components appended; `p` as given when nothing of it exists.
fn canon_with_tail(p: &Path) -> PathBuf {
    let mut tail = Vec::new();
    let mut cur = p;
    loop {
        if let Some(c) = canon_plain(cur) {
            let mut out = PathBuf::from(c);
            out.extend(tail.iter().rev());
            return out;
        }
        match (cur.parent(), cur.file_name()) {
            (Some(parent), Some(name)) => {
                tail.push(name);
                cur = parent;
            }
            _ => return p.to_path_buf(),
        }
    }
}

/// `.` and `..` folded without looking at the disk.
fn fold(p: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Prefix(_) | Component::RootDir => out.push(c.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(n) => out.push(n),
        }
    }
    out
}

/// What `raw` means, decided from the text alone (no filesystem call): a local
/// path (never UNC, a device, `\\wsl$`, `\\localhost` or a mapped network
/// spelling), with no NTFS alternate data stream on Windows, absolute or made
/// absolute with the live cwd, `.` and `..` folded. `None` when it is refused.
pub fn lexical_candidate(raw: &str, cwd: Option<&str>) -> Option<PathBuf> {
    if crate::fspath::reject_reason(raw).is_some() || !crate::fspath::cwd_is_local(raw) {
        return None;
    }
    if cfg!(windows) {
        // A `:` is only the drive's: anything else is a stream (`a.png:x`).
        let b = raw.as_bytes();
        let rest = if b.get(1) == Some(&b':') && b.first().is_some_and(u8::is_ascii_alphabetic) {
            raw.get(2..)?
        } else {
            raw
        };
        if rest.contains(':') {
            return None;
        }
    }
    let cand = crate::fspath::expand(raw, cwd.map(Path::new), None)?;
    if !crate::fspath::cwd_is_local(&cand.to_string_lossy()) {
        return None;
    }
    Some(fold(&cand))
}

impl Files {
    /// `pane_cwd`: the pane's live directory (never the record's).
    pub fn new(pane_cwd: &str) -> Files {
        let folders: Vec<PathBuf> = [
            dirs::download_dir(),
            dirs::desktop_dir(),
            dirs::document_dir(),
        ]
        .into_iter()
        .flatten()
        .collect();
        let paste = crate::paste_images::paste_images_dir();
        let mut f = Self::with_policy(
            pane_cwd,
            &std::env::temp_dir(),
            &paste,
            dirs::home_dir().as_deref(),
            &folders,
        );
        // The Store build virtualises ymux's own AppData writes, but a
        // transcript carries the path the agent saw: the real one (rule 18).
        f.add_root(&crate::fspath::real_dir(&paste));
        f
    }

    pub fn with_roots(pane_cwd: &str, temp: &Path, paste: &Path) -> Files {
        Self::with_policy(pane_cwd, temp, paste, None, &[])
    }

    /// `home` and `folders` (Downloads, Desktop, Documents) feed rule 20's
    /// too-broad test for the cwd root: a cwd that is a filesystem root, the
    /// home folder or above it, or one of `folders` itself is no root (its
    /// subfolders are). The temp and pasted-images roots are always kept.
    pub fn with_policy(
        pane_cwd: &str,
        temp: &Path,
        paste: &Path,
        home: Option<&Path>,
        folders: &[PathBuf],
    ) -> Files {
        let mut f = Files {
            cwd: None,
            roots: Vec::new(),
            lexical: Vec::new(),
            probes: Cell::new(0),
            memo: RefCell::new(HashMap::new()),
        };
        let cwd = pane_cwd.trim();
        // A cwd on a network or device path is never touched.
        if !cwd.is_empty() && crate::fspath::cwd_is_local(cwd) {
            if let Some(c) = canon_plain(Path::new(cwd)) {
                // Canonical when the folder exists; otherwise its deepest
                // existing ancestor made canonical (an 8.3 or linked spelling
                // of that part would never match `c`) plus the missing rest.
                let canon = |d: &Path| canon_with_tail(d);
                let home = home.map(canon);
                let folders: Vec<PathBuf> = folders.iter().map(|d| canon(d)).collect();
                if !crate::fsx::is_refused_root(Path::new(&c), home.as_deref(), &folders) {
                    f.roots.push(c.clone());
                    f.lexical.push(c);
                    f.lexical
                        .push(fold(Path::new(cwd)).to_string_lossy().into_owned());
                    f.cwd = Some(cwd.to_string());
                }
            }
        }
        f.add_root(temp);
        f.add_root(paste);
        f
    }

    fn add_root(&mut self, p: &Path) {
        if let Some(c) = canon_plain(p) {
            self.roots.push(c.clone());
            self.lexical.push(c);
            self.lexical.push(fold(p).to_string_lossy().into_owned());
        }
    }

    fn inside(&self, path: &str) -> bool {
        self.roots.iter().any(|r| crate::fsx::is_within(r, path))
    }

    /// The candidate for `raw` when it may be looked at on disk at all: local
    /// text, and lexically inside some root (in any spelling of it).
    fn candidate(&self, raw: &str) -> Option<PathBuf> {
        let cand = lexical_candidate(raw, self.cwd.as_deref())?;
        if !has_image_ext(&cand.to_string_lossy()) {
            return None;
        }
        let s = plain_path(&cand.to_string_lossy());
        self.lexical
            .iter()
            .any(|r| crate::fsx::is_within(r, &s))
            .then_some(cand)
    }

    /// Resolve and vet `raw`; the opened file when everything holds.
    pub fn open(&self, raw: &str) -> Option<Checked> {
        let cand = self.candidate(raw)?;
        // The final word: the real path, links resolved, inside a canonical root.
        let canon = cand.canonicalize().ok()?;
        let canon_s = plain_path(&canon.to_string_lossy());
        if !self.inside(&canon_s) {
            return None;
        }
        let mut file = open_plain_leaf(&canon).ok()??;
        // Where the handle really is: a swap after `canonicalize` changes nothing.
        let real = real_path_of(&file).ok()?;
        if !self.inside(&real) {
            return None;
        }
        let md = file.metadata().ok()?;
        let size = md.len();
        if !md.is_file() || size == 0 || size > IMAGE_MAX {
            return None;
        }
        let mut head = [0u8; 16];
        let n = file.read(&mut head).ok()?;
        let kind = pics::sniff(head.get(..n)?)?;
        let (dev, ino) = super::file_identity(&file).unwrap_or((0, 0));
        let mtime = md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos() as u64);
        Some(Checked {
            kind,
            size,
            file,
            stamp: (dev, ino, mtime),
        })
    }

    /// `raw` as the absolute, folded path the text alone gives (live cwd for a
    /// relative one), for comparing two spellings of one file. No disk access.
    pub fn resolve(&self, raw: &str) -> Option<String> {
        lexical_candidate(raw, self.cwd.as_deref()).map(|p| p.to_string_lossy().into_owned())
    }

    /// What the listing needs: the type and size of `raw` if it may be served.
    /// Bounded by [`PROBES_MAX`] per request; a path is probed once.
    pub fn describe(&self, raw: &str) -> Option<(&'static str, u64)> {
        if let Some(r) = self.memo.borrow().get(raw) {
            return *r;
        }
        // Refused from the text alone: no probe is spent, no disk is touched.
        self.candidate(raw)?;
        if self.probes.get() >= PROBES_MAX {
            return None;
        }
        self.probes.set(self.probes.get() + 1);
        let r = self.open(raw).map(|c| (c.kind, c.size));
        self.memo.borrow_mut().insert(raw.to_string(), r);
        r
    }
}

/// All of the file's bytes, from the vetted handle: exactly `size` of them.
pub fn read_all(c: &mut Checked) -> Option<Vec<u8>> {
    use std::io::Seek;
    c.file.seek(std::io::SeekFrom::Start(0)).ok()?;
    let mut buf = Vec::with_capacity(usize::try_from(c.size).ok()?);
    Read::by_ref(&mut c.file)
        .take(IMAGE_MAX + 1)
        .read_to_end(&mut buf)
        .ok()?;
    (buf.len() as u64 == c.size && pics::sniff(&buf) == Some(c.kind)).then_some(buf)
}
