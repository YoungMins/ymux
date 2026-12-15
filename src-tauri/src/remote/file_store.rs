//! The disk side of the `file` op (CLAUDE.md rule 19, PROTOCOL.md "Files").
//! Plain `std` I/O, not desktop-gated, tested against temp directories.
//!
//! A file never sits in memory: each accepted part is appended to
//! `<cache_dir>/ymux/remote-files/.staging/<run>-<gen>.part` through a handle
//! kept open for the whole upload, with a running SHA-256, so the check at the
//! end reads nothing back. A finished file is moved into a folder of its own,
//! `<millis>-<16 hex>/<cleaned name>` (no collision, no overwrite, pruned by
//! the folder's name) and marked as downloaded from the internet. A JPEG or PNG
//! is not kept as sent: it goes through the picture path
//! ([`super::upload::finish`]: structural check, metadata stripped).

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::upload;

/// The folder for these files may not pass this size.
pub const FOLDER_CAP: u64 = 2 * 1024 * 1024 * 1024;
/// A new file is refused when the disk would keep less than this free.
pub const FREE_FLOOR: u64 = 2 * 1024 * 1024 * 1024;
/// A saved file is kept at least this long whatever the retention setting:
/// the agent that was handed the path may read it much later.
pub const MIN_RETENTION: Duration = Duration::from_secs(60 * 60);

const STAGING: &str = ".staging";

/// `<cache_dir>/ymux/remote-files`, beside the paste-images folder (disposable
/// data, not the roaming config).
pub fn files_dir() -> PathBuf {
    crate::appdirs::cache_dir()
        .map(|p| p.join("ymux").join("remote-files"))
        .unwrap_or_else(|| PathBuf::from("./ymux-remote-files"))
}

fn random_hex() -> String {
    let mut s = uuid::Uuid::new_v4().simple().to_string();
    s.truncate(16);
    s
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// What names the staging files of this run (so a leftover of an earlier run
/// never collides with a generation number of this one).
fn run_id() -> &'static str {
    static RUN: OnceLock<String> = OnceLock::new();
    RUN.get_or_init(|| random_hex()[..8].to_string())
}

/// Why a part could not be kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IoFail {
    /// The folder or the disk is at its limit: the device may try again later.
    Full,
    /// Anything else: the upload is lost.
    Io,
}

/// What finishing a file came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileOutcome {
    /// Kept byte for byte at `path`.
    /// `path` is where this process put it (ownership, deletion); `page_path`
    /// is what another process is told (the real path on a packaged build).
    Saved {
        path: PathBuf,
        page_path: PathBuf,
        size: u64,
    },
    /// A JPEG or PNG: the picture path's own answer (rebuilt and saved in the
    /// paste-images folder, or not accepted).
    Picture(upload::Outcome),
    /// Bad hash or length.
    Invalid,
    /// The folder or the disk is at its limit.
    Full,
    /// A disk error.
    Failed,
}

/// One upload being written.
pub struct Staging {
    file: File,
    sha: Sha256,
    len: u64,
    path: PathBuf,
    /// The first bytes written (for the picture signature), so finishing
    /// need not reopen the file.
    head: [u8; 8],
    head_len: usize,
}

impl std::fmt::Debug for Staging {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Staging {{ len: {} }}", self.len)
    }
}

/// The open stagings of this run, by generation ([`super::files::Step`]).
#[derive(Debug)]
pub struct Stagings {
    base: PathBuf,
    folder_cap: u64,
    free_floor: u64,
    open: HashMap<u64, Staging>,
}

impl Default for Stagings {
    fn default() -> Self {
        Self::new(files_dir())
    }
}

impl Stagings {
    pub fn new(base: PathBuf) -> Self {
        Self::with_limits(base, FOLDER_CAP, FREE_FLOOR)
    }

    pub fn with_limits(base: PathBuf, folder_cap: u64, free_floor: u64) -> Self {
        Self {
            base,
            folder_cap,
            free_floor,
            open: HashMap::new(),
        }
    }

    pub fn base(&self) -> &Path {
        &self.base
    }

    /// Write one part. Part 0 (`offset == 0`) creates the staging file after
    /// the folder and disk checks (`size` is the declared size of the whole
    /// file); every other part must land exactly at the end of what is there.
    pub fn append(&mut self, gen: u64, offset: u64, size: u64, bytes: &[u8]) -> Result<(), IoFail> {
        if offset == 0 {
            if self.open.contains_key(&gen) {
                return Err(IoFail::Io);
            }
            let dir = self.base.join(STAGING);
            std::fs::create_dir_all(&dir).map_err(|_| IoFail::Io)?;
            if folder_bytes(&self.base).saturating_add(size) > self.folder_cap {
                return Err(IoFail::Full);
            }
            if let Some(free) = free_bytes(&self.base) {
                if free < size.saturating_add(self.free_floor) {
                    return Err(IoFail::Full);
                }
            }
            let path = dir.join(format!("{}-{gen}.part", run_id()));
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let file = opts.open(&path).map_err(|_| IoFail::Io)?;
            self.open.insert(
                gen,
                Staging {
                    file,
                    sha: Sha256::new(),
                    len: 0,
                    path,
                    head: [0; 8],
                    head_len: 0,
                },
            );
        }
        let Some(st) = self.open.get_mut(&gen) else {
            return Err(IoFail::Io);
        };
        if st.len != offset {
            return Err(IoFail::Io);
        }
        st.file.write_all(bytes).map_err(|_| IoFail::Io)?;
        st.sha.update(bytes);
        let take = bytes.len().min(st.head.len() - st.head_len);
        st.head[st.head_len..st.head_len + take].copy_from_slice(&bytes[..take]);
        st.head_len += take;
        st.len += bytes.len() as u64;
        Ok(())
    }

    /// Take a staging out of the table to finish it with no lock held.
    pub fn take(&mut self, gen: u64) -> Option<Staging> {
        self.open.remove(&gen)
    }

    /// Close and delete one staging (best effort).
    pub fn drop_gen(&mut self, gen: u64) {
        if let Some(st) = self.open.remove(&gen) {
            let path = st.path.clone();
            drop(st);
            let _ = std::fs::remove_file(path);
        }
    }

    /// Close every staging and delete the staging folder: the link starts or
    /// stops, and nobody could finish what was half written.
    pub fn clear(&mut self) {
        self.open.clear();
        let _ = std::fs::remove_dir_all(self.base.join(STAGING));
    }

    /// Check and finish a taken staging ([`Staging::finish`]).
    pub fn finish(
        &self,
        st: Staging,
        leaf: &str,
        size: u64,
        sha: &[u8; 32],
        retention: Duration,
    ) -> FileOutcome {
        st.finish(&self.base, self.folder_cap, leaf, size, sha, retention)
    }
}

impl Staging {
    /// Close the file, check length and hash, then keep it: a JPEG or PNG
    /// through the picture path, anything else moved into a new folder under
    /// `base` as `leaf` and marked as downloaded. The staging file is gone
    /// afterwards whatever the result.
    pub fn finish(
        self,
        base: &Path,
        folder_cap: u64,
        leaf: &str,
        size: u64,
        sha: &[u8; 32],
        retention: Duration,
    ) -> FileOutcome {
        let Staging {
            file,
            sha: hasher,
            len,
            path,
            head,
            head_len,
        } = self;
        drop(file);
        let result = finish_inner(
            &path,
            base,
            folder_cap,
            leaf,
            size,
            sha,
            hasher,
            (len, &head[..head_len]),
            retention,
        );
        // After a rename the staging path is gone and this does nothing.
        let _ = std::fs::remove_file(&path);
        result
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_inner(
    path: &Path,
    base: &Path,
    folder_cap: u64,
    leaf: &str,
    size: u64,
    sha: &[u8; 32],
    hasher: Sha256,
    (len, head): (u64, &[u8]),
    retention: Duration,
) -> FileOutcome {
    if len != size || hasher.finalize().as_slice() != sha {
        return FileOutcome::Invalid;
    }
    let is_picture = head.starts_with(&[0xFF, 0xD8, 0xFF])
        || head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    if is_picture {
        if size > upload::SIZE_MAX {
            return FileOutcome::Invalid;
        }
        let Ok(bytes) = std::fs::read(path) else {
            return FileOutcome::Failed;
        };
        return FileOutcome::Picture(upload::finish(&bytes, size, sha, retention));
    }
    // This file is already counted in the folder (it is still in `.staging`).
    if folder_bytes(base) > folder_cap {
        return FileOutcome::Full;
    }
    let folder = base.join(format!("{}-{}", now_millis(), random_hex()));
    if std::fs::create_dir_all(base)
        .and_then(|()| std::fs::create_dir(&folder))
        .is_err()
    {
        return FileOutcome::Failed;
    }
    let dest = folder.join(leaf);
    if crate::durable::rename_retrying(path, &dest).is_err() {
        let _ = std::fs::remove_dir(&folder);
        return FileOutcome::Failed;
    }
    if let Err(e) = mark_downloaded(&dest) {
        tracing::warn!(error = %e, "could not mark a file from a phone as downloaded");
    }
    FileOutcome::Saved {
        page_path: crate::fspath::real_path(dest.clone()),
        path: dest,
        size,
    }
}

// ------------------------------------------------------------------ folders

/// `<digits>-<16 lowercase hex>`, the name of a folder this module made.
fn parse_folder(name: &str) -> Option<u128> {
    let (d, hex) = name.split_once('-')?;
    let hex_ok = hex.len() == 16 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if !hex_ok || d.is_empty() || !d.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    d.parse().ok()
}

/// A file's current length. Asked of the path, not of the directory entry:
/// on Windows an entry's cached size lags behind a file that is still open
/// for writing.
fn file_len(p: &Path) -> u64 {
    std::fs::metadata(p).map_or(0, |m| m.len())
}

/// Total size of the files in `base` (the staging folder and every saved
/// file's own folder, one level down). Links are not followed.
pub fn folder_bytes(base: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(base) else {
        return 0;
    };
    let mut total = 0u64;
    for e in entries.flatten() {
        let Ok(t) = e.file_type() else { continue };
        if t.is_file() {
            total = total.saturating_add(file_len(&e.path()));
        } else if t.is_dir() {
            if let Ok(inner) = std::fs::read_dir(e.path()) {
                for f in inner.flatten() {
                    if f.file_type().is_ok_and(|t| t.is_file()) {
                        total = total.saturating_add(file_len(&f.path()));
                    }
                }
            }
        }
    }
    total
}

/// The folder a saved file lives in, when `path` is `<base>/<folder>/<leaf>`
/// with a folder name this module made: `None` for anything else.
fn owned_folder(base: &Path, path: &Path) -> Option<PathBuf> {
    let folder = path.parent()?;
    parse_folder(folder.file_name()?.to_str()?)?;
    let parent = folder.parent()?.to_str()?;
    [base.to_path_buf(), crate::fspath::real_dir(base)]
        .iter()
        .filter_map(|b| b.to_str())
        .any(|b| ypath::same_path(parent, b))
        .then(|| folder.to_path_buf())
}

/// Is `path` a file this module saved under `base`?
pub fn owns(base: &Path, path: &Path) -> bool {
    owned_folder(base, path).is_some()
}

/// Best-effort delete of a saved file: only a plain file in one of this
/// module's folders, never a link; the folder goes too when it is empty.
pub fn delete(base: &Path, path: &Path) {
    let Some(folder) = owned_folder(base, path) else {
        return;
    };
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
        let _ = std::fs::remove_file(path);
    }
    let _ = std::fs::remove_dir(folder);
}

/// [`prune`] of the real folder at the current time.
pub fn prune_now(retention: Duration) {
    if let Ok(d) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        prune(&files_dir(), d.as_millis(), retention);
    }
}

/// Remove saved files older than `max(retention, 1 h)` (by the folder's own
/// name). Links are never followed: a folder that is not a plain directory is
/// left alone.
pub fn prune(base: &Path, now_millis: u128, retention: Duration) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };
    let keep = retention.max(MIN_RETENTION).as_millis();
    for e in entries.flatten() {
        let Some(millis) = e.file_name().to_str().and_then(parse_folder) else {
            continue;
        };
        if !e.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        if now_millis.saturating_sub(millis) > keep {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

// ------------------------------------------------------------------ platform

/// Mark a saved file as downloaded from the internet: a `Zone.Identifier`
/// stream with `ZoneId=3` on Windows, the quarantine attribute on macOS, so
/// Explorer, SmartScreen, Office and PowerShell treat it with suspicion. Other
/// systems have no such mark.
pub fn mark_downloaded(path: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        let mut ads = path.as_os_str().to_os_string();
        ads.push(":Zone.Identifier");
        std::fs::write(ads, "[ZoneTransfer]\r\nZoneId=3\r\n")
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c_path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        let name = CString::new("com.apple.quarantine").expect("no NUL");
        let secs = now_millis() / 1000;
        let value = format!("0081;{secs:x};ymux;");
        // SAFETY: both strings are NUL-terminated and outlive the call; the
        // value pointer and length describe `value`.
        let rc = unsafe {
            libc::setxattr(
                c_path.as_ptr(),
                name.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
                0,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = path;
        Ok(())
    }
}

/// Free bytes on the volume holding `dir` (or its nearest existing parent);
/// `None` when the system does not say.
pub fn free_bytes(dir: &Path) -> Option<u64> {
    let mut probe = dir;
    while !probe.exists() {
        probe = probe.parent()?;
    }
    free_bytes_of(probe)
}

#[cfg(windows)]
fn free_bytes_of(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free = 0u64;
    // SAFETY: `wide` is NUL-terminated and outlives the call; `free` is a
    // valid out pointer.
    unsafe {
        GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut free as *mut u64),
            None,
            None,
        )
    }
    .ok()?;
    Some(free)
}

#[cfg(unix)]
#[allow(clippy::unnecessary_cast)]
fn free_bytes_of(dir: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c = CString::new(dir.as_os_str().as_bytes()).ok()?;
    // SAFETY: `c` is NUL-terminated; `st` is a zeroed statvfs the call fills.
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some((st.f_bavail as u64).saturating_mul(st.f_frsize as u64))
}

#[cfg(not(any(windows, unix)))]
fn free_bytes_of(_dir: &Path) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir() -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "ymux-remote-files-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&base).expect("mkdir");
        base
    }

    fn sha(b: &[u8]) -> [u8; 32] {
        Sha256::digest(b).into()
    }

    const RET: Duration = Duration::from_secs(24 * 3600);

    /// Stage `bytes` in parts of 4 and take the staging out.
    fn staged(s: &mut Stagings, gen: u64, bytes: &[u8]) -> Staging {
        let mut off = 0u64;
        for part in bytes.chunks(4) {
            s.append(gen, off, bytes.len() as u64, part)
                .expect("append");
            off += part.len() as u64;
        }
        s.take(gen).expect("staged")
    }

    #[test]
    fn the_stored_handle_path_is_owned_and_deletable_whatever_the_page_path() {
        let base = tempdir();
        let mut s = Stagings::new(base.clone());
        let data = b"plain bytes".to_vec();
        let st = staged(&mut s, 1, &data);
        let FileOutcome::Saved {
            path, page_path, ..
        } = s.finish(st, "a.txt", data.len() as u64, &sha(&data), RET)
        else {
            panic!("saved")
        };
        // Ownership and deletion go by the path as this process spelled it,
        // not by the real path another process is handed (a packaged build's
        // real path need not be under `base` as `real_dir` can prove it).
        assert!(owns(&base, &path), "{path:?}");
        assert!(path.starts_with(&base));
        assert!(page_path.exists());
        delete(&base, &path);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn append_refuses_wrong_offset() {
        let base = tempdir();
        let mut s = Stagings::new(base.clone());
        // A part with no part 0 before it, a gap, a repeat.
        assert_eq!(s.append(1, 4, 20, b"abcd"), Err(IoFail::Io));
        s.append(1, 0, 20, b"abcd").unwrap();
        assert_eq!(s.append(1, 8, 20, b"abcd"), Err(IoFail::Io), "gap");
        assert_eq!(
            s.append(1, 0, 20, b"abcd"),
            Err(IoFail::Io),
            "second part 0"
        );
        assert_eq!(s.append(1, 0, 20, b"abcd"), Err(IoFail::Io));
        s.append(1, 4, 20, b"efgh").unwrap();
        assert_eq!(s.append(1, 4, 20, b"efgh"), Err(IoFail::Io), "repeat");
        // Another upload has its own file and offsets.
        s.append(2, 0, 20, b"zz").unwrap();
        assert_eq!(s.take(1).unwrap().len, 8);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn finish_checks_incremental_hash_and_length() {
        let base = tempdir();
        let mut s = Stagings::new(base.clone());
        let data = b"hello video bytes".to_vec();
        // Right: kept byte for byte, in a new folder, under the leaf.
        let st = staged(&mut s, 1, &data);
        let out = s.finish(st, "clip.mp4", data.len() as u64, &sha(&data), RET);
        let FileOutcome::Saved { path, size, .. } = out else {
            panic!("{out:?}")
        };
        assert_eq!(size, data.len() as u64);
        assert_eq!(std::fs::read(&path).unwrap(), data);
        assert_eq!(path.file_name().unwrap(), "clip.mp4");
        assert!(owns(&base, &path));
        // Wrong hash, wrong declared length: invalid, nothing left behind.
        let st = staged(&mut s, 2, &data);
        assert_eq!(
            s.finish(st, "a.bin", data.len() as u64, &[0; 32], RET),
            FileOutcome::Invalid
        );
        let st = staged(&mut s, 3, &data);
        assert_eq!(
            s.finish(st, "a.bin", data.len() as u64 + 1, &sha(&data), RET),
            FileOutcome::Invalid
        );
        let staging = base.join(STAGING);
        assert_eq!(std::fs::read_dir(&staging).unwrap().count(), 0);
        assert_eq!(
            std::fs::read_dir(&base).unwrap().count(),
            2,
            "staging + one folder"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn finish_routes_jpeg_png_through_upload_check() {
        let base = tempdir();
        let mut s = Stagings::new(base.clone());
        // Signatures only: the picture path refuses what it cannot rebuild,
        // and nothing is written to the paste-images folder.
        for (gen, head) in [
            (1u64, &[0xFF, 0xD8, 0xFF, 0xE0][..]),
            (2, &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A][..]),
        ] {
            let mut data = head.to_vec();
            data.extend_from_slice(b"not really a picture");
            let st = staged(&mut s, gen, &data);
            let out = s.finish(st, "photo.jpg", data.len() as u64, &sha(&data), RET);
            assert_eq!(out, FileOutcome::Picture(upload::Outcome::Invalid), "{gen}");
        }
        // Only the signature decides: a name that says `.jpg` over other bytes
        // is kept as it is.
        let data = b"plain text pretending".to_vec();
        let st = staged(&mut s, 3, &data);
        assert!(matches!(
            s.finish(st, "photo.jpg", data.len() as u64, &sha(&data), RET),
            FileOutcome::Saved { .. }
        ));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn jpeg_over_8_mib_is_invalid() {
        let base = tempdir();
        let mut s = Stagings::new(base.clone());
        let mut data = vec![0xFF, 0xD8, 0xFF, 0xE0];
        data.resize(upload::SIZE_MAX as usize + 1, 7);
        s.append(1, 0, data.len() as u64, &data).unwrap();
        let st = s.take(1).unwrap();
        assert_eq!(
            s.finish(st, "big.jpg", data.len() as u64, &sha(&data), RET),
            FileOutcome::Invalid
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn finish_uses_a_new_folder_and_never_overwrites() {
        let base = tempdir();
        let mut s = Stagings::new(base.clone());
        let data = b"same name twice".to_vec();
        let mut paths = Vec::new();
        for gen in 1..=2u64 {
            let st = staged(&mut s, gen, &data);
            let FileOutcome::Saved { path, .. } =
                s.finish(st, "notes.txt", data.len() as u64, &sha(&data), RET)
            else {
                panic!("saved")
            };
            paths.push(path);
        }
        assert_ne!(paths[0], paths[1]);
        assert_ne!(paths[0].parent(), paths[1].parent());
        assert!(paths.iter().all(|p| p.exists() && owns(&base, p)));
        // `delete` removes the file and its folder, and only what it owns.
        delete(&base, &paths[0]);
        assert!(!paths[0].exists() && !paths[0].parent().unwrap().exists());
        let stray = base.join("elsewhere.txt");
        std::fs::write(&stray, "x").unwrap();
        delete(&base, &stray);
        assert!(stray.exists());
        assert!(!owns(&base, &stray));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn folder_cap_and_free_floor_answer_full() {
        let base = tempdir();
        // Folder cap: what is there plus the declared size.
        let mut s = Stagings::with_limits(base.clone(), 100, 0);
        assert_eq!(s.append(1, 0, 101, b"a"), Err(IoFail::Full));
        s.append(1, 0, 60, &[1u8; 60]).unwrap();
        assert_eq!(s.append(2, 0, 60, b"a"), Err(IoFail::Full), "60 there + 60");
        s.append(2, 0, 40, b"a").unwrap();
        // The disk floor: nothing fits when it asks for more than exists.
        let mut s = Stagings::with_limits(base.clone(), u64::MAX, u64::MAX / 2);
        if free_bytes(&base).is_some() {
            assert_eq!(s.append(9, 0, 10, b"a"), Err(IoFail::Full));
        }
        // At finish the folder is checked again: two uploads that each passed
        // at their start can together pass the cap while they are written.
        let base2 = tempdir();
        let mut s = Stagings::with_limits(base2.clone(), 20, 0);
        let data = vec![5u8; 12];
        s.append(1, 0, 12, &data[..4]).unwrap();
        s.append(2, 0, 12, &data[..4]).unwrap();
        s.append(1, 4, 12, &data[4..]).unwrap();
        s.append(2, 4, 12, &data[4..]).unwrap();
        let st = s.take(1).unwrap();
        assert_eq!(
            s.finish(st, "a.bin", 12, &sha(&data), RET),
            FileOutcome::Full
        );
        // With the first one gone the second fits.
        let st = s.take(2).unwrap();
        assert!(matches!(
            s.finish(st, "a.bin", 12, &sha(&data), RET),
            FileOutcome::Saved { .. }
        ));
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&base2);
    }

    #[test]
    fn clear_and_drop_gen_delete_staging_files() {
        let base = tempdir();
        let mut s = Stagings::new(base.clone());
        s.append(1, 0, 10, b"abc").unwrap();
        s.append(2, 0, 10, b"abc").unwrap();
        let staging = base.join(STAGING);
        assert_eq!(std::fs::read_dir(&staging).unwrap().count(), 2);
        s.drop_gen(1);
        assert_eq!(std::fs::read_dir(&staging).unwrap().count(), 1);
        s.clear();
        assert!(!staging.exists());
        assert_eq!(s.append(2, 3, 10, b"x"), Err(IoFail::Io), "forgotten");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn prune_keeps_young_and_never_follows_links() {
        let base = tempdir();
        let name = |millis: u128| format!("{millis}-0123456789abcdef");
        let now = 10 * 24 * 3600 * 1000u128;
        // 3 h and 30 min old are young for a 24 h retention, 25 h is old.
        for millis in [
            now - 3 * 3600 * 1000,
            now - 25 * 3600 * 1000,
            now - 30 * 60 * 1000,
        ] {
            let d = base.join(name(millis));
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("f.txt"), "x").unwrap();
        }
        prune(&base, now, RET);
        assert!(base.join(name(now - 3 * 3600 * 1000)).exists());
        assert!(!base.join(name(now - 25 * 3600 * 1000)).exists());
        assert!(base.join(name(now - 30 * 60 * 1000)).exists());
        // Never under an hour, whatever the setting.
        prune(&base, now, Duration::from_secs(0));
        assert!(base.join(name(now - 30 * 60 * 1000)).exists());
        assert!(!base.join(name(now - 3 * 3600 * 1000)).exists());
        // Foreign names and the staging folder are left alone.
        std::fs::create_dir_all(base.join(STAGING)).unwrap();
        std::fs::create_dir_all(base.join("keep-me")).unwrap();
        prune(&base, u128::MAX / 2, Duration::from_secs(0));
        assert!(base.join(STAGING).exists() && base.join("keep-me").exists());
        // A link named like an old folder is not followed.
        let outside = tempdir();
        std::fs::write(outside.join("precious.txt"), "x").unwrap();
        let link = base.join(name(1));
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &link).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&outside, &link).is_ok();
        prune(&base, u128::MAX / 2, Duration::from_secs(0));
        assert!(outside.join("precious.txt").exists(), "linked: {linked}");
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[cfg(windows)]
    #[test]
    fn marks_zone_identifier() {
        let base = tempdir();
        let f = base.join("x.txt");
        std::fs::write(&f, "x").unwrap();
        mark_downloaded(&f).unwrap();
        let mut ads = f.as_os_str().to_os_string();
        ads.push(":Zone.Identifier");
        let got = std::fs::read_to_string(ads).unwrap();
        assert!(
            got.contains("[ZoneTransfer]") && got.contains("ZoneId=3"),
            "{got}"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn folder_names_are_recognised_strictly() {
        assert_eq!(parse_folder("123-0123456789abcdef"), Some(123));
        assert_eq!(parse_folder("123-0123456789ABCDEF"), None);
        assert_eq!(parse_folder("-0123456789abcdef"), None);
        assert_eq!(parse_folder("abc-0123456789abcdef"), None);
        assert_eq!(parse_folder("123-0123456789abcde"), None);
        assert_eq!(parse_folder(".staging"), None);
    }
}
