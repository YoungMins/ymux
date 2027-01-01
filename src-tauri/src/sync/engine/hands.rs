//! The `space` record (the epoch, PROTOCOL.md 9.2) and what is asked of the
//! server for phones (9.5). Failures here park themselves alone: they never
//! back off hotkeys and memos, and never pause the engine.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::{phones, Engine, Mode, Out, Request, SharedPhones, Shelf, INDEX_EVERY_MS};
use crate::sync::envelope;

pub(super) const SPACE: &str = "space";
/// Epochs beyond this are not believed.
const MAX_EPOCH: u32 = 1_000_000;
/// The largest body the server takes.
const MAX_BODY: usize = 128 * 1024;
const RECORD_VERSION: u64 = 1;

/// What this connection knows of the `space` record.
#[derive(Default)]
pub(super) struct SpaceLink {
    /// The server's hash, "" for no record; `None` until the index says.
    pub(super) server: Option<String>,
    /// The hash whose content is known.
    read: Option<String>,
    /// What that version says; 0 for none.
    epoch: u32,
    extra: Map<String, Value>,
    /// From a newer yMux: read, never written over.
    newer: bool,
    wait_until: u64,
    failures: u32,
}

impl SpaceLink {
    /// The epoch already read stays: it never goes down.
    pub(super) fn reconnected(&mut self) {
        let epoch = self.epoch;
        *self = SpaceLink {
            epoch,
            ..SpaceLink::default()
        };
    }
}

pub(super) struct Take {
    device: String,
    id: String,
    eid: String,
    code: &'static str,
}

#[derive(Default)]
pub(super) struct PhoneLink {
    wait_until: u64,
    failures: u32,
    /// `(pairing, epoch)` granted on this connection.
    granted: BTreeSet<(String, u32)>,
    denied: std::collections::BTreeMap<(String, u32), u32>,
    ungranted: BTreeSet<String>,
    leaving: bool,
    /// Leaving: nothing more is waiting, or it is left to the phone.
    read_all: bool,
    pub(super) props_due: bool,
    takes: VecDeque<Take>,
    /// `(device, eid)` whose `take` failed: not asked again on this connection.
    skip: BTreeSet<(String, String)>,
    more: bool,
}

#[derive(Deserialize)]
struct SpaceRecord {
    v: u64,
    id: String,
    kind: String,
    epoch: u32,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

impl Engine {
    pub fn attach_phones(&mut self, phones: SharedPhones) {
        self.phones = Some(phones);
    }

    /// Sync is about to stop here, or the space to end: take what the phones
    /// have waiting, then take every grant back while it still can.
    pub(crate) fn leave_phones(&mut self) {
        self.hands.leaving = true;
        self.hands.read_all = false;
        self.hands.props_due = true;
        self.hands.wait_until = 0;
    }

    /// Time is short: what has not been taken stays with the phone.
    pub(crate) fn stop_reading(&mut self) {
        self.hands.read_all = true;
        self.hands.takes.clear();
        self.hands.wait_until = 0;
    }

    /// The stop did not happen.
    pub(crate) fn stay(&mut self) {
        self.hands.leaving = false;
        self.phones_changed();
    }

    pub(crate) fn phones_left(&self) -> bool {
        let grants = self.phones.as_ref().map(|p| p.lock().grants());
        let mut grants = grants.into_iter().flatten();
        grants.all(|(key, _)| self.hands.ungranted.contains(&key))
    }

    /// Who is paired, or what they may do, changed.
    pub fn phones_changed(&mut self) {
        self.hands.granted.clear();
        self.hands.ungranted.clear();
        self.hands.props_due = true;
    }

    /// What hotkeys and memos are sealed under now.
    pub(super) fn epoch(&self) -> u32 {
        let server = self.space.epoch.max(1);
        self.phones
            .as_ref()
            .map_or(server, |p| p.lock().epoch(server))
    }

    /// The index answered with this entry for the record, or without one.
    pub(super) fn saw_space(&mut self, entry: Option<&Value>) {
        let hash = entry.and_then(|v| v[1].as_str()).unwrap_or("").to_string();
        if hash.is_empty() {
            // Gone from the server: what the ledger remembers is put back.
            self.space.read = Some(String::new());
            self.space.epoch = 0;
        }
        self.space.server = Some(hash);
    }

    /// Read it before writing items. True if a request went out.
    pub(super) fn get_space(&mut self) -> bool {
        let unread = self.space.server.is_some() && self.space.server != self.space.read;
        if !unread || self.elapsed < self.space.wait_until {
            return false;
        }
        let frame = json!({ "t": "sync", "k": "get", "ids": [SPACE] });
        self.send(Request::GetSpace, frame);
        true
    }

    /// A removal still to be carried out, which even a read-only library must
    /// not hold up.
    pub(super) fn phones_owed(&self) -> bool {
        let leaving = self.hands.leaving;
        self.mode != Mode::Join
            && self.phones.as_ref().is_some_and(|p| {
                let p = p.lock();
                p.lost() || !p.revoked().is_empty() || leaving && p.any_granted()
            })
    }

    /// With a library that cannot be read nothing of it moves, but a removed
    /// phone must still lose its grant.
    pub(super) fn pump_read_only(&mut self) {
        if self.hands.leaving {
            self.stop_reading();
        }
        if self.space.server.is_none() {
            if self.elapsed >= self.space.wait_until {
                let frame = json!({ "t": "sync", "k": "get", "ids": [SPACE] });
                self.send(Request::GetSpace, frame);
            }
        } else if !self.get_space() && !self.put_space() {
            self.ungrant();
        }
    }

    /// Store the epoch a removal calls for, or one the server lost.
    pub(super) fn put_space(&mut self) -> bool {
        let Some(server) = self.space.server.clone() else {
            return false;
        };
        if let Some(p) = &self.phones {
            let mut p = p.lock();
            // Unreadable counts as looked at: it must not block for good.
            p.recover(self.space.epoch);
            p.note_epoch(self.space.epoch.max(1));
        }
        let epoch = self.epoch();
        if epoch <= self.space.epoch.max(1)
            || self.space.newer
            || self.space.read.as_ref() != Some(&server)
            || self.elapsed < self.space.wait_until
        {
            return false;
        }
        let mut record = Map::new();
        record.insert("v".into(), RECORD_VERSION.into());
        record.insert("id".into(), SPACE.into());
        record.insert("kind".into(), SPACE.into());
        record.insert("epoch".into(), epoch.into());
        record.insert("by".into(), self.me.clone().into());
        for (k, v) in &self.space.extra {
            record.entry(k.clone()).or_insert_with(|| v.clone());
        }
        let p = Value::Object(record).to_string();
        let Some(body) = envelope::seal_payload(&self.keys, SPACE, 0, p) else {
            self.park_space();
            return false;
        };
        let expected = envelope::record_hash(&body);
        let frame = json!({
            "t": "sync", "k": "put", "id": SPACE, "base": server,
            "e": 0, "body": body, "gone": false,
        });
        self.send(Request::PutSpace(epoch, expected), frame);
        true
    }

    /// Drop a removed or lowered device's grant, and forget what is settled.
    pub(super) fn ungrant(&mut self) -> bool {
        let Some(shared) = self.phones.clone() else {
            return false;
        };
        if self.hands.leaving && !(self.hands.read_all && self.hands.takes.is_empty()) {
            return false;
        }
        let mut phones = shared.lock();
        let stored = self.space.epoch;
        let mut wanted = None;
        // Leaving: every grant goes, whoever may still read.
        let leaving = self.hands.leaving;
        let mut entries = phones.revoked();
        if leaving {
            entries = phones.grants();
        }
        for (key, epoch) in entries {
            let drop = leaving || phones.must_ungrant(&key);
            let done = !drop || self.hands.ungranted.contains(&key);
            if done && stored > epoch && !leaving {
                phones.settled(&key);
            } else if !done && wanted.is_none() {
                wanted = Some(key);
            }
        }
        drop(phones);
        let Some(key) = wanted.filter(|_| self.elapsed >= self.hands.wait_until) else {
            return false;
        };
        let device = phones::id_of(&key);
        let frame = json!({ "t": "sync", "k": "ungrant", "device_id": device });
        self.send(Request::Ungrant(key), frame);
        true
    }

    /// A grant, a `take` or the next proposals, whichever is due.
    pub(super) fn pump_phones(&mut self) {
        let Some(shared) = self.phones.clone() else {
            return;
        };
        if self.elapsed < self.hands.wait_until {
            return;
        }
        let epoch = self.epoch();
        let mut phones = shared.lock();
        // Only once the raise is stored: the other PCs must seal under it too.
        if !self.hands.leaving && self.space.epoch.max(1) >= epoch {
            let due = phones
                .readers()
                .into_iter()
                .find(|d| !self.hands.granted.contains(&(d.key(), epoch)));
            if let Some(d) = due {
                let key = d.key();
                let body = phones::grant_body(&self.keys, &self.me, &d, epoch);
                let Some(body) = body.filter(|_| phones.granting(&key, epoch)) else {
                    drop(phones);
                    return self.park_phones();
                };
                let frame = json!({
                    "t": "sync", "k": "grant", "device_id": d.id, "body": body,
                });
                drop(phones);
                return self.send(Request::Grant(key, epoch), frame);
            }
        }
        if let Some(t) = self.hands.takes.pop_front() {
            let frame = json!({
                "t": "sync", "k": "take", "device_id": t.device, "id": t.id,
                "eid": t.eid, "code": t.code,
            });
            drop(phones);
            return self.send(Request::Take(t), frame);
        }
        if self.hands.props_due && phones.any_granted() {
            drop(phones);
            self.hands.props_due = false;
            self.send(Request::Props, json!({ "t": "sync", "k": "props" }));
        }
    }

    pub(super) fn park_space(&mut self) {
        self.space.failures = (self.space.failures + 1).min(16);
        self.space.wait_until = self.elapsed + (500u64 << self.space.failures).min(INDEX_EVERY_MS);
    }

    pub(super) fn park_phones(&mut self) {
        self.hands.failures = (self.hands.failures + 1).min(16);
        self.hands.wait_until = self.elapsed + (500u64 << self.hands.failures).min(INDEX_EVERY_MS);
    }

    /// Asked again later; while leaving, what is waiting is left instead.
    pub(super) fn park_props(&mut self) {
        self.park_phones();
        self.hands.props_due = true;
        if self.hands.leaving {
            self.stop_reading();
        }
    }

    pub(super) fn park_take(&mut self, take: Take) {
        self.hands.skip.insert((take.device, take.eid));
        self.park_phones();
        if self.hands.leaving {
            self.stop_reading();
        }
    }

    /// True if the answer was to one of these requests. Refusals that are about
    /// the connection go on to the common handler.
    pub(super) fn on_hands_answer(
        &mut self,
        kind: &str,
        frame: &Value,
        request: &Request,
        now: u64,
        shelf: &impl Shelf,
    ) -> bool {
        let code = frame["code"].as_str().unwrap_or("");
        if kind == "no" && matches!(code, "not_entered" | "ended" | "no_space") {
            return false;
        }
        match request {
            Request::GetSpace => {
                let items = frame["items"].as_array().filter(|_| kind == "items");
                let Some(items) = items else {
                    // Looked at and unreadable: do not wait for it.
                    self.park_space();
                    return true;
                };
                self.space.failures = 0;
                let item = items.iter().find(|v| v["id"] == SPACE);
                self.read_space(item);
            }
            Request::PutSpace(epoch, expected) => {
                if kind == "ok" && frame["hash"].as_str() == Some(expected) {
                    self.space.failures = 0;
                    self.space.epoch = *epoch;
                    self.space.server = Some(expected.clone());
                    self.space.read = Some(expected.clone());
                    if let Some(p) = &self.phones {
                        p.lock().note_epoch(*epoch);
                    }
                } else if kind == "no" && code == "conflict" {
                    // Another PC wrote it: read theirs and look again.
                    let hash = frame["hash"].as_str().unwrap_or("").to_string();
                    if hash.is_empty() {
                        self.space.read = Some(String::new());
                        self.space.epoch = 0;
                    }
                    self.space.server = Some(hash);
                } else {
                    self.park_space();
                }
            }
            Request::Grant(key, epoch) => {
                if kind == "ok" {
                    self.hands.failures = 0;
                    self.hands.granted.insert((key.clone(), *epoch));
                    self.hands.props_due = true;
                } else {
                    // One that can never go is left until the next
                    // connection, so it does not hold back the rest.
                    // `denied`: the server does not know the pairing yet, as
                    // when this overtakes `device_add`: a few more tries.
                    let grant = (key.clone(), *epoch);
                    let denied = self.hands.denied.entry(grant.clone()).or_default();
                    *denied += u32::from(code == "denied");
                    if *denied >= 5 || matches!(code, "too_big" | "bad_request") {
                        self.hands.granted.insert(grant);
                    }
                    self.park_phones();
                }
            }
            Request::Ungrant(key) => {
                // `denied`: removed there, which drops the grant too.
                if kind == "ok" || code == "denied" {
                    self.hands.failures = 0;
                    self.hands.ungranted.insert(key.clone());
                } else {
                    self.park_phones();
                }
            }
            Request::Props => {
                let items = frame["items"].as_array().filter(|_| kind == "props");
                let Some(items) = items else {
                    self.park_props();
                    return true;
                };
                self.hands.failures = 0;
                self.hands.more = frame["more"].as_bool().unwrap_or(false);
                self.handle_proposals(items, now, shelf);
                // Nothing new to take: asking again would bring the same.
                self.hands.read_all = !self.hands.more || self.hands.takes.is_empty();
            }
            Request::Take(take) => {
                if kind == "ok" {
                    self.hands.failures = 0;
                    if self.hands.takes.is_empty() && self.hands.more {
                        self.hands.props_due = true;
                    }
                } else {
                    let take = Take {
                        device: take.device.clone(),
                        id: take.id.clone(),
                        eid: take.eid.clone(),
                        code: take.code,
                    };
                    self.park_take(take);
                }
            }
            _ => return false,
        }
        true
    }

    fn read_space(&mut self, item: Option<&Value>) {
        let Some(item) = item else {
            self.space.server = Some(String::new());
            self.space.read = Some(String::new());
            self.space.epoch = 0;
            return;
        };
        let body = item["body"].as_str().unwrap_or("");
        let hash = envelope::record_hash(body);
        let record = (item["e"] == 0)
            .then(|| envelope::open_payload(&self.keys, SPACE, 0, body))
            .flatten()
            .and_then(|p| serde_json::from_str::<SpaceRecord>(&p).ok())
            .filter(|r| r.id == SPACE && r.kind == SPACE && (1..=MAX_EPOCH).contains(&r.epoch));
        // A record that cannot be used says nothing, and is written over when
        // there is something to say.
        self.space.server = Some(hash.clone());
        self.space.read = Some(hash);
        let Some(record) = record else {
            return;
        };
        self.space.newer = record.v > RECORD_VERSION;
        self.space.epoch = record.epoch;
        self.space.extra = record.extra.into_iter().collect();
        self.space.extra.remove("by");
        if let Some(p) = &self.phones {
            p.lock().note_epoch(record.epoch);
        }
    }

    /// The proposals of one answer: each checked now, all committed in one
    /// write with the note that they were handled, then `take`n. A failed
    /// commit leaves them waiting.
    fn handle_proposals(&mut self, items: &[Value], now: u64, shelf: &impl Shelf) {
        let Some(shared) = self.phones.clone() else {
            return;
        };
        let epoch = self.epoch();
        let mut sound = Vec::new();
        for item in items {
            let s = |k: &str| item[k].as_str().unwrap_or("").to_string();
            let (device_id, id, eid, body) = (s("device_id"), s("id"), s("eid"), s("body"));
            if device_id.is_empty() || self.hands.skip.contains(&(device_id.clone(), eid.clone())) {
                continue;
            }
            let take = |code: phones::Code| Take {
                device: device_id.clone(),
                id: id.clone(),
                eid: eid.clone(),
                code: code.word(),
            };
            // The capability as it is at this moment.
            let Some(device) = shared.lock().device(&device_id).cloned() else {
                self.hands.takes.push_back(take(phones::Code::Refused));
                continue;
            };
            if let Some(code) = shelf.with(|l| l.handled().code(&device_id, &eid)) {
                self.hands.takes.push_back(take(code));
                continue;
            }
            let e = item["e"].as_u64().and_then(|e| u32::try_from(e).ok());
            let header = (id.as_str(), eid.as_str(), e.unwrap_or(0), epoch);
            match phones::open(&self.keys, &device, header, &body) {
                Some(p) => sound.push((take(phones::Code::Refused), device.name, p)),
                None => self.hands.takes.push_back(take(phones::Code::Refused)),
            }
        }
        if sound.is_empty() {
            return;
        }
        let keys = &self.keys;
        let me = self.me.clone();
        let fits = |r: &crate::library::Record| {
            envelope::seal(keys, epoch, r, &me).is_some_and(|b| b.len() <= MAX_BODY - 2048)
        };
        let done = shelf.with(|l| {
            l.apply_handled(|items, handled| {
                let mut takes = Vec::new();
                for (mut take, name, p) in sound {
                    let code = handled.code(&take.device, &take.eid).unwrap_or_else(|| {
                        let code = if handled.too_old(&take.device, p.at_ms, now) {
                            phones::Code::Refused
                        } else {
                            phones::apply(items, &p, &name, now, fits)
                        };
                        handled.record(&take.device, &take.eid, code, p.at_ms, now);
                        code
                    });
                    take.code = code.word();
                    takes.push(take);
                }
                takes
            })
        });
        match done {
            Ok((takes, visible)) => {
                if visible {
                    self.out.push(Out::Changed);
                }
                // What they changed goes to the other PCs at once.
                self.rescan = true;
                self.hands.takes.extend(takes);
            }
            Err(_) => {
                self.hands.props_due = true;
                self.back_off("library_write");
            }
        }
    }
}
