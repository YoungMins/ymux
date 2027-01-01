//! Phones (PROTOCOL.md 9.5): who gets the read keys, the grant, the epoch a
//! removal forces, and what a phone's proposal does to the library. Pure: time
//! and what is paired come in.
//!
//! Removal is not an event but a difference: the ledger in
//! `<config>/sync-phones.json` says which pairing was sent which epoch, written
//! before the grant leaves. An entry with no matching device that may send
//! prompts is revoked, and until the engine has raised the epoch past it and
//! the server has dropped its grant it stays. So a removal survives a link that
//! is down and a restart, and nothing new is sealed under a key it holds.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Map;

use super::envelope::Keys;
use super::merge;
use crate::library::{
    self, Prev, Record, HOTKEY, MAX_COLOR, MAX_HOTKEYS, MAX_LABEL, MAX_MEMOS, MAX_TEXT,
};
use crate::remote::keys::{b64u_decode, verify, LinkKey};

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// How long a handled proposal is remembered, and the oldest one taken.
pub(crate) const KEEP_MS: u64 = 90 * DAY_MS;
/// Handled proposals remembered per device.
const PER_DEVICE: usize = 500;
const MAX_BASES: usize = 8;
/// Read keys a grant carries, newest first: the server takes 16 KiB.
const GRANT_KEYS: u32 = 180;
const VERSION: u64 = 1;

/// A phone paired with this PC.
#[derive(Debug, Clone)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub pubkey: String,
    /// Tells one pairing of an id from the next.
    pub added_ms: u64,
    /// Capability `prompt`.
    pub prompt: bool,
    /// `None` while the secrets store cannot be read.
    pub link: Option<LinkKey>,
}

impl Device {
    pub(crate) fn key(&self) -> String {
        format!("{}|{}", self.id, self.added_ms)
    }
}

/// The device id of a ledger key.
pub(crate) fn id_of(key: &str) -> &str {
    key.split('|').next().unwrap_or(key)
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    version: u64,
    /// The sync space all of this belongs to.
    space: String,
    /// The highest epoch this PC has seen or used.
    seen: u32,
    /// Pairing -> the highest epoch it was sent.
    granted: BTreeMap<String, u32>,
}

pub struct Phones {
    path: PathBuf,
    saved: Saved,
    /// The file could not be read: what was granted is unknown.
    lost: bool,
    /// `None` until told who is paired.
    devices: Option<Vec<Device>>,
    /// Makes every save fail.
    #[cfg(test)]
    pub(crate) failing: bool,
}

pub type SharedPhones = Arc<Mutex<Phones>>;

impl Phones {
    /// An empty path keeps everything in memory.
    pub fn load(path: PathBuf) -> Self {
        let mut lost = false;
        let saved = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Saved>(&bytes) {
                Ok(s) if s.version <= VERSION => s,
                _ => {
                    lost = true;
                    Saved::default()
                }
            },
            Err(e) => {
                lost = !path.as_os_str().is_empty() && e.kind() != std::io::ErrorKind::NotFound;
                Saved::default()
            }
        };
        Phones {
            path,
            saved,
            lost,
            devices: None,
            #[cfg(test)]
            failing: false,
        }
    }

    fn save(&mut self) -> bool {
        self.saved.version = VERSION;
        #[cfg(test)]
        if self.failing {
            return false;
        }
        if self.path.as_os_str().is_empty() {
            return true;
        }
        let written = serde_json::to_vec(&self.saved)
            .map_err(std::io::Error::other)
            .and_then(|b| crate::durable::write_atomic(&self.path, &b));
        if let Err(e) = &written {
            tracing::warn!(error = %e.kind(), "sync: sync-phones.json could not be written");
        }
        written.is_ok()
    }

    /// Another space: nothing granted in the last one matters here.
    pub fn set_space(&mut self, space: &str) {
        if self.saved.space == space {
            return;
        }
        if !self.saved.space.is_empty() {
            self.saved = Saved::default();
        }
        self.saved.space = space.to_string();
        if !self.lost {
            self.save();
        }
    }

    pub fn set_devices(&mut self, devices: Vec<Device>) {
        self.devices = Some(devices);
    }

    /// Nothing may be written yet: something was granted and who is still
    /// paired is not known.
    pub(crate) fn holds_writes(&self) -> bool {
        self.devices.is_none() && (self.lost || !self.saved.granted.is_empty())
    }

    /// After a lost ledger, once the space record has been looked at (`server`
    /// is its epoch): assume something was removed.
    pub(crate) fn recover(&mut self, server: u32) {
        let Some(devices) = self.devices.as_ref().filter(|_| self.lost) else {
            return;
        };
        let server = server.max(1);
        let below = devices.iter().filter(|d| !d.prompt);
        self.saved.granted = below.map(|d| (d.key(), server)).collect();
        self.saved.seen = server.saturating_add(1);
        self.lost = !self.save();
    }

    /// The epoch to seal under, given the one the server's record says.
    pub(crate) fn epoch(&self, server: u32) -> u32 {
        let revoked = self.revoked().into_iter().map(|r| r.1.saturating_add(1));
        revoked.fold(server.max(self.saved.seen).max(1), u32::max)
    }

    pub(crate) fn note_epoch(&mut self, epoch: u32) {
        if epoch > self.saved.seen {
            self.saved.seen = epoch;
            self.save();
        }
    }

    /// Ledger entries whose device is gone or may no longer send prompts.
    pub(crate) fn revoked(&self) -> Vec<(String, u32)> {
        let Some(devices) = &self.devices else {
            return Vec::new();
        };
        let may = |key: &str| devices.iter().any(|d| d.prompt && d.key() == key);
        let all = self.saved.granted.iter();
        all.filter(|(k, _)| !may(k))
            .map(|(k, e)| (k.clone(), *e))
            .collect()
    }

    pub(crate) fn lost(&self) -> bool {
        self.lost
    }

    /// Every pairing noted as granted.
    pub(crate) fn grants(&self) -> Vec<(String, u32)> {
        let all = self.saved.granted.iter();
        all.map(|(k, e)| (k.clone(), *e)).collect()
    }

    /// The server's grant is to go: no pairing of that id may have one.
    pub(crate) fn must_ungrant(&self, key: &str) -> bool {
        self.device(id_of(key)).is_none()
    }

    /// The raise is stored and the server's grant gone.
    pub(crate) fn settled(&mut self, key: &str) {
        if let Some(e) = self.saved.granted.remove(key) {
            self.saved.seen = self.saved.seen.max(e.saturating_add(1));
            if !self.save() {
                self.saved.granted.insert(key.to_string(), e);
            }
        }
    }

    /// The device of that id, if it may send prompts now.
    pub(crate) fn device(&self, id: &str) -> Option<&Device> {
        let mut all = self.devices.iter().flatten();
        all.find(|d| d.prompt && d.id == id)
    }

    /// Those to send a grant.
    pub(crate) fn readers(&self) -> Vec<Device> {
        let all = self.devices.iter().flatten();
        all.filter(|d| d.prompt && d.link.is_some())
            .cloned()
            .collect()
    }

    /// Anything a proposal could come from.
    pub(crate) fn any_granted(&self) -> bool {
        !self.saved.granted.is_empty()
    }

    /// Noted before the grant leaves; `false`: send none.
    pub(crate) fn granting(&mut self, key: &str, epoch: u32) -> bool {
        let old = self.saved.granted.get(key).copied();
        if old.is_some_and(|e| e >= epoch) {
            return true;
        }
        self.saved.granted.insert(key.to_string(), epoch);
        let stored = self.save();
        if !stored {
            match old {
                Some(e) => self.saved.granted.insert(key.to_string(), e),
                None => self.saved.granted.remove(key),
            };
        }
        stored
    }

    /// Names of the phones that get the read keys, for display.
    pub fn names(&self) -> Vec<String> {
        let all = self.devices.iter().flatten();
        all.filter(|d| d.prompt).map(|d| d.name.clone()).collect()
    }
}

// ---------------------------------------------------------------- the grant

#[derive(Serialize)]
struct EpochKey {
    e: u32,
    k: String,
}

// Field order is the fixture's.
#[derive(Serialize)]
struct Grant<'a> {
    keys: Vec<EpochKey>,
    space: &'a str,
    vk: &'a str,
}

pub(crate) fn grant_aad(desktop: &str, device: &str) -> String {
    format!("ymux-sync-v1|grant|{desktop}|{device}")
}

/// The read keys up to `epoch` (never epoch 0), as plaintext.
pub(crate) fn grant_plain(keys: &Keys, epoch: u32) -> Option<Vec<u8>> {
    let first = epoch.saturating_sub(GRANT_KEYS - 1).max(1);
    let grant = Grant {
        keys: (first..=epoch)
            .map(|e| EpochKey {
                e,
                k: keys.key.read_key(e).to_b64u(),
            })
            .collect(),
        space: &keys.space,
        vk: &keys.vk,
    };
    serde_json::to_vec(&grant).ok()
}

pub(crate) fn grant_body(
    keys: &Keys,
    desktop: &str,
    device: &Device,
    epoch: u32,
) -> Option<String> {
    let aad = grant_aad(desktop, &device.id);
    device.link.as_ref()?.seal(&aad, &grant_plain(keys, epoch)?)
}

// ------------------------------------------------------------ the proposals

/// What `take` tells the phone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Code {
    Ok,
    Refused,
    Full,
}

impl Code {
    pub(crate) fn word(self) -> &'static str {
        match self {
            Code::Ok => "ok",
            Code::Refused => "refused",
            Code::Full => "full",
        }
    }
}

/// A verified, cleaned proposal.
pub(crate) struct Proposal {
    pub id: String,
    pub kind: String,
    pub remove: bool,
    pub label: String,
    pub text: String,
    pub batch: bool,
    pub color: String,
    pub at_ms: u64,
    pub bases: Vec<String>,
}

#[derive(Deserialize)]
struct Inner {
    p: String,
    s: String,
}

#[derive(Deserialize)]
struct Payload {
    v: u64,
    id: String,
    kind: String,
    op: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    batch: bool,
    #[serde(default)]
    color: String,
    at_ms: u64,
    #[serde(default)]
    bases: Vec<String>,
}

pub(crate) fn proposal_aad(space: &str, device: &str, id: &str, eid: &str, e: u32) -> String {
    format!("ymux-sync-v1|prop|{space}|{device}|{id}|{eid}|{e}")
}

fn is_uuid(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id)
}

/// Opens, verifies and checks one proposal of `device`. `None`: refused. What a
/// local edit would cut or reject is refused, not trimmed.
pub(crate) fn open(
    keys: &Keys,
    device: &Device,
    (id, eid, e, max_e): (&str, &str, u32, u32),
    body: &str,
) -> Option<Proposal> {
    if !is_uuid(id) || e == 0 || e > max_e || b64u_decode(eid)?.len() != 16 {
        return None;
    }
    let aad = proposal_aad(&keys.space, &device.id, id, eid, e);
    let plain = keys.key.read_key(e).open(&aad, body)?;
    let inner: Inner = serde_json::from_slice(&plain).ok()?;
    if !verify(
        &device.pubkey,
        format!("{aad}|{}", inner.p).as_bytes(),
        &inner.s,
    ) {
        return None;
    }
    let p: Payload = serde_json::from_str(&inner.p).ok()?;
    let units = |s: &str| s.replace("\r\n", "\n").encode_utf16().count();
    let remove = match p.op.as_str() {
        "put" => false,
        "remove" => true,
        _ => return None,
    };
    let sound = p.v == VERSION
        && p.id == id
        && library::known(&p.kind)
        && units(&p.label) <= MAX_LABEL
        && units(&p.text) <= MAX_TEXT
        && p.color.len() <= MAX_COLOR
        && p.color.bytes().all(|b| b.is_ascii_lowercase())
        && p.bases.len() <= MAX_BASES
        && p.bases.iter().all(|b| b.len() <= 64);
    let text = library::clean_text(&p.text);
    if !sound || (p.kind == HOTKEY && !remove && text.trim().is_empty()) {
        return None;
    }
    Some(Proposal {
        id: p.id,
        kind: p.kind,
        remove,
        label: library::clean_label(&p.label),
        text,
        batch: p.batch,
        color: p.color,
        at_ms: p.at_ms,
        bases: p.bases,
    })
}

/// Applies `p` to `items`. Nothing changes unless the answer is `Ok`. `fits`
/// says whether a record can still be stored on the server.
pub(crate) fn apply(
    items: &mut Vec<Record>,
    p: &Proposal,
    from: &str,
    now: u64,
    fits: impl Fn(&Record) -> bool,
) -> Code {
    let at = p.at_ms.min(now);
    let found = items.iter().position(|r| r.id == p.id);
    let mut theirs = Record {
        id: p.id.clone(),
        kind: p.kind.clone(),
        label: p.label.clone(),
        text: p.text.clone(),
        batch: p.batch,
        color: p.color.clone(),
        pos: 0.0,
        pos_ms: 0,
        updated_ms: at,
        deleted: p.remove,
        sync: None,
        extra: Map::new(),
    };
    if p.remove {
        theirs.label.clear();
        theirs.text.clear();
        theirs.color.clear();
    }
    let full = |items: &[Record]| {
        let max = if p.kind == HOTKEY {
            MAX_HOTKEYS
        } else {
            MAX_MEMOS
        };
        library::ordered(items, &p.kind).len() >= max
    };
    let Some(i) = found else {
        if p.remove {
            return Code::Ok;
        }
        if full(items) {
            return Code::Full;
        }
        // A new hotkey goes last, a new memo first.
        let order = library::ordered(items, &p.kind);
        theirs.pos = if p.kind == HOTKEY {
            order.last().map_or(0.0, |&i| items[i].pos + 1.0)
        } else {
            order.first().map_or(0.0, |&i| items[i].pos - 1.0)
        };
        theirs.pos_ms = now;
        if p.kind == HOTKEY {
            theirs.set_ask(from, None);
        }
        if !fits(&theirs) {
            return Code::Refused;
        }
        items.push(theirs);
        return Code::Ok;
    };
    let l = &items[i];
    if l.kind != p.kind {
        return Code::Refused;
    }
    let same_text = l.label == theirs.label && l.text == theirs.text && l.batch == theirs.batch;
    let equal =
        l.deleted == theirs.deleted && (l.deleted || (same_text && l.color == theirs.color));
    if equal {
        return Code::Ok;
    }
    let current = super::envelope::content_hash(l);
    let (take, lost) = if p.bases.contains(&current) {
        (true, None)
    } else {
        let later = (at, super::envelope::content_hash(&theirs)) > (l.updated_ms, current);
        merge::apart(l, &theirs, later)
    };
    if !take {
        // A removal that is behind, or the older of two hotkeys, is not done.
        let Some(lost) = lost else {
            return Code::Refused;
        };
        if full(items) {
            return Code::Full;
        }
        merge::add_copy(items, i, lost, now);
        return Code::Ok;
    }
    // A revived item, or the copy of the one it replaces, needs room.
    if (l.deleted && !theirs.deleted || lost.is_some()) && full(items) {
        return Code::Full;
    }
    let mut r = l.clone();
    r.label = theirs.label;
    r.text = theirs.text;
    r.batch = theirs.batch;
    r.color = theirs.color;
    r.deleted = theirs.deleted;
    r.updated_ms = library::later(r.updated_ms, at);
    if r.deleted {
        r.clear_ask();
    } else if r.kind == HOTKEY && (l.deleted || !same_text) {
        // What a PC last accepted stays, however many changes follow.
        let prev = match (l.deleted, l.asks()) {
            (true, _) => None,
            (false, true) => l.prev(),
            (false, false) => Some(Prev::of(l)),
        };
        r.set_ask(from, prev);
    }
    if !fits(&r) {
        return Code::Refused;
    }
    items[i] = r;
    if let Some(lost) = lost {
        merge::add_copy(items, i, lost, now);
    }
    Code::Ok
}

// ------------------------------------------------------------ handled ids

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Done {
    device: String,
    eid: String,
    code: Code,
    at_ms: u64,
    until_ms: u64,
}

/// The proposals already handled. It is written in the same commit as what
/// they changed (`library.json`), so a crash cannot part the two.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Handled {
    done: Vec<Done>,
    /// Per device: nothing this old or older is taken, as its id was dropped
    /// to keep the list short.
    floor: BTreeMap<String, u64>,
}

impl Handled {
    pub(crate) fn is_empty(&self) -> bool {
        self.done.is_empty() && self.floor.is_empty()
    }

    pub(crate) fn code(&self, device: &str, eid: &str) -> Option<Code> {
        let mut all = self.done.iter();
        all.find(|d| d.device == device && d.eid == eid)
            .map(|d| d.code)
    }

    pub(crate) fn too_old(&self, device: &str, at_ms: u64, now: u64) -> bool {
        at_ms.saturating_add(KEEP_MS) < now || self.floor.get(device).is_some_and(|&f| at_ms <= f)
    }

    pub(crate) fn record(&mut self, device: &str, eid: &str, code: Code, at_ms: u64, now: u64) {
        self.done.retain(|d| d.until_ms > now);
        self.done.push(Done {
            device: device.to_string(),
            eid: eid.to_string(),
            code,
            at_ms,
            // A clock ahead of ours must not make its id expire first.
            until_ms: at_ms.max(now).saturating_add(KEEP_MS),
        });
        while self.done.iter().filter(|d| d.device == device).count() > PER_DEVICE {
            let oldest = self.done.iter().enumerate();
            let oldest = oldest.filter(|(_, d)| d.device == device);
            let Some((i, at)) = oldest.map(|(i, d)| (i, d.at_ms)).min_by_key(|x| x.1) else {
                return;
            };
            self.done.remove(i);
            let floor = self.floor.entry(device.to_string()).or_default();
            *floor = (*floor).max(at.min(now));
        }
    }
}

#[cfg(test)]
mod tests;
