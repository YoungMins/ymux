//! Pure, `std`-only logic for saving pasted clipboard images to disk and
//! time-pruning old ones. Deliberately free of any Tauri dependency so it
//! compiles and its tests run under `cargo test --no-default-features --lib
//! -p ymux` on Linux CI, unlike `commands.rs` (gated behind `desktop`). The
//! `#[tauri::command]` wrapper in `commands.rs` calls `save` and maps
//! `std::io::Error` to `YmuxError::Io`.
//!
//! Files are named `clip-<unix-millis>-<16 hex>.png` (clipboard) or
//! `remote-<unix-millis>-<16 hex>.<jpg|png>` (uploaded from a paired phone,
//! rule 19); the random suffix means two saves in one millisecond never
//! collide. Pruning parses the embedded timestamp rather than the filesystem
//! mtime, so it is deterministic and testable without touching file times.
//! Older `clip-<unix-millis>.png` names are still recognised and pruned.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Remote (phone) files are kept at least this long whatever the caller's
/// retention: the agent that was handed the path may read it much later.
pub const REMOTE_MIN_RETENTION: Duration = Duration::from_secs(60 * 60);

/// Refuse a new remote file while the remote files on disk already total this.
pub const REMOTE_DIR_CAP: u64 = 256 * 1024 * 1024;

/// File type of a phone upload (already verified by the caller).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteExt {
    Jpg,
    Png,
}

impl RemoteExt {
    fn as_str(self) -> &'static str {
        match self {
            RemoteExt::Jpg => "jpg",
            RemoteExt::Png => "png",
        }
    }
}

/// Why [`save_remote`] failed.
#[derive(Debug)]
pub enum SaveRemoteError {
    /// The remote files already on disk total [`REMOTE_DIR_CAP`] or more.
    Full,
    Io(std::io::Error),
}

impl std::fmt::Display for SaveRemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SaveRemoteError::Full => f.write_str("remote image folder is full"),
            SaveRemoteError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for SaveRemoteError {}

impl From<std::io::Error> for SaveRemoteError {
    fn from(e: std::io::Error) -> Self {
        SaveRemoteError::Io(e)
    }
}

/// Directory pasted images are written to: `<cache_dir>/ymux/paste-images`,
/// falling back to a relative directory if the OS cache dir can't be
/// determined. Unlike `scrollback::scrollback_dir` (which intentionally
/// lives under `config_dir` because scrollback is user data worth keeping),
/// pasted images are transient, self-pruning, and can be multi-MB — putting
/// them under `config_dir` (Windows: Roaming AppData) would sync them to a
/// corporate profile server on every logoff. `cache_dir` (Windows: Local
/// AppData) is the correct home for this kind of disposable temp data.
pub fn paste_images_dir() -> PathBuf {
    crate::appdirs::cache_dir()
        .map(|p| p.join("ymux").join("paste-images"))
        .unwrap_or_else(|| PathBuf::from("./ymux-paste-images"))
}

/// 16 lowercase hex characters from a fresh random UUID.
fn random_hex() -> String {
    let mut s = uuid::Uuid::new_v4().simple().to_string();
    s.truncate(16);
    s
}

/// `<prefix>-<millis>-<16 hex>.<ext>`.
fn name_for(prefix: &str, millis: u128, ext: &str) -> String {
    format!("{prefix}-{millis}-{}.{ext}", random_hex())
}

/// What a file name in the paste-images directory says about the file.
#[derive(Debug, PartialEq, Eq)]
struct Parsed {
    millis: u128,
    remote: bool,
}

/// Parse `(clip|remote)-<millis>(-<16 lowercase hex>)?.(png|jpg)` with an
/// optional trailing `.tmp`. Returns `None` for any other name.
fn parse_millis(name: &str) -> Option<Parsed> {
    let name = name.strip_suffix(".tmp").unwrap_or(name);
    let stem = name
        .strip_suffix(".png")
        .or_else(|| name.strip_suffix(".jpg"))?;
    let (remote, rest) = if let Some(r) = stem.strip_prefix("clip-") {
        (false, r)
    } else {
        (true, stem.strip_prefix("remote-")?)
    };
    let digits = match rest.split_once('-') {
        Some((d, hex)) => {
            let ok = hex.len() == 16 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
            if !ok {
                return None;
            }
            d
        }
        None => rest,
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(Parsed {
        millis: digits.parse::<u128>().ok()?,
        remote,
    })
}

/// Create `base/<name>` (never over an existing file) through a unique temp
/// sibling and a rename, so a crash mid-write can't leave a truncated image,
/// mirroring `scrollback::save_blob_under`. Mode 0600 on Unix. Returns the
/// final path.
fn write_new(base: &Path, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(base)?;
    let path = base.join(name);
    let tmp = base.join(format!("{name}.tmp"));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    // Not covered by the cleanup below: a failed create_new means the temp
    // name is someone else's.
    let mut f = opts.open(&tmp)?;
    let result = (|| {
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        crate::durable::rename_retrying(&tmp, &path)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(crate::fspath::real_path(path))
}

/// Write `bytes` as `clip-<millis>-<hex>.png` under `base`.
fn save_under(base: &Path, millis: u128, bytes: &[u8]) -> std::io::Result<PathBuf> {
    write_new(base, &name_for("clip", millis, "png"), bytes)
}

/// Delete every recognised file in `base` whose embedded timestamp is older
/// than its retention relative to `now_millis`: `retention_millis` for clip
/// files, at least [`REMOTE_MIN_RETENTION`] for remote ones. Also reclaims
/// stale `.tmp` siblings with the same age rule — a crash between the write
/// and the rename would otherwise leave an orphan forever. Non-matching files
/// are left untouched. A per-file removal error is ignored so one locked file
/// can't abort pruning the rest.
fn prune_under(base: &Path, now_millis: u128, retention_millis: u128) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(base) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let remote_retention = retention_millis.max(REMOTE_MIN_RETENTION.as_millis());
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(p) = parse_millis(name) {
            let keep_for = if p.remote {
                remote_retention
            } else {
                retention_millis
            };
            if now_millis.saturating_sub(p.millis) > keep_for {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

/// Total size of the remote files (and their temp siblings) in `base`.
fn remote_bytes(base: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(base) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_str()
                .and_then(parse_millis)
                .is_some_and(|p| p.remote)
        })
        .filter_map(|e| e.metadata().ok())
        .fold(0u64, |acc, m| acc.saturating_add(m.len()))
}

fn save_remote_under(
    base: &Path,
    now_millis: u128,
    ext: RemoteExt,
    bytes: &[u8],
    retention: Duration,
    cap: u64,
) -> Result<PathBuf, SaveRemoteError> {
    if bytes.is_empty() {
        return Err(invalid("refusing to save an empty remote image").into());
    }
    if let Err(e) = prune_under(base, now_millis, retention.as_millis()) {
        tracing::warn!(error = %e, "failed to prune old paste images");
    }
    if remote_bytes(base) >= cap {
        return Err(SaveRemoteError::Full);
    }
    Ok(write_new(
        base,
        &name_for("remote", now_millis, ext.as_str()),
        bytes,
    )?)
}

fn delete_remote_under(base: &Path, path: &Path) {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    if !parse_millis(name).is_some_and(|p| p.remote) {
        return;
    }
    let Some(parent) = path.parent().and_then(|p| p.to_str()) else {
        return;
    };
    let inside = [base.to_path_buf(), crate::fspath::real_dir(base)]
        .iter()
        .filter_map(|b| b.to_str())
        .any(|b| ypath::same_path(parent, b));
    if !inside {
        return;
    }
    // A plain file only: never follow a link out of the folder.
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
        let _ = std::fs::remove_file(path);
    }
}

/// An `InvalidInput` error with `msg`, for the shape checks below.
fn invalid(msg: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidInput, msg)
}

/// Encode raw 8-bit RGBA pixels as a PNG in memory.
///
/// This is the half of the clipboard-image path that has no OS dependency, so
/// it lives here (with the rest of the `std`-only paste-image logic) rather
/// than next to the `arboard` call in `clipboard_image.rs` — that module is
/// `desktop`-gated and its tests never run on Linux CI, while these do.
///
/// Rejects a degenerate image rather than producing a technically-valid but
/// useless file: a 0×0 encode yields a small, well-formed PNG that would sail
/// straight past the emptiness check in [`save`].
pub fn encode_png_rgba(width: u32, height: u32, rgba: &[u8]) -> std::io::Result<Vec<u8>> {
    if width == 0 || height == 0 {
        return Err(invalid("clipboard image has zero width or height"));
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| invalid("clipboard image dimensions overflow"))?;
    if rgba.len() != expected {
        return Err(invalid(&format!(
            "clipboard image is {} bytes, expected {expected} for {width}x{height} RGBA",
            rgba.len()
        )));
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| std::io::Error::other(format!("png header: {e}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| std::io::Error::other(format!("png data: {e}")))?;
        writer
            .finish()
            .map_err(|e| std::io::Error::other(format!("png finish: {e}")))?;
    }
    Ok(out)
}

/// Prune old pasted images, then save `bytes` as a new `clip-<now>.png` under
/// the real OS paste-images directory, returning its absolute path. `retention`
/// is how long a pasted image is kept before it becomes eligible for pruning.
///
/// Empty input is an error, never a 0-byte file: the original bug here was the
/// webview's `navigator.clipboard.read()` handing over an empty `Uint8Array`,
/// which this function faithfully wrote to disk as a 0-byte `.png` whose path
/// was then typed into the shell. A caller with nothing to save must fail
/// loudly instead.
pub fn save(bytes: &[u8], retention: std::time::Duration) -> std::io::Result<PathBuf> {
    if bytes.is_empty() {
        return Err(invalid("refusing to save an empty paste image"));
    }
    let dir = paste_images_dir();
    let now_millis = now_millis();
    if let Err(e) = prune_under(&dir, now_millis, retention.as_millis()) {
        // A prune failure must never fail the user's paste — but it should
        // still be diagnosable, so log it instead of silently swallowing it.
        tracing::warn!(error = %e, "failed to prune old paste images");
    }
    save_under(&dir, now_millis, bytes)
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Save a phone upload (bytes already verified by `remote::upload_check`) as
/// `remote-<millis>-<hex>.<ext>` under the paste-images directory and return
/// its real path. Prunes first; fails with [`SaveRemoteError::Full`] while the
/// remote files on disk total [`REMOTE_DIR_CAP`] or more.
pub fn save_remote(
    bytes: &[u8],
    ext: RemoteExt,
    retention: Duration,
) -> Result<PathBuf, SaveRemoteError> {
    save_remote_under(
        &paste_images_dir(),
        now_millis(),
        ext,
        bytes,
        retention,
        REMOTE_DIR_CAP,
    )
}

/// Best-effort delete of a file [`save_remote`] returned. Only a plain file
/// directly inside the paste-images directory whose name is a remote name is
/// removed; anything else is ignored.
pub fn delete_remote(path: &Path) {
    delete_remote_under(&paste_images_dir(), path);
}

/// Prune old pasted images under the real OS paste-images directory without
/// saving a new one. Intended to be called once at app startup so images
/// left over from a previous session don't outlive `retention` just because
/// no new paste ever triggered the prune in `save`. Mirrors the prune half
/// of `save`.
pub fn prune(retention: std::time::Duration) -> std::io::Result<()> {
    prune_under(&paste_images_dir(), now_millis(), retention.as_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir() -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "ymux-paste-images-test-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&base).expect("mkdir");
        base
    }

    #[test]
    fn save_under_writes_png_and_returns_path() {
        let base = tempdir();
        let bytes = b"\x89PNG\r\n\x1a\nfake-png-bytes";
        let path = save_under(&base, 1234, bytes).expect("save_under should succeed");
        let name = path.file_name().and_then(|n| n.to_str()).unwrap();
        assert!(
            name.starts_with("clip-1234-") && name.ends_with(".png"),
            "{name}"
        );
        assert_eq!(name.len(), "clip-1234-".len() + 16 + ".png".len());
        assert_eq!(
            parse_millis(name),
            Some(Parsed {
                millis: 1234,
                remote: false
            })
        );
        assert!(path.exists());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// The returned path is the file system's final spelling (what an MSIX
    /// redirect resolves to), with no `\\?\` prefix to trip up a CLI.
    #[test]
    fn save_under_returns_the_final_path_without_verbatim_prefix() {
        let base = tempdir();
        let path = save_under(&base, 5678, b"x").expect("save_under should succeed");
        let canon = crate::fspath::strip_verbatim(&std::fs::canonicalize(&path).unwrap());
        assert_eq!(path, canon);
        assert!(!path.to_string_lossy().starts_with(r"\\?\"));
        assert!(path.is_absolute());
        let _ = std::fs::remove_dir_all(&base);
    }

    fn ms(p: Option<Parsed>) -> Option<(u128, bool)> {
        p.map(|p| (p.millis, p.remote))
    }

    #[test]
    fn parse_millis_reads_valid_and_rejects_other() {
        // Legacy and current names, png and jpg, with and without .tmp.
        assert_eq!(
            ms(parse_millis("clip-1710000000000.png")),
            Some((1710000000000, false))
        );
        assert_eq!(ms(parse_millis("clip-0.png")), Some((0, false)));
        assert_eq!(ms(parse_millis("clip-1000.png.tmp")), Some((1000, false)));
        assert_eq!(
            ms(parse_millis("clip-5-0123456789abcdef.png")),
            Some((5, false))
        );
        assert_eq!(
            ms(parse_millis("remote-7-0123456789abcdef.jpg")),
            Some((7, true))
        );
        assert_eq!(
            ms(parse_millis("remote-7-0123456789abcdef.png.tmp")),
            Some((7, true))
        );
        assert_eq!(ms(parse_millis("remote-7.jpg")), Some((7, true)));
        assert_eq!(parse_millis("clip-abc.png"), None);
        assert_eq!(parse_millis("clip-.png"), None);
        assert_eq!(parse_millis("clip--0123456789abcdef.png"), None);
        assert_eq!(
            parse_millis("clip-5-0123456789ABCDEF.png"),
            None,
            "upper hex"
        );
        assert_eq!(
            parse_millis("clip-5-0123456789abcde.png"),
            None,
            "short hex"
        );
        assert_eq!(parse_millis("clip-5-0123456789abcdeg.png"), None);
        assert_eq!(parse_millis("clip-5-0123456789abcdef-1.png"), None);
        assert_eq!(parse_millis("other-5.png"), None);
        assert_eq!(parse_millis("notes.txt"), None);
        assert_eq!(parse_millis("clip-123.txt"), None);
        assert_eq!(parse_millis("clip-123.gif"), None);
    }

    #[test]
    fn two_saves_in_one_millisecond_do_not_collide() {
        let base = tempdir();
        let a = save_under(&base, 77, b"a").unwrap();
        let b = save_under(&base, 77, b"b").unwrap();
        assert_ne!(a, b);
        assert_eq!(std::fs::read(&a).unwrap(), b"a");
        assert_eq!(std::fs::read(&b).unwrap(), b"b");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn write_new_refuses_a_held_temp_name() {
        let base = tempdir();
        write_new(&base, "clip-1-0123456789abcdef.png", b"first").unwrap();
        assert!(!base.join("clip-1-0123456789abcdef.png.tmp").exists());
        // A leftover tmp of the same name makes create_new fail, not clobber.
        std::fs::write(base.join("clip-2-0123456789abcdef.png.tmp"), b"held").unwrap();
        assert!(write_new(&base, "clip-2-0123456789abcdef.png", b"y").is_err());
        assert_eq!(
            std::fs::read(base.join("clip-2-0123456789abcdef.png.tmp")).unwrap(),
            b"held"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn saved_file_is_private_on_unix() {
        use std::os::unix::fs::PermissionsExt;
        let base = tempdir();
        let p = save_under(&base, 1, b"x").unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "mode {mode:o}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn prune_removes_old_keeps_recent() {
        let base = tempdir();
        let old = save_under(&base, 1000, b"old").expect("save old");
        let recent = save_under(&base, 9000, b"recent").expect("save recent");
        // now = 10000, retention = 2000ms: 10000-1000=9000 > 2000 (drop),
        // 10000-9000=1000 < 2000 (keep).
        prune_under(&base, 10_000, 2_000).expect("prune should succeed");
        assert!(!old.exists(), "old file should be pruned");
        assert!(recent.exists(), "recent file should remain");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn prune_removes_legacy_names_and_jpg() {
        let base = tempdir();
        for n in [
            "clip-1000.png",
            "clip-1000.png.tmp",
            "clip-1000-0123456789abcdef.png",
            "clip-1000-0123456789abcdef.jpg",
        ] {
            std::fs::write(base.join(n), b"x").unwrap();
        }
        prune_under(&base, 10_000, 2_000).unwrap();
        assert_eq!(std::fs::read_dir(&base).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn remote_files_keep_at_least_an_hour() {
        let base = tempdir();
        let hour = REMOTE_MIN_RETENTION.as_millis();
        let r_young = base.join("remote-1000-0123456789abcdef.jpg");
        let r_old = base.join("remote-1000-fedcba9876543210.png");
        let r_tmp = base.join("remote-1000-fedcba9876543210.png.tmp");
        let c = base.join("clip-1000-0123456789abcdef.png");
        for p in [&r_young, &r_old, &r_tmp, &c] {
            std::fs::write(p, b"x").unwrap();
        }
        // 30 minutes later with a 1 s retention: only the clip goes.
        prune_under(&base, 1000 + hour / 2, 1_000).unwrap();
        assert!(r_young.exists() && r_old.exists() && r_tmp.exists());
        assert!(!c.exists());
        // Past the hour all remote files go.
        prune_under(&base, 1000 + hour + 1, 1_000).unwrap();
        assert!(!r_young.exists() && !r_old.exists() && !r_tmp.exists());
        // A retention longer than the minimum wins.
        std::fs::write(&r_young, b"x").unwrap();
        prune_under(&base, 1000 + hour + 1, hour * 3).unwrap();
        assert!(r_young.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn save_remote_names_and_contents() {
        let base = tempdir();
        let d = Duration::from_secs(60);
        let p = save_remote_under(&base, 42, RemoteExt::Jpg, b"jpgbytes", d, 1 << 20).unwrap();
        let name = p.file_name().and_then(|n| n.to_str()).unwrap();
        assert!(
            name.starts_with("remote-42-") && name.ends_with(".jpg"),
            "{name}"
        );
        assert_eq!(std::fs::read(&p).unwrap(), b"jpgbytes");
        let q = save_remote_under(&base, 42, RemoteExt::Png, b"p", d, 1 << 20).unwrap();
        assert!(q.to_str().unwrap().ends_with(".png"));
        assert_ne!(p, q);
        assert!(matches!(
            save_remote_under(&base, 42, RemoteExt::Png, b"", d, 1 << 20),
            Err(SaveRemoteError::Io(_))
        ));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn save_remote_refuses_when_remote_files_reach_the_cap() {
        let base = tempdir();
        let d = Duration::from_secs(60);
        save_remote_under(&base, 1, RemoteExt::Png, &[0u8; 100], d, 150).unwrap();
        // 100 < 150: still room.
        save_remote_under(&base, 1, RemoteExt::Png, &[0u8; 100], d, 150).unwrap();
        // 200 >= 150: full.
        assert!(matches!(
            save_remote_under(&base, 1, RemoteExt::Png, b"x", d, 150),
            Err(SaveRemoteError::Full)
        ));
        // Clip files do not count towards the cap.
        let base2 = tempdir();
        std::fs::write(base2.join("clip-1-0123456789abcdef.png"), [0u8; 500]).unwrap();
        save_remote_under(&base2, 1, RemoteExt::Png, b"x", d, 150).unwrap();
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&base2);
    }

    #[test]
    fn delete_remote_removes_only_remote_files_in_the_folder() {
        let base = tempdir();
        let d = Duration::from_secs(60);
        let r = save_remote_under(&base, 5, RemoteExt::Jpg, b"x", d, 1 << 20).unwrap();
        let c = save_under(&base, 5, b"x").unwrap();
        let other = base.join("notes.txt");
        std::fs::write(&other, b"x").unwrap();
        delete_remote_under(&base, &c);
        delete_remote_under(&base, &other);
        assert!(c.exists() && other.exists(), "foreign names are kept");
        // A remote-named file outside the folder is kept.
        let outside = tempdir();
        let foreign = outside.join("remote-5-0123456789abcdef.png");
        std::fs::write(&foreign, b"x").unwrap();
        delete_remote_under(&base, &foreign);
        assert!(foreign.exists());
        // A remote-named file in a subfolder is kept.
        let sub = base.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let nested = sub.join("remote-5-0123456789abcdef.png");
        std::fs::write(&nested, b"x").unwrap();
        delete_remote_under(&base, &nested);
        assert!(nested.exists());
        delete_remote_under(&base, &r);
        assert!(!r.exists());
        // Deleting a missing file is silent.
        delete_remote_under(&base, &r);
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn prune_ignores_non_clip_files() {
        let base = tempdir();
        std::fs::write(base.join("keepme.txt"), b"x").unwrap();
        save_under(&base, 1000, b"old").expect("save old");
        prune_under(&base, 10_000, 2_000).expect("prune should succeed");
        assert!(
            base.join("keepme.txt").exists(),
            "unrelated files must be left alone"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn prune_reclaims_stale_tmp_but_not_unrelated_files() {
        let base = tempdir();
        std::fs::write(base.join("keepme.txt"), b"x").unwrap();
        // Simulate a crash between save_under's write and rename: a stale
        // orphaned tmp file with an old embedded timestamp.
        std::fs::write(base.join("clip-1000-0123456789abcdef.png.tmp"), b"orphan").unwrap();
        prune_under(&base, 10_000, 2_000).expect("prune should succeed");
        assert!(
            !base.join("clip-1000-0123456789abcdef.png.tmp").exists(),
            "stale orphaned .tmp file should be reclaimed"
        );
        assert!(
            base.join("keepme.txt").exists(),
            "unrelated files must still be left alone"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn save_rejects_empty_bytes() {
        // The 0-byte-PNG bug: an empty payload must be an error, and must not
        // create a file. `save` checks before it touches the filesystem, so
        // this is safe to call against the real paste-images dir.
        let err = save(&[], std::time::Duration::from_secs(60))
            .expect_err("empty input must be rejected");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
    }

    #[test]
    fn encode_png_rgba_rejects_degenerate_images() {
        assert_eq!(
            encode_png_rgba(0, 0, &[]).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput,
            "0x0 would encode to a valid-but-useless PNG"
        );
        assert_eq!(
            encode_png_rgba(2, 0, &[]).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput
        );
        assert_eq!(
            encode_png_rgba(2, 2, &[0u8; 8]).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput,
            "2x2 RGBA needs 16 bytes"
        );
    }

    #[test]
    fn encode_png_rgba_round_trips_through_save() {
        // A tiny generated image, not the real clipboard: clipboard access
        // needs a desktop session, so the OS half is covered by the #[ignore]d
        // test in `clipboard_image.rs` instead.
        let base = tempdir();
        #[rustfmt::skip]
        let rgba: [u8; 16] = [
            255, 0, 0, 255,    0, 255, 0, 255,
            0, 0, 255, 128,    9, 9, 9, 0,
        ];
        let png_bytes = encode_png_rgba(2, 2, &rgba).expect("encode");
        assert!(!png_bytes.is_empty());
        assert_eq!(&png_bytes[..8], b"\x89PNG\r\n\x1a\n", "PNG signature");

        let path = save_under(&base, 4242, &png_bytes).expect("save");
        let on_disk = std::fs::read(&path).expect("read back");
        assert_eq!(on_disk, png_bytes);

        let decoder = png::Decoder::new(std::fs::File::open(&path).unwrap());
        let mut reader = decoder.read_info().expect("decode header");
        let info = reader.info().clone();
        assert_eq!((info.width, info.height), (2, 2));
        assert_eq!(info.color_type, png::ColorType::Rgba);
        assert_eq!(info.bit_depth, png::BitDepth::Eight);
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let frame = reader.next_frame(&mut buf).expect("decode pixels");
        assert_eq!(
            &buf[..frame.buffer_size()],
            &rgba[..],
            "pixels must survive the round trip, alpha included"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn prune_keeps_file_exactly_at_retention_boundary() {
        let base = tempdir();
        // now - millis == retention_millis exactly: the strict `>` check
        // means this is NOT yet past retention, so it must be kept.
        let p = save_under(&base, 8_000, b"boundary").expect("save boundary");
        prune_under(&base, 10_000, 2_000).expect("prune should succeed");
        assert!(
            p.exists(),
            "file exactly at the retention boundary should be kept"
        );
        let _ = std::fs::remove_dir_all(&base);
    }
}
