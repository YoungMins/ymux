//! Pictures a paired phone attaches to a `prompt` (CLAUDE.md rule 19,
//! PROTOCOL.md section 5.2 "Uploads"). Pure: the staging table, its limits and
//! the finished-handle table, with the clock passed in; no I/O except
//! [`finish`], which the runtime calls with no lock held.
//!
//! A picture arrives in 32 KiB parts, appended in order into memory keyed by
//! (device id, upload id). The last part completes it: the engine hands the
//! whole thing to [`finish`] (hash, length, `upload_check`, save), and the
//! result becomes a *handle* one `prompt` may use. Nothing here is persisted.

use std::collections::HashMap;
use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::upload_check::{self, Kind};
use crate::paste_images::{self, RemoteExt, SaveRemoteError};

/// Every part but the last holds exactly this many bytes.
pub const PART_BYTES: usize = 32_768;
/// Largest picture a device may send.
pub const SIZE_MAX: u64 = 8 * 1024 * 1024;
/// Largest `idx` (256 parts of 32 KiB make 8 MiB).
pub const IDX_MAX: u64 = 255;
/// Most pictures one `prompt` may carry.
pub const IMAGES_PER_PROMPT: usize = 4;

/// Accepted parts per device within a second; more is `busy`.
pub const PARTS_PER_SECOND: usize = 12;
pub const STAGING_PER_DEVICE: usize = 4;
pub const STAGING_TOTAL: usize = 8;
/// Bytes reserved by the declared `size` of uploads in progress.
pub const RESERVED_PER_DEVICE: u64 = 16 * 1024 * 1024;
pub const RESERVED_TOTAL: u64 = 32 * 1024 * 1024;
/// An upload is dropped after this long without a part, and after this long in all.
pub const IDLE_MS: u64 = 120_000;
pub const ABSOLUTE_MS: u64 = 10 * 60_000;
/// Finished, unused handles one device may hold, and how long each lives.
pub const HANDLES_PER_DEVICE: usize = 16;
pub const HANDLE_TTL_MS: u64 = 30 * 60_000;
/// Completed uploads per device over a rolling hour.
pub const HOUR_MS: u64 = 60 * 60_000;
pub const HOUR_FILES: usize = 60;
pub const HOUR_BYTES: u64 = 64 * 1024 * 1024;

/// How many parts a picture of `size` bytes has.
pub fn parts(size: u64) -> u64 {
    size.div_ceil(PART_BYTES as u64)
}

/// An upload id: 16 to 32 chars of `[A-Za-z0-9_-]`.
pub fn is_upload_id(s: &str) -> bool {
    (16..=32).contains(&s.len())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Bytes shared by reference, whose `Debug` shows the size and nothing else
/// (a picture must never reach a log).
#[derive(Clone)]
pub struct Blob(pub Arc<Vec<u8>>);

impl Blob {
    pub fn new(v: Vec<u8>) -> Self {
        Blob(Arc::new(v))
    }
}

impl fmt::Debug for Blob {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Blob({} bytes)", self.0.len())
    }
}

impl PartialEq for Blob {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0) || self.0 == other.0
    }
}

/// What a finished, accepted picture is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Saved {
    pub path: PathBuf,
    pub kind: Kind,
    pub width: u32,
    pub height: u32,
}

impl Saved {
    pub fn mime(&self) -> &'static str {
        match self.kind {
            Kind::Jpeg => "image/jpeg",
            Kind::Png => "image/png",
        }
    }
}

/// What checking and saving a completed upload came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Saved(Saved),
    /// Bad hash or length, or not an accepted picture.
    Invalid,
    /// The paste-images folder is at its cap.
    Full,
    /// A disk error.
    Failed,
}

/// Verify the hash and length, check the file itself and save the rebuilt
/// bytes. Blocking disk work: the runtime calls it with no lock held.
pub fn finish(bytes: &[u8], size: u64, sha: &[u8; 32], retention: Duration) -> Outcome {
    if bytes.len() as u64 != size || Sha256::digest(bytes).as_slice() != sha {
        return Outcome::Invalid;
    }
    let Ok(checked) = upload_check::check(bytes) else {
        return Outcome::Invalid;
    };
    let ext = match checked.kind {
        Kind::Jpeg => RemoteExt::Jpg,
        Kind::Png => RemoteExt::Png,
    };
    match paste_images::save_remote(&checked.bytes, ext, retention) {
        Ok(path) => Outcome::Saved(Saved {
            path,
            kind: checked.kind,
            width: checked.width,
            height: checked.height,
        }),
        Err(SaveRemoteError::Full) => Outcome::Full,
        Err(SaveRemoteError::Io(_)) => Outcome::Failed,
    }
}

/// What the desktop answers one `upload` part.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    More(u32),
    Done {
        mime: &'static str,
        width: u32,
        height: u32,
    },
    Off,
    Full,
    Invalid,
    Gone,
}

impl Answer {
    /// The reply `data`.
    pub fn data(&self) -> Value {
        match self {
            Answer::More(next) => json!({"result": "more", "next": next}),
            Answer::Done {
                mime,
                width,
                height,
            } => json!({"result": "done", "type": mime, "width": width, "height": height}),
            Answer::Off => json!({"result": "off"}),
            Answer::Full => json!({"result": "full"}),
            Answer::Invalid => json!({"result": "invalid"}),
            Answer::Gone => json!({"result": "gone"}),
        }
    }

    /// The same, as the code the audit counts it under.
    pub fn code(&self) -> &'static str {
        match self {
            Answer::More(_) => "more",
            Answer::Done { .. } => "done",
            Answer::Off => "off",
            Answer::Full => "full",
            Answer::Invalid => "invalid",
            Answer::Gone => "gone",
        }
    }
}

/// One validated part (the proto layer checked the shape and the length).
#[derive(Debug, Clone, Copy)]
pub struct Part<'a> {
    pub upload: &'a str,
    pub idx: u32,
    pub size: u64,
    pub sha: &'a [u8; 32],
    pub data: &'a [u8],
}

/// What [`Uploads::part`] decided.
#[derive(Debug)]
pub enum Step {
    Reply(Answer),
    /// The last part arrived: check and save these bytes.
    Complete(Blob),
    /// No room to complete now (or the upload is being finished): `busy`.
    Busy,
}

struct Stage {
    size: u64,
    sha: [u8; 32],
    next: u32,
    data: Vec<u8>,
    /// Set when the last part arrived: the whole picture, until the save
    /// result comes back. The only copy lives here, never only in an `Out`.
    finishing: Option<Arc<Vec<u8>>>,
    created: u64,
    touched: u64,
    /// Which staging this is: a newer one under the same key has another.
    gen: u64,
}

impl fmt::Debug for Stage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Stage {{ size: {}, next: {}, held: {} }}",
            self.size,
            self.next,
            self.data.len()
        )
    }
}

struct Handle {
    saved: Saved,
    size: u64,
    sha: [u8; 32],
    created: u64,
    /// A `prompt` that names it is in flight.
    reserved: bool,
}

impl fmt::Debug for Handle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Handle {{ size: {}, reserved: {} }}",
            self.size, self.reserved
        )
    }
}

type Key = (String, String);

fn key(device: &str, id: &str) -> Key {
    (device.to_string(), id.to_string())
}

#[derive(Debug, Default)]
pub struct Uploads {
    stages: HashMap<Key, Stage>,
    handles: HashMap<Key, Handle>,
    /// device -> (finished at, size) of its uploads in the last hour.
    hour: HashMap<String, Vec<(u64, u64)>>,
    next_gen: u64,
}

impl Uploads {
    #[cfg(test)]
    pub fn stage_count(&self) -> usize {
        self.stages.len()
    }

    #[cfg(test)]
    pub fn handle_count(&self) -> usize {
        self.handles.len()
    }

    #[cfg(test)]
    pub fn is_reserved(&self, device: &str, id: &str) -> bool {
        self.handles
            .get(&key(device, id))
            .is_some_and(|h| h.reserved)
    }

    /// Drop what is stale; the paths of expired unused handles are returned
    /// (their files are deleted by the caller).
    pub fn expire(&mut self, now: u64) -> Vec<PathBuf> {
        self.stages.retain(|_, s| {
            now.saturating_sub(s.touched) < IDLE_MS && now.saturating_sub(s.created) < ABSOLUTE_MS
        });
        let mut gone = Vec::new();
        self.handles.retain(|_, h| {
            let alive = h.reserved || now.saturating_sub(h.created) < HANDLE_TTL_MS;
            if !alive {
                gone.push(h.saved.path.clone());
            }
            alive
        });
        gone
    }

    /// Everything one device has staged, and its unused handles. Reserved
    /// handles stay: their prompt is in flight and settles them.
    pub fn drop_device(&mut self, device: &str) -> Vec<PathBuf> {
        self.stages.retain(|(d, _), _| d != device);
        self.hour.remove(device);
        let mut gone = Vec::new();
        self.handles.retain(|(d, _), h| {
            let drop = d == device && !h.reserved;
            if drop {
                gone.push(h.saved.path.clone());
            }
            !drop
        });
        gone
    }

    /// Everything of everyone (the switch went off).
    pub fn drop_all(&mut self) -> Vec<PathBuf> {
        self.stages.clear();
        self.hour.clear();
        let mut gone = Vec::new();
        self.handles.retain(|_, h| {
            if !h.reserved {
                gone.push(h.saved.path.clone());
            }
            h.reserved
        });
        gone
    }

    /// Every file the table still holds, reserved handles included, and the
    /// table emptied (the link is going away; nobody will settle them).
    pub fn drain_all(&mut self) -> Vec<PathBuf> {
        self.stages.clear();
        self.hour.clear();
        self.handles.drain().map(|(_, h)| h.saved.path).collect()
    }

    fn can_start(&mut self, now: u64, device: &str, size: u64) -> bool {
        let mine = self.stages.iter().filter(|((d, _), _)| d == device);
        let (my_count, my_bytes) = mine.fold((0usize, 0u64), |(n, b), (_, s)| (n + 1, b + s.size));
        let total_bytes: u64 = self.stages.values().map(|s| s.size).sum();
        if my_count >= STAGING_PER_DEVICE
            || self.stages.len() >= STAGING_TOTAL
            || my_bytes + size > RESERVED_PER_DEVICE
            || total_bytes + size > RESERVED_TOTAL
        {
            return false;
        }
        // Uploads in progress will become handles and hourly files: count
        // them at their declared size, or many started at once pass the check.
        let my_handles = self.handles.keys().filter(|(d, _)| d == device).count();
        if my_handles + my_count >= HANDLES_PER_DEVICE {
            return false;
        }
        let h = self.hour.entry(device.to_string()).or_default();
        h.retain(|(t, _)| now.saturating_sub(*t) < HOUR_MS);
        h.len() + my_count < HOUR_FILES
            && h.iter().map(|(_, b)| *b).sum::<u64>() + my_bytes + size <= HOUR_BYTES
    }

    /// The staging id of `(device, id)`, `0` when there is none.
    pub fn stage_gen(&self, device: &str, id: &str) -> u64 {
        self.stages.get(&key(device, id)).map_or(0, |s| s.gen)
    }

    /// One part from `device`. `room` says whether the engine could take an
    /// in-flight slot for a completion right now.
    pub fn part(&mut self, now: u64, device: &str, p: &Part<'_>, room: bool) -> Step {
        let k = key(device, p.upload);
        if let Some(h) = self.handles.get(&k) {
            return Step::Reply(if h.size == p.size && h.sha == *p.sha {
                done(&h.saved)
            } else {
                Answer::Invalid
            });
        }
        let last = (parts(p.size) - 1) as u32;
        match self.stages.get(&k) {
            None => {
                if p.idx > 0 {
                    return Step::Reply(Answer::Gone);
                }
                if !self.can_start(now, device, p.size) {
                    return Step::Reply(Answer::Full);
                }
                if p.idx == last && !room {
                    return Step::Busy;
                }
                self.next_gen += 1;
                self.stages.insert(
                    k.clone(),
                    Stage {
                        size: p.size,
                        sha: *p.sha,
                        next: 0,
                        data: Vec::new(),
                        finishing: None,
                        created: now,
                        touched: now,
                        gen: self.next_gen,
                    },
                );
            }
            // Being saved: whatever arrives is busy, and the staging stays
            // for the save's result (removing it here would let a newer one
            // take its key).
            Some(s) if s.finishing.is_some() => return Step::Busy,
            Some(s) if s.size != p.size || s.sha != *p.sha => {
                self.stages.remove(&k);
                return Step::Reply(Answer::Invalid);
            }
            Some(_) => {}
        }
        let Some(s) = self.stages.get_mut(&k) else {
            return Step::Reply(Answer::Gone);
        };
        s.touched = now;
        if p.idx != s.next {
            // A part already held, or one that skips ahead: nothing stored.
            return Step::Reply(Answer::More(s.next));
        }
        if p.idx == last && !room {
            return Step::Busy;
        }
        // Grow by doubling but never past the declared size: the capacity
        // held is bounded by what the reservation counted.
        let want = s.data.len() + p.data.len();
        if s.data.capacity() < want {
            let target = (s.data.capacity() * 2)
                .max(want)
                .min(s.size as usize)
                .max(want);
            s.data.reserve_exact(target - s.data.len());
        }
        s.data.extend_from_slice(p.data);
        s.next += 1;
        if p.idx != last {
            return Step::Reply(Answer::More(s.next));
        }
        let whole = Arc::new(std::mem::take(&mut s.data));
        s.finishing = Some(whole.clone());
        Step::Complete(Blob(whole))
    }

    /// The save of a completed upload came back accepted. `None` when the
    /// upload is gone meanwhile (the caller deletes the file).
    /// `stage` is the staging that was completed ([`Uploads::stage_gen`]); a
    /// newer one under the same key is not touched.
    pub fn finished(
        &mut self,
        now: u64,
        device: &str,
        id: &str,
        stage: u64,
        saved: Saved,
    ) -> Option<Answer> {
        let k = key(device, id);
        if !self
            .stages
            .get(&k)
            .is_some_and(|s| s.gen == stage && s.finishing.is_some())
        {
            return None;
        }
        let s = self.stages.remove(&k)?;
        let ans = done(&saved);
        self.hour
            .entry(device.to_string())
            .or_default()
            .push((now, s.size));
        self.handles.insert(
            key(device, id),
            Handle {
                saved,
                size: s.size,
                sha: s.sha,
                created: now,
                reserved: false,
            },
        );
        Some(ans)
    }

    /// The save failed or the picture was refused: the staging goes.
    /// Only the staging `stage` names goes; a newer one stays.
    pub fn failed(&mut self, device: &str, id: &str, stage: u64) {
        let k = key(device, id);
        if self.stages.get(&k).is_some_and(|s| s.gen == stage) {
            self.stages.remove(&k);
        }
    }

    /// Reserve every id for one prompt, all or nothing. `None` when any is not
    /// a finished, unused handle of `device`; otherwise their real paths.
    pub fn reserve(&mut self, device: &str, ids: &[String]) -> Option<Vec<PathBuf>> {
        let ok = ids.iter().all(|i| {
            self.handles
                .get(&key(device, i))
                .is_some_and(|h| !h.reserved)
        });
        if !ok {
            return None;
        }
        let mut paths = Vec::with_capacity(ids.len());
        for i in ids {
            if let Some(h) = self.handles.get_mut(&key(device, i)) {
                h.reserved = true;
                paths.push(h.saved.path.clone());
            }
        }
        Some(paths)
    }

    /// The prompt did not reach the pane: usable again.
    pub fn release(&mut self, device: &str, ids: &[String]) {
        for i in ids {
            if let Some(h) = self.handles.get_mut(&key(device, i)) {
                h.reserved = false;
            }
        }
    }

    /// The prompt was (or may have been) delivered: spent. The file stays; the
    /// agent reads it later and the folder's retention prunes it. The paths of
    /// the handles removed are returned, for a caller that wants them gone.
    pub fn consume(&mut self, device: &str, ids: &[String]) -> Vec<PathBuf> {
        ids.iter()
            .filter_map(|i| self.handles.remove(&key(device, i)))
            .map(|h| h.saved.path)
            .collect()
    }
}

fn done(s: &Saved) -> Answer {
    Answer::Done {
        mime: s.mime(),
        width: s.width,
        height: s.height,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const D: &str = "dev-1";
    const E: &str = "dev-2";
    const ID: &str = "abcdefghijklmnop";
    const SHA: [u8; 32] = [9; 32];

    fn part<'a>(id: &'a str, idx: u32, size: u64, data: &'a [u8]) -> Part<'a> {
        Part {
            upload: id,
            idx,
            size,
            sha: &SHA,
            data,
        }
    }

    fn chunk(n: usize) -> Vec<u8> {
        vec![1; n]
    }

    fn saved() -> Saved {
        Saved {
            path: PathBuf::from("/x/remote-1.png"),
            kind: Kind::Png,
            width: 4,
            height: 3,
        }
    }

    fn more(s: Step) -> u32 {
        match s {
            Step::Reply(Answer::More(n)) => n,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn id_and_part_arithmetic() {
        assert!(is_upload_id("abcdefghijklmnop"));
        assert!(!is_upload_id("short"));
        assert!(!is_upload_id(&"a".repeat(33)));
        assert!(!is_upload_id("abcdefghijklmno!"));
        assert_eq!(parts(1), 1);
        assert_eq!(parts(32_768), 1);
        assert_eq!(parts(32_769), 2);
        assert_eq!(parts(SIZE_MAX), 256);
    }

    #[test]
    fn parts_append_in_order_and_the_last_completes() {
        let mut u = Uploads::default();
        let size = 2 * PART_BYTES as u64 + 5;
        let c = chunk(PART_BYTES);
        assert_eq!(more(u.part(0, D, &part(ID, 0, size, &c), true)), 1);
        assert_eq!(more(u.part(1, D, &part(ID, 1, size, &c), true)), 2);
        let last = chunk(5);
        let Step::Complete(b) = u.part(2, D, &part(ID, 2, size, &last), true) else {
            panic!("completes")
        };
        assert_eq!(b.0.len() as u64, size);
        // The only copy is in the table until the save is back.
        assert_eq!(u.stage_count(), 1);
        let ans = {
            let g = u.stage_gen(D, ID);
            u.finished(3, D, ID, g, saved())
        }
        .expect("known");
        assert_eq!(ans.code(), "done");
        assert_eq!((u.stage_count(), u.handle_count()), (0, 1));
    }

    #[test]
    fn a_duplicate_is_ignored_and_a_gap_stores_nothing() {
        let mut u = Uploads::default();
        let size = 3 * PART_BYTES as u64;
        let c = chunk(PART_BYTES);
        assert_eq!(more(u.part(0, D, &part(ID, 0, size, &c), true)), 1);
        // Duplicate of part 0.
        assert_eq!(more(u.part(0, D, &part(ID, 0, size, &c), true)), 1);
        // Part 2 before part 1.
        assert_eq!(more(u.part(0, D, &part(ID, 2, size, &c), true)), 1);
        assert_eq!(more(u.part(0, D, &part(ID, 1, size, &c), true)), 2);
        let Step::Complete(b) = u.part(0, D, &part(ID, 2, size, &c), true) else {
            panic!()
        };
        assert_eq!(b.0.len() as u64, size);
    }

    #[test]
    fn a_part_without_a_start_is_gone_and_a_changed_size_or_hash_is_invalid() {
        let mut u = Uploads::default();
        let size = 2 * PART_BYTES as u64;
        let c = chunk(PART_BYTES);
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Reply(Answer::Gone)
        ));
        u.part(0, D, &part(ID, 0, size, &c), true);
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size + 1, &c), true),
            Step::Reply(Answer::Invalid)
        ));
        // The staging was dropped.
        assert_eq!(u.stage_count(), 0);
        u.part(0, D, &part(ID, 0, size, &c), true);
        let other = [8u8; 32];
        let p = Part {
            sha: &other,
            ..part(ID, 1, size, &c)
        };
        assert!(matches!(
            u.part(0, D, &p, true),
            Step::Reply(Answer::Invalid)
        ));
    }

    #[test]
    fn a_finished_handle_answers_done_again_and_is_per_device() {
        let mut u = Uploads::default();
        let c = chunk(10);
        assert!(matches!(
            u.part(0, D, &part(ID, 0, 10, &c), true),
            Step::Complete(_)
        ));
        let g = u.stage_gen(D, ID);
        u.finished(1, D, ID, g, saved());
        assert!(matches!(
            u.part(2, D, &part(ID, 0, 10, &c), true),
            Step::Reply(Answer::Done { .. })
        ));
        // Another device's namespace is its own: nothing started there.
        assert!(matches!(
            u.part(2, E, &part(ID, 1, 40_000, &c), true),
            Step::Reply(Answer::Gone)
        ));
        // Same id, other bytes: refused, the handle stays.
        assert!(matches!(
            u.part(2, D, &part(ID, 0, 11, &chunk(11)), true),
            Step::Reply(Answer::Invalid)
        ));
        assert_eq!(u.handle_count(), 1);
    }

    #[test]
    fn no_room_for_the_completion_is_busy_and_stores_nothing() {
        let mut u = Uploads::default();
        let c = chunk(10);
        assert!(matches!(
            u.part(0, D, &part(ID, 0, 10, &c), false),
            Step::Busy
        ));
        assert_eq!(u.stage_count(), 0);
        // Mid-way: the last part is refused without being appended.
        let size = PART_BYTES as u64 + 10;
        u.part(0, D, &part(ID, 0, size, &chunk(PART_BYTES)), true);
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), false),
            Step::Busy
        ));
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Complete(_)
        ));
        // While finishing, anything is busy.
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Busy
        ));
    }

    #[test]
    fn staging_limits_per_device_and_in_all() {
        let mut u = Uploads::default();
        let c = chunk(PART_BYTES);
        let size = 2 * PART_BYTES as u64;
        for n in 0..STAGING_PER_DEVICE {
            let id = format!("upload-number-{n:04}");
            u.part(0, D, &part(&id, 0, size, &c), true);
        }
        assert!(matches!(
            u.part(0, D, &part("upload-number-9999", 0, size, &c), true),
            Step::Reply(Answer::Full)
        ));
        // Other devices fill the total of 8.
        for n in 0..STAGING_TOTAL - STAGING_PER_DEVICE {
            let id = format!("other-number-{n:05}");
            assert_eq!(more(u.part(0, E, &part(&id, 0, size, &c), true)), 1);
        }
        assert!(matches!(
            u.part(0, "dev-3", &part("third-device-id-01", 0, size, &c), true),
            Step::Reply(Answer::Full)
        ));
    }

    #[test]
    fn reserved_bytes_are_by_declared_size() {
        let mut u = Uploads::default();
        let c = chunk(PART_BYTES);
        let big = SIZE_MAX;
        assert_eq!(
            more(u.part(0, D, &part("aaaaaaaaaaaaaaaa", 0, big, &c), true)),
            1
        );
        assert_eq!(
            more(u.part(0, D, &part("bbbbbbbbbbbbbbbb", 0, big, &c), true)),
            1
        );
        // 16 MiB is this device's share.
        assert!(matches!(
            u.part(
                0,
                D,
                &part("cccccccccccccccc", 0, 1 + PART_BYTES as u64, &c),
                true
            ),
            Step::Reply(Answer::Full)
        ));
        assert_eq!(
            more(u.part(0, E, &part("dddddddddddddddd", 0, big, &c), true)),
            1
        );
        assert_eq!(
            more(u.part(0, E, &part("eeeeeeeeeeeeeeee", 0, big, &c), true)),
            1
        );
        // 32 MiB in all.
        assert!(matches!(
            u.part(
                0,
                "dev-3",
                &part("ffffffffffffffff", 0, PART_BYTES as u64 + 1, &c),
                true
            ),
            Step::Reply(Answer::Full)
        ));
        // Held memory is what arrived, not what was declared.
        assert_eq!(
            u.stages.values().map(|s| s.data.len()).sum::<usize>(),
            4 * PART_BYTES
        );
    }

    #[test]
    fn staging_expires_idle_and_absolute() {
        let mut u = Uploads::default();
        let size = 3 * PART_BYTES as u64;
        let c = chunk(PART_BYTES);
        u.part(0, D, &part(ID, 0, size, &c), true);
        u.expire(IDLE_MS - 1);
        assert_eq!(u.stage_count(), 1);
        // A part refreshes the idle clock.
        u.part(IDLE_MS - 1, D, &part(ID, 1, size, &c), true);
        u.expire(IDLE_MS + 5);
        assert_eq!(u.stage_count(), 1);
        u.expire(IDLE_MS - 1 + IDLE_MS);
        assert_eq!(u.stage_count(), 0);
        // Absolute: keeps getting parts, still dropped at 10 minutes.
        u.part(0, D, &part(ID, 0, size, &c), true);
        u.part(ABSOLUTE_MS - 1, D, &part(ID, 1, size, &c), true);
        u.expire(ABSOLUTE_MS);
        assert_eq!(u.stage_count(), 0);
        // Expired: part 1 is gone.
        assert!(matches!(
            u.part(ABSOLUTE_MS, D, &part(ID, 1, size, &c), true),
            Step::Reply(Answer::Gone)
        ));
    }

    fn handle(u: &mut Uploads, dev: &str, id: &str, now: u64) {
        let c = chunk(10);
        assert!(matches!(
            u.part(now, dev, &part(id, 0, 10, &c), true),
            Step::Complete(_)
        ));
        let mut s = saved();
        s.path = PathBuf::from(format!("/x/{id}.png"));
        let g = u.stage_gen(dev, id);
        u.finished(now, dev, id, g, s).unwrap();
    }

    #[test]
    fn handles_expire_after_thirty_minutes_unless_reserved() {
        let mut u = Uploads::default();
        handle(&mut u, D, ID, 0);
        handle(&mut u, D, "bbbbbbbbbbbbbbbb", 0);
        u.reserve(D, &["bbbbbbbbbbbbbbbb".to_string()]).unwrap();
        assert!(u.expire(HANDLE_TTL_MS - 1).is_empty());
        let gone = u.expire(HANDLE_TTL_MS);
        assert_eq!(gone, vec![PathBuf::from("/x/abcdefghijklmnop.png")]);
        assert_eq!(u.handle_count(), 1);
    }

    #[test]
    fn handle_count_and_hourly_limits() {
        let mut u = Uploads::default();
        for n in 0..HANDLES_PER_DEVICE {
            handle(&mut u, D, &format!("handle-number-{n:04}"), 0);
        }
        assert!(matches!(
            u.part(0, D, &part("handle-number-9999", 0, 10, &chunk(10)), true),
            Step::Reply(Answer::Full)
        ));
        // 60 files an hour: consume as we go so the handle cap is not the limit.
        let mut u = Uploads::default();
        for n in 0..HOUR_FILES {
            let id = format!("hourly-number-{n:04}");
            handle(&mut u, D, &id, n as u64);
            u.consume(D, &[id]);
        }
        assert!(matches!(
            u.part(100, D, &part("hourly-number-9999", 0, 10, &chunk(10)), true),
            Step::Reply(Answer::Full)
        ));
        // An hour later it is allowed again.
        assert!(matches!(
            u.part(
                HOUR_MS + 100,
                D,
                &part("hourly-number-9999", 0, 10, &chunk(10)),
                true
            ),
            Step::Complete(_)
        ));
        // Bytes: 8 x 8 MiB = 64 MiB, a ninth is over.
        let mut u = Uploads::default();
        for n in 0..8 {
            let id = format!("bytes-number-{n:05}");
            // Mark it as the last part having arrived (the save is not run here).
            let c = chunk(PART_BYTES);
            u.part(0, D, &part(&id, 0, SIZE_MAX, &c), true);
            u.stages.get_mut(&key(D, &id)).unwrap().finishing = Some(Arc::new(vec![]));
            let g = u.stage_gen(D, &id);
            u.finished(0, D, &id, g, saved()).unwrap();
            u.consume(D, &[id]);
        }
        assert!(matches!(
            u.part(1, D, &part("bytes-number-9999", 0, 10, &chunk(10)), true),
            Step::Reply(Answer::Full)
        ));
    }

    #[test]
    fn reserve_is_all_or_nothing_and_single_use() {
        let mut u = Uploads::default();
        handle(&mut u, D, ID, 0);
        let ids = vec![ID.to_string(), "zzzzzzzzzzzzzzzz".to_string()];
        assert!(u.reserve(D, &ids).is_none());
        assert!(!u.is_reserved(D, ID));
        assert!(u.reserve(E, &ids[..1]).is_none(), "another device's id");
        let p = u.reserve(D, &ids[..1]).unwrap();
        assert_eq!(p, vec![PathBuf::from("/x/abcdefghijklmnop.png")]);
        assert!(u.reserve(D, &ids[..1]).is_none(), "already reserved");
        u.release(D, &ids[..1]);
        assert!(!u.is_reserved(D, ID));
        assert!(u.reserve(D, &ids[..1]).is_some());
        u.consume(D, &ids[..1]);
        assert!(u.reserve(D, &ids[..1]).is_none(), "spent");
    }

    #[test]
    fn dropping_a_device_keeps_reserved_handles_and_others() {
        let mut u = Uploads::default();
        handle(&mut u, D, ID, 0);
        handle(&mut u, D, "bbbbbbbbbbbbbbbb", 0);
        handle(&mut u, E, "cccccccccccccccc", 0);
        u.reserve(D, &["bbbbbbbbbbbbbbbb".to_string()]).unwrap();
        u.part(
            0,
            D,
            &part("stagingstaging01", 0, 40_000, &chunk(PART_BYTES)),
            true,
        );
        let gone = u.drop_device(D);
        assert_eq!(gone.len(), 1);
        assert_eq!(u.stage_count(), 0);
        assert_eq!(u.handle_count(), 2);
        assert_eq!(u.drop_all().len(), 1);
        assert_eq!(u.handle_count(), 1, "the reserved one stays");
    }

    #[test]
    fn finished_for_an_upload_that_is_gone_is_none() {
        let mut u = Uploads::default();
        assert!(u.finished(0, D, ID, 1, saved()).is_none());
        u.part(0, D, &part(ID, 0, 10, &chunk(10)), true);
        u.drop_all();
        assert!(u.finished(0, D, ID, 1, saved()).is_none());
    }

    #[test]
    fn a_stale_save_result_never_touches_a_newer_staging() {
        let mut u = Uploads::default();
        assert!(matches!(
            u.part(0, D, &part(ID, 0, 10, &chunk(10)), true),
            Step::Complete(_)
        ));
        let old = u.stage_gen(D, ID);
        // The first one times out and is dropped; the device starts again.
        u.expire(IDLE_MS + 1);
        let size = PART_BYTES as u64 + 10;
        u.part(IDLE_MS + 2, D, &part(ID, 0, size, &chunk(PART_BYTES)), true);
        let new = u.stage_gen(D, ID);
        assert_ne!(old, new);
        // The old save comes back: nothing is bound, nothing removed.
        assert!(u.finished(IDLE_MS + 3, D, ID, old, saved()).is_none());
        u.failed(D, ID, old);
        assert_eq!(u.stage_count(), 1);
        assert_eq!(u.stage_gen(D, ID), new);
        u.failed(D, ID, new);
        assert_eq!(u.stage_count(), 0);
    }

    #[test]
    fn a_part_while_finishing_is_busy_and_keeps_the_staging() {
        let mut u = Uploads::default();
        u.part(0, D, &part(ID, 0, 10, &chunk(10)), true);
        let g = u.stage_gen(D, ID);
        // A different size or hash while being saved is busy, not a removal.
        assert!(matches!(
            u.part(1, D, &part(ID, 0, 11, &chunk(11)), true),
            Step::Busy
        ));
        assert_eq!(u.stage_gen(D, ID), g);
    }

    #[test]
    fn uploads_in_progress_count_for_the_handle_and_hourly_limits() {
        let mut u = Uploads::default();
        let size = 2 * PART_BYTES as u64;
        let c = chunk(PART_BYTES);
        // 15 handles and one staging make the 16 allowed.
        for n in 0..HANDLES_PER_DEVICE - 1 {
            handle(&mut u, D, &format!("handle-number-{n:04}"), 0);
        }
        u.part(0, D, &part("staging-number-01", 0, size, &c), true);
        assert!(matches!(
            u.part(0, D, &part("staging-number-02", 0, size, &c), true),
            Step::Reply(Answer::Full)
        ));
        // 59 files in the hour and one in progress make the 60 allowed.
        let mut u = Uploads::default();
        for n in 0..HOUR_FILES - 1 {
            let id = format!("hourly-number-{n:04}");
            handle(&mut u, D, &id, n as u64);
            u.consume(D, &[id]);
        }
        u.part(100, D, &part("staging-number-01", 0, size, &c), true);
        assert!(matches!(
            u.part(100, D, &part("staging-number-02", 0, size, &c), true),
            Step::Reply(Answer::Full)
        ));
        // Bytes: 7 x 8 MiB done and one 8 MiB in progress fill 64 MiB.
        let mut u = Uploads::default();
        u.hour.insert(D.into(), vec![(0, 7 * SIZE_MAX)]);
        u.part(1, D, &part("staging-number-01", 0, SIZE_MAX, &c), true);
        assert!(matches!(
            u.part(1, D, &part("staging-number-02", 0, 10, &chunk(10)), true),
            Step::Reply(Answer::Full)
        ));
    }

    #[test]
    fn held_capacity_never_exceeds_the_declared_size() {
        let mut u = Uploads::default();
        let size = 5 * PART_BYTES as u64 + 7;
        let c = chunk(PART_BYTES);
        for i in 0..5 {
            u.part(0, D, &part(ID, i, size, &c), true);
            let s = u.stages.get(&key(D, ID)).unwrap();
            assert!(s.data.capacity() as u64 <= size, "{}", s.data.capacity());
        }
        let Step::Complete(b) = u.part(0, D, &part(ID, 5, size, &chunk(7)), true) else {
            panic!()
        };
        assert_eq!(b.0.len() as u64, size);
        assert!(b.0.capacity() as u64 <= size);
    }

    #[test]
    fn consume_returns_the_paths_and_drain_all_takes_reserved_ones_too() {
        let mut u = Uploads::default();
        handle(&mut u, D, ID, 0);
        handle(&mut u, D, "bbbbbbbbbbbbbbbb", 0);
        u.reserve(D, &[ID.to_string()]).unwrap();
        assert_eq!(
            u.consume(D, &[ID.to_string()]),
            vec![PathBuf::from("/x/abcdefghijklmnop.png")]
        );
        u.reserve(D, &["bbbbbbbbbbbbbbbb".to_string()]).unwrap();
        assert_eq!(u.drain_all().len(), 1);
        assert_eq!(u.handle_count(), 0);
    }

    #[test]
    fn debug_shows_sizes_only() {
        let mut u = Uploads::default();
        let secret = vec![0xAB; PART_BYTES];
        u.part(0, D, &part(ID, 0, 40_000, &secret), true);
        let s = format!("{u:?}");
        assert!(s.contains("held: 32768"), "{s}");
        assert!(!s.contains("171"), "{s}");
        assert_eq!(format!("{:?}", Blob::new(vec![1, 2, 3])), "Blob(3 bytes)");
    }

    #[test]
    fn finish_checks_hash_and_length_before_anything() {
        let bytes = b"not a picture".to_vec();
        let sha: [u8; 32] = Sha256::digest(&bytes).into();
        let ret = Duration::from_secs(3600);
        assert_eq!(
            finish(&bytes, bytes.len() as u64, &[0; 32], ret),
            Outcome::Invalid
        );
        assert_eq!(finish(&bytes, 3, &sha, ret), Outcome::Invalid);
        // Right hash and length, but not a picture.
        assert_eq!(
            finish(&bytes, bytes.len() as u64, &sha, ret),
            Outcome::Invalid
        );
    }
}
