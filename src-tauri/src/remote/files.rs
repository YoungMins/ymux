//! Files a paired phone attaches to a `prompt` (CLAUDE.md rule 19, PROTOCOL.md
//! section 5.2 "Files"). Pure: the staging table, its limits, the
//! finished-handle table, the name cleaning and the refused-type check, with
//! the clock passed in. No I/O: the bytes of a part go out as an action
//! ([`Step::Append`]) that the runtime writes to disk (`file_store`).
//!
//! A file arrives in 96 KiB parts, appended in order. Unlike a picture
//! ([`super::upload`]) nothing but the part in hand is ever held in memory: the
//! engine keeps counters (next part, bytes received), the runtime keeps the
//! open file and its running hash. The last part completes it; the result of
//! the runtime's check becomes a *handle* one `prompt` may use.

use std::collections::HashMap;
use std::fmt;
use std::path::PathBuf;

use serde_json::{json, Value};

use super::upload::Blob;

/// Every part but the last holds exactly this many bytes.
pub const FILE_PART_BYTES: usize = 98_304;
/// Largest file a device may send (200 MiB).
pub const FILE_SIZE_MAX: u64 = 209_715_200;
/// Largest `idx` (`ceil(200 MiB / 96 KiB)` parts, counted from 0).
pub const FILE_IDX_MAX: u64 = 2133;
/// Most files one `prompt` may carry.
pub const FILES_PER_PROMPT: usize = 4;
/// Longest `name` (characters) a part may carry.
pub const FILE_NAME_MAX: usize = 200;
/// Longest cleaned name sent back in `done`.
pub const FILE_DONE_NAME_MAX: usize = 120;

pub const FILE_STAGING_PER_DEVICE: usize = 2;
pub const FILE_STAGING_TOTAL: usize = 4;
/// Bytes reserved (on disk) by the declared `size` of files in progress.
pub const FILE_RESERVED_PER_DEVICE: u64 = 400 * 1024 * 1024;
pub const FILE_RESERVED_TOTAL: u64 = 800 * 1024 * 1024;
/// A file is dropped after this long without a part, and after this long in all.
pub const FILE_IDLE_MS: u64 = 300_000;
pub const FILE_ABSOLUTE_MS: u64 = 1_800_000;
/// Finished, unused handles one device may hold, and how long each lives.
pub const FILE_HANDLES_PER_DEVICE: usize = 8;
pub const FILE_HANDLE_TTL_MS: u64 = 1_800_000;
/// Completed files per device over a rolling hour.
pub const FILE_HOUR_MS: u64 = 60 * 60_000;
pub const FILE_HOUR_FILES: usize = 20;
pub const FILE_HOUR_BYTES: u64 = 1024 * 1024 * 1024;
/// How long the last part may wait for its answer (hash, move, antivirus).
pub const FILE_FINISH_MS: u64 = 30_000;

/// How many parts a file of `size` bytes has.
pub fn parts(size: u64) -> u64 {
    size.div_ceil(FILE_PART_BYTES as u64)
}

// ------------------------------------------------------------------- names

/// Extensions of types that act when merely shown, or that are links:
/// refused. (`desktop.ini` is checked by name.)
const REFUSED_SHELL: &[&str] = &[
    "lnk",
    "url",
    "webloc",
    "inetloc",
    "fileloc",
    "website",
    "scf",
    "library-ms",
    "searchconnector-ms",
    "settingcontent-ms",
    "search-ms",
    "desktop",
    "theme",
    "themepack",
];

/// Programs, installers, full-trust hosts and disk images: refused. Scripts
/// and code (`ps1 bat cmd vbs js wsf reg sh py ...`) are kept: a denylist
/// cannot be complete, so every saved file is also marked as downloaded from
/// the internet (`file_store::mark_downloaded`).
const REFUSED_PROGRAMS: &[&str] = &[
    "exe",
    "com",
    "scr",
    "pif",
    "cpl",
    "msi",
    "msp",
    "mst",
    "msix",
    "msixbundle",
    "appx",
    "appxbundle",
    "appinstaller",
    "application",
    "appref-ms",
    "gadget",
    "dll",
    "ocx",
    "sys",
    "drv",
    "hta",
    "msc",
    "chm",
    "xll",
    "wsc",
    "sct",
    "diagcab",
    "vsix",
    "iso",
    "img",
    "vhd",
    "vhdx",
    "dmg",
    "pkg",
    "mpkg",
];

/// The name with its folder part gone, normalised (NFC), every character
/// outside letters, marks, digits and `- _ . ( )` turned into `_` (runs
/// collapsed), a leading `.` `-` `_` and a trailing `.` removed.
fn cleaned(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or("");
    // Before the characters are mapped: a trailing space would become `_`.
    let last = last.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let nfc = ypath::nfc(last);
    let mut s = String::with_capacity(nfc.len());
    let mut after_us = false;
    for c in nfc.chars() {
        let keep = c.is_alphabetic()
            || c.is_numeric()
            || super::pairing::is_mark_like(c)
            || matches!(c, '-' | '_' | '.' | '(' | ')');
        if keep {
            s.push(c);
            after_us = c == '_';
        } else if !after_us {
            s.push('_');
            after_us = true;
        }
    }
    s.trim_start_matches(['.', '-', '_'])
        .trim_end_matches(['.', ' '])
        .to_string()
}

/// A reserved DOS device name (`CON`, `NUL`, `COM1`, `LPT3`, superscript digits
/// included) before the first dot: Windows opens the device, not the file.
fn is_device_name(stem: &str) -> bool {
    let head = stem.split('.').next().unwrap_or("").to_uppercase();
    if matches!(head.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return true;
    }
    let rest = head
        .strip_prefix("COM")
        .or_else(|| head.strip_prefix("LPT"));
    if let Some(r) = rest {
        let mut it = r.chars();
        if let (Some(c), None) = (it.next(), it.next()) {
            return matches!(c, '0'..='9' | '\u{B9}' | '\u{B2}' | '\u{B3}');
        }
    }
    false
}

/// The name a phone's file is saved under. The phone's name is never trusted:
/// last path component, NFC, safe characters only, an extension of 1 to 10
/// `[a-z0-9]` (lowercased) or none, a stem of at most 60 characters (`file`
/// when nothing is left), a leading `_` on a Windows device name.
pub fn sanitize_leaf(name: &str) -> String {
    let s = cleaned(name);
    let (stem, ext) = match s.rfind('.') {
        Some(i) if i > 0 => {
            let e = s[i + 1..].to_ascii_lowercase();
            let ok = (1..=10).contains(&e.len())
                && e.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
            if ok {
                (s[..i].to_string(), Some(e))
            } else {
                (s.clone(), None)
            }
        }
        _ => (s.clone(), None),
    };
    let stem: String = stem.chars().take(60).collect();
    let mut stem = stem.trim_end_matches('.').to_string();
    if stem.is_empty() {
        stem = "file".to_string();
    }
    if is_device_name(&stem) {
        stem.insert(0, '_');
    }
    match ext {
        Some(e) => format!("{stem}.{e}"),
        None => stem,
    }
}

/// Is a (cleaned) name a type that is refused? The text after the last dot is
/// compared as it stands, so `x.library-ms` counts although `-` is not an
/// extension character.
pub fn refused(leaf: &str) -> bool {
    let l = leaf.to_ascii_lowercase();
    if l == "desktop.ini" {
        return true;
    }
    let ext = l.rsplit_once('.').map_or("", |(_, e)| e);
    REFUSED_SHELL.contains(&ext) || REFUSED_PROGRAMS.contains(&ext)
}

/// [`refused`] for a name as the phone sent it: checked on the cleaned name
/// before and after the stem is clipped, so a long stem cannot push a refused
/// suffix out of sight.
pub fn refused_name(raw: &str) -> bool {
    refused(&cleaned(raw)) || refused(&sanitize_leaf(raw))
}

// ----------------------------------------------------------------- answers

/// What the desktop answers one `file` command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    More(u32),
    Done { name: String, size: u64 },
    Off,
    Full,
    Invalid,
    Gone,
    Refused,
}

impl Answer {
    /// The reply `data`.
    pub fn data(&self) -> Value {
        match self {
            Answer::More(next) => json!({"result": "more", "next": next}),
            Answer::Done { name, size } => json!({"result": "done", "name": name, "size": size}),
            Answer::Off => json!({"result": "off"}),
            Answer::Full => json!({"result": "full"}),
            Answer::Invalid => json!({"result": "invalid"}),
            Answer::Gone => json!({"result": "gone"}),
            Answer::Refused => json!({"result": "refused"}),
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
            Answer::Refused => "refused",
        }
    }
}

/// One validated part (the proto layer checked the shape and the length).
#[derive(Debug, Clone, Copy)]
pub struct Part<'a> {
    pub file: &'a str,
    pub idx: u32,
    pub size: u64,
    pub sha: &'a [u8; 32],
    pub name: &'a str,
    pub data: &'a [u8],
}

/// What [`FileUploads::part`] decided.
#[derive(Debug)]
pub enum Step {
    Reply(Answer),
    /// An accepted part that is not the last: write `bytes` at `offset`, then
    /// send `reply` (it was already counted).
    Append {
        gen: u64,
        offset: u64,
        bytes: Blob,
        reply: Answer,
    },
    /// The last part: write it, then check hash and length and move the file
    /// into place under `leaf`.
    Complete {
        gen: u64,
        offset: u64,
        bytes: Blob,
        leaf: String,
    },
    /// No room to complete now (or the file is being finished): `busy`.
    Busy,
}

/// What a finished file is: where it is, the cleaned name and its size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Saved {
    /// Where the file is as this process spelled it: what ownership checks
    /// and deletion use.
    pub path: PathBuf,
    /// The path handed to the page and so to another process (the real path
    /// on a packaged build, rule 18); equal to `path` otherwise.
    pub page_path: PathBuf,
    pub name: String,
    pub size: u64,
}

/// Why a staging was written off by the runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Dead {
    Full,
    Gone,
}

struct Stage {
    size: u64,
    sha: [u8; 32],
    /// The cleaned name of part 0: every later part must clean to the same.
    leaf: String,
    next: u32,
    finishing: bool,
    dead: Option<Dead>,
    created: u64,
    touched: u64,
    /// Which staging this is: a newer one under the same key has another.
    gen: u64,
}

impl fmt::Debug for Stage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "Stage {{ size: {}, next: {}, finishing: {} }}",
            self.size, self.next, self.finishing
        )
    }
}

struct Handle {
    saved: Saved,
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
            self.saved.size, self.reserved
        )
    }
}

type Key = (String, String);

fn key(device: &str, id: &str) -> Key {
    (device.to_string(), id.to_string())
}

#[derive(Debug, Default)]
pub struct FileUploads {
    stages: HashMap<Key, Stage>,
    handles: HashMap<Key, Handle>,
    /// device -> (finished at, size) of its files in the last hour.
    hour: HashMap<String, Vec<(u64, u64)>>,
    next_gen: u64,
    /// Stagings removed since the last [`FileUploads::take_dropped`]: the
    /// runtime closes and deletes their files.
    dropped: Vec<u64>,
}

impl FileUploads {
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

    /// The staging generations removed since the last call, for the runtime to
    /// drop (close and delete the staged file).
    pub fn take_dropped(&mut self) -> Vec<u64> {
        std::mem::take(&mut self.dropped)
    }

    fn remove_stage(&mut self, k: &Key) {
        if let Some(s) = self.stages.remove(k) {
            self.dropped.push(s.gen);
        }
    }

    /// Drop what is stale; the paths of expired unused handles are returned
    /// (their files are deleted by the caller).
    pub fn expire(&mut self, now: u64) -> Vec<PathBuf> {
        let dropped = &mut self.dropped;
        self.stages.retain(|_, s| {
            let alive = now.saturating_sub(s.touched) < FILE_IDLE_MS
                && now.saturating_sub(s.created) < FILE_ABSOLUTE_MS;
            if !alive {
                dropped.push(s.gen);
            }
            alive
        });
        let mut gone = Vec::new();
        self.handles.retain(|_, h| {
            let alive = h.reserved || now.saturating_sub(h.created) < FILE_HANDLE_TTL_MS;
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
        let dropped = &mut self.dropped;
        self.stages.retain(|(d, _), s| {
            let keep = d != device;
            if !keep {
                dropped.push(s.gen);
            }
            keep
        });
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
        self.dropped.extend(self.stages.drain().map(|(_, s)| s.gen));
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
        self.dropped.extend(self.stages.drain().map(|(_, s)| s.gen));
        self.hour.clear();
        self.handles.drain().map(|(_, h)| h.saved.path).collect()
    }

    fn can_start(&mut self, now: u64, device: &str, size: u64) -> bool {
        let mine = self.stages.iter().filter(|((d, _), _)| d == device);
        let (my_count, my_bytes) = mine.fold((0usize, 0u64), |(n, b), (_, s)| (n + 1, b + s.size));
        let total_bytes: u64 = self.stages.values().map(|s| s.size).sum();
        if my_count >= FILE_STAGING_PER_DEVICE
            || self.stages.len() >= FILE_STAGING_TOTAL
            || my_bytes + size > FILE_RESERVED_PER_DEVICE
            || total_bytes + size > FILE_RESERVED_TOTAL
        {
            return false;
        }
        // Files in progress will become handles and hourly files: count them
        // at their declared size, or many started at once pass the check.
        let my_handles = self.handles.keys().filter(|(d, _)| d == device).count();
        if my_handles + my_count >= FILE_HANDLES_PER_DEVICE {
            return false;
        }
        let h = self.hour.entry(device.to_string()).or_default();
        h.retain(|(t, _)| now.saturating_sub(*t) < FILE_HOUR_MS);
        h.len() + my_count < FILE_HOUR_FILES
            && h.iter().map(|(_, b)| *b).sum::<u64>() + my_bytes + size <= FILE_HOUR_BYTES
    }

    /// The staging id of `(device, id)`, `0` when there is none.
    pub fn stage_gen(&self, device: &str, id: &str) -> u64 {
        self.stages.get(&key(device, id)).map_or(0, |s| s.gen)
    }

    /// The cleaned name and declared size of the staging `gen` of
    /// `(device, id)`, while it is being finished; `None` otherwise.
    pub fn stage_info(&self, device: &str, id: &str, gen: u64) -> Option<(String, u64)> {
        self.stages
            .get(&key(device, id))
            .filter(|s| s.gen == gen && s.finishing && s.dead.is_none())
            .map(|s| (s.leaf.clone(), s.size))
    }

    /// The answer for a finishing staging that the runtime wrote off (its last
    /// part could not be written): `full` or `gone`. `None` when it is not
    /// dead or not that staging.
    pub fn dead_answer(&self, device: &str, id: &str, gen: u64) -> Option<Answer> {
        let s = self.stages.get(&key(device, id)).filter(|s| s.gen == gen)?;
        s.dead.map(|d| match d {
            Dead::Full => Answer::Full,
            _ => Answer::Gone,
        })
    }

    /// One part from `device`. `room` says whether the engine could take an
    /// in-flight slot for a completion right now.
    pub fn part(&mut self, now: u64, device: &str, p: &Part<'_>, room: bool) -> Step {
        let k = key(device, p.file);
        if let Some(h) = self.handles.get(&k) {
            return Step::Reply(if h.saved.size == p.size && h.sha == *p.sha {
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
                // Before anything is stored, and before a limit is looked at:
                // a refused type is refused whatever the room.
                if refused_name(p.name) {
                    return Step::Reply(Answer::Refused);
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
                        leaf: sanitize_leaf(p.name),
                        next: 0,
                        finishing: false,
                        dead: None,
                        created: now,
                        touched: now,
                        gen: self.next_gen,
                    },
                );
            }
            // The runtime could not keep this one: it is answered once, then
            // the staging goes.
            Some(s) if s.dead.is_some() => {
                let a = match s.dead {
                    Some(Dead::Full) => Answer::Full,
                    _ => Answer::Gone,
                };
                self.remove_stage(&k);
                return Step::Reply(a);
            }
            // Being finished: whatever arrives is busy, and the staging stays
            // for the result (removing it here would let a newer one take its
            // key).
            Some(s) if s.finishing => return Step::Busy,
            Some(s) if s.size != p.size || s.sha != *p.sha || s.leaf != sanitize_leaf(p.name) => {
                self.remove_stage(&k);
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
        let gen = s.gen;
        let offset = u64::from(p.idx) * FILE_PART_BYTES as u64;
        s.next += 1;
        let bytes = Blob::new(p.data.to_vec());
        if p.idx != last {
            return Step::Append {
                gen,
                offset,
                bytes,
                reply: Answer::More(s.next),
            };
        }
        s.finishing = true;
        Step::Complete {
            gen,
            offset,
            bytes,
            leaf: s.leaf.clone(),
        }
    }

    /// The check of a completed file came back accepted. `None` when the
    /// upload is gone meanwhile (the caller deletes the file). `stage` is the
    /// staging that was completed ([`FileUploads::stage_gen`]); a newer one
    /// under the same key is not touched.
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
            .is_some_and(|s| s.gen == stage && s.finishing && s.dead.is_none())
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
            k,
            Handle {
                saved,
                sha: s.sha,
                created: now,
                reserved: false,
            },
        );
        Some(ans)
    }

    /// The check failed or the file was refused: the staging goes. Only the
    /// staging `stage` names goes; a newer one stays.
    pub fn failed(&mut self, device: &str, id: &str, stage: u64) {
        let k = key(device, id);
        if self.stages.get(&k).is_some_and(|s| s.gen == stage) {
            self.remove_stage(&k);
        }
    }

    /// The runtime could not write the staged file (`full`: the disk or the
    /// folder is at its limit). The next part is answered `full` / `gone`.
    pub fn io_failed(&mut self, gen: u64, full: bool) {
        if let Some(s) = self.stages.values_mut().find(|s| s.gen == gen) {
            s.dead = Some(if full { Dead::Full } else { Dead::Gone });
        }
    }

    /// The device cancelled: that upload and its data go. A finished handle is
    /// not touched (the device may have a prompt on its way).
    pub fn cancel(&mut self, device: &str, id: &str) {
        self.remove_stage(&key(device, id));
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
                paths.push(h.saved.page_path.clone());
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
        name: s.name.chars().take(FILE_DONE_NAME_MAX).collect(),
        size: s.size,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const D: &str = "dev-1";
    const E: &str = "dev-2";
    const ID: &str = "abcdefghijklmnop";
    const SHA: [u8; 32] = [9; 32];
    const PB: u64 = FILE_PART_BYTES as u64;

    fn part<'a>(id: &'a str, idx: u32, size: u64, data: &'a [u8]) -> Part<'a> {
        named(id, idx, size, "notes.pdf", data)
    }

    fn named<'a>(id: &'a str, idx: u32, size: u64, name: &'a str, data: &'a [u8]) -> Part<'a> {
        Part {
            file: id,
            idx,
            size,
            sha: &SHA,
            name,
            data,
        }
    }

    fn chunk(n: usize) -> Vec<u8> {
        vec![1; n]
    }

    fn saved(id: &str) -> Saved {
        Saved {
            path: PathBuf::from(format!("/x/{id}/notes.pdf")),
            page_path: PathBuf::from(format!("/real/x/{id}/notes.pdf")),
            name: "notes.pdf".into(),
            size: 10,
        }
    }

    fn more(s: Step) -> u32 {
        match s {
            Step::Reply(Answer::More(n)) => n,
            Step::Append {
                reply: Answer::More(n),
                ..
            } => n,
            other => panic!("{other:?}"),
        }
    }

    /// A finished one-part file for `id`.
    fn handle(u: &mut FileUploads, dev: &str, id: &str, now: u64) {
        let c = chunk(10);
        assert!(matches!(
            u.part(now, dev, &part(id, 0, 10, &c), true),
            Step::Complete { .. }
        ));
        let g = u.stage_gen(dev, id);
        u.finished(now, dev, id, g, saved(id)).unwrap();
    }

    #[test]
    fn sanitize_leaf_keeps_only_safe_characters() {
        assert_eq!(sanitize_leaf("..\\..\\evil.txt"), "evil.txt");
        assert_eq!(sanitize_leaf("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_leaf("a\"b$c d.pdf"), "a_b_c_d.pdf");
        assert_eq!(sanitize_leaf(".bashrc"), "bashrc");
        assert_eq!(sanitize_leaf("명세서 최종.pdf"), "명세서_최종.pdf");
        assert_eq!(sanitize_leaf("x.tar.gz"), "x.tar.gz");
        assert_eq!(sanitize_leaf("CON.txt"), "_CON.txt");
        assert_eq!(sanitize_leaf("com\u{B9}.txt"), "_com\u{B9}.txt");
        assert_eq!(sanitize_leaf("evil\u{202E}fdp.exe"), "evil_fdp.exe");
        // The extension is lowercased; one that is not 1-10 [a-z0-9] is none.
        assert_eq!(sanitize_leaf("Photo.JPG"), "Photo.jpg");
        assert_eq!(sanitize_leaf("a.b!c"), "a.b_c");
        assert_eq!(sanitize_leaf("a.verylongextension"), "a.verylongextension");
        // Trailing dots and spaces go; nothing left is `file`.
        assert_eq!(sanitize_leaf("name. "), "name");
        assert_eq!(sanitize_leaf("...."), "file");
        assert_eq!(sanitize_leaf("$$$"), "file");
        assert_eq!(sanitize_leaf(""), "file");
        // Marks stay: a decomposed Hangul syllable is composed first.
        assert_eq!(
            sanitize_leaf("\u{1112}\u{1161}\u{11AB}.txt"),
            "\u{D55C}.txt"
        );
        // 60 characters of stem at most.
        let long = format!("{}.pdf", "a".repeat(100));
        assert_eq!(sanitize_leaf(&long), format!("{}.pdf", "a".repeat(60)));
        // No path separator, quote, `%`, `!`, `^`, `$` or backtick survives.
        let nasty = sanitize_leaf("a'b\"c%d!e^f$g`h:i*j?k<l>m|n.txt");
        assert!(nasty
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '.')));
    }

    #[test]
    fn a_long_stem_cannot_hide_a_refused_suffix() {
        let long = format!("{}.exe", "a".repeat(100));
        assert_eq!(sanitize_leaf(&long).len(), 60 + ".exe".len());
        assert!(sanitize_leaf(&long).ends_with(".exe"));
        assert!(refused_name(&long));
        assert!(refused_name(&format!(
            "{} {}.exe",
            "b".repeat(70),
            "c".repeat(70)
        )));
        assert!(refused_name(&format!("{}.Exe", "가".repeat(80))));
    }

    #[test]
    fn refused_types_and_kept_scripts() {
        for n in [
            "a.lnk",
            "a.url",
            "a.webloc",
            "a.inetloc",
            "a.fileloc",
            "A.WebLoc",
            "a.scf",
            "a.library-ms",
            "a.searchconnector-ms",
            "desktop.ini",
            "Desktop.INI",
            "a.exe",
            "a.EXE",
            "a.msi",
            "a.iso",
            "a.hta",
            "a.dmg",
            "a.dll",
            "setup.exe.",
            "..\\x.lnk",
            "x.lnk ",
        ] {
            assert!(refused_name(n), "{n}");
        }
        for n in [
            "a.py",
            "a.js",
            "a.sh",
            "a.ps1",
            "a.bat",
            "a.mp4",
            "a.mov",
            "a.pdf",
            "a.txt",
            "exe",
            "lnk",
            "a.exe.txt",
            "notes",
        ] {
            assert!(!refused_name(n), "{n}");
        }
        // A long stem cannot push a refused suffix out of sight.
        let long = format!("{}.library-ms", "a".repeat(100));
        assert!(refused_name(&long));
    }

    #[test]
    fn parts_in_order_become_appends() {
        let mut u = FileUploads::default();
        let size = 2 * PB + 5;
        let c = chunk(FILE_PART_BYTES);
        let Step::Append {
            gen,
            offset,
            bytes,
            reply,
        } = u.part(0, D, &part(ID, 0, size, &c), true)
        else {
            panic!("append")
        };
        assert_eq!(
            (offset, bytes.0.len(), reply),
            (0, FILE_PART_BYTES, Answer::More(1))
        );
        let Step::Append { offset, .. } = u.part(1, D, &part(ID, 1, size, &c), true) else {
            panic!("append")
        };
        assert_eq!(offset, PB);
        assert_eq!(u.stage_gen(D, ID), gen);
        let last = chunk(5);
        let Step::Complete {
            offset,
            bytes,
            leaf,
            ..
        } = u.part(2, D, &part(ID, 2, size, &last), true)
        else {
            panic!("completes")
        };
        assert_eq!(
            (offset, bytes.0.len(), leaf.as_str()),
            (2 * PB, 5, "notes.pdf")
        );
        // Nothing but counters is held by the table.
        assert_eq!(u.stage_count(), 1);
        let ans = u.finished(3, D, ID, gen, saved(ID)).expect("known");
        assert_eq!(ans.code(), "done");
        assert_eq!((u.stage_count(), u.handle_count()), (0, 1));
        assert!(u.take_dropped().is_empty());
    }

    #[test]
    fn part_ahead_of_next_stores_nothing() {
        let mut u = FileUploads::default();
        let size = 4 * PB;
        let c = chunk(FILE_PART_BYTES);
        assert_eq!(more(u.part(0, D, &part(ID, 0, size, &c), true)), 1);
        // Duplicate of part 0, and parts 2 and 3 arriving ahead of 1.
        for idx in [0, 2, 3] {
            assert!(
                matches!(
                    u.part(0, D, &part(ID, idx, size, &c), true),
                    Step::Reply(Answer::More(1))
                ),
                "{idx}"
            );
        }
        assert_eq!(more(u.part(0, D, &part(ID, 1, size, &c), true)), 2);
        // Without a start, a later part is gone.
        assert!(matches!(
            u.part(0, D, &part("zzzzzzzzzzzzzzzz", 1, size, &c), true),
            Step::Reply(Answer::Gone)
        ));
        // A changed size, hash or name drops the staging.
        assert!(matches!(
            u.part(0, D, &part(ID, 2, size + 1, &c), true),
            Step::Reply(Answer::Invalid)
        ));
        assert_eq!(u.stage_count(), 0);
        assert_eq!(u.take_dropped().len(), 1);
        u.part(0, D, &part(ID, 0, size, &c), true);
        assert!(matches!(
            u.part(0, D, &named(ID, 1, size, "other.pdf", &c), true),
            Step::Reply(Answer::Invalid)
        ));
    }

    #[test]
    fn refused_at_part_zero_stores_nothing() {
        let mut u = FileUploads::default();
        let c = chunk(10);
        for name in ["run.exe", "x.lnk", "desktop.ini", "disk.iso"] {
            assert!(matches!(
                u.part(0, D, &named(ID, 0, 10, name, &c), true),
                Step::Reply(Answer::Refused)
            ));
        }
        assert_eq!(u.stage_count(), 0);
        assert!(u.take_dropped().is_empty());
        // Refused even with no room for anything else.
        for n in 0..FILE_STAGING_PER_DEVICE {
            let id = format!("file-number-{n:05}");
            u.part(0, D, &part(&id, 0, 2 * PB, &chunk(FILE_PART_BYTES)), true);
        }
        assert!(matches!(
            u.part(0, D, &named("file-number-99999", 0, 10, "a.exe", &c), true),
            Step::Reply(Answer::Refused)
        ));
    }

    #[test]
    fn a_part_while_finishing_or_without_room_is_busy() {
        let mut u = FileUploads::default();
        let c = chunk(10);
        assert!(matches!(
            u.part(0, D, &part(ID, 0, 10, &c), false),
            Step::Busy
        ));
        assert_eq!(u.stage_count(), 0);
        let size = PB + 10;
        u.part(0, D, &part(ID, 0, size, &chunk(FILE_PART_BYTES)), true);
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), false),
            Step::Busy
        ));
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Complete { .. }
        ));
        let g = u.stage_gen(D, ID);
        // While finishing, anything is busy and the staging stays.
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Busy
        ));
        assert!(matches!(
            u.part(0, D, &part(ID, 0, size + 1, &c), true),
            Step::Busy
        ));
        assert_eq!(u.stage_gen(D, ID), g);
    }

    #[test]
    fn limits_per_device_total_reserved_and_hourly() {
        let size = 2 * PB;
        let c = chunk(FILE_PART_BYTES);
        // 2 per device, 4 in all.
        let mut u = FileUploads::default();
        for n in 0..FILE_STAGING_PER_DEVICE {
            let id = format!("file-number-{n:05}");
            assert_eq!(more(u.part(0, D, &part(&id, 0, size, &c), true)), 1);
        }
        assert!(matches!(
            u.part(0, D, &part("file-number-99999", 0, size, &c), true),
            Step::Reply(Answer::Full)
        ));
        for n in 0..FILE_STAGING_TOTAL - FILE_STAGING_PER_DEVICE {
            let id = format!("other-number-{n:05}");
            assert_eq!(more(u.part(0, E, &part(&id, 0, size, &c), true)), 1);
        }
        assert!(matches!(
            u.part(0, "dev-3", &part("third-device-id-01", 0, size, &c), true),
            Step::Reply(Answer::Full)
        ));
        // Reserved by declared size: 400 MiB a device, 800 MiB in all.
        let mut u = FileUploads::default();
        let big = FILE_SIZE_MAX;
        assert_eq!(
            more(u.part(0, D, &part("aaaaaaaaaaaaaaaa", 0, big, &c), true)),
            1
        );
        assert_eq!(
            more(u.part(0, D, &part("bbbbbbbbbbbbbbbb", 0, big, &c), true)),
            1
        );
        assert!(matches!(
            u.part(0, D, &part("cccccccccccccccc", 0, 1 + PB, &c), true),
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
        assert!(matches!(
            u.part(0, "dev-3", &part("ffffffffffffffff", 0, PB + 1, &c), true),
            Step::Reply(Answer::Full)
        ));
        // 8 unused handles a device.
        let mut u = FileUploads::default();
        for n in 0..FILE_HANDLES_PER_DEVICE {
            handle(&mut u, D, &format!("handle-number-{n:04}"), 0);
        }
        assert!(matches!(
            u.part(0, D, &part("handle-number-9999", 0, 10, &chunk(10)), true),
            Step::Reply(Answer::Full)
        ));
        // 20 files an hour (consumed as we go, so the handle cap is not it).
        let mut u = FileUploads::default();
        for n in 0..FILE_HOUR_FILES {
            let id = format!("hourly-number-{n:04}");
            handle(&mut u, D, &id, n as u64);
            u.consume(D, &[id]);
        }
        assert!(matches!(
            u.part(100, D, &part("hourly-number-9999", 0, 10, &chunk(10)), true),
            Step::Reply(Answer::Full)
        ));
        assert!(matches!(
            u.part(
                FILE_HOUR_MS + 100,
                D,
                &part("hourly-number-9999", 0, 10, &chunk(10)),
                true
            ),
            Step::Complete { .. }
        ));
        // 1 GiB an hour: files in progress count at their declared size.
        let mut u = FileUploads::default();
        u.hour.insert(D.into(), vec![(0, FILE_HOUR_BYTES - 10)]);
        assert!(matches!(
            u.part(1, D, &part("bytes-number-0001", 0, 10, &chunk(10)), true),
            Step::Complete { .. }
        ));
        assert!(matches!(
            u.part(1, D, &part("bytes-number-0002", 0, 10, &chunk(10)), true),
            Step::Reply(Answer::Full)
        ));
        // Held memory is the part in hand and nothing more.
        assert!(format!("{u:?}").len() < 2_000);
    }

    #[test]
    fn cancel_drops_staging() {
        let mut u = FileUploads::default();
        let size = 3 * PB;
        let c = chunk(FILE_PART_BYTES);
        u.part(0, D, &part(ID, 0, size, &c), true);
        let g = u.stage_gen(D, ID);
        u.cancel(E, ID);
        assert_eq!(u.stage_count(), 1, "another device's namespace");
        u.cancel(D, ID);
        assert_eq!(u.stage_count(), 0);
        assert_eq!(u.take_dropped(), vec![g]);
        // Cancelling what is not there is nothing; a handle is not touched.
        u.cancel(D, ID);
        handle(&mut u, D, "bbbbbbbbbbbbbbbb", 0);
        u.cancel(D, "bbbbbbbbbbbbbbbb");
        assert_eq!(u.handle_count(), 1);
        // The next part of the cancelled one is gone.
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Reply(Answer::Gone)
        ));
    }

    #[test]
    fn a_finished_handle_answers_done_again_and_is_per_device() {
        let mut u = FileUploads::default();
        handle(&mut u, D, ID, 0);
        let c = chunk(10);
        let Step::Reply(Answer::Done { name, size }) = u.part(2, D, &part(ID, 0, 10, &c), true)
        else {
            panic!("done again")
        };
        assert_eq!((name.as_str(), size), ("notes.pdf", 10));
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
    fn handles_reserve_release_consume_like_pictures() {
        let mut u = FileUploads::default();
        handle(&mut u, D, ID, 0);
        let ids = vec![ID.to_string(), "zzzzzzzzzzzzzzzz".to_string()];
        assert!(u.reserve(D, &ids).is_none());
        assert!(!u.is_reserved(D, ID));
        assert!(u.reserve(E, &ids[..1]).is_none(), "another device's id");
        let p = u.reserve(D, &ids[..1]).unwrap();
        // The page gets the real path; deletion keeps the stored one.
        assert_eq!(p, vec![PathBuf::from(format!("/real/x/{ID}/notes.pdf"))]);
        assert!(u.reserve(D, &ids[..1]).is_none(), "already reserved");
        u.release(D, &ids[..1]);
        assert!(!u.is_reserved(D, ID));
        assert!(u.reserve(D, &ids[..1]).is_some());
        assert_eq!(u.consume(D, &ids[..1]).len(), 1);
        assert!(u.reserve(D, &ids[..1]).is_none(), "spent");
        // Dropping a device keeps a reserved handle; draining takes it too.
        handle(&mut u, D, "bbbbbbbbbbbbbbbb", 0);
        handle(&mut u, D, "cccccccccccccccc", 0);
        handle(&mut u, E, "dddddddddddddddd", 0);
        u.reserve(D, &["bbbbbbbbbbbbbbbb".to_string()]).unwrap();
        u.part(
            0,
            D,
            &part("stagingstaging01", 0, 2 * PB, &chunk(FILE_PART_BYTES)),
            true,
        );
        let gone = u.drop_device(D);
        assert_eq!(gone.len(), 1);
        assert_eq!(u.stage_count(), 0);
        assert_eq!(u.take_dropped().len(), 1);
        assert_eq!(u.handle_count(), 2);
        assert_eq!(u.drop_all().len(), 1);
        assert_eq!(u.handle_count(), 1, "the reserved one stays");
        assert_eq!(u.drain_all().len(), 1);
        assert_eq!(u.handle_count(), 0);
    }

    #[test]
    fn expiry_after_300_s_idle_and_30_min() {
        let mut u = FileUploads::default();
        let size = 3 * PB;
        let c = chunk(FILE_PART_BYTES);
        u.part(0, D, &part(ID, 0, size, &c), true);
        u.expire(FILE_IDLE_MS - 1);
        assert_eq!(u.stage_count(), 1);
        // A part refreshes the idle clock.
        u.part(FILE_IDLE_MS - 1, D, &part(ID, 1, size, &c), true);
        u.expire(FILE_IDLE_MS + 5);
        assert_eq!(u.stage_count(), 1);
        u.expire(FILE_IDLE_MS - 1 + FILE_IDLE_MS);
        assert_eq!(u.stage_count(), 0);
        assert_eq!(u.take_dropped().len(), 1);
        // Absolute: keeps getting parts, still dropped at 30 minutes.
        u.part(0, D, &part(ID, 0, size, &c), true);
        u.part(FILE_ABSOLUTE_MS - 1, D, &part(ID, 1, size, &c), true);
        u.expire(FILE_ABSOLUTE_MS);
        assert_eq!(u.stage_count(), 0);
        assert!(matches!(
            u.part(FILE_ABSOLUTE_MS, D, &part(ID, 2, size, &c), true),
            Step::Reply(Answer::Gone)
        ));
        // Handles live 30 minutes unless a prompt holds them.
        let mut u = FileUploads::default();
        handle(&mut u, D, ID, 0);
        handle(&mut u, D, "bbbbbbbbbbbbbbbb", 0);
        u.reserve(D, &["bbbbbbbbbbbbbbbb".to_string()]).unwrap();
        assert!(u.expire(FILE_HANDLE_TTL_MS - 1).is_empty());
        assert_eq!(u.expire(FILE_HANDLE_TTL_MS).len(), 1);
        assert_eq!(u.handle_count(), 1);
    }

    #[test]
    fn a_runtime_failure_answers_full_or_gone_once_then_clears() {
        let mut u = FileUploads::default();
        let size = 3 * PB;
        let c = chunk(FILE_PART_BYTES);
        u.part(0, D, &part(ID, 0, size, &c), true);
        let g = u.stage_gen(D, ID);
        u.io_failed(g, true);
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Reply(Answer::Full)
        ));
        assert_eq!(u.stage_count(), 0);
        assert_eq!(u.take_dropped(), vec![g]);
        u.part(0, D, &part(ID, 0, size, &c), true);
        let g2 = u.stage_gen(D, ID);
        u.io_failed(g2, false);
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Reply(Answer::Gone)
        ));
        // A stale failure never touches a newer staging.
        u.part(0, D, &part(ID, 0, size, &c), true);
        u.io_failed(g2, true);
        assert!(matches!(
            u.part(0, D, &part(ID, 1, size, &c), true),
            Step::Append { .. }
        ));
    }

    #[test]
    fn a_stale_result_never_touches_a_newer_staging() {
        let mut u = FileUploads::default();
        assert!(matches!(
            u.part(0, D, &part(ID, 0, 10, &chunk(10)), true),
            Step::Complete { .. }
        ));
        let old = u.stage_gen(D, ID);
        u.expire(FILE_IDLE_MS + 1);
        let size = PB + 10;
        u.part(
            FILE_IDLE_MS + 2,
            D,
            &part(ID, 0, size, &chunk(FILE_PART_BYTES)),
            true,
        );
        let new = u.stage_gen(D, ID);
        assert_ne!(old, new);
        assert!(u
            .finished(FILE_IDLE_MS + 3, D, ID, old, saved(ID))
            .is_none());
        u.failed(D, ID, old);
        assert_eq!(u.stage_gen(D, ID), new);
        u.failed(D, ID, new);
        assert_eq!(u.stage_count(), 0);
        // A result for a file that is gone is none.
        assert!(u.finished(0, D, ID, 99, saved(ID)).is_none());
    }

    #[test]
    fn debug_shows_sizes_only_never_the_name() {
        let mut u = FileUploads::default();
        u.part(
            0,
            D,
            &named(ID, 0, 2 * PB, "secret-plans.pdf", &chunk(FILE_PART_BYTES)),
            true,
        );
        let s = format!("{u:?}");
        assert!(s.contains("size: 196608"), "{s}");
        assert!(!s.contains("secret"), "{s}");
    }
}
