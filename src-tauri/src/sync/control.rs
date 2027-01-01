//! Everything the app decides about sync, without Tauri: when the space key is
//! made, stored and forgotten, what a join copies aside, and what the page is
//! told. The engine does the protocol; `runtime` owns the commands and events.
//!
//! Lock order: the caller's lock around [`Control`] first, then the library or
//! the secret store (each for one call, never both). Nothing takes the
//! `Control` lock while holding either.
//!
//! What a crash leaves behind:
//! - **Start**: the key is stored at the first index answer, before the first
//!   upload is handed to the socket. Earlier: nothing here, an empty space on
//!   the server.
//! - **Join**: copy aside, merge into the library, store the key, send. Cut
//!   between merge and key: typing the code again matches the items by id.
//! - **Replace**: `sync.json` names the old space first; the key is swapped
//!   only after the server ended it. Restarting in between sends `end` again,
//!   which the server answers with `ended`, and the swap happens then.
//! - **Stop / ended elsewhere**: the key goes before the agreed data, so what
//!   is left is harmless.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use super::engine::{Engine, Mode, Out, Preview, SharedSettings, State};
use super::envelope::Keys;
use super::keys::SpaceKey;
use super::phones::{Device, Phones, SharedPhones};
use super::settings::{Store, Values};
use crate::library::Library;
use crate::secrets::SecretStore;

pub const SECRET_ID: &str = "sync";
const FIELD: &str = "secret";
const SAVE_EVERY_MS: u64 = 60_000;
const ASIDE_COPIES: u32 = 5;

/// The relay connection, once the server said `ready`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    pub origin: String,
    pub nonce: String,
    pub server_sync: bool,
    pub desktop_id: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    #[default]
    Off,
    Starting,
    Joining,
    On,
}

/// `sync_status` and `sync://changed`. Holds no key, code or item text.
#[derive(Debug, Clone, Default, Serialize)]
pub struct SyncStatus {
    pub phase: Phase,
    /// `off`, `no_server`, or the engine's state.
    pub state: &'static str,
    pub code: Option<&'static str>,
    pub last_sync_ms: Option<u64>,
    pub waiting: usize,
    /// Records that do not verify, cannot be read or are from a newer yMux.
    pub unverifiable: usize,
    pub pcs: Vec<PcView>,
    /// Set while a join waits for the owner's yes.
    pub preview: Option<Preview>,
    pub replacing: bool,
    /// Display settings follow too; `None`: their file cannot be used.
    pub settings_sync: Option<bool>,
    /// Phones paired with this PC that get hotkeys and memos.
    pub phones: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PcView {
    pub name: String,
    pub me: bool,
    pub online: bool,
    pub seen: u64,
}

/// `<config>/sync.json`: what must survive a restart and is not secret.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    /// The space was ended by another PC.
    ended: bool,
    /// The id of the space a "remove other PCs" is ending.
    replacing: Option<String>,
    last_sync_ms: Option<u64>,
}

pub struct Control {
    secrets: Arc<SecretStore>,
    path: PathBuf,
    saved: Saved,
    phase: Phase,
    key: Option<SpaceKey>,
    engine: Option<Engine>,
    /// The desktop id the engine was made with.
    engine_id: String,
    link: Option<Link>,
    /// The secret store could not be read: paused, and nothing is minted.
    unreadable: bool,
    /// The last engine's last request number.
    re: u64,
    outbox: Vec<String>,
    library_changed: bool,
    /// Something in here panicked: off until the next connection.
    crashed: bool,
    settings: SharedSettings,
    phones: SharedPhones,
}

impl Control {
    pub fn new(secrets: Arc<SecretStore>, path: PathBuf, library: &Mutex<Library>) -> Self {
        let saved = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let settings = Store::load(path.with_file_name("sync-settings.json"));
        let phones = Phones::load(path.with_file_name("sync-phones.json"));
        let mut c = Control {
            phones: Arc::new(Mutex::new(phones)),
            settings: Arc::new(Mutex::new(settings)),
            secrets,
            path,
            saved,
            phase: Phase::Off,
            key: None,
            engine: None,
            engine_id: String::new(),
            link: None,
            unreadable: false,
            re: 0,
            outbox: Vec::new(),
            library_changed: false,
            crashed: false,
        };
        c.load_key(library);
        c
    }

    /// Run `f`, and do not let a panic in it reach the caller (the phone
    /// link's thread). After one, everything held here is dropped and read
    /// again from disk; `None`.
    pub fn guarded<R>(
        &mut self,
        library: &Mutex<Library>,
        f: impl FnOnce(&mut Control) -> R,
    ) -> Option<R> {
        let out = catch_unwind(AssertUnwindSafe(|| f(self))).ok();
        if out.is_none() {
            // No payload: it could quote an item.
            tracing::error!("sync: stopped after a panic until the next connection");
            let phones = self.phones.clone();
            *self = Control::new(self.secrets.clone(), self.path.clone(), library);
            // Who is paired is not read from disk here: keep what was told.
            self.phones = phones;
            self.crashed = true;
        }
        out
    }

    fn load_key(&mut self, library: &Mutex<Library>) {
        let stored = match self.secrets.get_checked(SECRET_ID, FIELD) {
            Ok(s) => s,
            Err(_) => {
                self.unreadable = true;
                return;
            }
        };
        let key = match stored.as_deref().map(SpaceKey::from_secret) {
            None => None,
            Some(Some(key)) => Some(key),
            // Present but not a key: never replace it.
            Some(None) => {
                self.unreadable = true;
                return;
            }
        };
        self.unreadable = false;
        let Some(key) = key else { return };
        if self.saved.ended {
            self.forget(library);
            return;
        }
        let space = Keys::new(key.clone()).space;
        if self.saved.replacing.as_ref().is_some_and(|s| *s != space) {
            self.saved.replacing = None;
            self.save();
        }
        self.key = Some(key);
        self.phase = Phase::On;
    }

    fn save(&self) {
        let written = serde_json::to_vec(&self.saved)
            .map_err(std::io::Error::other)
            .and_then(|b| crate::durable::write_atomic(&self.path, &b));
        if let Err(e) = written {
            tracing::warn!(error = %e.kind(), "sync: sync.json could not be written");
        }
    }

    fn store(&self, value: &str) -> bool {
        self.secrets.set_checked(SECRET_ID, FIELD, value).is_ok()
    }

    /// The key first, then what was agreed with its space.
    fn forget(&mut self, library: &Mutex<Library>) {
        self.settings.lock().clear();
        if !self.store("") {
            tracing::warn!("sync: the key could not be removed");
        }
        if library.lock().clear_sync().is_err() {
            tracing::warn!("sync: the library could not be written");
        }
    }

    fn drop_engine(&mut self) {
        if let Some(e) = self.engine.take() {
            self.re = e.last_re();
        }
        self.outbox.clear();
    }

    fn off(&mut self) {
        self.drop_engine();
        self.phase = Phase::Off;
        self.key = None;
    }

    /// A new engine for `key`, joined to the link if one is up.
    fn engine_up(&mut self, mode: Mode, library: &Mutex<Library>, now: u64) {
        self.drop_engine();
        let (Some(key), Some(link)) = (self.key.clone(), self.link.clone()) else {
            return;
        };
        let mut e = Engine::new(key.clone(), &link.desktop_id, mode, library);
        self.engine_id.clone_from(&link.desktop_id);
        e.number_from(self.re);
        e.attach_settings(self.settings.clone());
        e.on_connect(&link.origin, &link.nonce, link.server_sync, now, library);
        if self.saved.replacing.as_deref() == Some(&Keys::new(key).space) {
            e.end(now, library);
        }
        self.engine = Some(e);
        self.attach_phones();
    }

    /// Phones only ever hear about a space that is stored here.
    fn attach_phones(&mut self) {
        if self.phase != Phase::On {
            return;
        }
        let (Some(key), Some(engine)) = (&self.key, self.engine.as_mut()) else {
            return;
        };
        self.phones.lock().set_space(&Keys::new(key.clone()).space);
        engine.attach_phones(self.phones.clone());
    }

    /// The phones paired with this PC, as they are now. Kept whether or not
    /// sync is on: a removal must be seen when it happens.
    pub fn devices(&mut self, devices: Vec<Device>) {
        self.phones.lock().set_devices(devices);
        if let Some(e) = self.engine.as_mut() {
            e.phones_changed();
        }
    }

    /// Act on what the engine produced.
    fn settle(&mut self, library: &Mutex<Library>, now: u64) {
        loop {
            let Some(engine) = self.engine.as_mut() else {
                return;
            };
            let outs = engine.drain();
            // The first index answer: the space exists. The key goes to disk
            // before the frames that follow go anywhere.
            if self.phase == Phase::Starting && engine.status(library).last_sync_ms.is_some() {
                let secret = self.key.as_ref().map(SpaceKey::secret).unwrap_or_default();
                if !self.store(&secret) {
                    self.off();
                    self.unreadable = true;
                    return;
                }
                self.phase = Phase::On;
                self.attach_phones();
            }
            let mut ended = false;
            for o in outs {
                match o {
                    Out::Send(f) => self.outbox.push(f),
                    Out::Changed => self.library_changed = true,
                    Out::Ended => ended = true,
                }
            }
            if !ended {
                return;
            }
            self.on_ended(library, now);
        }
    }

    fn on_ended(&mut self, library: &Mutex<Library>, now: u64) {
        let ours = self.key.clone().map(|k| Keys::new(k).space);
        if self.phase == Phase::Joining {
            // Nothing was stored.
            self.off();
            self.saved.ended = true;
        } else if self.saved.replacing.is_some() && self.saved.replacing == ours {
            let key = SpaceKey::generate();
            if !self.store(&key.secret()) {
                // The old key and the mark stay: tried again at the next
                // connection.
                self.off();
                self.unreadable = true;
                return;
            }
            self.saved.replacing = None;
            self.save();
            self.key = Some(key);
            self.phase = Phase::On;
            self.engine_up(Mode::Create, library, now);
        } else {
            self.saved = Saved {
                ended: true,
                ..Saved::default()
            };
            self.save();
            self.forget(library);
            self.off();
        }
    }

    // ------------------------------------------------------------ the link

    pub fn connected(&mut self, link: Link, library: &Mutex<Library>, now: u64) {
        self.link = Some(link);
        self.crashed = false;
        if self.unreadable {
            self.load_key(library);
        }
        let mode = match self.phase {
            Phase::Off => return,
            Phase::Starting => Mode::Create,
            Phase::Joining => Mode::Join,
            Phase::On => Mode::Resume,
        };
        // A link whose desktop id changed needs a new engine: `enter` signs it.
        let same = self.link.as_ref().map(|l| &l.desktop_id) == Some(&self.engine_id);
        match (&mut self.engine, &self.link) {
            // The same engine carries on: it keeps what it has read.
            (Some(e), Some(l)) if same => {
                self.outbox.clear();
                e.on_connect(&l.origin, &l.nonce, l.server_sync, now, library);
                let space = self.key.clone().map(|k| Keys::new(k).space);
                if self.saved.replacing.is_some() && self.saved.replacing == space {
                    e.end(now, library);
                }
            }
            _ => self.engine_up(mode, library, now),
        }
        self.settle(library, now);
    }

    pub fn disconnected(&mut self, library: &Mutex<Library>, now: u64) {
        self.link = None;
        if let Some(e) = self.engine.as_mut() {
            e.on_disconnect(now, library);
        }
        self.settle(library, now);
        self.outbox.clear();
        self.note_synced(library, 0);
    }

    /// A text frame from the server; the engine takes the `sync` ones.
    pub fn frame(&mut self, text: &str, library: &Mutex<Library>, now: u64) {
        if let Some(e) = self.engine.as_mut() {
            e.on_frame(text, now, library);
            self.settle(library, now);
        }
    }

    /// Run the clock; the frames to send.
    pub fn poll(&mut self, library: &Mutex<Library>, now: u64) -> Vec<String> {
        if let Some(e) = self.engine.as_mut() {
            e.on_tick(now, library);
            self.settle(library, now);
        }
        if !self.outbox.is_empty() {
            self.note_synced(library, SAVE_EVERY_MS);
        }
        std::mem::take(&mut self.outbox)
    }

    fn note_synced(&mut self, library: &Mutex<Library>, every: u64) {
        let last = self
            .engine
            .as_ref()
            .and_then(|e| e.status(library).last_sync_ms);
        if let Some(last) = last {
            if last > self.saved.last_sync_ms.unwrap_or(0) + every {
                self.saved.last_sync_ms = Some(last);
                self.save();
            }
        }
    }

    pub fn user_changed_library(&mut self, now: u64) {
        if let Some(e) = self.engine.as_mut() {
            e.library_changed(now);
        }
    }

    /// Whether sync changed what the page shows of the library since the last
    /// call.
    pub fn take_library_changed(&mut self) -> bool {
        std::mem::take(&mut self.library_changed)
    }

    // ------------------------------------------------------- the settings

    /// The page's values; what it has yet to apply. Nothing while sync is off.
    pub fn report_settings(&mut self, values: Values, now: u64) -> Values {
        if self.phase != Phase::On {
            return Values::new();
        }
        let (pending, changed) = {
            let mut store = self.settings.lock();
            store.report(values, now);
            (store.pending(), store.dirty())
        };
        if let Some(e) = self.engine.as_mut().filter(|_| changed) {
            e.settings_changed(now);
        }
        pending
    }

    pub fn enable_settings(&mut self, on: bool) -> Result<(), &'static str> {
        if self.phase != Phase::On {
            return Err("not_ready");
        }
        let mut store = self.settings.lock();
        store.switch().ok_or("storage")?;
        store.set_on(on);
        Ok(())
    }

    /// What the page should hear: `None` while settings do not sync, else what
    /// it has yet to apply.
    pub fn settings_signal(&self) -> Option<Values> {
        let store = self.settings.lock();
        (self.phase == Phase::On && store.active()).then(|| store.pending())
    }

    // ---------------------------------------------------------- the owner

    /// What must hold before a key is made or typed in.
    fn may_begin(&mut self, library: &Mutex<Library>) -> Result<(), &'static str> {
        if self.phase != Phase::Off {
            return Err("exists");
        }
        // The key of an ended space that could not be removed then.
        if self.saved.ended && !self.store("") {
            return Err("secret_store");
        }
        match self.secrets.get_checked(SECRET_ID, FIELD) {
            Err(_) => return Err("secret_store"),
            Ok(Some(_)) => return Err("exists"),
            Ok(None) => self.unreadable = false,
        }
        if library.lock().read_only() {
            return Err("read_only");
        }
        match &self.link {
            None => Err("offline"),
            Some(l) if !l.server_sync => Err("server_too_old"),
            Some(_) => Ok(()),
        }
    }

    fn begin(&mut self, key: SpaceKey, mode: Mode, library: &Mutex<Library>, now: u64) {
        self.saved = Saved::default();
        self.save();
        self.settings.lock().clear();
        self.key = Some(key);
        self.phase = if mode == Mode::Join {
            Phase::Joining
        } else {
            Phase::Starting
        };
        self.engine_up(mode, library, now);
        self.settle(library, now);
    }

    pub fn start(&mut self, library: &Mutex<Library>, now: u64) -> Result<(), &'static str> {
        self.may_begin(library)?;
        self.begin(SpaceKey::generate(), Mode::Create, library, now);
        Ok(())
    }

    pub fn join(
        &mut self,
        code: &str,
        library: &Mutex<Library>,
        now: u64,
    ) -> Result<(), &'static str> {
        self.may_begin(library)?;
        let key = SpaceKey::from_code(code).ok_or("bad_code")?;
        self.begin(key, Mode::Join, library, now);
        Ok(())
    }

    pub fn join_confirm(&mut self, library: &Mutex<Library>, now: u64) -> Result<(), &'static str> {
        if self.phase != Phase::Joining {
            return Err("not_ready");
        }
        let engine = self.engine.as_mut().ok_or("not_ready")?;
        let preview = engine.preview(now, library).ok_or("not_ready")?;
        if preview.over_limit {
            return Err("too_many");
        }
        if self.secrets.get_checked(SECRET_ID, FIELD).is_err() {
            return Err("secret_store");
        }
        let path = library.lock().path().to_path_buf();
        copy_aside(&path).map_err(|_| "backup")?;
        engine.confirm(now, library).map_err(|e| match e {
            super::engine::JoinError::NotReady => "not_ready",
            super::engine::JoinError::TooMany(_) => "too_many",
            super::engine::JoinError::Library => "library",
        })?;
        let secret = self.key.as_ref().map(SpaceKey::secret).unwrap_or_default();
        if !self.store(&secret) {
            self.library_changed = true;
            self.off();
            return Err("secret_store");
        }
        self.phase = Phase::On;
        self.attach_phones();
        self.settle(library, now);
        Ok(())
    }

    /// Never ends the space, even a new one: the code may be the owner's way
    /// back after a server wipe.
    pub fn join_cancel(&mut self) {
        if self.phase == Phase::Joining {
            self.off();
        }
    }

    /// The sync code, once the key is stored. The only way it leaves.
    pub fn show_code(&self) -> Result<String, &'static str> {
        match (&self.key, self.phase) {
            // While the space is being replaced this code is about to die.
            (Some(k), Phase::On) if self.saved.replacing.is_none() => Ok(k.code()),
            _ => Err("not_ready"),
        }
    }

    /// Before a stop or a replace: take what the phones have waiting and ask
    /// for this PC's grants back. False: there is nothing
    /// to wait for, or no way to ask (the key that would is about to go).
    pub fn begin_stop(&mut self) -> bool {
        if self.phase != Phase::On || self.link.is_none() {
            return false;
        }
        let Some(engine) = self.engine.as_mut() else {
            return false;
        };
        engine.leave_phones();
        !engine.phones_left()
    }

    /// The wait is running out: leave what the phones have not had taken.
    pub fn stop_reading(&mut self) {
        if let Some(e) = self.engine.as_mut() {
            e.stop_reading();
        }
    }

    /// What `begin_stop` prepared for did not happen.
    pub fn stay(&mut self) {
        if let Some(e) = self.engine.as_mut() {
            e.stay();
        }
    }

    /// Nothing more to wait for before `stop`.
    pub fn phones_left(&self) -> bool {
        self.link.is_none() || self.engine.as_ref().map_or(true, Engine::phones_left)
    }

    pub fn stop(&mut self, library: &Mutex<Library>) -> Result<(), &'static str> {
        if self.phase != Phase::Joining {
            if !self.store("") {
                return Err("secret_store");
            }
            self.unreadable = false;
            self.settings.lock().clear();
            if library.lock().clear_sync().is_err() {
                tracing::warn!("sync: the library could not be written");
            }
        }
        self.off();
        self.saved = Saved::default();
        self.save();
        Ok(())
    }

    /// New space for this PC; the old one is ended so every other PC is out.
    pub fn replace(&mut self, library: &Mutex<Library>, now: u64) -> Result<(), &'static str> {
        let key = self.may_replace(library)?;
        let Some(engine) = self.engine.as_mut() else {
            return Err("offline");
        };
        self.saved.replacing = Some(Keys::new(key).space);
        let bytes = serde_json::to_vec(&self.saved).map_err(|_| "state")?;
        if crate::durable::write_atomic(&self.path, &bytes).is_err() {
            self.saved.replacing = None;
            return Err("state");
        }
        engine.end(now, library);
        self.settle(library, now);
        Ok(())
    }

    /// The key of the space a `replace` would end now.
    pub fn may_replace(&self, library: &Mutex<Library>) -> Result<SpaceKey, &'static str> {
        if self.phase != Phase::On {
            return Err("not_ready");
        }
        if !self.link.as_ref().is_some_and(|l| l.server_sync) {
            return Err("offline");
        }
        let (Some(key), Some(engine)) = (self.key.clone(), self.engine.as_ref()) else {
            return Err("offline");
        };
        if library.lock().read_only() {
            return Err("read_only");
        }
        // `end` goes out before anything else: whatever this PC has not read
        // yet would be lost, and a paused engine would never send it.
        let status = engine.status(library);
        if status.state != State::On {
            return Err("not_ready");
        }
        // Ending the space would lose what only its records hold.
        if status.unverifiable + status.unreadable + status.newer > 0 {
            return Err("unread");
        }
        Ok(key)
    }

    /// `server`: the remote link is configured and allowed to connect.
    pub fn status(&self, server: bool, library: &Mutex<Library>, now: u64) -> SyncStatus {
        let mut out = SyncStatus {
            phase: self.phase,
            last_sync_ms: self.saved.last_sync_ms,
            replacing: self.saved.replacing.is_some(),
            settings_sync: self.settings.lock().switch(),
            ..SyncStatus::default()
        };
        if self.phase == Phase::On {
            out.phones = self.phones.lock().names();
        }
        if let Some(engine) = &self.engine {
            let s = engine.status(library);
            out.state = state_name(s.state);
            out.code = s.code;
            out.last_sync_ms = s.last_sync_ms.or(out.last_sync_ms);
            out.waiting = s.waiting;
            out.unverifiable = s.unverifiable + s.unreadable + s.newer;
            let me = self.link.as_ref().map(|l| l.desktop_id.as_str());
            out.pcs = s
                .pcs
                .into_iter()
                .map(|p| PcView {
                    me: Some(p.id.as_str()) == me,
                    name: p.name,
                    online: p.online,
                    seen: p.seen,
                })
                .collect();
            if s.state == State::Confirm {
                out.preview = engine.preview(now, library);
            }
        } else {
            out.state = "connecting";
        }
        if self.crashed {
            out.state = "paused";
            out.code = Some("crashed");
        } else if self.unreadable {
            out.state = "paused";
            out.code = Some("secret_store");
        } else if self.phase == Phase::Off && self.saved.ended {
            out.state = "ended";
        } else if !server {
            out.state = "no_server";
        } else if self.phase == Phase::Off {
            out.state = "off";
        }
        out
    }
}

/// A cheap first look, so the link's other frames (large and frequent) are not
/// parsed again. The engine checks the frame properly.
pub fn is_sync_frame(text: &str) -> bool {
    text.contains(r#""t":"sync""#)
}

fn state_name(s: State) -> &'static str {
    match s {
        State::Off => "off",
        State::Connecting => "connecting",
        State::ServerTooOld => "server_too_old",
        State::Syncing => "syncing",
        State::On => "on",
        State::Confirm => "confirm",
        State::Paused => "paused",
        State::Ended => "ended",
    }
}

/// `library.before-sync.json` beside the library. The first one is kept; later
/// joins write `library.before-sync.2.json` and up, the last one over again.
/// No library file yet: there is nothing to lose.
fn copy_aside(library: &Path) -> std::io::Result<()> {
    let bytes = match std::fs::read(library) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    let name = |n: u32| match n {
        1 => library.with_file_name("library.before-sync.json"),
        n => library.with_file_name(format!("library.before-sync.{n}.json")),
    };
    let free = (1..ASIDE_COPIES).find(|&n| !name(n).exists());
    crate::durable::write_atomic(&name(free.unwrap_or(ASIDE_COPIES)), &bytes)
}

#[cfg(test)]
mod tests;
