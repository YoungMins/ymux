//! The sync state machine. Pure: server frames, library changes and the clock
//! come in, [`Out`] actions come back, and the library is reached through
//! [`Shelf`] so that it is locked only while it is read or changed.
//!
//! One request is out at a time. In order: enter, read the index, fetch what
//! differs, apply it as one commit, then upload what differs.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::Serialize;
use serde_json::{json, Value};

use super::envelope::{self, content_hash, short_content, Keys, Rejected, Remote};
use super::keys::{enter_string, SpaceKey};
use super::merge::{self, agreed, needs_upload, old_tombstone, syncable};
use super::phones::{self, SharedPhones};
use super::settings;
use crate::library::{self, Agreed, Library, Record, HOTKEY, MAX_HOTKEYS, MAX_MEMOS, MEMO};

const REQUEST_TIMEOUT_MS: u64 = 30_000;
const INDEX_EVERY_MS: u64 = 10 * 60 * 1000;
/// An upload waits this long after the last change, and at most `PUSH_MAX_MS`
/// after the first.
const PUSH_QUIET_MS: u64 = 2_000;
const PUSH_MAX_MS: u64 = 10_000;
const ACK_MS: u64 = 2_000;
const BACKOFF_MAX_MS: u64 = 60_000;
/// The most one step of the clock can count for the timers.
const STEP_MAX_MS: u64 = 5_000;
/// Refusals of one item in a row before it waits for the next index.
const CONFLICTS: u32 = 3;
/// Ids kept from `changed` hints: what a space can hold.
const MAX_IDS: usize = 2_000;
const GET_IDS: usize = 32;
/// The server takes 20 requests a second with a burst of 40; stay below.
const PACE_MS: u64 = 60;
const PACE_BURST: u64 = 30;
const MAX_PCS: usize = 32;

/// The library, locked for the length of one call.
pub trait Shelf {
    fn with<T>(&self, f: impl FnOnce(&mut Library) -> T) -> T;
}

impl Shelf for parking_lot::Mutex<Library> {
    fn with<T>(&self, f: impl FnOnce(&mut Library) -> T) -> T {
        f(&mut self.lock())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// A PC already in the space; recreates it if the server lost it.
    Resume,
    /// A new space with a new key.
    Create,
    /// A code typed here: nothing is written or sent before [`Engine::confirm`].
    Join,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Out {
    /// A text frame for the server.
    Send(String),
    /// What the page shows of the library changed: announce it.
    Changed,
    /// The space no longer exists for anyone.
    Ended,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    #[default]
    Off,
    Connecting,
    ServerTooOld,
    Syncing,
    On,
    /// A join is ready for [`Engine::preview`].
    Confirm,
    Paused,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Pc {
    pub id: String,
    pub name: String,
    /// Epoch seconds.
    pub seen: u64,
    pub online: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Status {
    pub state: State,
    /// Why it is paused, or `full` / `too_big` for items left behind.
    pub code: Option<&'static str>,
    pub last_sync_ms: Option<u64>,
    /// Items not yet on the server.
    pub waiting: usize,
    /// Server records that do not verify.
    pub unverifiable: usize,
    /// Records the server could not read from its disk.
    pub unreadable: usize,
    /// Records a newer yMux wrote.
    pub newer: usize,
    pub pcs: Vec<Pc>,
}

/// What a join would leave in the library.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Preview {
    pub hotkeys: usize,
    pub memos: usize,
    pub merged: usize,
    pub over_limit: bool,
    /// The space did not exist: the code may be wrong.
    pub fresh: bool,
    pub unreadable: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum JoinError {
    NotReady,
    TooMany(Preview),
    /// The library could not be written.
    Library,
}

enum Request {
    Enter,
    Index,
    Get(Vec<String>),
    /// The item as it was sent, and the hash its body has.
    Put(Box<Record>, String),
    End,
    /// The `settings` record, and what of it was sent.
    GetSettings,
    PutSettings(Box<settings::Record>, String),
    /// The `space` record (`hands.rs`).
    GetSpace,
    PutSpace(u32, String),
    /// What is asked for phones (`hands.rs`).
    Grant(String, u32),
    Ungrant(String),
    Props,
    Take(Take),
}

pub struct Engine {
    keys: Keys,
    me: String,
    mode: Mode,
    /// `(origin, challenge nonce)` of the connection.
    conn: Option<(String, String)>,
    too_old: bool,
    entered: bool,
    fresh: bool,
    ended: bool,
    end_wanted: bool,
    /// A refusal that a retry will not change until the next connection.
    refused: Option<&'static str>,
    /// A failure being retried after `wait_until`.
    trouble: Option<&'static str>,
    wait_until: u64,
    failures: u32,
    /// Time that has passed, for the timers: the wall clock may be set.
    elapsed: u64,
    last_now: Option<u64>,
    re: u64,
    /// When the requests sent so far would be over, at one per `PACE_MS`.
    paced: u64,
    /// The server's ids and hashes, as last heard.
    index: BTreeMap<String, String>,
    /// Ids to fetch one at a time.
    single: BTreeSet<String>,
    awaiting: Option<(u64, u64, Request)>,
    index_due: bool,
    next_index: u64,
    want: BTreeSet<String>,
    pulled: BTreeMap<String, Remote>,
    /// Confirmed uploads not yet written to the library.
    acks: BTreeMap<String, Agreed>,
    ack_since: Option<u64>,
    /// Server versions that cannot be applied.
    blocked: BTreeMap<String, (String, Rejected)>,
    /// Bad versions still to be written over.
    overwrite: BTreeMap<String, String>,
    /// Conflicts in a row, by id.
    conflicts: BTreeMap<String, u32>,
    /// Items the server will not take, by the content that was refused.
    stuck: BTreeMap<String, (String, &'static str)>,
    /// What to upload may have changed: list it again.
    rescan: bool,
    /// The ids listed, marked as sent and still to go.
    queue: VecDeque<String>,
    /// First and last change not yet uploaded.
    changed: Option<(u64, u64)>,
    last_sync_ms: Option<u64>,
    pcs: Vec<Pc>,
    out: Vec<Out>,
    /// Display settings; `cfg` is what this connection knows of their record.
    settings: Option<SharedSettings>,
    cfg: SettingsLink,
    /// The epoch record, and what is asked for phones.
    phones: Option<SharedPhones>,
    space: SpaceLink,
    hands: PhoneLink,
}

impl Engine {
    /// `desktop_id` is this PC's id on the server.
    pub fn new(key: SpaceKey, desktop_id: &str, mode: Mode, shelf: &impl Shelf) -> Self {
        if mode == Mode::Create {
            // What was agreed with another space must not be trusted here.
            if shelf.with(|l| l.clear_sync()).is_err() {
                tracing::warn!("sync: the library could not be written");
            }
        }
        Engine {
            keys: Keys::new(key),
            me: desktop_id.to_string(),
            mode,
            conn: None,
            too_old: false,
            entered: false,
            fresh: false,
            ended: false,
            end_wanted: false,
            refused: None,
            trouble: None,
            wait_until: 0,
            failures: 0,
            elapsed: 0,
            last_now: None,
            re: 0,
            paced: 0,
            index: BTreeMap::new(),
            single: BTreeSet::new(),
            awaiting: None,
            index_due: true,
            next_index: 0,
            want: BTreeSet::new(),
            pulled: BTreeMap::new(),
            acks: BTreeMap::new(),
            ack_since: None,
            blocked: BTreeMap::new(),
            overwrite: BTreeMap::new(),
            conflicts: BTreeMap::new(),
            stuck: BTreeMap::new(),
            rescan: true,
            queue: VecDeque::new(),
            changed: None,
            last_sync_ms: None,
            pcs: Vec::new(),
            out: Vec::new(),
            settings: None,
            cfg: SettingsLink::default(),
            phones: None,
            space: SpaceLink::default(),
            hands: PhoneLink::default(),
        }
    }

    /// The last request number used. A caller replacing an engine on a live
    /// connection seeds the next one with it (`number_from`), so a late answer
    /// to the old engine never matches.
    pub fn last_re(&self) -> u64 {
        self.re
    }

    pub fn number_from(&mut self, re: u64) {
        self.re = re;
    }

    fn clock(&mut self, now: u64) {
        let step = now.saturating_sub(self.last_now.unwrap_or(now));
        self.elapsed += step.min(STEP_MAX_MS);
        self.last_now = Some(now);
    }

    pub fn drain(&mut self) -> Vec<Out> {
        std::mem::take(&mut self.out)
    }

    /// The server's `ready` arrived. `origin` and `nonce` are the challenge's;
    /// `server_sync` is whether `ready` offered sync.
    pub fn on_connect(
        &mut self,
        origin: &str,
        nonce: &str,
        server_sync: bool,
        now: u64,
        shelf: &impl Shelf,
    ) {
        self.clock(now);
        self.conn = Some((origin.to_string(), nonce.to_string()));
        self.too_old = !server_sync;
        self.entered = false;
        self.refused = None;
        self.trouble = None;
        self.wait_until = 0;
        self.failures = 0;
        self.awaiting = None;
        self.index_due = true;
        self.want.clear();
        self.pulled.clear();
        self.stuck.clear();
        self.single.clear();
        self.rescan = true;
        self.paced = 0;
        self.cfg = SettingsLink::default();
        self.space.reconnected();
        self.hands = PhoneLink::default();
        self.pump(now, shelf);
    }

    pub fn on_disconnect(&mut self, now: u64, shelf: &impl Shelf) {
        self.clock(now);
        self.flush(shelf);
        self.conn = None;
        // What was asked for is gone with the request: no preview until the
        // space is read again.
        self.entered = false;
        self.awaiting = None;
    }

    /// The user changed the library. Call this for every change: nothing else
    /// makes the engine look for one.
    pub fn library_changed(&mut self, now: u64) {
        self.clock(now);
        self.rescan = true;
        let first = self.changed.map_or(self.elapsed, |(first, _)| first);
        self.changed = Some((first, self.elapsed));
    }

    pub fn on_tick(&mut self, now: u64, shelf: &impl Shelf) {
        self.clock(now);
        let late = self.elapsed;
        if matches!(&self.awaiting, Some((_, sent, _)) if late >= sent + REQUEST_TIMEOUT_MS) {
            match self.awaiting.take() {
                Some((_, _, Request::GetSettings | Request::PutSettings(..))) => {
                    self.park_settings()
                }
                Some((_, _, Request::GetSpace | Request::PutSpace(..))) => self.park_space(),
                Some((_, _, Request::Take(take))) => self.park_take(take),
                Some((_, _, Request::Props)) => self.park_props(),
                Some((_, _, Request::Grant(..) | Request::Ungrant(_))) => self.park_phones(),
                _ => self.index_due = true,
            }
        }
        if self.ack_since.is_some_and(|t| late >= t + ACK_MS) {
            self.flush(shelf);
        }
        self.pump(now, shelf);
    }

    /// Delete the space for every PC.
    pub fn end(&mut self, now: u64, shelf: &impl Shelf) {
        self.clock(now);
        self.end_wanted = true;
        self.pump(now, shelf);
    }

    /// A `sync` frame from the server.
    pub fn on_frame(&mut self, text: &str, now: u64, shelf: &impl Shelf) {
        self.clock(now);
        let Ok(frame) = serde_json::from_str::<Value>(text) else {
            return;
        };
        if frame["t"] != "sync" || self.conn.is_none() || self.ended {
            return;
        }
        match frame["k"].as_str() {
            Some("changed") => self.on_changed(&frame, shelf),
            // Late from a space since left: not about this one.
            Some("ended") if self.entered => self.on_ended(shelf),
            Some("ended") => return,
            Some("pcs") if self.entered => self.pcs = pcs(&frame["pcs"]),
            Some("prop") => self.hands.props_due = true,
            Some(kind) => {
                let re = frame["re"].as_u64();
                if self.awaiting.as_ref().map(|a| a.0) != re || re.is_none() {
                    return;
                }
                let Some((_, _, request)) = self.awaiting.take() else {
                    return;
                };
                self.on_answer(kind, &frame, request, now, shelf);
            }
            None => return,
        }
        self.pump(now, shelf);
    }

    fn on_changed(&mut self, frame: &Value, shelf: &impl Shelf) {
        let (Some(id), Some(hash)) = (frame["id"].as_str(), frame["hash"].as_str()) else {
            return;
        };
        if self.entered && id == SETTINGS {
            self.cfg.server = Some(hash.to_string());
            return;
        }
        if self.entered && id == SPACE {
            self.space.server = Some(hash.to_string());
            return;
        }
        if !self.entered || !is_item_id(id) {
            return;
        }
        if !self.index.contains_key(id) && self.index.len() >= MAX_IDS {
            return;
        }
        self.index.insert(id.to_string(), hash.to_string());
        let known = match self.mode {
            Mode::Join => self.pulled.get(id).map(|r| r.hash.clone()),
            _ => self.agreed_hash(id, shelf),
        };
        if known.as_deref() != Some(hash) {
            self.want.insert(id.to_string());
        }
    }

    fn agreed_hash(&self, id: &str, shelf: &impl Shelf) -> Option<String> {
        if let Some(a) = self.acks.get(id) {
            return Some(a.hash.clone());
        }
        shelf.with(|l| {
            let r = l.records().iter().find(|r| r.id == id)?;
            r.sync.as_ref().map(|a| a.hash.clone())
        })
    }

    fn on_ended(&mut self, shelf: &impl Shelf) {
        self.flush(shelf);
        self.ended = true;
        self.end_wanted = false;
        self.awaiting = None;
        self.out.push(Out::Ended);
    }

    fn back_off(&mut self, code: &'static str) {
        self.failures = (self.failures + 1).min(16);
        self.trouble = Some(code);
        self.wait_until = self.elapsed + (500u64 << self.failures).min(BACKOFF_MAX_MS);
    }

    fn on_answer(
        &mut self,
        kind: &str,
        frame: &Value,
        request: Request,
        now: u64,
        shelf: &impl Shelf,
    ) {
        if matches!(request, Request::GetSettings | Request::PutSettings(..))
            && self.on_settings_answer(kind, frame, &request, now)
        {
            return;
        }
        if self.on_hands_answer(kind, frame, &request, now, shelf) {
            return;
        }
        match (kind, request) {
            ("no", request) => self.on_refused(frame, request, now, shelf),
            ("ok", Request::Enter) => {
                self.answered();
                self.entered = true;
                self.index_due = true;
                // While joining, a reconnect must not forget that the first
                // `enter` made the space.
                let fresh = frame["fresh"].as_bool().unwrap_or(false);
                self.fresh = fresh || (self.fresh && self.mode == Mode::Join);
                self.pcs = pcs(&frame["pcs"]);
            }
            ("index", Request::Index) => self.on_index(&frame["items"], now, shelf),
            ("items", Request::Get(ids)) => self.on_items(frame, ids, now, shelf),
            ("ok", Request::Put(sent, expected)) => {
                let Some(hash) = frame["hash"].as_str() else {
                    return self.back_off("bad_answer");
                };
                self.answered();
                if hash != expected {
                    // Not what was sent: taking it would send it again.
                    return self.park(&sent, "bad_answer");
                }
                self.conflicts.remove(&sent.id);
                self.acks.insert(sent.id.clone(), agreed(&sent, hash));
                self.ack_since.get_or_insert(self.elapsed);
                self.blocked.remove(&sent.id);
                self.overwrite.remove(&sent.id);
                self.stuck.remove(&sent.id);
                self.last_sync_ms = Some(now);
            }
            ("ok", Request::End) => self.on_ended(shelf),
            _ => {
                self.index_due = true;
                self.back_off("bad_answer");
            }
        }
    }

    fn answered(&mut self) {
        self.failures = 0;
        self.trouble = None;
    }

    /// Leave this item until the next index, or until it changes.
    fn park(&mut self, sent: &Record, code: &'static str) {
        self.stuck
            .insert(sent.id.clone(), (content_hash(sent), code));
    }

    fn on_refused(&mut self, frame: &Value, request: Request, now: u64, shelf: &impl Shelf) {
        self.rescan = true;
        let code = frame["code"].as_str().unwrap_or("");
        match (code, &request) {
            ("conflict", Request::Put(sent, _)) => {
                let id = sent.id.clone();
                let seen = self.conflicts.entry(id.clone()).or_default();
                *seen += 1;
                if *seen >= CONFLICTS {
                    self.park(sent, "conflict");
                }
                self.blocked.remove(&id);
                self.overwrite.remove(&id);
                match frame["hash"].as_str() {
                    Some("") => self.mark_missing(&BTreeSet::from([id]), now, shelf),
                    _ => {
                        self.want.insert(id);
                    }
                }
            }
            ("full" | "storage" | "too_big" | "bad_request", Request::Put(sent, _)) => {
                let code = match code {
                    "full" => "full",
                    "storage" => "storage",
                    "too_big" => "too_big",
                    _ => "bad_request",
                };
                self.park(sent, code);
            }
            ("not_entered", _) => self.entered = false,
            // The space vanished under us: enter, which recreates it.
            ("no_space", _) if self.entered => {
                self.entered = false;
                self.index_due = true;
                self.back_off("no_space");
            }
            ("ended", _) => self.on_ended(shelf),
            ("denied", _) => self.refused = Some("denied"),
            ("limit", _) => self.refused = Some("limit"),
            ("no_space", _) => self.refused = Some("no_space"),
            ("storage", Request::Get(ids)) => {
                if let [id] = ids.as_slice() {
                    // Left alone: it may hold a newer version than ours.
                    let hash = self.index.get(id).cloned().unwrap_or_default();
                    self.pulled.remove(id);
                    self.overwrite.remove(id);
                    self.blocked
                        .insert(id.clone(), (hash, Rejected::Unreadable));
                } else {
                    self.single.extend(ids.iter().cloned());
                    self.want.extend(ids.iter().cloned());
                }
            }
            (code, _) => {
                let code = match code {
                    "rate" => "rate",
                    "storage" => "storage",
                    _ => "refused",
                };
                if matches!(request, Request::Index) {
                    self.index_due = true;
                }
                if let Request::Get(ids) = request {
                    self.want.extend(ids);
                }
                self.back_off(code);
            }
        }
    }

    fn on_index(&mut self, items: &Value, now: u64, shelf: &impl Shelf) {
        let Some(items) = items.as_array() else {
            self.index_due = true;
            return self.back_off("bad_answer");
        };
        self.answered();
        self.saw_space(items.iter().find(|v| v[0] == SPACE));
        self.hands.props_due = true;
        let mine = items.iter().find(|v| v[0] == SETTINGS);
        self.cfg.server = Some(mine.and_then(|v| v[1].as_str()).unwrap_or("").to_string());
        let index: BTreeMap<String, String> = items
            .iter()
            .filter_map(|v| Some((v[0].as_str()?.to_string(), v[1].as_str()?.to_string())))
            .filter(|(id, _)| is_item_id(id))
            .collect();
        let same = |id: &String, hash: &String| index.get(id) == Some(hash);
        // An unreadable record is tried again.
        self.blocked
            .retain(|id, (hash, why)| *why != Rejected::Unreadable && same(id, hash));
        self.overwrite.retain(|id, hash| same(id, hash));
        self.single.clear();
        // Only what cannot pass until it changes stays parked.
        self.stuck
            .retain(|_, s| matches!(s.1, "too_big" | "bad_request"));
        self.conflicts.clear();
        self.rescan = true;
        self.index_due = false;
        self.next_index = self.elapsed + INDEX_EVERY_MS;
        self.want.clear();
        self.pulled.clear();
        let mut known = BTreeMap::new();
        if self.mode != Mode::Join {
            let gone = |id: &str| !index.contains_key(id);
            if !self.commit(shelf, |r| merge::forget_missing(r, gone, now)) {
                self.index_due = true;
                return;
            }
            known = shelf.with(|l| {
                l.records()
                    .iter()
                    .filter_map(|r| Some((r.id.clone(), r.sync.as_ref()?.hash.clone())))
                    .collect()
            });
            self.last_sync_ms = Some(now);
        }
        for (id, hash) in &index {
            if !self.blocked.contains_key(id) && known.get(id) != Some(hash) {
                self.want.insert(id.clone());
            }
        }
        self.index = index;
    }

    fn on_items(&mut self, frame: &Value, asked: Vec<String>, now: u64, shelf: &impl Shelf) {
        let Some(items) = frame["items"].as_array() else {
            self.index_due = true;
            return self.back_off("bad_answer");
        };
        let more: BTreeSet<&str> = frame["more"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        self.rescan = true;
        let mut progress = false;
        let mut missing = BTreeSet::new();
        for id in asked {
            let item = items.iter().find(|v| v["id"].as_str() == Some(&id));
            let Some(item) = item else {
                if more.contains(id.as_str()) {
                    self.want.insert(id);
                } else {
                    progress = true;
                    self.pulled.remove(&id);
                    missing.insert(id);
                }
                continue;
            };
            progress = true;
            let body = item["body"].as_str().unwrap_or("");
            let e = item["e"].as_u64().and_then(|e| u32::try_from(e).ok());
            let opened = match e {
                Some(e) => envelope::open(&self.keys, &id, e, body),
                None => Err(Rejected::Bad),
            };
            match opened {
                Ok(remote) => {
                    self.blocked.remove(&id);
                    self.overwrite.remove(&id);
                    self.pulled.insert(id, remote);
                }
                Err(why) => {
                    let hash = envelope::record_hash(body);
                    self.pulled.remove(&id);
                    // Once for each bad version.
                    let new = self.blocked.get(&id).map(|b| &b.0) != Some(&hash);
                    if why == Rejected::Bad && new && self.mode != Mode::Join {
                        self.overwrite.insert(id.clone(), hash.clone());
                    }
                    self.blocked.insert(id, (hash, why));
                }
            }
        }
        if self.mode != Mode::Join && !missing.is_empty() {
            self.mark_missing(&missing, now, shelf);
        }
        if progress {
            self.answered();
        } else {
            self.back_off("bad_answer");
        }
    }

    /// The server no longer has these.
    fn mark_missing(&mut self, ids: &BTreeSet<String>, now: u64, shelf: &impl Shelf) {
        for id in ids {
            self.index.remove(id);
        }
        self.commit(shelf, |items| {
            merge::forget_missing(items, |id| ids.contains(id), now)
        });
    }

    /// One library commit: the confirmed uploads first, then `f`.
    fn commit(&mut self, shelf: &impl Shelf, f: impl FnOnce(&mut Vec<Record>)) -> bool {
        let acks = &self.acks;
        let done = shelf.with(|l| {
            l.apply(|items| {
                for r in items.iter_mut() {
                    if let Some(a) = acks.get(&r.id) {
                        let Agreed { past, old, .. } = r.sync.take().unwrap_or_default();
                        r.sync = Some(Agreed {
                            past,
                            old,
                            ..a.clone()
                        });
                    }
                }
                f(items)
            })
        });
        match done {
            Ok(visible) => {
                self.acks.clear();
                self.ack_since = None;
                if self.trouble == Some("library_write") {
                    self.trouble = None;
                }
                if visible {
                    self.out.push(Out::Changed);
                }
                true
            }
            Err(_) => {
                self.back_off("library_write");
                false
            }
        }
    }

    fn flush(&mut self, shelf: &impl Shelf) {
        // After a failed write, not before its back-off is over.
        let waiting = self.trouble == Some("library_write") && self.elapsed < self.wait_until;
        if !self.acks.is_empty() && !waiting {
            self.commit(shelf, |_| {});
        }
    }

    fn apply_pulled(&mut self, now: u64, shelf: &impl Shelf) -> bool {
        let pulled = std::mem::take(&mut self.pulled);
        let mut left = Vec::new();
        let done = self.commit(shelf, |items| {
            for (id, s) in &pulled {
                if !merge::merge(items, s, now) {
                    left.push((id.clone(), s.hash.clone()));
                }
            }
        });
        if !done {
            self.pulled = pulled;
        }
        self.rescan = true;
        for (id, hash) in left {
            self.blocked.insert(id, (hash, Rejected::Newer));
        }
        done
    }

    /// The version an upload of `r` would replace, if it is to be uploaded.
    fn base_for(&self, r: &Record, now: u64) -> Option<String> {
        if !syncable(r)
            || self
                .stuck
                .get(&r.id)
                .is_some_and(|s| s.0 == content_hash(r))
        {
            return None;
        }
        if let Some((hash, _)) = self.blocked.get(&r.id) {
            let over = self.overwrite.get(&r.id) == Some(hash);
            return over.then(|| hash.clone());
        }
        let a = self.acks.get(&r.id).or(r.sync.as_ref());
        to_upload(r, a, now).then(|| a.map_or_else(String::new, |a| a.hash.clone()))
    }

    /// List what is to be uploaded and note, in one commit, that it is sent: an
    /// upload whose answer never comes must still count as part of its past.
    fn list(&mut self, now: u64, shelf: &impl Shelf) -> bool {
        let ids: BTreeSet<String> = shelf.with(|l| {
            let pending = l
                .records()
                .iter()
                .filter(|r| self.base_for(r, now).is_some());
            pending.map(|r| r.id.clone()).collect()
        });
        let stored = self.commit(shelf, |items| {
            for r in items.iter_mut().filter(|r| ids.contains(&r.id)) {
                let current = [short_content(r)];
                let a = r.sync.get_or_insert_with(Agreed::default);
                a.past = merge::lineage(&current, &a.past, &[]);
                a.old.retain(|p| *p != current[0]);
            }
        });
        if stored {
            self.queue = ids.into_iter().collect();
            self.rescan = false;
        }
        stored
    }

    fn send(&mut self, request: Request, mut frame: Value) {
        self.re += 1;
        self.paced = self.paced.max(self.elapsed) + PACE_MS;
        frame["re"] = self.re.into();
        self.out.push(Out::Send(frame.to_string()));
        self.awaiting = Some((self.re, self.elapsed, request));
    }

    /// Send the next request, if one is due and none is out.
    fn pump(&mut self, now: u64, shelf: &impl Shelf) {
        let Some((origin, nonce)) = &self.conn else {
            return;
        };
        if self.too_old
            || self.ended
            || self.refused.is_some()
            || self.awaiting.is_some()
            || self.elapsed < self.wait_until
            || self.paced.saturating_sub(self.elapsed) >= PACE_BURST * PACE_MS
        {
            return;
        }
        // A library that cannot be read is not an empty one.
        let read_only = shelf.with(|l| l.read_only());
        if read_only && !self.phones_owed() {
            return;
        }
        if !self.entered {
            let signed = enter_string(&self.keys.space, &self.me, origin, nonce);
            let frame = json!({
                "t": "sync", "k": "enter", "vk": self.keys.vk,
                "sig": self.keys.write.sign(signed.as_bytes()), "create": true,
            });
            self.send(Request::Enter, frame);
        } else if read_only {
            self.pump_read_only();
        } else if self.end_wanted {
            self.send(Request::End, json!({ "t": "sync", "k": "end" }));
        } else if self.index_due || self.elapsed >= self.next_index {
            self.index_due = true;
            self.send(Request::Index, json!({ "t": "sync", "k": "index" }));
        } else if self.get_space() {
        } else if !self.want.is_empty() {
            let alone = self.want.iter().find(|id| self.single.contains(*id));
            let ids: Vec<String> = match alone {
                Some(id) => vec![id.clone()],
                None => self.want.iter().take(GET_IDS).cloned().collect(),
            };
            for id in &ids {
                self.want.remove(id);
            }
            let frame = json!({ "t": "sync", "k": "get", "ids": ids });
            self.send(Request::Get(ids), frame);
        } else if self.mode != Mode::Join {
            // A removal comes first: the new epoch, then the grant goes.
            if self.put_space() || self.ungrant() {
                return;
            }
            self.push(now, shelf);
            // Hotkeys and memos first, phones next.
            if self.awaiting.is_none() {
                self.pump_phones();
            }
            if self.awaiting.is_none() {
                self.pump_settings(now);
            }
        }
    }

    fn push(&mut self, now: u64, shelf: &impl Shelf) {
        if !self.pulled.is_empty() && !self.apply_pulled(now, shelf) {
            return;
        }
        let due = self.changed.map_or(true, |(first, last)| {
            self.elapsed >= (last + PUSH_QUIET_MS).min(first + PUSH_MAX_MS)
        });
        let held = self
            .phones
            .as_ref()
            .is_some_and(|p| p.lock().holds_writes());
        if due && !held {
            self.changed = None;
            loop {
                if self.rescan && !self.list(now, shelf) {
                    return;
                }
                let Some(id) = self.queue.pop_front() else {
                    break;
                };
                let next = shelf.with(|l| {
                    let r = l.records().iter().find(|r| r.id == id)?;
                    Some((r.clone(), self.base_for(r, now)?))
                });
                let Some((r, base)) = next else { continue };
                let marked = r.sync.as_ref().and_then(|a| a.past.first());
                if marked != Some(&short_content(&r)) {
                    // Changed since it was listed.
                    self.rescan = true;
                    continue;
                }
                let e = self.epoch();
                let Some(body) = envelope::seal(&self.keys, e, &r, &self.me) else {
                    self.park(&r, "bad_request");
                    continue;
                };
                let frame = json!({
                    "t": "sync", "k": "put", "id": r.id, "base": base,
                    "e": e, "body": body, "gone": r.deleted,
                });
                let expected = envelope::record_hash(&body);
                return self.send(Request::Put(Box::new(r), expected), frame);
            }
        }
        self.flush(shelf);
    }

    fn join_ready(&self) -> bool {
        self.mode == Mode::Join
            && self.entered
            && !self.index_due
            && self.want.is_empty()
            && self.awaiting.is_none()
    }

    fn joined(&self, records: &mut Vec<Record>, now: u64) -> Preview {
        let remotes: Vec<&Remote> = self.pulled.values().collect();
        let merged = merge::join(records, &remotes, now);
        let count = |kind| library::ordered(records, kind).len();
        let (hotkeys, memos) = (count(HOTKEY), count(MEMO));
        Preview {
            hotkeys,
            memos,
            merged,
            over_limit: hotkeys > MAX_HOTKEYS || memos > MAX_MEMOS,
            fresh: self.fresh,
            unreadable: self.blocked.len(),
        }
    }

    /// What confirming a join would do. Writes nothing; `None` until the space
    /// has been read.
    pub fn preview(&self, now: u64, shelf: &impl Shelf) -> Option<Preview> {
        if !self.join_ready() {
            return None;
        }
        let mut records = shelf.with(|l| (!l.read_only()).then(|| l.records().to_vec()))?;
        Some(self.joined(&mut records, now))
    }

    /// Join the space, against the library as it is now, in one commit. The
    /// caller copies the file aside first.
    pub fn confirm(&mut self, now: u64, shelf: &impl Shelf) -> Result<Preview, JoinError> {
        let preview = self.preview(now, shelf).ok_or(JoinError::NotReady)?;
        if preview.over_limit {
            return Err(JoinError::TooMany(preview));
        }
        let mut result = None;
        let done = shelf.with(|l| {
            l.apply(|items| {
                // Counted again: the library may have changed since.
                let mut joined = items.clone();
                let p = self.joined(&mut joined, now);
                if !p.over_limit {
                    *items = joined;
                }
                result = Some(p);
            })
        });
        let visible = done.map_err(|_| JoinError::Library)?;
        let preview = result.ok_or(JoinError::Library)?;
        if preview.over_limit {
            return Err(JoinError::TooMany(preview));
        }
        if visible {
            self.out.push(Out::Changed);
        }
        self.mode = Mode::Resume;
        self.rescan = true;
        // What did not verify while joining is looked at again.
        self.blocked.retain(|_, b| b.1 != Rejected::Bad);
        self.pulled.clear();
        self.index_due = true;
        self.pump(now, shelf);
        Ok(preview)
    }

    pub fn status(&self, shelf: &impl Shelf) -> Status {
        let now = self.last_now.unwrap_or(0);
        let (read_only, waiting) = shelf.with(|l| {
            let waiting = l
                .records()
                .iter()
                .filter(|r| syncable(r))
                .filter(|r| to_upload(r, self.acks.get(&r.id).or(r.sync.as_ref()), now))
                .count();
            (l.read_only(), waiting)
        });
        let paused = if read_only {
            Some("read_only")
        } else {
            self.refused.or(self.trouble)
        };
        let busy = !self.entered
            || self.awaiting.is_some()
            || self.index_due
            || !self.want.is_empty()
            || !self.pulled.is_empty()
            || self.changed.is_some()
            || self.rescan
            || !self.queue.is_empty();
        let state = if self.ended {
            State::Ended
        } else if paused.is_some() {
            State::Paused
        } else if self.conn.is_none() {
            State::Connecting
        } else if self.too_old {
            State::ServerTooOld
        } else if self.join_ready() {
            State::Confirm
        } else if busy {
            State::Syncing
        } else {
            State::On
        };
        let blocked = |why| self.blocked.values().filter(|b| b.1 == why).count();
        Status {
            state,
            code: paused.or_else(|| self.stuck.values().next().map(|s| s.1)),
            last_sync_ms: self.last_sync_ms,
            waiting,
            unverifiable: blocked(Rejected::Bad),
            unreadable: blocked(Rejected::Unreadable),
            newer: blocked(Rejected::Newer),
            pcs: self.pcs.clone(),
        }
    }
}

// ------------------------------------------------- the epoch and phones

mod hands;
use hands::{PhoneLink, SpaceLink, Take, SPACE};

// ------------------------------------------------------------ settings
//
// One more record, `settings` (epoch 0), outside the index of items. Its
// failures park it alone: they never back off hotkeys and memos.

const SETTINGS: &str = "settings";

pub type SharedSettings = std::sync::Arc<parking_lot::Mutex<settings::Store>>;

#[derive(Default)]
struct SettingsLink {
    /// The server's hash, "" for no record; `None` until the index says.
    server: Option<String>,
    /// A version that cannot be used, and whether to write over it.
    skip: Option<(String, bool)>,
    wait_until: u64,
    failures: u32,
    conflicts: u32,
    /// `server` when the request out was sent: a hint may overtake its answer.
    asked: Option<String>,
    /// First and last change not yet uploaded.
    changed: Option<(u64, u64)>,
}

impl Engine {
    pub fn attach_settings(&mut self, store: SharedSettings) {
        self.settings = Some(store);
    }

    /// The page reported a change.
    pub fn settings_changed(&mut self, now: u64) {
        self.clock(now);
        let first = self.cfg.changed.map_or(self.elapsed, |(first, _)| first);
        self.cfg.changed = Some((first, self.elapsed));
    }

    fn park_settings(&mut self) {
        self.cfg.failures = (self.cfg.failures + 1).min(16);
        self.cfg.conflicts = 0;
        self.cfg.wait_until = self.elapsed + (500u64 << self.cfg.failures).min(INDEX_EVERY_MS);
    }

    fn pump_settings(&mut self, now: u64) {
        let Some(shared) = self.settings.clone() else {
            return;
        };
        let (Some(server), true) = (self.cfg.server.clone(), self.elapsed >= self.cfg.wait_until)
        else {
            return;
        };
        self.cfg.asked = Some(server.clone());
        let mut store = shared.lock();
        if !store.active() {
            return;
        }
        let skip = self.cfg.skip.as_ref().filter(|s| s.0 == server);
        let over = match skip {
            Some((_, false)) => return,
            Some(_) => true,
            None => false,
        };
        if server.is_empty() || over {
            store.missing(now);
        } else if server != store.hash() {
            let frame = json!({ "t": "sync", "k": "get", "ids": [SETTINGS] });
            return self.send(Request::GetSettings, frame);
        }
        let due = self.cfg.changed.map_or(true, |(first, last)| {
            self.elapsed >= (last + PUSH_QUIET_MS).min(first + PUSH_MAX_MS)
        });
        if !due || !store.dirty() {
            return;
        }
        let (record, payload) = store.record(&self.me);
        let body = payload.and_then(|p| envelope::seal_payload(&self.keys, SETTINGS, 0, p));
        let Some(body) = body else {
            return self.park_settings();
        };
        self.cfg.changed = None;
        let expected = envelope::record_hash(&body);
        let frame = json!({
            "t": "sync", "k": "put", "id": SETTINGS, "base": server,
            "e": 0, "body": body, "gone": false,
        });
        self.send(Request::PutSettings(Box::new(record), expected), frame);
    }

    /// False for a refusal that is about the connection, not this record.
    fn on_settings_answer(
        &mut self,
        kind: &str,
        frame: &Value,
        request: &Request,
        now: u64,
    ) -> bool {
        let Some(shared) = self.settings.clone() else {
            return true;
        };
        match (kind, request) {
            ("no", _) => match frame["code"].as_str().unwrap_or("") {
                "conflict" => {
                    self.cfg.server = Some(frame["hash"].as_str().unwrap_or("").to_string());
                    self.cfg.skip = None;
                    self.cfg.conflicts += 1;
                    if self.cfg.conflicts >= CONFLICTS {
                        self.park_settings();
                    }
                }
                "storage" | "full" | "too_big" | "bad_request" => self.park_settings(),
                _ => return false,
            },
            ("items", Request::GetSettings) => {
                self.answered();
                let items = frame["items"].as_array();
                let item = items.and_then(|a| a.iter().find(|v| v["id"] == SETTINGS));
                let Some(item) = item else {
                    self.cfg.server = Some(String::new());
                    return true;
                };
                let body = item["body"].as_str().unwrap_or("");
                let hash = envelope::record_hash(body);
                if self.cfg.server == self.cfg.asked {
                    self.cfg.server = Some(hash.clone());
                }
                let payload = (item["e"] == 0)
                    .then(|| envelope::open_payload(&self.keys, SETTINGS, 0, body))
                    .flatten();
                match payload.map_or(Err(false), |p| settings::parse(&p)) {
                    Ok(record) => {
                        self.cfg.skip = None;
                        self.cfg.failures = 0;
                        shared.lock().merge(record, hash, now);
                    }
                    Err(newer) => self.cfg.skip = Some((hash, !newer)),
                }
            }
            ("ok", Request::PutSettings(sent, expected))
                if frame["hash"].as_str() == Some(expected.as_str()) =>
            {
                self.answered();
                shared.lock().acked(sent, expected.clone());
                let hinted = self.cfg.server != self.cfg.asked;
                let server = if hinted {
                    self.cfg.server.take()
                } else {
                    Some(expected.clone())
                };
                self.cfg = SettingsLink {
                    server,
                    changed: self.cfg.changed,
                    ..SettingsLink::default()
                };
            }
            _ => self.park_settings(),
        }
        true
    }
}

/// Not a tombstone that was never sent, or one too old to send.
fn to_upload(r: &Record, a: Option<&Agreed>, now: u64) -> bool {
    !(r.deleted && a.is_none()) && !old_tombstone(r, now) && needs_upload(r, a)
}

fn is_item_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id)
}

/// The PCs of an `enter` answer, for display.
fn pcs(v: &Value) -> Vec<Pc> {
    v.as_array()
        .into_iter()
        .flatten()
        .take(MAX_PCS)
        .filter_map(|p| {
            Some(Pc {
                id: library::clean_label(p["id"].as_str()?),
                name: library::clean_label(p["name"].as_str().unwrap_or("")),
                seen: p["seen"].as_u64().unwrap_or(0),
                online: p["online"].as_bool().unwrap_or(false),
            })
        })
        .collect()
}
