//! The one directory walk. It never follows a link or a reparse point, and
//! says what it could not read.
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Deeper than this is reported unreadable, not walked.
const MAX_DEPTH: usize = 128;

pub(super) enum Found<'a> {
    File {
        /// Names below the root.
        parts: &'a [String],
        path: PathBuf,
        size: u64,
        /// [`age_secs`].
        mtime: u64,
    },
    /// A symlink, junction or other reparse point. Not looked into.
    Link { parts: &'a [String] },
    /// Something below `parts` could not be read.
    Unreadable { parts: &'a [String] },
    /// A git repository in the folder `parts` (`bare` or with a `.git`).
    Repo {
        parts: &'a [String],
        path: PathBuf,
        bare: bool,
    },
}

/// Is this entry a link, or any kind of Windows reparse point?
pub(super) fn is_link(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & REPARSE_POINT != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

/// When a file last arrived or changed, in Unix seconds (0 when unknown): the
/// later of its write and creation time, since a copy or an unpacked archive
/// keeps old write times. Linux (CI only) has no creation time worth using.
pub(super) fn age_secs(meta: &Metadata) -> u64 {
    let secs = |time: std::io::Result<SystemTime>| {
        time.ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_secs())
    };
    let written = secs(meta.modified());
    if cfg!(any(windows, target_os = "macos")) {
        written.max(secs(meta.created()))
    } else {
        written
    }
}

/// Walk `root/<parts>`. A missing folder is empty.
pub(super) fn walk(root: &Path, parts: &[&str], found: &mut dyn FnMut(Found<'_>)) {
    let mut dir = root.to_path_buf();
    let mut names = Vec::new();
    for part in parts {
        dir.push(part);
        names.push((*part).to_string());
    }
    descend(&dir, &mut names, found);
}

fn descend(dir: &Path, names: &mut Vec<String>, found: &mut dyn FnMut(Found<'_>)) {
    if names.len() > MAX_DEPTH {
        return found(Found::Unreadable { parts: names });
    }
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
        Err(_) => return found(Found::Unreadable { parts: names }),
    };
    let (mut head, mut objects, mut refs) = (false, false, false);
    for entry in entries {
        let Ok(entry) = entry else {
            found(Found::Unreadable { parts: names });
            continue;
        };
        // On Windows this is what the listing already carries: no extra call.
        let Ok(meta) = entry.metadata() else {
            found(Found::Unreadable { parts: names });
            continue;
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            found(Found::Unreadable { parts: names });
            continue;
        };
        if name == ".git" {
            found(Found::Repo {
                parts: names,
                path: dir.to_path_buf(),
                bare: false,
            });
        }
        head |= name == "HEAD" && meta.is_file();
        objects |= name == "objects" && meta.is_dir();
        refs |= name == "refs" && meta.is_dir();
        names.push(name.to_string());
        if is_link(&meta) {
            found(Found::Link { parts: names });
        } else if meta.is_dir() {
            descend(&entry.path(), names, found);
        } else {
            found(Found::File {
                parts: names,
                path: entry.path(),
                size: meta.len(),
                mtime: age_secs(&meta),
            });
        }
        names.pop();
    }
    if head && objects && refs && !names.iter().any(|n| n == ".git") {
        found(Found::Repo {
            parts: names,
            path: dir.to_path_buf(),
            bare: true,
        });
    }
}
