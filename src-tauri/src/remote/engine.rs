//! The protocol state machine. Pure: it takes frames, commands and the clock
//! in, and hands a list of [`Out`] actions back. The runtime owns the socket,
//! the Tauri events and the config file; this owns every decision.
//!
//! One `Engine` lives for the whole run. [`Engine::on_connect`] resets the
//! per-connection state (phase, sessions, pairing window, commands waiting on
//! the app); the pane bookkeeping and the device list survive a reconnect.
//!
//! Everything for or from a paired device is sealed with that device's link
//! key (PROTOCOL.md section 1) and every command is signed by the device. The
//! server's `device_online` / `device_offline` / `conn` are display hints
//! only: a session exists because a device sent a valid `open`, nothing else.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use super::audit::{Aggregate, Entry};
use super::clip;
use super::file_store::FileOutcome;
use super::files::{self, Answer as FileAnswer, FileUploads};
use super::keys::{self, Keypair, LinkKey};
use super::pairing::{Decided, Pairing, Verdict, MAX_DEVICES, TTL_S};
use super::panes::{Throttle, Tracker};
use super::proto::{
    self, Cap, Code, LinkAction, ManagerAction, Op, OpenBody, Pane, Request, ServerFrame, MAX_BODY,
    MAX_BODY_FILE, VERSION,
};
use super::session::{Decision, Incoming, Opened, Sessions};
use super::upload::{self, Answer as UpAnswer, Blob, Outcome, Part, Step, Uploads};
use crate::config::model::RemoteDevice;

/// How long the app has to answer a command.
pub const REPLY_TIMEOUT_MS: u64 = 5_000;
/// Commands waiting on the app at once; more are answered `busy`.
pub const MAX_INFLIGHT: usize = 8;
/// Unsent actions kept; beyond this new ones are dropped.
const OUT_CAP: usize = 2048;
/// Connection hints kept (`device_online` is only a display hint).
const MAX_HINTS: usize = 64;

/// What the runtime must do.
#[derive(Debug, Clone, PartialEq)]
pub enum Out {
    /// A text frame for the server.
    Send(String),
    /// Emit `remote://request`.
    Request {
        id: u64,
        payload: Value,
    },
    /// A `chat` command, answered by the desktop itself (never the page): read
    /// the pane's transcript, then hand the result to [`Engine::chat_reply`].
    Chat {
        id: u64,
        pane: String,
        conv: String,
        pos: Option<proto::ChatPos>,
        /// Read this subagent's own conversation instead of the pane's.
        sub: Option<String>,
        /// May the reader read big transcript lines for this command (the
        /// device is inside its work budget)?
        big: bool,
    },
    /// A `system` command, answered by the desktop itself like a chat: hand
    /// the latest reading to [`Engine::system_reply`].
    System {
        id: u64,
    },
    /// An `image` command, answered by the desktop itself like a chat: read
    /// one part of one picture, then hand the result to [`Engine::image_reply`]
    /// (or [`Engine::image_failed`]). `pic` is the picture's id.
    Image {
        id: u64,
        pane: String,
        conv: String,
        pic: String,
        part: u32,
        /// As for [`Out::Chat`]: a cache hit is served either way, a miss that
        /// needs a big line is `busy` without it.
        big: bool,
    },
    /// The last part of an `upload` arrived: verify and save the picture (hash,
    /// length, `upload_check`, `paste_images`), then hand the outcome to
    /// [`Engine::upload_saved`]. The engine keeps its own copy of the bytes
    /// until then, so a dropped action loses nothing but this attempt.
    Upload {
        id: u64,
        bytes: Blob,
        size: u64,
        sha: [u8; 32],
    },
    /// An accepted part of a `file`: write `bytes` at `offset` of the upload's
    /// staging file (`size` is the declared size of the whole file; part 0
    /// creates the file after the folder and disk checks). A failure goes to
    /// [`Engine::file_io_failed`]. Always followed by the reply, so a `more`
    /// is sent only once the part is on disk.
    FileAppend {
        gen: u64,
        offset: u64,
        size: u64,
        bytes: Blob,
    },
    /// The last part of a `file` was appended: close the staging file, check
    /// hash and length and keep it (`file_store::Staging::finish`), then hand
    /// the outcome to [`Engine::file_saved`].
    FileFinish {
        id: u64,
        gen: u64,
        leaf: String,
        size: u64,
        sha: [u8; 32],
    },
    /// Close and delete these staging files (uploads cancelled, expired,
    /// refused or dropped).
    FileDrop(Vec<u64>),
    /// Delete these files (best effort): staged pictures and files nobody can
    /// use now.
    Delete(Vec<std::path::PathBuf>),
    /// Emit `remote://pair-request` (the proof already verified). It carries
    /// no check number: that goes to the phone, sealed, and the user types it.
    PairRequest {
        device_id: String,
        name: String,
    },
    /// Emit `remote://pair-conflict`: two devices used one code.
    PairConflict,
    Audit(Entry),
    /// Something in the status changed: emit `remote://status`.
    Changed,
    /// The server accepted this desktop.
    Ready,
    /// Drop the connection; the code is why (short, safe to show).
    Close(String),
}

/// What the user's answer to a pairing request did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairOutcome {
    /// The right number: the device is stored and trusted.
    Approved(RemoteDevice),
    /// The user said no.
    Rejected,
    /// A wrong number; the request waits for another try.
    Wrong { tries_left: u8 },
    /// The last wrong try: refused, and the window is closed.
    Refused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    AwaitChallenge,
    AwaitReady,
    Ready,
}

/// What an outgoing body carries besides its own fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stamp {
    /// The device's current session and the next `n`. Nothing is sent when
    /// the device has no session.
    Session,
    /// `"session":""`, no `n` and no `at_ms`, for a failure reply with `re:0`
    /// (a device acts on it only when its `ref` names a command in flight).
    Unsessioned,
    /// The `session` reply itself: it names the new session in its own field.
    Raw,
}

#[derive(Debug)]
struct InFlight {
    device_id: String,
    /// The session the command ran in; the reply is dropped if it ended.
    session: String,
    re: u64,
    op: Op,
    pane: String,
    deadline: u64,
    /// The upload id of an `upload` being saved; empty otherwise.
    upload: String,
    /// The staging that upload completed ([`Uploads::stage_gen`]).
    stage: u64,
    /// The pictures a `prompt` holds reserved; empty otherwise.
    images: Vec<String>,
    /// The files a `prompt` holds reserved; empty otherwise. For a `file`
    /// being finished, `upload` is its id and `stage` its staging.
    files: Vec<String>,
    /// A `link` that asked to stop (its page answers are checked per action).
    link_stop: bool,
    /// A `manager` command's action (its page answers are checked per action).
    manager: Option<ManagerAction>,
    /// The subagent a `chat` named: echoed on its reply.
    sub: Option<String>,
    /// A `commands` asked while conversation sharing was off.
    builtin_only: bool,
}

impl InFlight {
    /// The op word for the audit log: a manager command names its action.
    fn audit_op(&self) -> &'static str {
        self.manager
            .map_or(self.op.as_str(), ManagerAction::audit_op)
    }
}

pub struct Engine {
    desktop_id: String,
    name: String,
    setup_token: String,
    /// `scheme://host[:port]` of the configured server address.
    origin: String,
    keys: Keypair,
    devices: Vec<RemoteDevice>,
    unusable: Vec<String>,
    links: HashMap<String, LinkKey>,
    phase: Phase,
    sessions: Sessions,
    /// conn -> device id, from `device_online`. Display only.
    online: HashMap<String, String>,
    pairing: Option<Pairing>,
    inflight: HashMap<u64, InFlight>,
    next_id: u64,
    tracker: Tracker,
    throttle: Throttle,
    agg: Aggregate,
    fail_budget: FailBudget,
    /// Budget of the `re:0 bad_sig` replies (their own, so a flood of one
    /// kind cannot use up the other's).
    sig_budget: FailBudget,
    /// `ref` of the command being handled: put on its `re:0` failure replies.
    cur_ref: Option<String>,
    /// The clock of the entry point being run (stamped as `at_ms`).
    now: u64,
    notify_waiting: bool,
    notify_done: bool,
    /// May a paired device read agent conversations (`chat`)?
    share_chat: bool,
    /// May they also see the pictures in them (`image`)? Off until the owner
    /// switches it on: a picture cannot be redacted.
    share_images: bool,
    /// May a device start the manager agent? Off until the owner switches it
    /// on; stopping is always allowed. Decided here, never by the page.
    allow_manager: bool,
    /// The last pane list and manager state (rebuilt, `allowed` unset) the
    /// page published: kept so a change of the switch can be pushed.
    last_panes: Option<Vec<Pane>>,
    last_manager: Option<Value>,
    /// May a device start an agent in a bare terminal? As `allow_manager`.
    allow_start_agent: bool,
    /// The last `terminals` / `start` the page published (rebuilt), kept
    /// while the switch is off so switching on can push them.
    last_start: Value,
    /// device id -> times of its accepted `start_agent` commands.
    start_times: HashMap<String, Vec<u64>>,
    /// May a device with the `prompt` capability upload pictures for a prompt?
    /// Off until the owner switches it on.
    accept_images: bool,
    /// Pictures being uploaded and finished ones waiting for their prompt.
    uploads: Uploads,
    /// Same as `chat_times` for accepted `upload` and `file` parts (one
    /// budget for both).
    upload_times: HashMap<String, Vec<u64>>,
    /// May a device with the `prompt` capability also send any file (`file`)?
    /// Off until the owner switches it on; implies `accept_images`.
    accept_files: bool,
    /// Files being uploaded and finished ones waiting for their prompt.
    file_uploads: FileUploads,
    /// device id -> times of its recent accepted `chat` commands.
    chat_times: HashMap<String, Vec<u64>>,
    /// Same for `image` commands.
    image_times: HashMap<String, Vec<u64>>,
    /// Same for `models`, `subagents` and `commands` (one budget).
    read_times: HashMap<String, Vec<u64>>,
    /// Big-line bytes read on behalf of each device (`chat` + `image`).
    work: WorkBudget,
    /// The server's version from its `ready`; empty when absent or invalid.
    /// Display only, never persisted, forgotten with the connection.
    server_version: String,
    /// This connection's challenge nonce and whether `ready` offered sync,
    /// only passed on to `sync/`.
    nonce: String,
    server_sync: bool,
    out: Vec<Out>,
}

/// Most `chat` commands one device may have accepted within a second.
pub const CHAT_PER_SECOND: usize = 5;
/// Most `image` commands one device may have accepted within a second.
pub const IMAGE_PER_SECOND: usize = 12;
/// Most `models`, `subagents`, `commands`, `usage` and `system` together, per
/// device per second.
pub const READ_PER_SECOND: usize = 4;
/// Most of those one device may have waiting on the app at once. `usage`, which
/// can wait seconds for the accounts, has one place of its own instead.
const READS_IN_FLIGHT: usize = 2;
/// Most `start_agent` commands accepted from one device within a minute.
pub const STARTS_PER_MINUTE: usize = 6;

/// The window over which a device's big-line reads are added up, and how many
/// bytes of them one device may cause within it (`chat` and `image` cache
/// misses that read lines over 2 MiB). A phone that follows a conversation
/// (`after: end`) never re-reads a finished line, so normal use stays far
/// below this; a poll that meets a newly appended big line (what is new is
/// itself such an entry) is still `busy` over the budget, and one that
/// re-reads 22 MiB lines in a loop is limited.
pub const WORK_WINDOW_MS: u64 = 10_000;
pub const WORK_MAX_BYTES: u64 = 512 * 1024 * 1024;

/// The reads a phone repeats that share one budget.
fn is_counted_read(op: Op) -> bool {
    matches!(
        op,
        Op::Models | Op::Subagents | Op::Commands | Op::Usage | Op::System
    )
}

/// Ops a device can repeat at will: audited as counts, failures too.
fn is_polled(op: Op) -> bool {
    matches!(op, Op::Chat | Op::Image) || is_counted_read(op)
}

/// `body` with the `sub` a chat named: the phone drops a reply without it.
fn with_sub(mut body: Value, sub: Option<&str>) -> Value {
    if let (Some(sub), Some(o)) = (sub, body.as_object_mut()) {
        o.insert("sub".into(), Value::String(sub.to_string()));
    }
    body
}

/// Big-line bytes read for each device, over a rolling [`WORK_WINDOW_MS`].
#[derive(Debug, Default)]
pub struct WorkBudget {
    by_device: HashMap<String, Vec<(u64, u64)>>,
}

impl WorkBudget {
    /// May `device` have another read started now?
    pub fn room(&mut self, now: u64, device: &str) -> bool {
        let w = self.by_device.entry(device.to_string()).or_default();
        w.retain(|(t, _)| now.saturating_sub(*t) < WORK_WINDOW_MS);
        w.iter().map(|(_, b)| *b).sum::<u64>() < WORK_MAX_BYTES
    }

    /// `device` caused `bytes` of big-line reads at `now`.
    pub fn charge(&mut self, now: u64, device: &str, bytes: u64) {
        if bytes > 0 {
            self.by_device
                .entry(device.to_string())
                .or_default()
                .push((now, bytes));
        }
    }
}

/// Is there room for one more accepted command in `times` (a device's recent
/// accepted ones) within the last second, given a limit of `limit`?
fn rate_room(times: &mut HashMap<String, Vec<u64>>, now: u64, device: &str, limit: usize) -> bool {
    let w = times.entry(device.to_string()).or_default();
    w.retain(|t| now.saturating_sub(*t) < 1000);
    w.len() < limit
}

fn rate_take(times: &mut HashMap<String, Vec<u64>>, now: u64, device: &str) {
    times.entry(device.to_string()).or_default().push(now);
}

/// Sealed failure replies one device may be sent per window for frames that
/// fail the session rules (`replay`, `bad_session`, `expired`). A relay can
/// replay captured frames without limit; beyond this the frame is dropped
/// silently.
pub const FAIL_REPLIES_PER_WINDOW: u32 = 20;
const FAIL_WINDOW_MS: u64 = 60_000;

#[derive(Debug, Default)]
struct FailBudget {
    /// device id -> (window start, replies sent in it)
    windows: HashMap<String, (u64, u32)>,
}

impl FailBudget {
    fn allow(&mut self, now: u64, device: &str) -> bool {
        let w = self.windows.entry(device.to_string()).or_insert((now, 0));
        if now.saturating_sub(w.0) >= FAIL_WINDOW_MS {
            *w = (now, 0);
        }
        if w.1 >= FAIL_REPLIES_PER_WINDOW {
            return false;
        }
        w.1 += 1;
        true
    }
}

/// A server error code made safe to keep and show.
fn safe_code(raw: &str) -> String {
    let c: String = raw
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_')
        .take(32)
        .collect();
    if c.is_empty() {
        "server_error".to_string()
    } else {
        c
    }
}

impl Engine {
    pub fn new(desktop_id: &str, name: &str, keys: Keypair) -> Self {
        Self {
            desktop_id: desktop_id.to_string(),
            name: name.to_string(),
            setup_token: String::new(),
            origin: String::new(),
            keys,
            devices: Vec::new(),
            unusable: Vec::new(),
            links: HashMap::new(),
            phase: Phase::Idle,
            sessions: Sessions::default(),
            online: HashMap::new(),
            pairing: None,
            inflight: HashMap::new(),
            next_id: 1,
            tracker: Tracker::default(),
            throttle: Throttle::default(),
            agg: Aggregate::default(),
            fail_budget: FailBudget::default(),
            sig_budget: FailBudget::default(),
            cur_ref: None,
            now: 0,
            notify_waiting: true,
            notify_done: false,
            share_chat: true,
            share_images: false,
            allow_manager: false,
            last_panes: None,
            last_manager: None,
            allow_start_agent: false,
            last_start: Value::Null,
            start_times: HashMap::new(),
            accept_images: false,
            uploads: Uploads::default(),
            upload_times: HashMap::new(),
            accept_files: false,
            file_uploads: FileUploads::default(),
            chat_times: HashMap::new(),
            image_times: HashMap::new(),
            read_times: HashMap::new(),
            work: WorkBudget::default(),
            server_version: String::new(),
            nonce: String::new(),
            server_sync: false,
            out: Vec::new(),
        }
    }

    // ------------------------------------------------------------ settings

    /// `setup_token` is sent in the hello only when non-empty: the caller
    /// passes it only while the server has not accepted this desktop yet.
    pub fn set_identity(&mut self, name: &str, setup_token: &str) {
        self.name = name.to_string();
        self.setup_token = setup_token.to_string();
    }

    /// The origin of the configured server address. The server's challenge
    /// must name the same one, and the hello is signed for it.
    pub fn set_origin(&mut self, origin: &str) {
        self.origin = origin.to_string();
    }

    pub fn set_notify(&mut self, waiting: bool, done: bool) {
        self.notify_waiting = waiting;
        self.notify_done = done;
    }

    /// Whether `chat` may show conversations; off answers `{"conv":""}`.
    pub fn set_share_chat(&mut self, on: bool) {
        self.share_chat = on;
    }

    /// Whether `image` may serve pictures (it also needs conversation sharing);
    /// off answers `{"result":"gone"}` without reading anything.
    pub fn set_share_images(&mut self, on: bool) {
        self.share_images = on;
    }

    /// Whether a device may start an agent in a bare terminal (`start_agent`);
    /// off answers `off` without asking the page, and `terminals` / `start`
    /// leave `list` and `panes`.
    pub fn set_allow_start_agent(&mut self, on: bool) {
        if self.allow_start_agent != on {
            self.allow_start_agent = on;
            self.set_throttle();
        }
    }

    /// Whether a device may start the manager agent (`manager` / `start`);
    /// off answers `off` without asking the page. `manager.allowed` in the
    /// pushes follows it.
    pub fn set_allow_manager(&mut self, on: bool) {
        if self.allow_manager != on {
            self.allow_manager = on;
            self.set_throttle();
        }
    }

    /// Whether devices may upload pictures for a prompt. Off answers `off`,
    /// and drops what is staged or waiting (files deleted).
    pub fn set_accept_images(&mut self, on: bool) {
        self.accept_images = on;
        if !on {
            let gone = self.uploads.drop_all();
            self.delete_files(gone);
        }
    }

    /// Whether devices may send files for a prompt. Off answers `off`, and
    /// drops what is staged or waiting (files deleted).
    pub fn set_accept_files(&mut self, on: bool) {
        self.accept_files = on;
        if !on {
            let gone = self.file_uploads.drop_all();
            self.delete_files(gone);
            self.flush_file_drops();
        }
    }

    /// Tell the runtime which staging files to close and delete.
    fn flush_file_drops(&mut self) {
        let gens = self.file_uploads.take_dropped();
        if !gens.is_empty() {
            self.push(Out::FileDrop(gens));
        }
    }

    /// Every picture and file the engine still holds or has queued for
    /// deletion, reserved ones too; the tables are emptied. For the link being
    /// turned off, when this engine is about to be dropped and nobody would
    /// settle them (the runtime deletes the staging files itself).
    pub fn take_leftover_files(&mut self) -> Vec<std::path::PathBuf> {
        let mut paths = self.uploads.drain_all();
        paths.extend(self.file_uploads.drain_all());
        for o in std::mem::take(&mut self.out) {
            if let Out::Delete(p) = o {
                paths.extend(p);
            }
        }
        paths
    }

    /// Queue the deletion of files nobody can use any more.
    fn delete_files(&mut self, paths: Vec<std::path::PathBuf>) {
        if !paths.is_empty() {
            self.push(Out::Delete(paths));
        }
    }

    /// Everything a device had staged or finished, gone (it was removed, lost
    /// the `prompt` capability, or its server changed).
    fn drop_device_uploads(&mut self, device: &str) {
        let gone = self.uploads.drop_device(device);
        self.delete_files(gone);
        let gone = self.file_uploads.drop_device(device);
        self.delete_files(gone);
        self.flush_file_drops();
        self.upload_times.remove(device);
    }

    /// Device ids the config holds but that cannot be used this run (their
    /// link key could not be read). `on_ready` never tells the server to
    /// remove them.
    pub fn set_unusable(&mut self, ids: Vec<String>) {
        self.unusable = ids;
    }

    /// Replace the device list (config changed), each with its link key.
    /// Sessions of devices no longer in it are dropped on the spot.
    pub fn set_devices(&mut self, devices: Vec<(RemoteDevice, LinkKey)>) {
        let gone: Vec<String> = self
            .devices
            .iter()
            .filter(|d| !devices.iter().any(|(n, _)| n.id == d.id))
            .map(|d| d.id.clone())
            .collect();
        for id in gone {
            self.sessions.drop_device(&id);
            self.fail_budget.windows.remove(&id);
            self.sig_budget.windows.remove(&id);
            self.chat_times.remove(&id);
            self.image_times.remove(&id);
            self.read_times.remove(&id);
            self.start_times.remove(&id);
            self.work.by_device.remove(&id);
            self.drop_device_uploads(&id);
        }
        self.links = devices
            .iter()
            .map(|(d, k)| (d.id.clone(), k.clone()))
            .collect();
        self.devices = devices.into_iter().map(|(d, _)| d).collect();
    }

    /// How many devices the engine trusts right now.
    #[cfg(test)]
    pub(crate) fn device_count_for_test(&self) -> usize {
        self.devices.len()
    }

    /// The capability the engine holds for a device.
    #[cfg(test)]
    pub(crate) fn device_cap_for_test(&self, device_id: &str) -> Option<String> {
        self.devices
            .iter()
            .find(|d| d.id == device_id)
            .map(|d| d.cap.clone())
    }

    /// The check number a waiting pairing request is held to. Test builds
    /// only: the demo's auto-approve shortcut ("types" the number the engine
    /// minted itself); no production path can read it.
    #[cfg(test)]
    #[cfg_attr(not(feature = "desktop"), allow(dead_code))]
    pub(crate) fn pending_check_for_test(&self, device_id: &str) -> Option<String> {
        self.pairing.as_ref()?.check_for_test(device_id)
    }

    /// Give a device a session with a known id (recorded vectors).
    #[cfg(test)]
    pub(crate) fn adopt_session_for_test(&mut self, device_id: &str, session: &str) {
        self.sessions.insert_for_test(device_id, session);
    }

    /// The same, with `seq` commands already accepted in it.
    #[cfg(test)]
    pub(crate) fn adopt_session_with_seq_for_test(
        &mut self,
        device_id: &str,
        session: &str,
        seq: u64,
    ) {
        self.sessions
            .insert_with_seq_for_test(device_id, session, seq);
    }

    // ------------------------------------------------------------- queries

    pub fn connected(&self) -> bool {
        self.phase == Phase::Ready
    }

    /// Devices the server says are connected (for the status dot only).
    pub fn online_devices(&self) -> HashSet<String> {
        self.online
            .values()
            .filter(|id| self.devices.iter().any(|d| &d.id == *id))
            .cloned()
            .collect()
    }

    /// `(code_b64u, dk_b64u, expires_ms)` of the open pairing window.
    pub fn pairing_window(&self) -> Option<(String, String, u64)> {
        self.pairing
            .as_ref()
            .map(|p| (p.code_b64u(), p.dk_b64u(), p.expires_ms()))
    }

    /// Take the pending actions.
    pub fn drain(&mut self) -> Vec<Out> {
        std::mem::take(&mut self.out)
    }

    fn push(&mut self, o: Out) {
        if self.out.len() < OUT_CAP {
            self.out.push(o);
        }
    }

    fn send(&mut self, frame: String) {
        self.push(Out::Send(frame));
    }

    fn audit(&mut self, now: u64, device: &str, op: &'static str, pane: &str, code: &'static str) {
        self.push(Out::Audit(Entry {
            ts_ms: now,
            device: device.to_string(),
            op,
            pane: pane.to_string(),
            code,
            count: 1,
        }));
    }

    /// A rejection that happened before the sender was authenticated: counted
    /// under "no device", one line per code per minute.
    fn pre_auth(&mut self, now: u64, code: &'static str) {
        self.agg.note(now, code);
    }

    /// A rejection a remote party can repeat at will (a paired device or a
    /// relay replaying its frames): counted, one line per device and code per
    /// minute, never one line per frame.
    fn reject_note(&mut self, now: u64, device: &str, code: &'static str) {
        self.agg.note_device(now, device, code);
    }

    fn flush_agg(&mut self, now: u64, all: bool) {
        for e in self.agg.flush(now, all) {
            self.push(Out::Audit(e));
        }
    }

    // ------------------------------------------------------------- sealing

    /// The sealed `msg` frame for a body, or `None` (nothing to send) when the
    /// device is unknown, has no session where one is needed, or sealing fails.
    fn seal_frame(&mut self, device_id: &str, body: &Value, stamp: Stamp) -> Option<String> {
        let link = self.links.get(device_id)?.clone();
        let mut full = body.clone();
        match stamp {
            Stamp::Session => {
                if !self.sessions.stamp(device_id, &mut full, self.now) {
                    return None;
                }
            }
            // `session:""`, no `n`, no `at_ms`: a literal reading of 5.1 (it
            // is no body of the session; the device matches its `ref`).
            Stamp::Unsessioned => {
                full["session"] = Value::String(String::new());
            }
            Stamp::Raw => {}
        }
        let sealed = link.seal(
            &proto::aad_d2p(&self.desktop_id, device_id),
            full.to_string().as_bytes(),
        )?;
        Some(proto::msg_frame_str(device_id, &sealed))
    }

    /// Seal and queue a body for one device. A reply too large for a frame
    /// becomes an `internal` error reply instead.
    fn emit(&mut self, device_id: &str, body: &Value, stamp: Stamp) {
        let Some(frame) = self.seal_frame(device_id, body, stamp) else {
            return;
        };
        if frame.len() <= proto::MAX_FRAME {
            self.send(frame);
            return;
        }
        let Some(re) = body.get("re").and_then(Value::as_u64) else {
            return;
        };
        if body.get("ok") == Some(&Value::Bool(true)) {
            let fallback = proto::reply_err(re, Code::Internal);
            if let Some(f) = self.seal_frame(device_id, &fallback, stamp) {
                if f.len() <= proto::MAX_FRAME {
                    self.send(f);
                }
            }
        }
    }

    /// A failure reply. `re == 0` means the body was not trusted enough to
    /// read its `seq`; it then carries `ref`, the signature of the frame it
    /// answers, so the device can tell which command that was.
    fn fail(&mut self, device_id: &str, re: u64, code: Code) {
        if re == 0 {
            let body = match self.cur_ref.as_deref() {
                Some(r) => proto::reply_err_ref(code, r),
                None => proto::reply_err(0, code),
            };
            self.emit(device_id, &body, Stamp::Unsessioned);
        } else {
            self.emit(device_id, &proto::reply_err(re, code), Stamp::Session);
        }
    }

    // ---------------------------------------------------------- connection

    pub fn on_connect(&mut self) {
        self.phase = Phase::AwaitChallenge;
        self.server_version.clear();
        self.sessions.clear();
        self.online.clear();
        self.pairing = None;
        self.clear_inflight();
        self.push(Out::Changed);
    }

    /// Forget every command waiting on the app. A prompt's pictures count as
    /// delivered (it may have been), and an upload being saved loses its
    /// staging (its file is deleted when the save comes back).
    fn clear_inflight(&mut self) {
        for (_, f) in std::mem::take(&mut self.inflight) {
            self.settle_inflight_uploads(&f, true);
        }
    }

    /// Settle what a finished or dropped command held: reserved pictures and
    /// files are spent (`spent`) or usable again, an upload in progress is
    /// dropped.
    fn settle_inflight_uploads(&mut self, f: &InFlight, spent: bool) {
        if !f.images.is_empty() {
            if spent {
                self.uploads.consume(&f.device_id, &f.images);
            } else if self.accept_images {
                self.uploads.release(&f.device_id, &f.images);
            } else {
                // Switched off meanwhile: nobody may use them again.
                let gone = self.uploads.consume(&f.device_id, &f.images);
                self.delete_files(gone);
            }
        }
        if !f.files.is_empty() {
            if spent {
                self.file_uploads.consume(&f.device_id, &f.files);
            } else if self.accept_files {
                self.file_uploads.release(&f.device_id, &f.files);
            } else {
                let gone = self.file_uploads.consume(&f.device_id, &f.files);
                self.delete_files(gone);
            }
        }
        if f.op == Op::Upload && spent {
            self.uploads.failed(&f.device_id, &f.upload, f.stage);
        }
        if f.op == Op::File && spent {
            self.file_uploads.failed(&f.device_id, &f.upload, f.stage);
            self.flush_file_drops();
        }
    }

    pub fn on_disconnect(&mut self, now: u64) {
        self.now = now;
        self.phase = Phase::Idle;
        self.server_version.clear();
        self.sessions.clear();
        self.online.clear();
        self.pairing = None;
        self.clear_inflight();
        self.flush_agg(now, true);
        self.push(Out::Changed);
    }

    // -------------------------------------------------------------- frames

    /// One text frame from the server. Anything that does not parse, or
    /// arrives in the wrong phase, is ignored.
    pub fn on_text(&mut self, text: &str, now: u64) {
        let Some(frame) = proto::parse_server_frame(text) else {
            return;
        };
        self.now = now;
        match frame {
            ServerFrame::Challenge { nonce, v, origin } => self.on_challenge(&nonce, v, &origin),
            ServerFrame::Ready {
                devices,
                server,
                sync,
            } => {
                if self.phase == Phase::AwaitReady {
                    self.server_sync = sync.as_u64() == Some(1);
                }
                self.on_ready(&devices, &server);
            }
            ServerFrame::Error { code } => {
                if matches!(self.phase, Phase::AwaitChallenge | Phase::AwaitReady) {
                    self.phase = Phase::Idle;
                    self.push(Out::Close(safe_code(&code)));
                }
            }
            ServerFrame::DeviceOnline { device_id, conn } if self.phase == Phase::Ready => {
                self.on_device_online(&device_id, &conn);
            }
            ServerFrame::DeviceOffline { device_id, conn } if self.phase == Phase::Ready => {
                self.on_device_offline(&device_id, &conn);
            }
            ServerFrame::PairRequest {
                device_id,
                pubkey,
                ek,
                name,
                proof,
            } if self.phase == Phase::Ready => {
                self.on_pair_request(now, &device_id, &pubkey, &ek, &name, &proof);
            }
            ServerFrame::Cmd {
                device_id,
                conn: _,
                body,
                sig,
            } if self.phase == Phase::Ready => {
                self.on_cmd(now, &device_id, &body, &sig);
            }
            _ => {}
        }
    }

    fn on_challenge(&mut self, nonce: &str, v: u32, origin: &str) {
        if self.phase != Phase::AwaitChallenge {
            return;
        }
        if v != VERSION {
            self.phase = Phase::Idle;
            self.push(Out::Close("version".into()));
            return;
        }
        // Another server (or a proxy in front of one) answering for the
        // address the user typed: sign nothing for it.
        if self.origin.is_empty() || origin != self.origin {
            self.phase = Phase::Idle;
            self.push(Out::Close("origin_mismatch".into()));
            return;
        }
        if !matches!(keys::b64u_decode(nonce), Some(n) if n.len() >= 16) {
            self.phase = Phase::Idle;
            self.push(Out::Close("bad_challenge".into()));
            return;
        }
        let sig = self
            .keys
            .sign(proto::hello_signed(&self.desktop_id, &self.origin, nonce).as_bytes());
        let hello = proto::hello_frame(
            &self.desktop_id,
            &self.keys.public_b64u(),
            &self.name,
            &self.setup_token,
            &sig,
        );
        self.phase = Phase::AwaitReady;
        self.nonce = nonce.to_string();
        self.send(hello);
    }

    /// The server's version as shown in Settings: `Some` only for a valid one
    /// (display only: nothing is decided from it). Memory only.
    pub fn server_version(&self) -> Option<&str> {
        (!self.server_version.is_empty()).then_some(self.server_version.as_str())
    }

    /// What `sync/` needs of this connection, once it is ready.
    pub fn sync_link(&self) -> Option<crate::sync::control::Link> {
        (self.phase == Phase::Ready).then(|| crate::sync::control::Link {
            origin: self.origin.clone(),
            nonce: self.nonce.clone(),
            server_sync: self.server_sync,
            desktop_id: self.desktop_id.clone(),
        })
    }

    fn on_ready(&mut self, server_devices: &[String], server: &Value) {
        if self.phase != Phase::AwaitReady {
            return;
        }
        self.phase = Phase::Ready;
        self.server_version = server
            .as_str()
            .filter(|s| proto::is_version(s))
            .unwrap_or_default()
            .to_string();
        // A device the server still holds but this desktop does not know can
        // never run a command here, yet it would keep receiving pushes.
        // A device the config still holds but whose link key could not be
        // read this run is kept, not removed: the secret store may recover.
        for id in server_devices {
            if !self.devices.iter().any(|d| &d.id == id) && !self.unusable.contains(id) {
                self.send(proto::device_remove_frame(id));
            }
        }
        self.push(Out::Ready);
        self.push(Out::Changed);
    }

    /// A display hint, nothing more: it creates no session.
    fn on_device_online(&mut self, device_id: &str, conn: &str) {
        if !self.devices.iter().any(|d| d.id == device_id) {
            return;
        }
        if self.online.len() >= MAX_HINTS && !self.online.contains_key(conn) {
            return;
        }
        self.online.insert(conn.to_string(), device_id.to_string());
        self.push(Out::Changed);
    }

    /// The device's last connection went away: its session ends too (it may
    /// outlive nothing). A relay that hides this only keeps the hint stale;
    /// the session still ends with the next `open` or a desktop reconnect.
    fn on_device_offline(&mut self, device_id: &str, conn: &str) {
        self.online.remove(conn);
        if !self.online.values().any(|d| d == device_id) {
            self.sessions.revoke(device_id);
        }
        self.push(Out::Changed);
    }

    // ------------------------------------------------------------ commands

    /// A relayed `cmd` frame. Order: the device is paired, its signature
    /// verifies against the key this desktop stored, the body opens under its
    /// link key; only then is anything read.
    fn on_cmd(&mut self, now: u64, device_id: &str, body: &str, sig: &str) {
        let Some(device) = self.devices.iter().find(|d| d.id == device_id).cloned() else {
            self.pre_auth(now, "unknown_device");
            return;
        };
        let Some(link) = self.links.get(device_id).cloned() else {
            self.pre_auth(now, "unknown_device");
            return;
        };
        // A huge body costs nothing.
        if body.len() > proto::MAX_SEALED {
            self.pre_auth(now, "too_big");
            return;
        }
        self.cur_ref = Some(proto::sig_ref(sig));
        self.on_known_cmd(now, &device, &link, body, sig);
        self.cur_ref = None;
    }

    /// `on_cmd` past the lookups: the failure replies of this frame carry its
    /// `ref` (set by the caller).
    fn on_known_cmd(
        &mut self,
        now: u64,
        device: &RemoteDevice,
        link: &LinkKey,
        body: &str,
        sig: &str,
    ) {
        let device_id = device.id.as_str();
        // A bad signature or a body that does not open is what a relay forging
        // or tampering produces at will: counted per device, and only a small
        // budget of them is answered (the answer is what lets the phone settle
        // a command whose reply it never got).
        if !keys::verify(&device.pubkey, &proto::cmd_signed(body), sig) {
            self.reject_note(now, device_id, Code::BadSig.as_str());
            if self.sig_budget.allow(now, device_id) {
                self.fail(device_id, 0, Code::BadSig);
            }
            return;
        }
        let aad = proto::aad_p2d(&self.desktop_id, device_id);
        let Some(plain) = link.open(&aad, body) else {
            self.reject_note(now, device_id, "bad_seal");
            if self.sig_budget.allow(now, device_id) {
                self.fail(device_id, 0, Code::BadSig);
            }
            return;
        };
        // Only a `file` part may pass 64 KiB (`Sessions::authorise` checks the
        // op); nothing may pass its own cap.
        if plain.len() > MAX_BODY_FILE {
            self.reject_note(now, device_id, Code::BadRequest.as_str());
            self.fail(device_id, 0, Code::BadRequest);
            return;
        }
        let Ok(plain) = String::from_utf8(plain) else {
            self.reject_note(now, device_id, Code::BadRequest.as_str());
            self.fail(device_id, 0, Code::BadRequest);
            return;
        };
        let kind = serde_json::from_str::<Value>(&plain)
            .ok()
            .and_then(|v| v.get("k").and_then(Value::as_str).map(str::to_string));
        match kind.as_deref() {
            Some("open") if plain.len() <= MAX_BODY => self.on_open(now, device, &plain),
            Some("cmd") => self.on_command(now, device, &plain),
            _ => {
                self.reject_note(now, device_id, Code::BadRequest.as_str());
                self.fail(device_id, 0, Code::BadRequest);
            }
        }
    }

    /// A device asks for a session. The only way one comes to exist.
    fn on_open(&mut self, now: u64, device: &RemoteDevice, plain: &str) {
        let valid = serde_json::from_str::<OpenBody>(plain).ok().filter(|o| {
            o.desktop_id == self.desktop_id
                && o.device_id == device.id
                && proto::is_open_nonce(&o.nonce)
        });
        let Some(open) = valid else {
            self.reject_note(now, &device.id, Code::BadRequest.as_str());
            self.fail(&device.id, 0, Code::BadRequest);
            return;
        };
        let Some(cap) = Cap::parse(&device.cap) else {
            self.reject_note(now, &device.id, Code::Forbidden.as_str());
            self.fail(&device.id, 0, Code::Forbidden);
            return;
        };
        match self.sessions.open(&device.id, now) {
            // Old `open` frames replayed by the relay land here.
            Opened::Limited => self.reject_note(now, &device.id, "open_limited"),
            Opened::Issued { session, prev } => {
                let body = proto::session_body(&open.nonce, &session, cap, &self.name, now, &prev);
                self.emit(&device.id, &body, Stamp::Raw);
                self.push(Out::Changed);
            }
        }
    }

    /// The §5.1 checks on an opened command, then the app (or an answer given
    /// here).
    fn on_command(&mut self, now: u64, device: &RemoteDevice, plain: &str) {
        let device_id = device.id.as_str();
        let decision = self.sessions.authorise(
            &Incoming {
                desktop_id: &self.desktop_id,
                device,
                plaintext: plain,
            },
            now,
        );
        match decision {
            Decision::Gap => {
                // The relay dropped or reordered a command. Aggregated like
                // every other rejection a relay can repeat.
                self.reject_note(now, device_id, "seq_gap");
                if self.fail_budget.allow(now, device_id) {
                    self.fail(device_id, 0, Code::BadSession);
                }
                self.push(Out::Changed);
            }
            Decision::Reject { re, code, .. } => {
                // Every rejection is something the device (or a relay that
                // replays its frames) can repeat at will, a low-capability
                // device streaming `forbidden` included: counted, one audit
                // line per device and code per minute. Frames that can be
                // replayed verbatim get only a small budget of answers.
                self.reject_note(now, device_id, code.as_str());
                if matches!(code, Code::Replay | Code::BadSession | Code::Expired) {
                    if self.fail_budget.allow(now, device_id) {
                        self.fail(device_id, re, code);
                    }
                    return;
                }
                self.fail(device_id, re, code);
            }
            Decision::Allow {
                re,
                session,
                request,
            } => {
                // A text that starts with `!` may be run as a shell command
                // by an agent CLI, outside its permission rules. Never typed.
                let typed = match &request {
                    Request::Prompt { text, .. } => Some(text),
                    Request::Fill { text, .. } => Some(&text.0),
                    Request::Link {
                        action: LinkAction::Start { text },
                        ..
                    } => Some(text),
                    _ => None,
                };
                // The owner's switch is decided here, before the page is
                // asked: the page can never answer `off`. Stopping always
                // works. Counted like other repeatable rejections.
                if matches!(
                    request,
                    Request::Manager {
                        action: ManagerAction::Start { .. }
                    }
                ) && !self.allow_manager
                {
                    self.agg.note_op(now, device_id, "manager_start", "off");
                    let body = proto::reply_ok(re, json!({"result": "off"}));
                    self.emit(device_id, &body, Stamp::Session);
                    return;
                }
                // Starting agents is the owner's switch, decided here too.
                if matches!(request, Request::StartAgent { .. }) && !self.allow_start_agent {
                    self.agg
                        .note_op(now, device_id, Op::StartAgent.as_str(), "off");
                    let body = proto::reply_ok(re, json!({"result": "off"}));
                    self.emit(device_id, &body, Stamp::Session);
                    return;
                }
                if let Some(text) = typed {
                    if clip::starts_with_bang(text) {
                        self.reject_note(now, device_id, "refused");
                        let body = proto::reply_ok(re, json!({"result": "refused"}));
                        self.emit(device_id, &body, Stamp::Session);
                        return;
                    }
                }
                // A picture part is answered here, in the engine, with no slot
                // of the app's (only the completing part may take one).
                if matches!(request, Request::Upload { .. }) {
                    self.on_upload(now, device_id, re, session, request);
                    return;
                }
                // Same for a file part: only the last one may take a slot.
                if matches!(request, Request::File { .. }) {
                    self.on_file(now, device_id, re, session, request);
                    return;
                }
                // A poller may ask often; more than CHAT_PER_SECOND from one
                // device in a second is `busy`, before anything is read.
                let is_chat = matches!(request, Request::Chat { .. });
                if is_chat && !self.chat_rate_room(now, device_id) {
                    self.reject_note(now, device_id, Code::Busy.as_str());
                    self.fail(device_id, re, Code::Busy);
                    return;
                }
                // Pictures are fetched in parts, so more are allowed (12 a
                // second), by the same rule.
                let is_image = matches!(request, Request::Image { .. });
                if is_image && !self.image_rate_room(now, device_id) {
                    self.reject_note(now, device_id, Code::Busy.as_str());
                    self.fail(device_id, re, Code::Busy);
                    return;
                }
                // Pictures are the owner's second switch, on top of the
                // conversation's: either one off and nothing is read.
                if is_image && !(self.share_chat && self.share_images) {
                    self.image_rate_take(now, device_id);
                    self.agg.note_op(now, device_id, Op::Image.as_str(), "ok");
                    let body = proto::reply_ok(re, json!({"result": "gone"}));
                    self.emit(device_id, &body, Stamp::Session);
                    return;
                }
                // The repeated reads share one budget, checked like a chat's.
                let is_read = is_counted_read(request.op());
                if is_read && !rate_room(&mut self.read_times, now, device_id, READ_PER_SECOND) {
                    self.reject_note(now, device_id, Code::Busy.as_str());
                    self.fail(device_id, re, Code::Busy);
                    return;
                }
                // A slow disk must not let one device hold every waiting slot.
                let is_usage = request.op() == Op::Usage;
                let places = if is_usage { 1 } else { READS_IN_FLIGHT };
                // `system` is answered at once, so it holds no place.
                let waits = is_read && request.op() != Op::System;
                let held = |f: &InFlight| {
                    f.device_id == device_id
                        && is_counted_read(f.op)
                        && f.op != Op::System
                        && (f.op == Op::Usage) == is_usage
                };
                if waits && self.inflight.values().filter(|f| held(f)).count() >= places {
                    self.reject_note(now, device_id, Code::Busy.as_str());
                    self.fail(device_id, re, Code::Busy);
                    return;
                }
                // Subagent names and tasks come from the conversation: with
                // sharing off the page is not asked.
                if matches!(request, Request::Subagents { .. }) && !self.share_chat {
                    rate_take(&mut self.read_times, now, device_id);
                    self.agg
                        .note_op(now, device_id, Op::Subagents.as_str(), "ok");
                    let body = proto::reply_ok(re, json!({"agents": []}));
                    self.emit(device_id, &body, Stamp::Session);
                    return;
                }
                // One model change at a time per pane: two would type into
                // each other.
                if let Request::SetModel { pane, .. } = &request {
                    if self
                        .inflight
                        .values()
                        .any(|f| f.op == Op::SetModel && f.pane == *pane)
                    {
                        self.agg
                            .note_op(now, device_id, Op::SetModel.as_str(), "busy");
                        let body = proto::reply_ok(re, json!({"result": "busy"}));
                        self.emit(device_id, &body, Stamp::Session);
                        return;
                    }
                }
                // One start per pane at a time, and a few a minute per device.
                if let Request::StartAgent { pane, .. } = &request {
                    let recent = self.start_times.entry(device_id.to_string()).or_default();
                    recent.retain(|t| now.saturating_sub(*t) < 60_000);
                    let spent = recent.len() >= STARTS_PER_MINUTE;
                    if spent
                        || self
                            .inflight
                            .values()
                            .any(|f| f.op == Op::StartAgent && f.pane == *pane)
                    {
                        self.agg
                            .note_op(now, device_id, Op::StartAgent.as_str(), "busy");
                        let body = proto::reply_ok(re, json!({"result": "busy"}));
                        self.emit(device_id, &body, Stamp::Session);
                        return;
                    }
                }
                // The owner can switch conversation sharing off: nothing is
                // read, and the answer is the same as "no conversation".
                if let (Request::Chat { sub, .. }, false) = (&request, self.share_chat) {
                    self.chat_rate_take(now, device_id);
                    self.agg.note_op(now, device_id, Op::Chat.as_str(), "ok");
                    let body = proto::reply_ok(re, with_sub(json!({"conv": ""}), sub.as_deref()));
                    self.emit(device_id, &body, Stamp::Session);
                    return;
                }
                // A device that has made the desktop read more than its share
                // of big lines lately is not refused: the reader is told it
                // may not read a big line now (`big: false`), serves all it can
                // without one and answers `busy` only when it can do nothing
                // else (see `big_busy`).
                let big = self.work.room(now, device_id);
                // Refused for lack of room, a chat takes no rate slot.
                if self.inflight.len() >= MAX_INFLIGHT {
                    self.reject_note(now, device_id, Code::Busy.as_str());
                    self.fail(device_id, re, Code::Busy);
                    return;
                }
                // Pictures named by a prompt must be finished, unused ones of
                // this device; they are reserved for as long as it is out.
                let mut images: Vec<String> = Vec::new();
                let mut image_paths: Vec<std::path::PathBuf> = Vec::new();
                let mut files: Vec<String> = Vec::new();
                let mut file_paths: Vec<std::path::PathBuf> = Vec::new();
                if let Request::Prompt {
                    images: image_ids,
                    files: file_ids,
                    ..
                } = &request
                {
                    // Both lists, all or nothing: a file that is not there
                    // gives back the pictures reserved a moment ago.
                    if !image_ids.is_empty() {
                        // Uploads switched off: nothing is reserved or typed.
                        let reserved = if self.accept_images {
                            self.uploads.reserve(device_id, image_ids)
                        } else {
                            None
                        };
                        let Some(paths) = reserved else {
                            self.missing_reply(now, device_id, re);
                            return;
                        };
                        images = image_ids.clone();
                        image_paths = paths;
                    }
                    if !file_ids.is_empty() {
                        let reserved = if self.accept_files {
                            self.file_uploads.reserve(device_id, file_ids)
                        } else {
                            None
                        };
                        let Some(paths) = reserved else {
                            self.uploads.release(device_id, &images);
                            self.missing_reply(now, device_id, re);
                            return;
                        };
                        files = file_ids.clone();
                        file_paths = paths;
                    }
                }
                if is_chat {
                    self.chat_rate_take(now, device_id);
                }
                if is_image {
                    self.image_rate_take(now, device_id);
                }
                if is_read {
                    rate_take(&mut self.read_times, now, device_id);
                }
                if matches!(request, Request::StartAgent { .. }) {
                    rate_take(&mut self.start_times, now, device_id);
                }
                let builtin_only = matches!(request, Request::Commands { .. }) && !self.share_chat;
                let id = self.next_id;
                self.next_id += 1;
                let deadline = now.saturating_add(REPLY_TIMEOUT_MS);
                self.inflight.insert(
                    id,
                    InFlight {
                        device_id: device_id.to_string(),
                        session,
                        re,
                        op: request.op(),
                        pane: request.pane().to_string(),
                        deadline,
                        upload: String::new(),
                        stage: 0,
                        images,
                        files,
                        link_stop: matches!(
                            request,
                            Request::Link {
                                action: LinkAction::Stop,
                                ..
                            }
                        ),
                        manager: match request {
                            Request::Manager { action } => Some(action),
                            _ => None,
                        },
                        sub: match &request {
                            Request::Chat { sub, .. } => sub.clone(),
                            _ => None,
                        },
                        builtin_only,
                    },
                );
                // A conversation is read by the desktop itself; the page is
                // never asked (and never told).
                if let Request::Chat {
                    pane,
                    conv,
                    pos,
                    sub,
                } = request
                {
                    self.push(Out::Chat {
                        id,
                        pane,
                        conv,
                        pos,
                        sub,
                        big,
                    });
                    return;
                }
                if matches!(request, Request::System) {
                    self.push(Out::System { id });
                    return;
                }
                if let Request::Image {
                    pane,
                    conv,
                    id: pic,
                    part,
                } = request
                {
                    self.push(Out::Image {
                        id,
                        pane,
                        conv,
                        pic,
                        part,
                        big,
                    });
                    return;
                }
                // The page must not press Enter after the moment this app
                // answers `timeout`: a late reply is ignored.
                let mut payload = request.event(id);
                if let Some(o) = payload.as_object_mut() {
                    o.insert("deadline_ms".into(), Value::from(deadline));
                    // Sharing off: the page reads none of the user's own.
                    if builtin_only {
                        o.insert("builtin_only".into(), Value::Bool(true));
                    }
                    // A prompt with pictures or files is typed, never queued:
                    // the page gets the real paths of the saved files.
                    if !image_paths.is_empty() || !file_paths.is_empty() {
                        o.insert("queue".into(), Value::Bool(false));
                    }
                    let paths = |ps: &[std::path::PathBuf]| -> Vec<Value> {
                        ps.iter()
                            .map(|p| Value::String(p.to_string_lossy().into_owned()))
                            .collect()
                    };
                    if !image_paths.is_empty() {
                        o.insert("images".into(), Value::Array(paths(&image_paths)));
                    }
                    if !file_paths.is_empty() {
                        o.insert("files".into(), Value::Array(paths(&file_paths)));
                    }
                }
                self.push(Out::Request { id, payload });
            }
        }
    }

    /// One part of a picture. Intermediate parts are answered here at once;
    /// the last one takes an in-flight slot while the desktop checks and saves
    /// the picture ([`Out::Upload`], then [`Engine::upload_saved`]).
    fn on_upload(&mut self, now: u64, device_id: &str, re: u64, session: String, request: Request) {
        let Request::Upload {
            upload,
            idx,
            size,
            sha256,
            data,
        } = request
        else {
            return;
        };
        if !rate_room(
            &mut self.upload_times,
            now,
            device_id,
            upload::PARTS_PER_SECOND,
        ) {
            self.reject_note(now, device_id, Code::Busy.as_str());
            self.fail(device_id, re, Code::Busy);
            return;
        }
        let stale = self.uploads.expire(now);
        self.delete_files(stale);
        if !self.accept_images {
            rate_take(&mut self.upload_times, now, device_id);
            self.upload_answer(now, device_id, re, &UpAnswer::Off);
            return;
        }
        let part = Part {
            upload: &upload,
            idx,
            size,
            sha: &sha256,
            data: &data.0,
        };
        let room = self.inflight.len() < MAX_INFLIGHT;
        match self.uploads.part(now, device_id, &part, room) {
            Step::Reply(a) => {
                rate_take(&mut self.upload_times, now, device_id);
                self.upload_answer(now, device_id, re, &a);
            }
            Step::Busy => {
                self.reject_note(now, device_id, Code::Busy.as_str());
                self.fail(device_id, re, Code::Busy);
            }
            Step::Complete(bytes) => {
                rate_take(&mut self.upload_times, now, device_id);
                let id = self.next_id;
                self.next_id += 1;
                let stage = self.uploads.stage_gen(device_id, &upload);
                self.inflight.insert(
                    id,
                    InFlight {
                        device_id: device_id.to_string(),
                        session,
                        re,
                        op: Op::Upload,
                        pane: String::new(),
                        deadline: now.saturating_add(REPLY_TIMEOUT_MS),
                        upload,
                        stage,
                        images: Vec::new(),
                        files: Vec::new(),
                        link_stop: false,
                        manager: None,
                        sub: None,
                        builtin_only: false,
                    },
                );
                self.push(Out::Upload {
                    id,
                    bytes,
                    size,
                    sha: sha256,
                });
            }
        }
    }

    /// `missing`: a prompt named an id that is not a finished, unused handle
    /// of this device (or the setting for it is off). The page is not asked.
    fn missing_reply(&mut self, now: u64, device_id: &str, re: u64) {
        self.reject_note(now, device_id, "missing");
        let body = proto::reply_ok(re, json!({"result": "missing"}));
        self.emit(device_id, &body, Stamp::Session);
    }

    /// One part of a file, or a cancel. Every part is answered here at once
    /// (the part itself is written by [`Out::FileAppend`], ahead of the
    /// reply); the last one takes an in-flight slot with a 30 s deadline while
    /// the desktop checks and keeps the file ([`Out::FileFinish`], then
    /// [`Engine::file_saved`]).
    fn on_file(&mut self, now: u64, device_id: &str, re: u64, session: String, request: Request) {
        let Request::File { file, part } = request else {
            return;
        };
        // A cancel takes nothing from the part budget and always answers
        // `gone`; the upload and its data are dropped.
        let Some(p) = part else {
            self.file_uploads.cancel(device_id, &file);
            self.flush_file_drops();
            self.file_answer(now, device_id, re, &FileAnswer::Gone);
            return;
        };
        if !rate_room(
            &mut self.upload_times,
            now,
            device_id,
            upload::PARTS_PER_SECOND,
        ) {
            self.reject_note(now, device_id, Code::Busy.as_str());
            self.fail(device_id, re, Code::Busy);
            return;
        }
        let stale = self.file_uploads.expire(now);
        self.delete_files(stale);
        self.flush_file_drops();
        if !self.accept_files {
            rate_take(&mut self.upload_times, now, device_id);
            self.file_answer(now, device_id, re, &FileAnswer::Off);
            return;
        }
        let part = files::Part {
            file: &file,
            idx: p.idx,
            size: p.size,
            sha: &p.sha256,
            name: &p.name,
            data: &p.data.0,
        };
        let room = self.inflight.len() < MAX_INFLIGHT;
        let step = self.file_uploads.part(now, device_id, &part, room);
        // A staging that was dropped (changed size, io failure) is told to the
        // runtime before anything else.
        self.flush_file_drops();
        match step {
            files::Step::Reply(a) => {
                rate_take(&mut self.upload_times, now, device_id);
                self.file_answer(now, device_id, re, &a);
            }
            files::Step::Busy => {
                self.reject_note(now, device_id, Code::Busy.as_str());
                self.fail(device_id, re, Code::Busy);
            }
            files::Step::Append {
                gen,
                offset,
                bytes,
                reply,
            } => {
                rate_take(&mut self.upload_times, now, device_id);
                self.push(Out::FileAppend {
                    gen,
                    offset,
                    size: p.size,
                    bytes,
                });
                self.file_answer(now, device_id, re, &reply);
            }
            files::Step::Complete {
                gen,
                offset,
                bytes,
                leaf,
            } => {
                rate_take(&mut self.upload_times, now, device_id);
                self.push(Out::FileAppend {
                    gen,
                    offset,
                    size: p.size,
                    bytes,
                });
                let id = self.next_id;
                self.next_id += 1;
                self.inflight.insert(
                    id,
                    InFlight {
                        device_id: device_id.to_string(),
                        session,
                        re,
                        op: Op::File,
                        pane: String::new(),
                        deadline: now.saturating_add(files::FILE_FINISH_MS),
                        upload: file,
                        stage: gen,
                        images: Vec::new(),
                        files: Vec::new(),
                        link_stop: false,
                        manager: None,
                        sub: None,
                        builtin_only: false,
                    },
                );
                self.push(Out::FileFinish {
                    id,
                    gen,
                    leaf,
                    size: p.size,
                    sha: p.sha256,
                });
            }
        }
    }

    /// Answer a `file` part in the current session, counted (a phone sends
    /// many parts: no audit line each).
    fn file_answer(&mut self, now: u64, device_id: &str, re: u64, a: &FileAnswer) {
        self.agg
            .note_op(now, device_id, Op::File.as_str(), a.code());
        let body = match clip::reply_data(Op::File, &a.data()) {
            Some(d) => proto::reply_ok(re, d),
            None => proto::reply_err(re, Code::Internal),
        };
        self.emit(device_id, &body, Stamp::Session);
    }

    /// The runtime could not write a part of this staging (`full`: the folder
    /// or the disk is at its limit). The staging is dropped; the device's next
    /// part is answered `full` (or `gone`).
    pub fn file_io_failed(&mut self, gen: u64, full: bool) {
        self.file_uploads.io_failed(gen, full);
        self.push(Out::FileDrop(vec![gen]));
    }

    /// The desktop's own answer to an [`Out::FileFinish`]: what checking and
    /// keeping the file came to. A result for an id that is no longer waiting
    /// (timed out, the connection dropped) deletes what was saved.
    pub fn file_saved(&mut self, id: u64, outcome: FileOutcome, now: u64) {
        self.now = now;
        let (device, file, stage, f) = match self.inflight.remove(&id) {
            Some(f) if f.op == Op::File => (f.device_id.clone(), f.upload.clone(), f.stage, f),
            Some(f) => {
                // Not ours: put it back untouched.
                self.inflight.insert(id, f);
                self.delete_outcome(outcome);
                return;
            }
            None => {
                // Timed out meanwhile (the staging is dropped): nobody can use
                // what was saved.
                self.delete_outcome(outcome);
                return;
            }
        };
        let info = self.file_uploads.stage_info(&device, &file, stage);
        let answer = match (outcome, info) {
            (
                FileOutcome::Saved {
                    path, page_path, ..
                },
                Some((_, size)),
            ) => {
                let name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                self.finish_file(now, &device, &file, stage, (path, page_path), name, size)
            }
            (FileOutcome::Picture(upload::Outcome::Saved(s)), Some((leaf, size))) => {
                let ext = match s.kind {
                    super::upload_check::Kind::Jpeg => "jpg",
                    super::upload_check::Kind::Png => "png",
                };
                let stem = std::path::Path::new(&leaf)
                    .file_stem()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "file".into());
                self.finish_file(
                    now,
                    &device,
                    &file,
                    stage,
                    (s.path.clone(), s.path),
                    format!("{stem}.{ext}"),
                    size,
                )
            }
            (o, None) => {
                // The upload is gone meanwhile, or its last part could not be
                // written (the runtime wrote the staging off): nothing to
                // bind, and the dead staging must not stay counted.
                self.delete_outcome(o);
                let a = self
                    .file_uploads
                    .dead_answer(&device, &file, stage)
                    .unwrap_or(FileAnswer::Gone);
                self.file_uploads.failed(&device, &file, stage);
                a
            }
            (FileOutcome::Invalid | FileOutcome::Picture(upload::Outcome::Invalid), Some(_)) => {
                self.file_uploads.failed(&device, &file, stage);
                FileAnswer::Invalid
            }
            (FileOutcome::Full | FileOutcome::Picture(upload::Outcome::Full), Some(_)) => {
                self.file_uploads.failed(&device, &file, stage);
                FileAnswer::Full
            }
            (FileOutcome::Failed | FileOutcome::Picture(upload::Outcome::Failed), Some(_)) => {
                self.file_uploads.failed(&device, &file, stage);
                self.flush_file_drops();
                self.agg
                    .note_op(now, &device, Op::File.as_str(), "internal");
                let body = proto::reply_err(f.re, Code::Internal);
                self.reply_in_session(&f, &body, now);
                return;
            }
        };
        self.flush_file_drops();
        if !matches!(answer, FileAnswer::Done { .. }) {
            self.agg
                .note_op(now, &device, Op::File.as_str(), answer.code());
        }
        let body = match clip::reply_data(Op::File, &answer.data()) {
            Some(d) => proto::reply_ok(f.re, d),
            None => proto::reply_err(f.re, Code::Internal),
        };
        self.reply_in_session(&f, &body, now);
    }

    /// Bind a kept file to its upload id; `Gone` (and the file deleted) when
    /// the upload is no longer there.
    #[allow(clippy::too_many_arguments)]
    fn finish_file(
        &mut self,
        now: u64,
        device: &str,
        file: &str,
        stage: u64,
        (path, page_path): (std::path::PathBuf, std::path::PathBuf),
        name: String,
        size: u64,
    ) -> FileAnswer {
        let saved = files::Saved {
            path: path.clone(),
            page_path,
            name,
            size,
        };
        match self.file_uploads.finished(now, device, file, stage, saved) {
            Some(a) => {
                // One line per finished file: no name, no hash, no path.
                self.audit(now, device, Op::File.as_str(), "", "ok");
                a
            }
            None => {
                self.delete_files(vec![path]);
                FileAnswer::Gone
            }
        }
    }

    /// Queue the deletion of what a result saved when nobody can use it.
    fn delete_outcome(&mut self, outcome: FileOutcome) {
        match outcome {
            FileOutcome::Saved { path, .. } => self.delete_files(vec![path]),
            FileOutcome::Picture(upload::Outcome::Saved(s)) => self.delete_files(vec![s.path]),
            _ => {}
        }
    }

    /// Answer an `upload` part in the current session, counted (a phone sends
    /// many parts: no audit line each).
    fn upload_answer(&mut self, now: u64, device_id: &str, re: u64, a: &UpAnswer) {
        self.agg
            .note_op(now, device_id, Op::Upload.as_str(), a.code());
        let body = match clip::reply_data(Op::Upload, &a.data()) {
            Some(d) => proto::reply_ok(re, d),
            None => proto::reply_err(re, Code::Internal),
        };
        self.emit(device_id, &body, Stamp::Session);
    }

    /// The desktop's own answer to an [`Out::Upload`]: what checking and
    /// saving the picture came to. An id that is no longer waiting (timed out,
    /// device gone) deletes a file that was saved.
    pub fn upload_saved(&mut self, id: u64, outcome: Outcome, now: u64) {
        self.now = now;
        if !self.inflight.get(&id).is_some_and(|f| f.op == Op::Upload) {
            if let Outcome::Saved(s) = outcome {
                self.delete_files(vec![s.path]);
            }
            return;
        }
        let Some(f) = self.inflight.remove(&id) else {
            return;
        };
        let answer = match outcome {
            Outcome::Saved(s) => {
                let path = s.path.clone();
                match self
                    .uploads
                    .finished(now, &f.device_id, &f.upload, f.stage, s)
                {
                    Some(a) => {
                        // One line per finished picture: no hash, no path.
                        self.audit(now, &f.device_id, Op::Upload.as_str(), "", "ok");
                        a
                    }
                    None => {
                        self.delete_files(vec![path]);
                        UpAnswer::Gone
                    }
                }
            }
            Outcome::Invalid => {
                self.uploads.failed(&f.device_id, &f.upload, f.stage);
                UpAnswer::Invalid
            }
            Outcome::Full => {
                self.uploads.failed(&f.device_id, &f.upload, f.stage);
                UpAnswer::Full
            }
            Outcome::Failed => {
                self.uploads.failed(&f.device_id, &f.upload, f.stage);
                self.agg
                    .note_op(now, &f.device_id, Op::Upload.as_str(), "internal");
                let body = proto::reply_err(f.re, Code::Internal);
                self.reply_in_session(&f, &body, now);
                return;
            }
        };
        if !matches!(answer, UpAnswer::Done { .. }) {
            self.agg
                .note_op(now, &f.device_id, Op::Upload.as_str(), answer.code());
        }
        let body = match clip::reply_data(Op::Upload, &answer.data()) {
            Some(d) => proto::reply_ok(f.re, d),
            None => proto::reply_err(f.re, Code::Internal),
        };
        self.reply_in_session(&f, &body, now);
    }

    /// Deliver a reply to a command, if the session it ran in is still the
    /// device's current one (the reply's `re` is a number in that session).
    fn reply_in_session(&mut self, f: &InFlight, body: &Value, now: u64) {
        if self.sessions.current(&f.device_id) != Some(f.session.as_str()) {
            self.audit(now, &f.device_id, f.op.as_str(), &f.pane, "bad_session");
            return;
        }
        self.emit(&f.device_id, body, Stamp::Session);
    }

    /// The app's answer to request `id`. A late or unknown id is ignored, and
    /// so is an id that belongs to a `chat`, an `image` or a `system`: only
    /// [`Engine::chat_reply`] / [`Engine::image_reply`] /
    /// [`Engine::system_reply`] may answer those, so the page cannot put words
    /// into a conversation or a picture into a phone.
    pub fn frontend_reply(&mut self, id: u64, data: &Value, now: u64) {
        if self.inflight.get(&id).is_some_and(|f| {
            matches!(
                f.op,
                Op::Chat | Op::Image | Op::Upload | Op::File | Op::System
            )
        }) {
            return;
        }
        self.answer(id, data, now);
    }

    /// The desktop's own answer to an [`Out::Image`]. Any other id is ignored.
    pub fn image_reply(&mut self, id: u64, data: &Value, now: u64) {
        if self.inflight.get(&id).is_some_and(|f| f.op == Op::Image) {
            self.answer(id, data, now);
        }
    }

    /// The desktop read `bytes` of big lines to answer command `id` (a `chat`
    /// or `image`): charged to the device that sent it. Call before the reply.
    pub fn note_work(&mut self, id: u64, bytes: u64, now: u64) {
        if let Some(f) = self
            .inflight
            .get(&id)
            .filter(|f| matches!(f.op, Op::Chat | Op::Image))
        {
            let device = f.device_id.clone();
            self.work.charge(now, &device, bytes);
        }
    }

    /// The command `id` (a `chat` or `image`) could not be served without
    /// reading a big line, and its device is over its big-line work budget:
    /// answer `busy` (counted). The device asks again later.
    pub fn big_busy(&mut self, id: u64, now: u64) {
        self.now = now;
        if !self
            .inflight
            .get(&id)
            .is_some_and(|f| matches!(f.op, Op::Chat | Op::Image))
        {
            return;
        }
        let Some(f) = self.inflight.remove(&id) else {
            return;
        };
        self.agg.note_op(now, &f.device_id, f.op.as_str(), "busy");
        let body = proto::reply_err(f.re, Code::Busy);
        self.reply_in_session(&f, &body, now);
    }

    /// The picture's line could not be read this time: `internal`.
    pub fn image_failed(&mut self, id: u64, now: u64) {
        self.image_reply(id, &Value::Null, now);
    }

    /// The desktop's own answer to an [`Out::System`]. Any other id is ignored.
    pub fn system_reply(&mut self, id: u64, data: &Value, now: u64) {
        if self.inflight.get(&id).is_some_and(|f| f.op == Op::System) {
            self.answer(id, data, now);
        }
    }

    /// The desktop's own answer to an [`Out::Chat`]. Any other id is ignored.
    pub fn chat_reply(&mut self, id: u64, data: &Value, now: u64) {
        if self.inflight.get(&id).is_some_and(|f| f.op == Op::Chat) {
            self.answer(id, data, now);
        }
    }

    /// The conversation exists but could not be read this time: `internal`
    /// (the device keeps what it shows and asks again), one audit line.
    pub fn chat_failed(&mut self, id: u64, now: u64) {
        self.chat_reply(id, &Value::Null, now);
    }

    /// Accept one `chat` from `device` now? At most [`CHAT_PER_SECOND`] in any
    /// second (only accepted ones count).
    #[cfg(test)]
    fn chat_rate_ok(&mut self, now: u64, device: &str) -> bool {
        let room = self.chat_rate_room(now, device);
        if room {
            self.chat_rate_take(now, device);
        }
        room
    }

    /// Is there room for one more accepted `chat` from `device`?
    fn chat_rate_room(&mut self, now: u64, device: &str) -> bool {
        rate_room(&mut self.chat_times, now, device, CHAT_PER_SECOND)
    }

    /// Count one accepted `chat`.
    fn chat_rate_take(&mut self, now: u64, device: &str) {
        rate_take(&mut self.chat_times, now, device);
    }

    /// Is there room for one more accepted `image` from `device`?
    fn image_rate_room(&mut self, now: u64, device: &str) -> bool {
        rate_room(&mut self.image_times, now, device, IMAGE_PER_SECOND)
    }

    /// Count one accepted `image`.
    fn image_rate_take(&mut self, now: u64, device: &str) {
        rate_take(&mut self.image_times, now, device);
    }

    fn answer(&mut self, id: u64, data: &Value, now: u64) {
        self.now = now;
        let Some(f) = self.inflight.remove(&id) else {
            return;
        };
        let checked = if f.op == Op::Link {
            clip::link_reply(f.link_stop, data)
        } else if let Some(action) = f.manager {
            clip::manager_reply(action, data)
        } else if f.op == Op::List {
            clip::list_reply(data, self.allow_manager, self.allow_start_agent)
        } else if f.op == Op::Commands {
            // The switch may have moved while the page was answering.
            clip::commands_reply(data, f.builtin_only || !self.share_chat)
        } else if f.op == Op::Subagents && !self.share_chat {
            Some(json!({"agents": []}))
        } else {
            clip::reply_data(f.op, data)
        };
        let (body, code) = match checked {
            Some(d) => (proto::reply_ok(f.re, with_sub(d, f.sub.as_deref())), "ok"),
            None => (proto::reply_err(f.re, Code::Internal), "internal"),
        };
        // A prompt's pictures: usable again when the prompt did not reach the
        // pane (and its session is still the device's), spent otherwise.
        if !f.images.is_empty() || !f.files.is_empty() {
            let untouched = code == "ok"
                && matches!(
                    data.get("result").and_then(Value::as_str),
                    Some("waiting" | "blocked" | "gone")
                )
                && self.sessions.current(&f.device_id) == Some(f.session.as_str());
            self.settle_inflight_uploads(&f, !untouched);
        }
        // A polling phone repeats `peek` every couple of seconds: accepted
        // reads are one line per device, op and minute with a count. A write
        // keeps a line of its own: that is what an audit is for.
        if code == "ok" && (matches!(f.op, Op::List | Op::Peek) || is_polled(f.op)) {
            self.agg.note_op(now, &f.device_id, f.op.as_str(), "ok");
        } else if is_polled(f.op) {
            // A device can poll `chat` and fetch pictures at will: failures
            // are counted too, not one line each.
            self.agg.note_op(now, &f.device_id, f.op.as_str(), code);
        } else {
            self.audit(now, &f.device_id, f.audit_op(), &f.pane, code);
        }
        self.reply_in_session(&f, &body, now);
    }

    // --------------------------------------------------------------- timers

    /// Call a few times a second: answers commands the app left hanging,
    /// closes an expired pairing window, writes finished audit windows,
    /// releases a due `panes` frame.
    pub fn tick(&mut self, now: u64) {
        self.now = now;
        let late: Vec<u64> = self
            .inflight
            .iter()
            .filter(|(_, f)| now >= f.deadline)
            .map(|(id, _)| *id)
            .collect();
        let stale = self.uploads.expire(now);
        self.delete_files(stale);
        let stale = self.file_uploads.expire(now);
        self.delete_files(stale);
        self.flush_file_drops();
        for id in late {
            if let Some(f) = self.inflight.remove(&id) {
                self.settle_inflight_uploads(&f, true);
                // A phone repeats these reads: their timeouts are counted.
                if is_counted_read(f.op) {
                    self.agg
                        .note_op(now, &f.device_id, f.op.as_str(), Code::Timeout.as_str());
                } else {
                    self.audit(
                        now,
                        &f.device_id,
                        f.audit_op(),
                        &f.pane,
                        Code::Timeout.as_str(),
                    );
                }
                let body = proto::reply_err(f.re, Code::Timeout);
                self.reply_in_session(&f, &body, now);
            }
        }
        if self.pairing.as_ref().is_some_and(|p| p.expired(now)) {
            self.close_pairing(false);
        }
        self.flush_agg(now, false);
        self.flush_panes(now);
    }

    /// The `panes` push goes to each device that has a session, sealed for it.
    fn flush_panes(&mut self, now: u64) {
        if self.phase != Phase::Ready || !self.sessions.any() {
            return;
        }
        let Some(list) = self.throttle.take(now) else {
            return;
        };
        let Ok(mut pushed) = serde_json::from_str::<Value>(&list) else {
            return;
        };
        // `panes`, and `manager` / `terminals` / `start` beside it.
        let mut body = pushed.take();
        body["k"] = json!("panes");
        for id in self.sessions.device_ids() {
            self.emit(&id, &body, Stamp::Session);
        }
    }

    // ---------------------------------------------------------------- panes

    /// The frontend's current pane list. Notifications go out at once; the
    /// `panes` push is throttled.
    pub fn publish_panes(&mut self, v: &Value, now: u64) {
        self.now = now;
        let Some(list) = clip::panes(v) else {
            return;
        };
        let notices = self.tracker.observe(
            &list,
            now,
            self.notify_waiting,
            self.notify_done,
            self.phase == Phase::Ready,
        );
        for n in notices {
            self.send(proto::notify_frame(n.kind, &n.title, &n.body, &n.pane));
        }
        // The manager state rides along; an old page sends none (and an
        // unusable one is dropped, as the contract says).
        self.last_manager = v.get("manager").and_then(|m| clip::manager_state(m, false));
        self.last_panes = Some(list);
        self.last_start = clip::start_extra(v);
        self.set_throttle();
        self.flush_panes(now);
    }

    /// Queue the newest pane list and manager state for the next `panes`
    /// push. `allowed` is always this desktop's own switch.
    fn set_throttle(&mut self) {
        let Some(list) = &self.last_panes else {
            return;
        };
        let mut pushed = json!({ "panes": list });
        if let Some(m) = &self.last_manager {
            let mut m = m.clone();
            m["allowed"] = Value::Bool(self.allow_manager);
            pushed["manager"] = m;
        }
        if let (true, Some(extra)) = (self.allow_start_agent, self.last_start.as_object()) {
            for (k, v) in extra {
                pushed[k] = v.clone();
            }
        }
        self.throttle.set(pushed.to_string());
    }

    // -------------------------------------------------------------- pairing

    fn on_pair_request(
        &mut self,
        now: u64,
        device_id: &str,
        pubkey: &str,
        ek: &str,
        name: &str,
        proof: &str,
    ) {
        let had_window = self.pairing.is_some();
        let verdict = match self.pairing.as_mut() {
            Some(p) => p.on_request(
                now,
                &self.desktop_id,
                &self.devices,
                device_id,
                pubkey,
                ek,
                name,
                proof,
            ),
            None => Verdict::Reject("no_window"),
        };
        match verdict {
            Verdict::Reject(why) => {
                // A relay can send these at will, with any claimed device id:
                // counted under "no device" (one line per code per minute),
                // never one line per request, and with no window open not
                // even answered.
                self.pre_auth(now, why);
                if had_window {
                    self.send(proto::pair_result_frame(device_id, None));
                }
            }
            Verdict::Ask(a) => {
                // The number goes to the phone, sealed under the key only it
                // can derive, and nowhere else.
                let plain = json!({"k": "pair_check", "check": a.check.as_str()}).to_string();
                let sealed = a.link.seal(
                    &proto::aad_d2p(&self.desktop_id, &a.device_id),
                    plain.as_bytes(),
                );
                let Some(sealed) = sealed else {
                    self.pre_auth(now, "seal_failed");
                    self.send(proto::pair_result_frame(device_id, None));
                    return;
                };
                self.send(proto::pair_challenge_frame(&a.device_id, &sealed));
                self.push(Out::PairRequest {
                    device_id: a.device_id,
                    name: a.name,
                });
                self.push(Out::Changed);
            }
            Verdict::Conflict => {
                // Two devices hold a code that was in one QR. Neither is
                // trusted: both are refused and the window ends.
                self.audit(now, device_id, "pair", "", "conflict");
                self.send(proto::pair_result_frame(device_id, None));
                self.close_pairing(true);
                self.push(Out::PairConflict);
            }
        }
    }

    /// Open a pairing window with a fresh code and key-agreement key. The
    /// caller builds the QR link from `(code, dk)`.
    pub fn pair_open(&mut self, now: u64) -> Result<(String, String, u64), &'static str> {
        self.now = now;
        if self.phase != Phase::Ready {
            return Err("offline");
        }
        if self.pairing.is_some() {
            self.close_pairing(true);
        }
        let p = Pairing::open(now);
        let out = (p.code_b64u(), p.dk_b64u(), p.expires_ms());
        self.pairing = Some(p);
        self.send(proto::pair_open_frame(TTL_S));
        self.push(Out::Changed);
        Ok(out)
    }

    pub fn pair_cancel(&mut self) {
        if self.pairing.is_some() {
            self.close_pairing(true);
        }
    }

    /// End the window; everyone still waiting is told no.
    fn close_pairing(&mut self, tell_server: bool) {
        let Some(mut p) = self.pairing.take() else {
            return;
        };
        for id in p.drain_pending() {
            self.send(proto::pair_result_frame(&id, None));
        }
        if tell_server {
            self.send(proto::pair_close_frame());
        }
        self.push(Out::Changed);
    }

    /// The user's answer. `check` is the six digits they typed from the
    /// phone's screen. A wrong number is counted ([`MAX_TRIES`] in all) and
    /// leaves the request waiting; the last wrong one refuses it and closes
    /// the window. Only a right number approves, and then `persist` stores
    /// the device and its link key (secrets first, then config); when it
    /// returns `false` the phone is refused and nothing is kept.
    pub fn pair_decide(
        &mut self,
        device_id: &str,
        approve: bool,
        cap: &str,
        check: &str,
        now: u64,
        persist: &mut dyn FnMut(&RemoteDevice, &LinkKey) -> bool,
    ) -> Result<PairOutcome, &'static str> {
        self.now = now;
        if self.pairing.as_ref().is_some_and(|p| p.expired(now)) {
            self.close_pairing(false);
            return Err("expired");
        }
        let cap = if approve {
            Some(Cap::parse(cap).ok_or("bad_cap")?)
        } else {
            None
        };
        let decided = self
            .pairing
            .as_mut()
            .map(|p| p.decide(device_id, approve, check))
            .ok_or("unknown_request")?;
        match decided {
            Decided::Unknown => Err("unknown_request"),
            Decided::Rejected => {
                self.audit(now, device_id, "pair", "", "denied");
                self.send(proto::pair_result_frame(device_id, None));
                self.push(Out::Changed);
                Ok(PairOutcome::Rejected)
            }
            Decided::Wrong { tries_left } => {
                self.audit(now, device_id, "pair", "", "wrong_check");
                Ok(PairOutcome::Wrong { tries_left })
            }
            Decided::Refused => {
                self.audit(now, device_id, "pair", "", "refused");
                self.send(proto::pair_result_frame(device_id, None));
                self.close_pairing(true);
                Ok(PairOutcome::Refused)
            }
            Decided::Approved {
                device_id: id,
                pubkey,
                name,
                link,
            } => {
                let cap = cap.ok_or("bad_cap")?;
                let known = self.devices.iter().any(|d| d.id == id);
                if !known && self.devices.len() >= MAX_DEVICES {
                    self.send(proto::pair_result_frame(&id, None));
                    return Err("limit");
                }
                let device = RemoteDevice {
                    id,
                    name,
                    pubkey,
                    cap: cap.as_str().to_string(),
                    added_ms: now,
                };
                if !persist(&device, &link) {
                    self.audit(now, device_id, "pair", "", "store_failed");
                    self.send(proto::pair_result_frame(device_id, None));
                    self.push(Out::Changed);
                    return Err("store_failed");
                }
                // A device paired again starts from nothing.
                self.sessions.drop_device(&device.id);
                self.devices.retain(|d| d.id != device.id);
                self.devices.push(device.clone());
                self.links.insert(device.id.clone(), link);
                self.audit(now, device_id, "pair", "", "ok");
                self.send(proto::pair_result_frame(
                    device_id,
                    Some((&device.pubkey, &device.name)),
                ));
                self.close_pairing(true);
                Ok(PairOutcome::Approved(device))
            }
        }
    }

    // -------------------------------------------------------------- devices

    /// A device's capability changed (the list was already replaced through
    /// [`Engine::set_devices`]): tell it to open a new session, in its current
    /// one, and end that one. Its next `open` is answered at the new level.
    pub fn device_cap_changed(&mut self, device_id: &str, now: u64) {
        self.now = now;
        let cap = self
            .devices
            .iter()
            .find(|d| d.id == device_id)
            .and_then(|d| Cap::parse(&d.cap));
        // Pictures are for the `prompt` capability only.
        if !matches!(cap, Some(c) if c >= Cap::Prompt) {
            self.drop_device_uploads(device_id);
        }
        let known = cap.is_some();
        if !known {
            self.sessions.revoke(device_id);
            return;
        }
        self.audit(now, device_id, "cap", "", "changed");
        if self.phase == Phase::Ready && self.sessions.current(device_id).is_some() {
            self.emit(device_id, &proto::reopen_body(), Stamp::Session);
        }
        self.sessions.revoke(device_id);
        self.push(Out::Changed);
    }

    /// A device was removed (already out of the list): end its sessions and
    /// tell the server to forget it.
    pub fn device_removed(&mut self, device_id: &str, now: u64) {
        self.now = now;
        self.sessions.drop_device(device_id);
        self.drop_device_uploads(device_id);
        self.online.retain(|_, d| d != device_id);
        self.audit(now, device_id, "unpair", "", "ok");
        if self.phase == Phase::Ready {
            self.send(proto::device_remove_frame(device_id));
        }
        self.push(Out::Changed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::keys::pair_proof;

    const DESK: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const DEV: &str = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const DEV2: &str = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const PANE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const ORIGIN: &str = "https://r.example.com";
    const CONN: &str = "c1";
    const NOW: u64 = 1_700_000_000_000;
    const OPEN_NONCE: &str = "AAAAAAAAAAAAAAAAAAAAAA";

    fn device(id: &str, phone: &Keypair, cap: &str) -> RemoteDevice {
        RemoteDevice {
            id: id.into(),
            name: "Phone".into(),
            pubkey: phone.public_b64u(),
            cap: cap.into(),
            added_ms: 1,
        }
    }

    fn link() -> LinkKey {
        LinkKey::from_bytes([7u8; 32])
    }

    fn engine_with(devices: Vec<(RemoteDevice, LinkKey)>) -> Engine {
        let mut e = Engine::new(DESK, "My PC", Keypair::generate());
        e.set_origin(ORIGIN);
        e.set_devices(devices);
        e
    }

    fn challenge() -> String {
        json!({"t":"challenge","nonce":keys::random_b64u(32),"v":1,"server":"0.1.0",
               "origin":ORIGIN})
        .to_string()
    }

    fn frames(out: &[Out]) -> Vec<Value> {
        out.iter()
            .filter_map(|o| match o {
                Out::Send(s) => serde_json::from_str(s).ok(),
                _ => None,
            })
            .collect()
    }

    fn handshake(e: &mut Engine) {
        e.on_connect();
        e.on_text(&challenge(), 0);
        e.on_text(&json!({"t":"ready","devices":[]}).to_string(), 0);
        e.drain();
    }

    /// The phone's side of the wire, for one device.
    struct Rig {
        e: Engine,
        phone: Keypair,
        link: LinkKey,
        session: String,
        seq: u64,
        /// Last `n` the phone accepted.
        last_n: u64,
    }

    impl Rig {
        /// Past the handshake with one paired device that is online but has
        /// no session yet.
        fn bare(cap: &str) -> Rig {
            let phone = Keypair::generate();
            let mut e = engine_with(vec![(device(DEV, &phone, cap), link())]);
            handshake(&mut e);
            e.on_text(
                &json!({"t":"device_online","device_id":DEV,"conn":CONN}).to_string(),
                NOW,
            );
            e.drain();
            Rig {
                e,
                phone,
                link: link(),
                session: String::new(),
                seq: 0,
                last_n: 0,
            }
        }

        /// A rig whose device has opened a session.
        fn new(cap: &str) -> Rig {
            let mut r = Rig::bare(cap);
            r.open(NOW);
            r
        }

        fn sealed(&self, plain: &Value) -> String {
            self.link
                .seal(&proto::aad_p2d(DESK, DEV), plain.to_string().as_bytes())
                .unwrap()
        }

        fn frame_for(&self, body: &str) -> String {
            let sig = self.phone.sign(&proto::cmd_signed(body));
            json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":sig}).to_string()
        }

        fn send_plain(&mut self, plain: &Value, now: u64) -> Vec<Out> {
            let frame = self.frame_for(&self.sealed(plain));
            self.e.on_text(&frame, now);
            self.e.drain()
        }

        /// Everything the desktop sent this device, opened.
        fn opened(&self, out: &[Out]) -> Vec<Value> {
            frames(out)
                .iter()
                .filter(|f| f["t"] == "msg")
                .map(|f| {
                    assert_eq!(f["to"], DEV);
                    let plain = self
                        .link
                        .open(&proto::aad_d2p(DESK, DEV), f["body"].as_str().unwrap())
                        .expect("a body sealed for this device");
                    serde_json::from_slice(&plain).unwrap()
                })
                .collect()
        }

        /// Like a real device: take the `session` reply, then check `n`.
        fn open(&mut self, now: u64) -> Vec<Out> {
            let out = self.send_plain(
                &json!({"k":"open","desktop_id":DESK,"device_id":DEV,"nonce":OPEN_NONCE}),
                now,
            );
            let bodies = self.opened(&out);
            if let Some(s) = bodies.iter().find(|b| b["k"] == "session") {
                assert_eq!(s["open"], OPEN_NONCE);
                self.session = s["session"].as_str().unwrap().to_string();
                self.seq = 0;
                self.last_n = 0;
            }
            out
        }

        fn cmd_plain(&mut self, cmd: Value, ts: u64) -> Value {
            self.seq += 1;
            json!({"k":"cmd","desktop_id":DESK,"device_id":DEV,"session":self.session,
                   "seq":self.seq,"ts_ms":ts,"cmd":cmd})
        }

        fn cmd(&mut self, cmd: Value, now: u64) -> Vec<Out> {
            let plain = self.cmd_plain(cmd, now);
            self.send_plain(&plain, now)
        }

        /// The one body for this device in `out`, checking `session` and that
        /// `n` went up.
        fn reply(&mut self, out: &[Out]) -> Value {
            let bodies = self.opened(out);
            assert_eq!(bodies.len(), 1, "{bodies:?}");
            let b = bodies[0].clone();
            if b["session"] != "" {
                assert_eq!(b["session"], self.session.as_str());
                let n = b["n"].as_u64().unwrap();
                assert!(
                    n > self.last_n,
                    "n must increase: {n} after {}",
                    self.last_n
                );
                self.last_n = n;
            }
            b
        }
    }

    fn request_id(out: &[Out]) -> u64 {
        out.iter()
            .find_map(|o| match o {
                Out::Request { id, .. } => Some(*id),
                _ => None,
            })
            .expect("a request event")
    }

    fn has_request(out: &[Out]) -> bool {
        out.iter().any(|o| matches!(o, Out::Request { .. }))
    }

    fn audits(out: &[Out]) -> Vec<Entry> {
        out.iter()
            .filter_map(|o| match o {
                Out::Audit(a) => Some(a.clone()),
                _ => None,
            })
            .collect()
    }

    // ------------------------------------------------------------ handshake

    #[test]
    fn hello_is_bound_to_the_origin_and_sends_the_token() {
        let key = Keypair::generate();
        let public = key.public_b64u();
        let mut e = Engine::new(DESK, "My PC", key);
        e.set_origin(ORIGIN);
        e.set_identity("My PC", "setup-secret");
        e.on_connect();
        e.drain();
        let nonce = keys::random_b64u(32);
        e.on_text(
            &json!({"t":"challenge","nonce":nonce,"v":1,"origin":ORIGIN}).to_string(),
            0,
        );
        let f = frames(&e.drain());
        assert_eq!(f.len(), 1);
        assert_eq!(f[0]["t"], "hello");
        assert_eq!(f[0]["role"], "desktop");
        assert_eq!(f[0]["desktop_id"], DESK);
        assert_eq!(f[0]["pubkey"], public);
        assert_eq!(f[0]["setup_token"], "setup-secret");
        let signed = format!("ymux-remote-v1|desktop|{DESK}|{ORIGIN}|{nonce}");
        assert!(keys::verify(
            &public,
            signed.as_bytes(),
            f[0]["sig"].as_str().unwrap()
        ));
        // Not valid for another origin.
        let other = format!("ymux-remote-v1|desktop|{DESK}|https://evil.example|{nonce}");
        assert!(!keys::verify(
            &public,
            other.as_bytes(),
            f[0]["sig"].as_str().unwrap()
        ));
        assert!(!e.connected());
        e.on_text(&json!({"t":"ready","devices":[]}).to_string(), 0);
        let out = e.drain();
        assert!(out.contains(&Out::Ready));
        assert!(e.connected());
    }

    #[test]
    fn no_token_is_sent_once_registered() {
        let mut e = engine_with(vec![]);
        e.set_identity("My PC", "");
        e.on_connect();
        e.drain();
        e.on_text(&challenge(), 0);
        let f = frames(&e.drain());
        assert!(f[0].get("setup_token").is_none());
    }

    #[test]
    fn a_challenge_from_another_origin_is_not_signed() {
        for origin in [
            json!("https://evil.example"),
            json!("https://r.example.com:8443"),
            json!("http://r.example.com"),
            json!("https://R.example.com"),
            json!(""),
            Value::Null,
        ] {
            let mut e = engine_with(vec![]);
            e.on_connect();
            e.drain();
            let mut c = json!({"t":"challenge","nonce":keys::random_b64u(32),"v":1});
            if !origin.is_null() {
                c["origin"] = origin.clone();
            }
            e.on_text(&c.to_string(), 0);
            assert_eq!(
                e.drain(),
                vec![Out::Close("origin_mismatch".into())],
                "{origin}"
            );
        }
        // An engine that was never told its origin signs nothing either.
        let mut e = Engine::new(DESK, "n", Keypair::generate());
        e.on_connect();
        e.drain();
        e.on_text(&challenge(), 0);
        assert_eq!(e.drain(), vec![Out::Close("origin_mismatch".into())]);
    }

    #[test]
    fn sync_learns_the_connection_only_once_it_is_ready() {
        for (offered, want) in [(json!(1), true), (json!("1"), false), (Value::Null, false)] {
            let mut e = engine_with(vec![]);
            e.on_connect();
            e.on_text(&challenge(), 0);
            assert!(e.sync_link().is_none());
            let ready = json!({"t":"ready","devices":[],"sync":offered});
            e.on_text(&ready.to_string(), 0);
            let link = e.sync_link().unwrap();
            assert_eq!((link.server_sync, link.origin.as_str()), (want, ORIGIN));
            assert!(!link.nonce.is_empty());
        }
    }

    #[test]
    fn a_bad_challenge_or_version_closes() {
        let mut e = engine_with(vec![]);
        e.on_connect();
        e.drain();
        e.on_text(
            &json!({"t":"challenge","nonce":"AAAA","v":1,"origin":ORIGIN}).to_string(),
            0,
        );
        assert_eq!(e.drain(), vec![Out::Close("bad_challenge".into())]);
        e.on_connect();
        e.drain();
        e.on_text(
            &json!({"t":"challenge","nonce":keys::random_b64u(32),"v":2,"origin":ORIGIN})
                .to_string(),
            0,
        );
        assert_eq!(e.drain(), vec![Out::Close("version".into())]);
    }

    #[test]
    fn server_errors_during_the_handshake_close_with_a_safe_code() {
        let mut e = engine_with(vec![]);
        e.on_connect();
        e.drain();
        e.on_text(&json!({"t":"error","code":"bad_token"}).to_string(), 0);
        assert_eq!(e.drain(), vec![Out::Close("bad_token".into())]);
        e.on_connect();
        e.drain();
        e.on_text(&json!({"t":"error","code":"<script>X\n"}).to_string(), 0);
        assert_eq!(e.drain(), vec![Out::Close("script".into())]);
    }

    #[test]
    fn frames_out_of_phase_are_ignored() {
        let phone = Keypair::generate();
        let mut e = engine_with(vec![(device(DEV, &phone, "prompt"), link())]);
        // Not even connected.
        e.on_text(
            &json!({"t":"device_online","device_id":DEV,"conn":"c"}).to_string(),
            0,
        );
        e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":"c","body":"{}","sig":""}).to_string(),
            0,
        );
        assert!(e.drain().is_empty());
        // Connected but before ready.
        e.on_connect();
        e.drain();
        e.on_text(
            &json!({"t":"device_online","device_id":DEV,"conn":"c"}).to_string(),
            0,
        );
        e.on_text(&json!({"t":"ready","devices":[]}).to_string(), 0);
        assert!(e.drain().is_empty());
        assert!(!e.connected());
    }

    #[test]
    fn ready_removes_devices_only_the_server_knows() {
        let mut e = engine_with(vec![]);
        e.on_connect();
        e.on_text(&challenge(), 0);
        e.drain();
        e.on_text(&json!({"t":"ready","devices":[DEV]}).to_string(), 0);
        let f = frames(&e.drain());
        assert_eq!(f, vec![json!({"t":"device_remove","device_id":DEV})]);
    }

    #[test]
    fn the_servers_version_is_kept_for_display_only_and_only_when_valid() {
        let ready = |e: &mut Engine, ready: Value| {
            e.on_connect();
            e.on_text(&challenge(), 0);
            e.drain();
            e.on_text(&ready.to_string(), 0);
            e.drain();
        };
        let mut e = engine_with(vec![]);
        assert_eq!(e.server_version(), None);
        ready(&mut e, json!({"t":"ready","devices":[],"server":"0.19.0"}));
        assert_eq!(e.server_version(), Some("0.19.0"));
        // An older server sends none; a bad one is "unknown", not an error.
        for bad in [
            json!(null),
            json!(""),
            json!("0 19"),
            json!("<b>x</b>"),
            json!("9".repeat(33)),
            json!(7),
        ] {
            ready(&mut e, json!({"t":"ready","devices":[],"server":bad}));
            assert_eq!(e.server_version(), None, "{bad}");
        }
        ready(&mut e, json!({"t":"ready","devices":[]}));
        assert_eq!(e.server_version(), None);
        // Forgotten with the connection.
        ready(
            &mut e,
            json!({"t":"ready","devices":[],"server":"1.2.3-rc.1"}),
        );
        assert_eq!(e.server_version(), Some("1.2.3-rc.1"));
        e.on_disconnect(5);
        assert_eq!(e.server_version(), None);
        // The connection still came up either way.
        ready(&mut e, json!({"t":"ready","devices":[],"server":"x y"}));
        assert!(e.online_devices().is_empty());
    }

    #[test]
    fn the_session_reply_names_this_apps_version() {
        let mut r = Rig::new("view");
        let out = r.open(NOW + 1_000);
        let b = r.opened(&out);
        assert_eq!(b[0]["app"], proto::APP_VERSION);
        assert!(proto::is_version(b[0]["app"].as_str().unwrap()));
    }

    #[test]
    fn ready_keeps_a_device_the_config_holds_but_cannot_use_this_run() {
        let mut e = engine_with(vec![]);
        e.set_unusable(vec![DEV.to_string()]);
        e.on_connect();
        e.on_text(&challenge(), 0);
        e.drain();
        e.on_text(&json!({"t":"ready","devices":[DEV, DEV2]}).to_string(), 0);
        // Only the id the config does not contain at all is removed.
        let f = frames(&e.drain());
        assert_eq!(f, vec![json!({"t":"device_remove","device_id":DEV2})]);
    }

    // ------------------------------------------------------------- sessions

    #[test]
    fn a_skipped_seq_revokes_the_session_answers_bad_session_and_is_one_audit_line() {
        let mut r = Rig::new("view");
        let first = r.session.clone();
        for _ in 0..2 {
            let out = r.cmd(json!({"op":"list"}), NOW);
            r.e.frontend_reply(request_id(&out), &json!({"panes":[]}), NOW);
            r.e.drain();
        }
        // The relay drops seq 3; 4 arrives.
        r.seq += 1;
        let out = r.cmd(json!({"op":"list"}), NOW);
        assert!(!has_request(&out), "the gap command never runs");
        let b = r.opened(&out);
        assert_eq!(b[0]["code"], "bad_session");
        assert_eq!(b[0]["re"], 0);
        assert!(r.e.sessions.current(DEV).is_none());
        // Opening again says exactly what was accepted: 1 and 2, not 3 or 4.
        let out = r.open(NOW + 1_000);
        assert_eq!(
            r.opened(&out)[0]["prev"],
            json!({"session": first, "seq": 2})
        );
        // Repeating it yields one aggregated line, never one per frame.
        r.e.tick(NOW + 70_000);
        let lines = audits(&r.e.drain());
        assert_eq!(lines.iter().filter(|l| l.code == "seq_gap").count(), 1);
    }

    fn chat_id(out: &[Out]) -> u64 {
        out.iter()
            .find_map(|o| match o {
                Out::Chat { id, .. } => Some(*id),
                _ => None,
            })
            .expect("a chat action")
    }

    fn chat_data() -> Value {
        json!({"conv":"abc","agent":"claude","start":0,"end":30,"older":false,"newer":false,
               "items":[{"id":"0.0","role":"user","text":"hi\nthere","ts_ms":5},
                        {"id":"10.0","role":"tool","text":"Bash: ls","ts_ms":6}]})
    }

    #[test]
    fn chat_is_answered_by_the_desktop_and_never_reaches_the_page() {
        // `view` is enough.
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"chat","pane":PANE,"conv":"abc","after":4}), NOW);
        assert!(!has_request(&out), "the page is never asked");
        assert!(
            frames(&out).is_empty(),
            "nothing is sent before the reader answers"
        );
        let id = chat_id(&out);
        assert!(out.contains(&Out::Chat {
            sub: None,
            id,
            pane: PANE.into(),
            conv: "abc".into(),
            pos: Some(proto::ChatPos::After(4)),
            big: true,
        }));
        // The page cannot answer it, through the page's own reply path.
        r.e.frontend_reply(id, &chat_data(), NOW + 1);
        assert!(r.e.drain().is_empty());
        // The desktop's own answer is stamped like any other reply.
        r.e.chat_reply(id, &chat_data(), NOW + 2);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(b["k"], "reply");
        assert_eq!(b["ok"], true);
        assert_eq!(b["re"], r.seq);
        assert_eq!(b["data"]["items"][0]["text"], "hi\nthere");
        assert_eq!(b["data"]["items"][1]["role"], "tool");
        assert_eq!(b["at_ms"], NOW + 2);
        assert!(b["n"].as_u64().is_some());
        // Answered once.
        r.e.chat_reply(id, &chat_data(), NOW + 3);
        assert!(r.e.drain().is_empty());
    }

    #[test]
    fn only_a_chat_id_can_be_answered_as_a_chat() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"peek","pane":PANE}), NOW);
        let id = request_id(&out);
        r.e.chat_reply(id, &chat_data(), NOW);
        assert!(
            r.e.drain().is_empty(),
            "a peek is not answered by chat_reply"
        );
        r.e.frontend_reply(
            id,
            &json!({"lines":[],"menu":[],"menu_id":"","question":[],"blocked":null,"status":"idle"}),
            NOW,
        );
        let out = r.e.drain();
        assert_eq!(r.opened(&out).len(), 1);
    }

    #[test]
    fn accepted_chats_are_counted_not_logged_one_by_one() {
        let mut r = Rig::new("view");
        for _ in 0..3 {
            let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW);
            r.e.chat_reply(chat_id(&out), &chat_data(), NOW);
        }
        assert!(audits(&r.e.drain()).is_empty());
        r.e.tick(NOW + 61_000);
        let agg = audits(&r.e.drain());
        assert_eq!(agg.len(), 1);
        assert_eq!((agg[0].op, agg[0].code, agg[0].count), ("chat", "ok", 3));
    }

    #[test]
    fn an_answer_that_is_not_a_chat_reply_is_internal() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW);
        r.e.chat_reply(chat_id(&out), &json!({"conv":"x y"}), NOW);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(
            (b["ok"].clone(), b["code"].clone()),
            (json!(false), json!("internal"))
        );
        // Failures of a polled read are counted, not logged one by one.
        assert!(audits(&out).is_empty());
        r.e.tick(NOW + 61_000);
        let agg = audits(&r.e.drain());
        assert_eq!(
            (agg[0].op, agg[0].code, agg[0].count),
            ("chat", "internal", 1)
        );
    }

    #[test]
    fn a_conversation_that_could_not_be_read_is_internal_and_counted() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW);
        r.e.chat_failed(chat_id(&out), NOW + 1);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(
            (b["ok"].clone(), b["code"].clone()),
            (json!(false), json!("internal"))
        );
        assert_eq!(b["re"], r.seq);
        r.e.tick(NOW + 61_000);
        let agg = audits(&r.e.drain());
        assert_eq!((agg[0].op, agg[0].code), ("chat", "internal"));
        // Not a chat id: ignored.
        let out = r.cmd(json!({"op":"list"}), NOW + 62_000);
        r.e.chat_failed(request_id(&out), NOW + 62_001);
        assert!(r.e.drain().is_empty());
    }

    #[test]
    fn more_than_five_chats_a_second_from_one_device_are_busy() {
        let mut r = Rig::new("view");
        let mut reads = 0;
        for i in 0..8u64 {
            let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + i * 10);
            if out.iter().any(|o| matches!(o, Out::Chat { .. })) {
                reads += 1;
                r.e.chat_reply(chat_id(&out), &chat_data(), NOW + i * 10);
                r.e.drain();
            } else {
                // Refused before anything could be read.
                let b = r.reply(&out);
                assert_eq!(
                    (b["ok"].clone(), b["code"].clone()),
                    (json!(false), json!("busy"))
                );
            }
        }
        assert_eq!(reads, CHAT_PER_SECOND);
        // The window slides: a second on there is room again.
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + 1_001);
        chat_id(&out);
        // Other ops are not limited.
        for k in 0..8u64 {
            let out = r.cmd(json!({"op":"list"}), NOW + 1_100 + k);
            r.e.frontend_reply(request_id(&out), &json!({"panes":[]}), NOW + 1_100 + k);
            r.e.drain();
        }
        // The refusals are counted in the aggregate.
        r.e.tick(NOW + 70_000);
        let agg = audits(&r.e.drain());
        assert!(
            agg.iter().any(|a| a.code == "busy" && a.count == 3),
            "{agg:?}"
        );
    }

    #[test]
    fn a_chat_refused_for_lack_of_room_takes_no_rate_slot() {
        let mut r = Rig::new("view");
        // Fill the app's waiting slots with `list` commands that never answer.
        for _ in 0..MAX_INFLIGHT {
            let out = r.cmd(json!({"op":"list"}), NOW);
            request_id(&out);
        }
        // Chats are now refused `busy` (no room), more often than the rate
        // allows: none of them may use up the device's chat allowance.
        for _ in 0..(CHAT_PER_SECOND + 3) {
            let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + 1);
            assert!(!out.iter().any(|o| matches!(o, Out::Chat { .. })));
            let b = r.reply(&out);
            assert_eq!(b["code"], "busy");
        }
        // Room again (the waiting commands time out): the full allowance is there.
        r.e.tick(NOW + 6_000);
        r.e.drain();
        for i in 0..CHAT_PER_SECOND {
            let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + 6_000 + i as u64);
            r.e.chat_reply(chat_id(&out), &chat_data(), NOW + 6_000);
            r.e.drain();
        }
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + 6_010);
        assert_eq!(r.reply(&out)["code"], "busy");
    }

    #[test]
    fn the_chat_rate_is_per_device_and_refusals_do_not_extend_it() {
        let mut e = engine_with(vec![]);
        for i in 0..CHAT_PER_SECOND {
            assert!(e.chat_rate_ok(NOW + i as u64, "a"), "{i}");
        }
        assert!(!e.chat_rate_ok(NOW + 10, "a"));
        assert!(e.chat_rate_ok(NOW + 10, "b"));
        assert!(!e.chat_rate_ok(NOW + 900, "a"));
        assert!(e.chat_rate_ok(NOW + 1_000, "a"));
    }

    #[test]
    fn with_sharing_off_chat_says_there_is_no_conversation() {
        let mut r = Rig::new("view");
        r.e.set_share_chat(false);
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW);
        assert!(!has_request(&out));
        assert!(
            !out.iter().any(|o| matches!(o, Out::Chat { .. })),
            "nothing is read"
        );
        let b = r.reply(&out);
        assert_eq!(b["ok"], true);
        assert_eq!(b["data"], json!({"conv": ""}));
        assert!(b["n"].as_u64().is_some() && b["at_ms"].as_u64().is_some());
        r.e.tick(NOW + 61_000);
        let agg = audits(&r.e.drain());
        assert_eq!((agg[0].op, agg[0].code, agg[0].count), ("chat", "ok", 1));
        // Other reads are not affected, and turning it back on works.
        let out = r.cmd(json!({"op":"list"}), NOW);
        assert!(has_request(&out));
        r.e.set_share_chat(true);
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW);
        chat_id(&out);
    }

    #[test]
    fn a_bad_chat_request_is_rejected_before_anything_is_read() {
        let mut r = Rig::new("view");
        for bad in [
            json!({"op":"chat","pane":PANE,"after":1}),
            json!({"op":"chat","pane":PANE,"conv":"c","after":1,"before":2}),
            json!({"op":"chat","pane":"nope"}),
        ] {
            let out = r.cmd(bad, NOW);
            assert!(!out.iter().any(|o| matches!(o, Out::Chat { .. })));
            let b = r.reply(&out);
            assert_eq!(b["code"], "bad_request");
        }
    }

    #[test]
    fn a_chat_waiting_on_the_desktop_counts_toward_busy_and_times_out() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW);
        let id = chat_id(&out);
        r.e.tick(NOW + 5_001);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(b["code"], "timeout");
        r.e.chat_reply(id, &chat_data(), NOW + 6_000);
        assert!(r.e.drain().is_empty());
    }

    // ------------------------------------------------------------- pictures

    fn image_id(out: &[Out]) -> u64 {
        out.iter()
            .find_map(|o| match o {
                Out::Image { id, .. } => Some(*id),
                _ => None,
            })
            .expect("an image action")
    }

    fn image_cmd() -> Value {
        json!({"op":"image","pane":PANE,"conv":"abc","id":"10.100","part":2})
    }

    fn image_data() -> Value {
        json!({"conv":"abc","id":"10.100","type":"image/png","size":8,"part":0,"parts":1,
               "data":crate::remote::keys::b64u(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A])})
    }

    /// A rig whose owner switched picture sharing on (it is off by default).
    fn pic_rig() -> Rig {
        let mut r = Rig::new("view");
        r.e.set_share_images(true);
        r
    }

    #[test]
    fn image_is_answered_by_the_desktop_and_never_reaches_the_page() {
        let mut r = pic_rig();
        let out = r.cmd(image_cmd(), NOW);
        assert!(!has_request(&out), "the page is never asked");
        assert!(
            frames(&out).is_empty(),
            "nothing is sent before the reader answers"
        );
        let id = image_id(&out);
        assert!(out.contains(&Out::Image {
            id,
            pane: PANE.into(),
            conv: "abc".into(),
            pic: "10.100".into(),
            part: 2,
            big: true,
        }));
        // Not through the page's reply path, and not as a chat.
        r.e.frontend_reply(id, &image_data(), NOW + 1);
        r.e.chat_reply(id, &image_data(), NOW + 1);
        assert!(r.e.drain().is_empty());
        r.e.image_reply(id, &image_data(), NOW + 2);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(
            (b["k"].clone(), b["ok"].clone(), b["re"].clone()),
            (json!("reply"), json!(true), json!(r.seq))
        );
        assert_eq!(b["data"]["type"], "image/png");
        assert_eq!(b["at_ms"], NOW + 2);
        assert!(b["n"].as_u64().is_some());
        r.e.image_reply(id, &image_data(), NOW + 3);
        assert!(r.e.drain().is_empty(), "answered once");
        // A chat or a peek is not answered by `image_reply`.
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + 4);
        r.e.image_reply(chat_id(&out), &image_data(), NOW + 4);
        assert!(r.e.drain().is_empty());
        let out = r.cmd(json!({"op":"peek","pane":PANE}), NOW + 5);
        r.e.image_reply(request_id(&out), &image_data(), NOW + 5);
        assert!(r.e.drain().is_empty());
        r.e.image_failed(request_id(&out), NOW + 5);
        assert!(r.e.drain().is_empty());
    }

    #[test]
    fn image_replies_are_counted_not_logged_and_failures_too() {
        let mut r = pic_rig();
        for _ in 0..3 {
            let out = r.cmd(image_cmd(), NOW);
            r.e.image_reply(image_id(&out), &image_data(), NOW);
        }
        assert!(audits(&r.e.drain()).is_empty());
        // The answer that does not fit the protocol, and a read error.
        let out = r.cmd(image_cmd(), NOW);
        r.e.image_reply(image_id(&out), &json!({"conv":"x y"}), NOW);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "internal");
        let out = r.cmd(image_cmd(), NOW + 1);
        r.e.image_failed(image_id(&out), NOW + 1);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "internal");
        assert!(audits(&out).is_empty());
        r.e.tick(NOW + 61_000);
        let agg = audits(&r.e.drain());
        let get = |code: &str| {
            agg.iter()
                .find(|a| a.op == "image" && a.code == code)
                .map(|a| a.count)
        };
        assert_eq!((get("ok"), get("internal")), (Some(3), Some(2)));
    }

    #[test]
    fn more_than_twelve_images_a_second_from_one_device_are_busy() {
        let mut r = pic_rig();
        let mut reads = 0;
        for i in 0..16u64 {
            let out = r.cmd(image_cmd(), NOW + i * 10);
            if out.iter().any(|o| matches!(o, Out::Image { .. })) {
                reads += 1;
                r.e.image_reply(image_id(&out), &image_data(), NOW + i * 10);
                r.e.drain();
            } else {
                let b = r.reply(&out);
                assert_eq!(
                    (b["ok"].clone(), b["code"].clone()),
                    (json!(false), json!("busy"))
                );
            }
        }
        assert_eq!(reads, IMAGE_PER_SECOND);
        assert_eq!(IMAGE_PER_SECOND, 12);
        // The chat allowance is a separate one.
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + 200);
        chat_id(&out);
        // The window slides.
        let out = r.cmd(image_cmd(), NOW + 1_001);
        image_id(&out);
        // Refusals are counted.
        r.e.tick(NOW + 70_000);
        let agg = audits(&r.e.drain());
        assert!(
            agg.iter().any(|a| a.code == "busy" && a.count == 4),
            "{agg:?}"
        );
    }

    #[test]
    fn an_image_refused_for_lack_of_room_takes_no_rate_slot() {
        let mut r = pic_rig();
        for _ in 0..MAX_INFLIGHT {
            request_id(&r.cmd(json!({"op":"list"}), NOW));
        }
        for _ in 0..(IMAGE_PER_SECOND + 3) {
            let out = r.cmd(image_cmd(), NOW + 1);
            assert!(!out.iter().any(|o| matches!(o, Out::Image { .. })));
            assert_eq!(r.reply(&out)["code"], "busy");
        }
        r.e.tick(NOW + 6_000);
        r.e.drain();
        for i in 0..IMAGE_PER_SECOND {
            let out = r.cmd(image_cmd(), NOW + 6_000 + i as u64);
            r.e.image_reply(image_id(&out), &image_data(), NOW + 6_000);
            r.e.drain();
        }
        let out = r.cmd(image_cmd(), NOW + 6_020);
        assert_eq!(r.reply(&out)["code"], "busy");
    }

    #[test]
    fn pictures_are_off_by_default_and_need_chat_sharing_too() {
        // A new engine shares no pictures.
        let mut r = Rig::new("view");
        for step in 0..3 {
            match step {
                1 => r.e.set_share_images(true),
                2 => r.e.set_share_chat(false),
                _ => {}
            }
            let out = r.cmd(image_cmd(), NOW + step);
            if step == 1 {
                image_id(&out);
                r.e.image_failed(image_id(&out), NOW + step);
                r.e.drain();
                continue;
            }
            // Gone, and nothing was read.
            assert!(
                !out.iter().any(|o| matches!(o, Out::Image { .. })),
                "step {step}"
            );
            assert!(!has_request(&out));
            let b = r.reply(&out);
            assert_eq!(
                (b["ok"].clone(), b["data"].clone()),
                (json!(true), json!({"result":"gone"}))
            );
            assert!(b["n"].as_u64().is_some() && b["at_ms"].as_u64().is_some());
        }
        // Chat sharing on, pictures off: chat is unaffected.
        r.e.set_share_chat(true);
        r.e.set_share_images(false);
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + 10);
        chat_id(&out);
        r.e.tick(NOW + 61_000);
        let agg = audits(&r.e.drain());
        assert!(
            agg.iter()
                .any(|a| a.op == "image" && a.code == "ok" && a.count == 2),
            "{agg:?}"
        );
    }

    #[test]
    fn over_the_big_line_budget_the_reader_is_told_not_to_read_big_lines_and_may_answer_busy() {
        let mut r = pic_rig();
        let big_of = |out: &[Out]| {
            out.iter()
                .find_map(|o| match o {
                    Out::Image { big, .. } | Out::Chat { big, .. } => Some(*big),
                    _ => None,
                })
                .expect("a read action")
        };
        let out = r.cmd(image_cmd(), NOW);
        let id = image_id(&out);
        assert!(big_of(&out));
        r.e.note_work(id, WORK_MAX_BYTES - 1, NOW);
        r.e.image_reply(id, &image_data(), NOW);
        r.e.drain();
        // Just under the budget: still allowed.
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW + 100);
        let cid = chat_id(&out);
        assert!(big_of(&out));
        r.e.note_work(cid, 1, NOW + 100);
        r.e.chat_reply(cid, &chat_data(), NOW + 100);
        r.e.drain();
        // At it: the ops still reach the reader (it may serve what needs no
        // big line), which is told not to read one.
        for (i, cmd) in [image_cmd(), json!({"op":"chat","pane":PANE})]
            .into_iter()
            .enumerate()
        {
            let out = r.cmd(cmd, NOW + 200 + i as u64);
            assert!(!big_of(&out), "no big lines now");
            // It could not serve anything without one: `busy`, counted.
            let id = match i {
                0 => image_id(&out),
                _ => chat_id(&out),
            };
            r.e.big_busy(id, NOW + 200 + i as u64);
            let out = r.e.drain();
            assert_eq!(r.reply(&out)["code"], "busy");
        }
        // Another command's id cannot be answered `busy` this way.
        let out = r.cmd(json!({"op":"list"}), NOW + 250);
        r.e.big_busy(request_id(&out), NOW + 250);
        assert!(r.e.drain().is_empty());
        r.e.frontend_reply(request_id(&out), &json!({"panes":[]}), NOW + 250);
        r.e.drain();
        let out = r.cmd(json!({"op":"list"}), NOW + 300);
        assert!(has_request(&out));
        // A page that read no big line costs nothing, and another command's
        // id cannot be charged.
        r.e.note_work(request_id(&out), 10 * WORK_MAX_BYTES, NOW + 300);
        r.e.frontend_reply(request_id(&out), &json!({"panes":[]}), NOW + 300);
        r.e.drain();
        // The window slides.
        let out = r.cmd(image_cmd(), NOW + WORK_WINDOW_MS + 1);
        image_id(&out);
        assert!(big_of(&out), "the window slid: big lines are allowed again");
        // Per device: the counts are not shared.
        let mut b = WorkBudget::default();
        b.charge(NOW, "a", WORK_MAX_BYTES);
        assert!(!b.room(NOW + 1, "a") && b.room(NOW + 1, "b"));
        assert!(b.room(NOW + WORK_WINDOW_MS, "a"));
        r.e.tick(NOW + 70_000);
        let agg = audits(&r.e.drain());
        assert!(
            agg.iter()
                .filter(|a| a.code == "busy")
                .map(|a| a.count)
                .sum::<u32>()
                == 2,
            "{agg:?}"
        );
    }

    #[test]
    fn a_bad_image_request_is_rejected_before_anything_is_read() {
        let mut r = pic_rig();
        for bad in [
            json!({"op":"image","pane":PANE,"conv":"abc","id":"10.100"}),
            json!({"op":"image","pane":PANE,"conv":"abc","id":"x","part":0}),
            json!({"op":"image","pane":PANE,"id":"10.100","part":0}),
            json!({"op":"image","pane":PANE,"conv":"abc","id":"10.100","part":256}),
            json!({"op":"image","pane":"nope","conv":"abc","id":"10.100","part":0}),
        ] {
            let out = r.cmd(bad, NOW);
            assert!(!out.iter().any(|o| matches!(o, Out::Image { .. })));
            assert_eq!(r.reply(&out)["code"], "bad_request");
        }
    }

    #[test]
    fn an_image_waiting_on_the_desktop_counts_toward_busy_and_times_out() {
        let mut r = pic_rig();
        let out = r.cmd(image_cmd(), NOW);
        let id = image_id(&out);
        r.e.tick(NOW + 5_001);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "timeout");
        r.e.image_reply(id, &image_data(), NOW + 6_000);
        assert!(r.e.drain().is_empty());
    }

    #[test]
    fn accepted_reads_are_one_counted_line_but_every_write_has_its_own() {
        let mut r = Rig::new("prompt");
        for _ in 0..5 {
            let out = r.cmd(json!({"op":"peek","pane":PANE}), NOW);
            r.e.frontend_reply(request_id(&out), &json!({"lines":[],"menu":[],"menu_id":"","question":[],"blocked":null,"status":"idle"}), NOW);
        }
        let mut lines = audits(&r.e.drain());
        assert!(lines.is_empty(), "no line per read yet: {lines:?}");
        for _ in 0..2 {
            let out = r.cmd(json!({"op":"interrupt","pane":PANE}), NOW);
            r.e.frontend_reply(request_id(&out), &json!({"result":"sent"}), NOW);
            lines.extend(audits(&r.e.drain()));
        }
        assert_eq!(lines.len(), 2, "one line per accepted write");
        assert!(lines.iter().all(|l| l.op == "interrupt" && l.code == "ok"));
        r.e.tick(NOW + 61_000);
        let agg = audits(&r.e.drain());
        assert_eq!(agg.len(), 1);
        assert_eq!((agg[0].op, agg[0].code, agg[0].count), ("peek", "ok", 5));
    }

    #[test]
    fn device_online_creates_no_session_and_sends_nothing() {
        let mut r = Rig::bare("view");
        // The hint is shown...
        assert!(r.e.online_devices().contains(DEV));
        // ...but a command (sealed and signed correctly) finds no session.
        r.session = "guessed".into();
        let out = r.cmd(json!({"op":"list"}), NOW);
        assert!(!has_request(&out));
        let b = r.opened(&out);
        assert_eq!(b[0]["code"], "bad_session");
        assert_eq!(b[0]["re"], 0);
        assert_eq!(b[0]["session"], "");
    }

    #[test]
    fn device_online_alone_sends_no_frame_at_all() {
        let phone = Keypair::generate();
        let mut e = engine_with(vec![(device(DEV, &phone, "view"), link())]);
        handshake(&mut e);
        e.on_text(
            &json!({"t":"device_online","device_id":DEV,"conn":CONN}).to_string(),
            NOW,
        );
        assert!(frames(&e.drain()).is_empty());
        // Nor does an unknown device's hint count.
        e.on_text(
            &json!({"t":"device_online","device_id":DEV2,"conn":"x"}).to_string(),
            NOW,
        );
        e.drain();
        assert!(!e.online_devices().contains(DEV2));
    }

    #[test]
    fn open_issues_a_session_that_echoes_the_nonce_and_carries_the_clock() {
        let mut r = Rig::bare("respond");
        let out = r.open(NOW + 5);
        let b = r.opened(&out);
        assert_eq!(b.len(), 1);
        assert_eq!(b[0]["k"], "session");
        assert_eq!(b[0]["open"], OPEN_NONCE);
        assert_eq!(b[0]["cap"], "respond");
        assert_eq!(b[0]["name"], "My PC");
        assert_eq!(b[0]["now_ms"], NOW + 5);
        assert_eq!(b[0]["v"], 1);
        assert!(!r.session.is_empty());
        // A first session revoked nothing.
        assert_eq!(b[0]["prev"], json!({"session":"","seq":0}));
        // The session reply itself carries no `n`; the next body is n = 1.
        assert!(b[0].get("n").is_none());
        let out = r.cmd(json!({"op":"list"}), NOW + 6);
        let id = request_id(&out);
        r.e.frontend_reply(id, &json!({"panes":[]}), NOW + 7);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["n"], 1);
    }

    #[test]
    fn open_from_an_unpaired_or_unsigned_sender_gets_nothing() {
        let mut r = Rig::bare("view");
        // A stranger signs and seals with keys the desktop never stored.
        let stranger = Keypair::generate();
        let body = r.sealed(&json!({"k":"open","desktop_id":DESK,"device_id":DEV,
                                    "nonce":OPEN_NONCE}));
        let sig = stranger.sign(&proto::cmd_signed(&body));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":sig}).to_string(),
            NOW,
        );
        let out = r.e.drain();
        // Known device, bad signature: the sealed bad_sig, no session.
        assert_eq!(r.opened(&out)[0]["code"], "bad_sig");
        assert!(r.e.sessions.current(DEV).is_none());
        // An id nobody paired: dropped silently.
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV2,"conn":CONN,"body":body,"sig":sig}).to_string(),
            NOW,
        );
        assert!(frames(&r.e.drain()).is_empty());
    }

    #[test]
    fn a_newer_open_revokes_the_older_session_and_kills_held_commands() {
        let mut r = Rig::new("prompt");
        let old = r.session.clone();
        // The relay holds back a validly signed, sealed command...
        let held = r.cmd_plain(json!({"op":"list"}), NOW);
        let held_frame = r.frame_for(&r.sealed(&held));
        // ...the device opens a new session...
        r.open(NOW + 1_000);
        assert_ne!(r.session, old);
        // ...and the held one, delivered later, runs nothing.
        r.e.on_text(&held_frame, NOW + 2_000);
        let out = r.e.drain();
        assert!(!has_request(&out));
        let b = r.opened(&out);
        assert_eq!(b[0]["code"], "bad_session");
        // The new session still works.
        let out = r.cmd(json!({"op":"list"}), NOW + 3_000);
        assert!(has_request(&out));
    }

    #[test]
    fn a_held_yes_cannot_answer_a_later_question() {
        // The reviews' top finding: "1 / Yes" withheld, delivered hours later.
        let mut r = Rig::new("respond");
        let held = r.cmd_plain(
            json!({"op":"answer","pane":PANE,"n":1,"label":"Yes","menu_id":"m-old"}),
            NOW,
        );
        let held_frame = r.frame_for(&r.sealed(&held));
        // Hours pass; the phone reconnects and opens a new session.
        let later = NOW + 4 * 3_600_000;
        r.open(later);
        r.e.on_text(&held_frame, later + 10);
        let out = r.e.drain();
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "bad_session");
        // And with no new session at all it is merely stale.
        let mut r = Rig::new("respond");
        let held = r.cmd_plain(
            json!({"op":"answer","pane":PANE,"n":1,"label":"Yes","menu_id":"m-old"}),
            NOW,
        );
        let held_frame = r.frame_for(&r.sealed(&held));
        r.e.on_text(&held_frame, NOW + 30_001);
        let out = r.e.drain();
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "expired");
    }

    #[test]
    fn device_offline_ends_its_session() {
        let mut r = Rig::new("view");
        r.e.on_text(
            &json!({"t":"device_offline","device_id":DEV,"conn":CONN}).to_string(),
            NOW,
        );
        r.e.drain();
        assert!(r.e.online_devices().is_empty());
        let out = r.cmd(json!({"op":"list"}), NOW);
        assert_eq!(r.opened(&out)[0]["code"], "bad_session");
    }

    #[test]
    fn offline_of_an_old_connection_keeps_a_session_while_another_is_online() {
        let mut r = Rig::new("view");
        r.e.on_text(
            &json!({"t":"device_online","device_id":DEV,"conn":"c2"}).to_string(),
            NOW,
        );
        r.e.on_text(
            &json!({"t":"device_offline","device_id":DEV,"conn":CONN}).to_string(),
            NOW,
        );
        r.e.drain();
        let out = r.cmd(json!({"op":"list"}), NOW);
        assert!(has_request(&out));
    }

    #[test]
    fn a_session_is_unusable_after_the_desktop_reconnects() {
        let mut r = Rig::new("view");
        r.e.on_disconnect(NOW);
        r.e.on_connect();
        r.e.on_text(&challenge(), NOW);
        r.e.on_text(&json!({"t":"ready","devices":[]}).to_string(), NOW);
        r.e.drain();
        assert!(r.e.online_devices().is_empty());
        let out = r.cmd(json!({"op":"list"}), NOW);
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "bad_session");
        // The device opens again and is back.
        r.open(NOW + 1);
        assert!(has_request(&r.cmd(json!({"op":"list"}), NOW + 2)));
    }

    #[test]
    fn opens_are_rate_limited_and_the_flood_is_one_audit_line() {
        let mut r = Rig::bare("view");
        let open = json!({"k":"open","desktop_id":DESK,"device_id":DEV,"nonce":OPEN_NONCE});
        let mut answered = 0;
        for i in 0..20 {
            let out = r.send_plain(&open, NOW + i);
            answered += r.opened(&out).len();
            // Never one audit line per replayed frame.
            assert!(audits(&out).is_empty());
        }
        assert_eq!(answered, 5, "at most 5 per 10 s");
        r.e.tick(NOW + 30_000);
        assert!(audits(&r.e.drain()).is_empty(), "the window is still open");
        r.e.tick(NOW + 61_000);
        let a = audits(&r.e.drain());
        assert_eq!(a.len(), 1);
        assert_eq!((a[0].code, a[0].count), ("open_limited", 15));
        // After the window the device can open again.
        let out = r.send_plain(&open, NOW + 120_000);
        assert_eq!(r.opened(&out).len(), 1);
    }

    #[test]
    fn replayed_frames_are_one_audit_line_and_a_small_reply_budget() {
        let mut r = Rig::new("view");
        let plain = r.cmd_plain(json!({"op":"list"}), NOW);
        let frame = r.frame_for(&r.sealed(&plain));
        r.e.on_text(&frame, NOW);
        let first = r.e.drain();
        assert!(has_request(&first), "the first copy runs");
        r.e.frontend_reply(request_id(&first), &json!({"panes": []}), NOW);
        r.e.drain();
        let (mut replies, mut lines, mut requests) = (0, 0, 0);
        for i in 0..200 {
            r.e.on_text(&frame, NOW + i);
            let out = r.e.drain();
            replies += r.opened(&out).len();
            lines += audits(&out).len();
            requests += usize::from(has_request(&out));
        }
        assert_eq!(requests, 0, "a replay never reaches the app");
        assert_eq!(lines, 0, "no audit line per replayed frame");
        assert_eq!(replies, FAIL_REPLIES_PER_WINDOW as usize);
        r.e.tick(NOW + 30_000);
        assert!(audits(&r.e.drain()).is_empty(), "the window is still open");
        r.e.tick(NOW + 61_000);
        let all = audits(&r.e.drain());
        // The one accepted `list` is an aggregated read line of its own.
        let reads: Vec<_> = all.iter().filter(|e| e.code == "ok").collect();
        assert_eq!(reads.len(), 1);
        assert_eq!((reads[0].op, reads[0].count), ("list", 1));
        let a: Vec<_> = all.iter().filter(|e| e.code != "ok").collect();
        assert_eq!(a.len(), 1);
        assert_eq!((a[0].code, a[0].count), ("replay", 200));
        assert_eq!(a[0].device, DEV);
        // A new window: the budget is back.
        r.e.on_text(&frame, NOW + 130_000);
        let out = r.e.drain();
        assert_eq!(r.opened(&out).len(), 1);
    }

    #[test]
    fn a_malformed_open_is_refused_and_does_not_use_the_allowance() {
        let mut r = Rig::bare("view");
        for bad in [
            json!({"k":"open","desktop_id":DESK,"device_id":DEV}),
            json!({"k":"open","desktop_id":DESK,"device_id":DEV,"nonce":"x"}),
            json!({"k":"open","desktop_id":"other","device_id":DEV,"nonce":OPEN_NONCE}),
            json!({"k":"open","desktop_id":DESK,"device_id":DEV2,"nonce":OPEN_NONCE}),
        ] {
            let out = r.send_plain(&bad, NOW);
            assert_eq!(r.opened(&out)[0]["code"], "bad_request", "{bad}");
        }
        assert!(r.e.sessions.current(DEV).is_none());
        assert_eq!(frames(&r.open(NOW)).len(), 1);
        assert!(r.e.sessions.current(DEV).is_some());
    }

    // ------------------------------------------------------- command checks

    #[test]
    fn list_goes_to_the_app_and_the_sealed_answer_is_relayed() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"list"}), NOW);
        let id = request_id(&out);
        let payload = out
            .iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .unwrap();
        // The deadline is the moment the backend answers `timeout` (an epoch time).
        assert_eq!(
            payload,
            json!({"id":id,"op":"list","deadline_ms": NOW + REPLY_TIMEOUT_MS})
        );
        // Nothing is sent to the phone until the app answers.
        assert!(frames(&out).is_empty());
        r.e.frontend_reply(
            id,
            &json!({"panes":[{"pane":PANE,"ws":"w","title":"t","kind":"claude",
            "status":"waiting","since_ms":5,"queued":0}]}),
            NOW + 500,
        );
        let out = r.e.drain();
        // The frame on the wire is opaque.
        let wire = frames(&out)[0].to_string();
        assert!(!wire.contains("waiting") && !wire.contains("panes"));
        let reply = r.reply(&out);
        assert_eq!(reply["k"], "reply");
        assert_eq!(reply["re"], 1);
        assert_eq!(reply["ok"], true);
        assert_eq!(reply["data"]["panes"][0]["status"], "waiting");
    }

    #[test]
    fn n_strictly_increases_across_replies_panes_and_reopen() {
        let mut r = Rig::new("prompt");
        let mut seen = Vec::new();
        for i in 0..3 {
            let out = r.cmd(json!({"op":"list"}), NOW + i);
            let id = request_id(&out);
            r.e.frontend_reply(id, &json!({"panes":[]}), NOW + i);
            let out = r.e.drain();
            seen.push(r.reply(&out)["n"].as_u64().unwrap());
        }
        r.e.publish_panes(&json!([pane_json(PANE, "working")]), NOW + 10_000);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(b["k"], "panes");
        seen.push(b["n"].as_u64().unwrap());
        let mut d = device(DEV, &r.phone, "view");
        d.added_ms = 1;
        r.e.set_devices(vec![(d, link())]);
        r.e.device_cap_changed(DEV, NOW + 11_000);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(b["k"], "reopen");
        seen.push(b["n"].as_u64().unwrap());
        assert_eq!(seen, vec![1, 2, 3, 4, 5]);
    }

    #[test]
    fn the_checks_run_in_order_and_each_failure_is_a_sealed_reply() {
        // expired
        let mut r = Rig::new("view");
        let out = r.cmd_ts(json!({"op":"list"}), NOW - 30_001, NOW);
        assert!(!has_request(&out));
        let b = r.opened(&out);
        assert_eq!(b[0]["code"], "expired");
        assert_eq!(b[0]["re"], 1);
        // replay (and the expired one consumed its seq)
        let again = r.cmd_plain(json!({"op":"list"}), NOW);
        let mut again = again;
        again["seq"] = 1.into();
        let out = r.send_plain(&again, NOW);
        assert_eq!(r.opened(&out)[0]["code"], "replay");
        // None of the rejections below consumes a seq: the next real command
        // is 2 (a skipped number would end the session).
        r.seq = 1;
        // wrong session
        let mut bad = r.cmd_plain(json!({"op":"list"}), NOW);
        bad["session"] = "nope".into();
        let out = r.send_plain(&bad, NOW);
        let b = r.opened(&out);
        assert_eq!(b[0]["code"], "bad_session");
        assert_eq!(b[0]["re"], 0);
        r.seq = 1;
        // wrong desktop id
        let mut bad = r.cmd_plain(json!({"op":"list"}), NOW);
        bad["desktop_id"] = DEV2.into();
        let out = r.send_plain(&bad, NOW);
        assert_eq!(r.opened(&out)[0]["code"], "bad_request");
        r.seq = 1;
        // capability
        let out = r.cmd(json!({"op":"prompt","pane":PANE,"text":"hi"}), NOW);
        assert_eq!(r.opened(&out)[0]["code"], "forbidden");
        // unknown op
        let out = r.cmd(json!({"op":"keys","pane":PANE}), NOW);
        assert_eq!(r.opened(&out)[0]["code"], "unknown_op");
        // not a command, not an open
        let out = r.send_plain(&json!({"k":"reply"}), NOW);
        assert_eq!(r.opened(&out)[0]["code"], "bad_request");
    }

    impl Rig {
        fn cmd_ts(&mut self, cmd: Value, ts: u64, now: u64) -> Vec<Out> {
            let plain = self.cmd_plain(cmd, ts);
            self.send_plain(&plain, now)
        }
    }

    #[test]
    fn rejections_are_counted_without_reaching_the_app() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"prompt","pane":PANE,"text":"rm -rf /"}), NOW);
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "forbidden");
        // Counted, not one line per rejection.
        assert!(audits(&out).is_empty());
        r.e.tick(NOW + 61_000);
        let a = audits(&r.e.drain());
        assert_eq!(a.len(), 1);
        assert_eq!((a[0].code, a[0].count), ("forbidden", 1));
        assert_eq!(a[0].device, DEV);
        assert!(!format!("{:?}", a[0]).contains("rm -rf"));
    }

    // -------------------------------------------- audit aggregation classes

    /// Lines the engine writes for `noise`, run at `NOW`, flushed a minute on.
    fn aggregated(r: &mut Rig, noise: impl FnOnce(&mut Rig)) -> Vec<Entry> {
        r.e.drain();
        noise(r);
        let immediate = audits(&r.e.drain());
        assert!(immediate.is_empty(), "no line per rejection: {immediate:?}");
        r.e.tick(NOW + 61_000);
        audits(&r.e.drain())
    }

    #[test]
    fn forbidden_streamed_by_a_low_capability_device_is_one_line() {
        let mut r = Rig::new("view");
        let a = aggregated(&mut r, |r| {
            for _ in 0..300 {
                r.cmd(json!({"op":"prompt","pane":PANE,"text":"hi"}), NOW);
            }
        });
        assert_eq!(a.len(), 1);
        assert_eq!(
            (a[0].code, a[0].count, a[0].device.as_str()),
            ("forbidden", 300, DEV)
        );
    }

    #[test]
    fn every_rejection_a_device_can_repeat_is_aggregated() {
        let mut r = Rig::new("prompt");
        let a = aggregated(&mut r, |r| {
            for _ in 0..40 {
                r.cmd(json!({"op":"keys","pane":PANE}), NOW); // unknown_op
                r.cmd(json!({"op":"peek","pane":"nope"}), NOW); // bad_request
                r.cmd(json!({"op":"prompt","pane":PANE,"text":"!ls"}), NOW); // refused
                r.send_plain(&json!({"k":"reply"}), NOW); // bad_request (not a command)
            }
        });
        let by = |c: &str| a.iter().find(|e| e.code == c).map(|e| e.count);
        assert_eq!(by("unknown_op"), Some(40));
        assert_eq!(by("refused"), Some(40));
        // The device's two bad_request kinds land in one line.
        assert_eq!(by("bad_request"), Some(80));
        assert_eq!(a.len(), 3, "{a:?}");
    }

    #[test]
    fn busy_is_aggregated_too() {
        let mut r = Rig::new("view");
        let a = aggregated(&mut r, |r| {
            for _ in 0..(MAX_INFLIGHT + 25) {
                r.cmd(json!({"op":"list"}), NOW);
            }
        });
        // (The eight waiting commands time out at the flush: individual lines,
        // they were accepted.)
        let busy: Vec<_> = a.iter().filter(|e| e.code == "busy").collect();
        assert_eq!(busy.len(), 1);
        assert_eq!(busy[0].count, 25);
        assert!(a.iter().all(|e| e.code == "busy" || e.code == "timeout"));
    }

    #[test]
    fn pair_requests_with_no_window_are_aggregated_and_not_answered() {
        let mut e = engine_with(vec![]);
        handshake(&mut e);
        let phone = new_phone();
        let mut sent = 0;
        for i in 0..500u64 {
            let (pk, ek) = (phone.sign.public_b64u(), phone.ek.public_b64u());
            // A different claimed id each time.
            let id = format!("00000000-0000-4000-8000-{i:012}");
            e.on_text(
                &json!({"t":"pair_request","device_id":id,"pubkey":pk,"ek":ek,"name":"x",
                    "proof":"AAAA"})
                .to_string(),
                NOW + i,
            );
            let out = e.drain();
            sent += frames(&out).len();
            assert!(audits(&out).is_empty());
        }
        assert_eq!(sent, 0, "nothing to answer without a window");
        e.tick(NOW + 61_000);
        let a = audits(&e.drain());
        assert_eq!(a.len(), 1, "{a:?}");
        assert_eq!(
            (a[0].code, a[0].count, a[0].device.as_str()),
            ("no_window", 500, "")
        );
    }

    #[test]
    fn invalid_proofs_are_aggregated_whatever_id_they_claim() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let good = w.code.clone();
        // The window answers at most MAX_REQUESTS of them; the rest are
        // `budget`, also counted. Claimed ids never become keys.
        for i in 0..30u64 {
            w.code = keys::b64u(&keys::random_bytes(16));
            let id = format!("00000000-0000-4000-8000-{i:012}");
            let out = pair_request_as(&mut w, &phone, &id, 2_000 + i);
            assert!(audits(&out).is_empty());
        }
        w.code = good;
        w.e.tick(NOW);
        let a = audits(&w.e.drain());
        assert!(a.iter().all(|e| e.device.is_empty()), "{a:?}");
        let total: u32 = a.iter().map(|e| e.count).sum();
        assert_eq!(total, 30);
        assert_eq!(
            a.iter().find(|e| e.code == "bad_proof").map(|e| e.count),
            Some(5)
        );
        assert_eq!(
            a.iter().find(|e| e.code == "budget").map(|e| e.count),
            Some(25)
        );
    }

    #[test]
    fn a_wrong_check_is_audited_without_the_number() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let number = request_and_number(&mut w, &phone, DEV, 2_000);
        w.e.pair_decide(
            DEV,
            true,
            "view",
            wrong_number(&number),
            3_000,
            &mut |_, _| true,
        )
        .unwrap();
        let a = audits(&w.e.drain());
        assert_eq!(a.len(), 1);
        assert_eq!((a[0].op, a[0].code), ("pair", "wrong_check"));
        assert!(!format!("{:?}", a[0]).contains(&number));
    }

    #[test]
    fn app_text_is_redacted_and_clipped_before_it_is_sealed() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"peek","pane":PANE,"lines":10}), NOW);
        let id = request_id(&out);
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
        r.e.frontend_reply(
            id,
            &json!({"lines":[format!("token {key}"), "lorem ipsum ".repeat(300),
                             "hidden\u{202E}text\u{200B}!"],
                    "menu":[], "menu_id":"mid-1", "question":[], "blocked":null,
                    "status":"working"}),
            NOW + 10,
        );
        let out = r.e.drain();
        let reply = r.reply(&out);
        let raw = reply.to_string();
        assert!(!raw.contains("abcdefghijklmnop"), "{raw}");
        assert_eq!(
            reply["data"]["lines"][1].as_str().unwrap().chars().count(),
            2000
        );
        assert_eq!(reply["data"]["lines"][2], "hiddentext!");
        assert_eq!(reply["data"]["menu_id"], "mid-1");
    }

    #[test]
    fn answer_passes_the_menu_id_to_the_page_and_limits_n() {
        let mut r = Rig::new("respond");
        let out = r.cmd(
            json!({"op":"answer","pane":PANE,"n":2,"label":"No","menu_id":"abc_-9"}),
            NOW,
        );
        let payload = out
            .iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(payload["menu_id"], "abc_-9");
        assert_eq!(payload["n"], 2);
        for bad in [
            json!({"op":"answer","pane":PANE,"n":10,"label":"x","menu_id":"m"}),
            json!({"op":"answer","pane":PANE,"n":0,"label":"x","menu_id":"m"}),
            json!({"op":"answer","pane":PANE,"n":1,"label":"x"}),
            json!({"op":"answer","pane":PANE,"n":1,"label":"x","menu_id":"has space"}),
            json!({"op":"answer","pane":PANE,"n":1,"label":"x","menu_id":"y".repeat(33)}),
        ] {
            let out = r.cmd(bad.clone(), NOW);
            assert!(!has_request(&out), "{bad}");
            assert_eq!(r.opened(&out)[0]["code"], "bad_request", "{bad}");
        }
    }

    #[test]
    fn a_bang_prompt_is_refused_in_rust_without_asking_the_page() {
        let mut r = Rig::new("prompt");
        for text in ["!rm -rf /", "  \n\t!ls", "\u{200B}!x", "\x1b!ls"] {
            let out = r.cmd(json!({"op":"prompt","pane":PANE,"text":text}), NOW);
            assert!(!has_request(&out), "{text:?}");
            let reply = r.reply(&out);
            assert_eq!(reply["ok"], true);
            assert_eq!(reply["data"], json!({"result":"refused"}), "{text:?}");
            // Counted (one line per minute), not one line each.
            assert!(audits(&out).is_empty());
        }
        r.e.tick(NOW + 61_000);
        let a = audits(&r.e.drain());
        assert_eq!((a[0].code, a[0].count), ("refused", 4));
        // A bang later in the text is just text.
        let out = r.cmd(json!({"op":"prompt","pane":PANE,"text":"say hi!"}), NOW);
        assert!(has_request(&out));
    }

    #[test]
    fn a_bang_fill_is_refused_in_rust_without_asking_the_page() {
        let mut r = Rig::new("prompt");
        for text in ["!rm -rf /", "  !ls", "\u{200B}!x"] {
            let out = r.cmd(
                json!({"op":"fill","pane":PANE,"menu_id":"m","text":text}),
                NOW,
            );
            assert!(!has_request(&out), "{text:?}");
            assert_eq!(
                r.reply(&out)["data"],
                json!({"result":"refused"}),
                "{text:?}"
            );
        }
        let out = r.cmd(
            json!({"op":"fill","pane":PANE,"menu_id":"m","text":"say hi!"}),
            NOW,
        );
        assert!(has_request(&out));
    }

    #[test]
    fn a_respond_device_sending_a_bang_fill_is_forbidden_not_refused() {
        let mut r = Rig::new("respond");
        let out = r.cmd(
            json!({"op":"fill","pane":PANE,"menu_id":"m","text":"!ls"}),
            NOW,
        );
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "forbidden");
    }

    #[test]
    fn fill_is_forwarded_with_deadline_and_audited_without_text() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(
            json!({"op":"fill","pane":PANE,"menu_id":"abc_-9","text":"three days"}),
            NOW,
        );
        let payload = out
            .iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(payload["op"], "fill");
        assert_eq!(payload["menu_id"], "abc_-9");
        assert_eq!(payload["text"], "three days");
        assert_eq!(payload["deadline_ms"], NOW + REPLY_TIMEOUT_MS);
        r.e.frontend_reply(request_id(&out), &json!({"result":"typed","x":1}), NOW + 1);
        let d = r.e.drain();
        assert_eq!(r.reply(&d)["data"], json!({"result":"typed"}));
        let a = audits(&d);
        assert_eq!((a[0].op, a[0].code, a[0].count), ("fill", "ok", 1));
        assert!(!format!("{a:?}").contains("three"));
    }

    #[test]
    fn the_page_cannot_make_the_desktop_say_refused_for_fill() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(
            json!({"op":"fill","pane":PANE,"menu_id":"m","text":"hi"}),
            NOW,
        );
        r.e.frontend_reply(request_id(&out), &json!({"result":"refused"}), NOW);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "internal");
    }

    #[test]
    fn a_bang_link_start_is_refused_in_rust_without_asking_the_page() {
        let mut r = Rig::new("prompt");
        for text in ["!rm -rf /", "  \n\t!ls", "\u{200B}!x"] {
            let out = r.cmd(
                json!({"op":"link","pane":PANE,"action":"start","text":text}),
                NOW,
            );
            assert!(!has_request(&out), "{text:?}");
            assert_eq!(
                r.reply(&out)["data"],
                json!({"result":"refused"}),
                "{text:?}"
            );
        }
        let out = r.cmd(
            json!({"op":"link","pane":PANE,"action":"start","text":"say hi!"}),
            NOW,
        );
        assert!(has_request(&out));
    }

    #[test]
    fn a_respond_device_sending_a_bang_start_is_forbidden_not_refused() {
        let mut r = Rig::new("respond");
        let out = r.cmd(
            json!({"op":"link","pane":PANE,"action":"start","text":"!ls"}),
            NOW,
        );
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "forbidden");
    }

    #[test]
    fn the_page_cannot_make_the_desktop_say_refused_for_link() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(
            json!({"op":"link","pane":PANE,"action":"start","text":"hi"}),
            NOW,
        );
        let id = request_id(&out);
        r.e.frontend_reply(id, &json!({"result":"refused"}), NOW);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "internal");
    }

    #[test]
    fn the_page_cannot_answer_a_link_with_the_other_actions_result() {
        let mut r = Rig::new("prompt");
        for (cmd, wrong, right) in [
            (json!({"action":"stop"}), "started", "stopped"),
            (json!({"action":"start","text":"hi"}), "stopped", "started"),
        ] {
            let mut c = cmd.clone();
            c["op"] = json!("link");
            c["pane"] = json!(PANE);
            let out = r.cmd(c.clone(), NOW);
            r.e.frontend_reply(request_id(&out), &json!({"result": wrong}), NOW);
            let d = r.e.drain();
            assert_eq!(r.reply(&d)["code"], "internal", "{wrong}");
            let out = r.cmd(c, NOW);
            r.e.frontend_reply(request_id(&out), &json!({"result": right}), NOW);
            let d = r.e.drain();
            assert_eq!(r.reply(&d)["data"], json!({"result": right}));
        }
    }

    #[test]
    fn an_accepted_link_write_has_its_own_audit_line() {
        let mut r = Rig::new("respond");
        let out = r.cmd(json!({"op":"link","pane":PANE,"action":"stop"}), NOW);
        r.e.frontend_reply(request_id(&out), &json!({"result":"stopped"}), NOW + 1);
        let a = audits(&r.e.drain());
        assert_eq!((a[0].op, a[0].code, a[0].count), ("link", "ok", 1));
    }

    fn mgr_start(resume: bool) -> Value {
        json!({"op":"manager","action":"start","resume":resume})
    }

    fn mgr_state_json(state: &str) -> Value {
        json!({"state":state,"pane":"","agent":"claude","error":"","allowed":true})
    }

    #[test]
    fn manager_start_needs_prompt_and_stop_needs_respond() {
        for (cap, cmd, ok) in [
            ("view", mgr_start(true), false),
            ("respond", mgr_start(true), false),
            ("prompt", mgr_start(true), true),
            ("view", json!({"op":"manager","action":"stop"}), false),
            ("respond", json!({"op":"manager","action":"stop"}), true),
            ("view", json!({"op":"manager","action":"stop_all"}), false),
            ("respond", json!({"op":"manager","action":"stop_all"}), true),
        ] {
            let mut r = Rig::new(cap);
            r.e.set_allow_manager(true);
            let out = r.cmd(cmd.clone(), NOW);
            if ok {
                assert!(has_request(&out), "{cap} {cmd}");
            } else {
                assert!(!has_request(&out), "{cap} {cmd}");
                assert_eq!(r.opened(&out)[0]["code"], "forbidden", "{cap} {cmd}");
            }
        }
    }

    #[test]
    fn manager_start_is_off_in_rust_without_asking_the_page() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(mgr_start(false), NOW);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["data"], json!({"result":"off"}));
        // Counted, not one audit line per try.
        assert!(audits(&out).is_empty());
        // Stopping works with the switch off.
        let out = r.cmd(json!({"op":"manager","action":"stop"}), NOW + 1);
        assert!(has_request(&out));
        r.e.frontend_reply(request_id(&out), &json!({"result":"none"}), NOW + 2);
        let d = r.e.drain();
        assert_eq!(r.reply(&d)["data"], json!({"result":"none"}));
        // Switch on: the page is asked, with the resume flag.
        r.e.set_allow_manager(true);
        let out = r.cmd(mgr_start(true), NOW + 3);
        let payload = out
            .iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(payload["op"], "manager");
        assert_eq!(payload["action"], "start");
        assert_eq!(payload["resume"], true);
        // And off again: refused again.
        r.e.frontend_reply(request_id(&out), &json!({"result":"starting"}), NOW + 4);
        r.e.drain();
        r.e.set_allow_manager(false);
        let out = r.cmd(mgr_start(true), NOW + 5);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["data"], json!({"result":"off"}));
    }

    #[test]
    fn the_page_cannot_answer_a_manager_command_wrongly() {
        let mut r = Rig::new("prompt");
        r.e.set_allow_manager(true);
        let stop = json!({"op":"manager","action":"stop"});
        for (cmd, wrong, right) in [
            (mgr_start(true), "off", "starting"),
            (mgr_start(true), "stopped", "already"),
            (mgr_start(false), "none", "tracking"),
            (mgr_start(true), "none", "no_root"),
            (stop.clone(), "off", "stopped"),
            (stop.clone(), "starting", "none"),
            (
                json!({"op":"manager","action":"stop_all"}),
                "tracking",
                "stopped",
            ),
        ] {
            let out = r.cmd(cmd.clone(), NOW);
            r.e.frontend_reply(request_id(&out), &json!({"result": wrong}), NOW);
            let d = r.e.drain();
            assert_eq!(r.reply(&d)["code"], "internal", "{cmd} {wrong}");
            let out = r.cmd(cmd.clone(), NOW);
            r.e.frontend_reply(request_id(&out), &json!({"result": right}), NOW);
            let d = r.e.drain();
            assert_eq!(r.reply(&d)["data"], json!({"result": right}), "{cmd}");
        }
    }

    #[test]
    fn an_accepted_manager_write_has_its_own_audit_line() {
        let mut r = Rig::new("prompt");
        r.e.set_allow_manager(true);
        for (cmd, reply, op) in [
            (mgr_start(true), "starting", "manager_start"),
            (
                json!({"op":"manager","action":"stop"}),
                "stopped",
                "manager_stop",
            ),
            (
                json!({"op":"manager","action":"stop_all"}),
                "none",
                "manager_stop_all",
            ),
        ] {
            let out = r.cmd(cmd, NOW);
            r.e.frontend_reply(request_id(&out), &json!({"result": reply}), NOW + 1);
            let a = audits(&r.e.drain());
            assert_eq!((a[0].op, a[0].code, a[0].count), (op, "ok", 1));
            assert!(a[0].pane.is_empty());
        }
    }

    #[test]
    fn manager_command_with_extra_fields_is_a_bad_request() {
        let mut r = Rig::new("prompt");
        r.e.set_allow_manager(true);
        for cmd in [
            json!({"op":"manager","action":"start","resume":true,"pane":PANE}),
            json!({"op":"manager","action":"start","resume":true,"agent":"codex"}),
            json!({"op":"manager","action":"start"}),
            json!({"op":"manager","action":"restart"}),
            json!({"op":"manager","action":"stop","resume":false}),
        ] {
            let out = r.cmd(cmd.clone(), NOW);
            assert!(!has_request(&out), "{cmd}");
            assert_eq!(r.opened(&out)[0]["code"], "bad_request", "{cmd}");
        }
    }

    #[test]
    fn list_and_panes_carry_the_manager_with_the_desktops_own_switch() {
        let mut r = Rig::new("view");
        // The list reply: the page claims allowed:true, the switch says false.
        let out = r.cmd(json!({"op":"list"}), NOW);
        r.e.frontend_reply(
            request_id(&out),
            &json!({"panes":[],"manager": mgr_state_json("off")}),
            NOW + 1,
        );
        let d = r.e.drain();
        let b = r.reply(&d);
        assert_eq!(b["data"]["manager"]["allowed"], false);
        assert_eq!(b["data"]["manager"]["state"], "off");
        // An old page sends none: none goes out.
        let out = r.cmd(json!({"op":"list"}), NOW + 2);
        r.e.frontend_reply(request_id(&out), &json!({"panes":[]}), NOW + 3);
        let d = r.e.drain();
        assert!(r.reply(&d)["data"].get("manager").is_none());
        // The push carries it, and a change of the switch alone pushes again.
        r.e.publish_panes(
            &json!({"panes":[pane_json(PANE, "working")],"manager": mgr_state_json("starting")}),
            NOW + 10_000,
        );
        let d = r.e.drain();
        let b = r.reply(&d);
        assert_eq!(b["k"], "panes");
        assert_eq!(b["manager"]["state"], "starting");
        assert_eq!(b["manager"]["allowed"], false);
        r.e.set_allow_manager(true);
        r.e.tick(NOW + 12_000);
        let d = r.e.drain();
        let b = r.reply(&d);
        assert_eq!(b["manager"]["allowed"], true);
        assert_eq!(b["panes"][0]["pane"], PANE);
        // A state change alone is a push; a junk object drops it.
        r.e.publish_panes(
            &json!({"panes":[pane_json(PANE, "working")],"manager": mgr_state_json("on")}),
            NOW + 14_000,
        );
        let d = r.e.drain();
        assert_eq!(r.reply(&d)["manager"]["state"], "on");
        r.e.publish_panes(
            &json!({"panes":[pane_json(PANE, "working")],"manager": {"state":"weird"}}),
            NOW + 16_000,
        );
        let d = r.e.drain();
        assert!(r.reply(&d).get("manager").is_none());
    }

    #[test]
    fn form_is_forwarded_and_audited_like_answer() {
        // `respond` may step through a form; `view` may not.
        let cmd = json!({"op":"form","pane":PANE,"menu_id":"abc_-9","action":"back"});
        let mut v = Rig::new("view");
        let out = v.cmd(cmd.clone(), NOW);
        assert!(!has_request(&out));
        assert_eq!(v.opened(&out)[0]["code"], "forbidden");

        let mut r = Rig::new("respond");
        let out = r.cmd(cmd, NOW);
        let payload = out
            .iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(payload["op"], "form");
        assert_eq!(payload["menu_id"], "abc_-9");
        assert_eq!(payload["action"], "back");
        // The page's reply is rebuilt: only the answer results pass.
        r.e.frontend_reply(request_id(&out), &json!({"result":"sent","x":1}), NOW + 1);
        let d = r.e.drain();
        assert_eq!(r.reply(&d)["data"], json!({"result":"sent"}));
        let a = audits(&d);
        assert_eq!((a[0].op, a[0].code, a[0].count), ("form", "ok", 1));

        let out = r.cmd(
            json!({"op":"form","pane":PANE,"menu_id":"m","action":"next"}),
            NOW + 2,
        );
        r.e.frontend_reply(request_id(&out), &json!({"result":"queued"}), NOW + 3);
        let d = r.e.drain();
        assert_eq!(r.reply(&d)["code"], "internal");

        let out = r.cmd(
            json!({"op":"form","pane":PANE,"menu_id":"m","action":"submit"}),
            NOW + 4,
        );
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "bad_request");
    }

    #[test]
    fn prompt_text_reaches_the_page_without_controls() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(
            json!({"op":"prompt","pane":PANE,"text":"a\u{1b}[2Jb\r\nc\rd\te","queue":true}),
            NOW,
        );
        let payload = out
            .iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(payload["text"], "a[2Jb\nc\nd\te");
        assert_eq!(payload["queue"], true);
    }

    #[test]
    fn the_page_cannot_make_the_desktop_say_refused() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(json!({"op":"prompt","pane":PANE,"text":"hi"}), NOW);
        let id = request_id(&out);
        r.e.frontend_reply(id, &json!({"result":"refused"}), NOW);
        let out = r.e.drain();
        let reply = r.reply(&out);
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["code"], "internal");
    }

    #[test]
    fn an_invalid_app_answer_becomes_an_internal_error() {
        let mut r = Rig::new("respond");
        let out = r.cmd(
            json!({"op":"answer","pane":PANE,"n":1,"label":"Yes","menu_id":"m"}),
            NOW,
        );
        let id = request_id(&out);
        r.e.frontend_reply(id, &json!({"result":"typed everything"}), NOW + 1);
        let out = r.e.drain();
        let reply = r.reply(&out);
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["code"], "internal");
    }

    #[test]
    fn no_answer_in_5_seconds_is_a_timeout() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"list"}), NOW);
        let id = request_id(&out);
        r.e.tick(NOW + 4_999);
        assert!(frames(&r.e.drain()).is_empty());
        r.e.tick(NOW + 5_000);
        let out = r.e.drain();
        let reply = r.reply(&out);
        assert_eq!(reply["re"], 1);
        assert_eq!(reply["code"], "timeout");
        assert!(audits(&out).iter().any(|a| a.code == "timeout"));
        // The late answer is ignored.
        r.e.frontend_reply(id, &json!({"panes":[]}), NOW + 6_000);
        assert!(r.e.drain().is_empty());
    }

    #[test]
    fn a_reply_is_dropped_when_its_session_ended_meanwhile() {
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"list"}), NOW);
        let id = request_id(&out);
        // The device opens a new session while the app is thinking.
        r.open(NOW + 100);
        r.e.frontend_reply(id, &json!({"panes":[]}), NOW + 200);
        let out = r.e.drain();
        assert!(frames(&out).is_empty(), "re numbers belong to one session");
        assert!(audits(&out).iter().any(|a| a.code == "bad_session"));
    }

    #[test]
    fn too_many_commands_waiting_are_answered_busy() {
        let mut r = Rig::new("view");
        for _ in 0..MAX_INFLIGHT {
            let out = r.cmd(json!({"op":"list"}), NOW);
            assert!(has_request(&out));
        }
        let out = r.cmd(json!({"op":"list"}), NOW);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["code"], "busy");
    }

    // ------------------------------------------------------------- uploads

    use crate::remote::upload::{Saved, PART_BYTES};
    use crate::remote::upload_check::Kind;

    const UP1: &str = "uploadnumber0001";
    const UP2: &str = "uploadnumber0002";
    const SMALL: u64 = 10;
    const TWO: u64 = PART_BYTES as u64 + 10;

    fn up_part(id: &str, idx: u64, size: u64) -> Value {
        let parts = size.div_ceil(PART_BYTES as u64);
        let want = if idx + 1 < parts {
            PART_BYTES as u64
        } else {
            size - (parts - 1) * PART_BYTES as u64
        };
        json!({"op":"upload","upload":id,"idx":idx,"size":size,
               "sha256":keys::b64u(&[5u8; 32]),"data":keys::b64u(&vec![7u8; want as usize])})
    }

    fn up_rig() -> Rig {
        let mut r = Rig::new("prompt");
        r.e.set_accept_images(true);
        r
    }

    fn data_of(r: &mut Rig, out: &[Out]) -> Value {
        let b = r.reply(out);
        assert_eq!(b["ok"], true, "{b}");
        b["data"].clone()
    }

    fn upload_out(out: &[Out]) -> Option<(u64, Blob, u64, [u8; 32])> {
        out.iter().find_map(|o| match o {
            Out::Upload {
                id,
                bytes,
                size,
                sha,
            } => Some((*id, bytes.clone(), *size, *sha)),
            _ => None,
        })
    }

    fn saved_as(id: &str) -> Saved {
        Saved {
            path: std::path::PathBuf::from(format!("/x/{id}.png")),
            kind: Kind::Png,
            width: 4,
            height: 3,
        }
    }

    fn deleted(out: &[Out]) -> Vec<std::path::PathBuf> {
        out.iter()
            .filter_map(|o| match o {
                Out::Delete(p) => Some(p.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    }

    /// A one-part upload, saved: the handle for `id` exists afterwards.
    fn make_handle(r: &mut Rig, id: &str, now: u64) {
        let out = r.cmd(up_part(id, 0, SMALL), now);
        let (uid, ..) = upload_out(&out).expect("the last part completes");
        r.e.upload_saved(uid, Outcome::Saved(saved_as(id)), now);
        let out = r.e.drain();
        assert_eq!(data_of(r, &out)["result"], "done");
    }

    fn prompt_with(r: &mut Rig, ids: &[&str], now: u64) -> Vec<Out> {
        r.cmd(
            json!({"op":"prompt","pane":PANE,"text":"look","queue":true,"images":ids}),
            now,
        )
    }

    #[test]
    fn upload_parts_are_answered_in_order_and_the_last_is_saved_by_the_desktop() {
        let mut r = up_rig();
        let out = r.cmd(up_part(UP1, 0, TWO), NOW);
        assert!(!has_request(&out), "the page is never asked");
        assert_eq!(data_of(&mut r, &out), json!({"result":"more","next":1}));
        // The last part takes an in-flight slot and goes to the desktop.
        let out = r.cmd(up_part(UP1, 1, TWO), NOW + 1);
        let (id, bytes, size, sha) = upload_out(&out).expect("save action");
        assert_eq!((bytes.0.len() as u64, size, sha), (TWO, TWO, [5u8; 32]));
        assert!(!has_request(&out) && frames(&out).is_empty());
        r.e.upload_saved(id, Outcome::Saved(saved_as(UP1)), NOW + 2);
        let out = r.e.drain();
        let a = audits(&out);
        assert_eq!(a.len(), 1);
        assert_eq!(
            (a[0].op, a[0].code, a[0].pane.as_str()),
            ("upload", "ok", "")
        );
        assert_eq!(
            data_of(&mut r, &out),
            json!({"result":"done","type":"image/png","width":4,"height":3})
        );
        // Sending the last part again answers done again (the handle lives).
        let out = r.cmd(up_part(UP1, 1, TWO), NOW + 3);
        assert!(upload_out(&out).is_none());
        assert_eq!(data_of(&mut r, &out)["result"], "done");
    }

    #[test]
    fn a_duplicate_part_is_ignored_and_a_gap_stores_nothing() {
        let mut r = up_rig();
        let three = 2 * PART_BYTES as u64 + 10;
        let out = r.cmd(up_part(UP1, 0, three), NOW);
        assert_eq!(data_of(&mut r, &out)["next"], 1);
        let out = r.cmd(up_part(UP1, 0, three), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"more","next":1}));
        let out = r.cmd(up_part(UP1, 2, three), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"more","next":1}));
        let out = r.cmd(up_part(UP1, 1, three), NOW);
        assert_eq!(data_of(&mut r, &out)["next"], 2);
    }

    #[test]
    fn a_part_for_an_unknown_upload_is_gone_and_a_changed_size_is_invalid() {
        let mut r = up_rig();
        let out = r.cmd(up_part(UP1, 1, TWO), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"gone"}));
        r.cmd(up_part(UP1, 0, TWO), NOW);
        let out = r.cmd(up_part(UP1, 1, TWO + 1), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"invalid"}));
        // Staging dropped: part 1 is gone now.
        let out = r.cmd(up_part(UP1, 1, TWO), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"gone"}));
    }

    #[test]
    fn staging_survives_a_session_reopen_and_a_desktop_reconnect() {
        let mut r = up_rig();
        r.cmd(up_part(UP1, 0, TWO), NOW);
        r.open(NOW + 10);
        let out = r.cmd(up_part(UP1, 0, TWO), NOW + 11);
        assert_eq!(data_of(&mut r, &out), json!({"result":"more","next":1}));
        r.e.on_disconnect(NOW + 20);
        handshake(&mut r.e);
        r.e.on_text(
            &json!({"t":"device_online","device_id":DEV,"conn":CONN}).to_string(),
            NOW + 21,
        );
        r.e.drain();
        r.open(NOW + 22);
        let out = r.cmd(up_part(UP1, 1, TWO), NOW + 23);
        assert!(upload_out(&out).is_some(), "completes after the reconnect");
    }

    #[test]
    fn uploads_are_off_by_default_and_for_low_capabilities() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(up_part(UP1, 0, SMALL), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"off"}));
        assert!(r.e.uploads.stage_count() == 0);
        for cap in ["view", "respond"] {
            let mut r = Rig::new(cap);
            r.e.set_accept_images(true);
            let out = r.cmd(up_part(UP1, 0, SMALL), NOW);
            let b = r.reply(&out);
            assert_eq!(
                (b["ok"].clone(), b["code"].clone()),
                (json!(false), json!("forbidden"))
            );
            assert_eq!(r.e.uploads.stage_count(), 0);
        }
    }

    #[test]
    fn more_than_twelve_parts_a_second_from_one_device_are_busy_and_counted() {
        let mut r = up_rig();
        let size = 2 * PART_BYTES as u64;
        for _ in 0..upload::PARTS_PER_SECOND {
            let out = r.cmd(up_part(UP1, 0, size), NOW);
            assert_eq!(data_of(&mut r, &out)["result"], "more");
        }
        let out = r.cmd(up_part(UP1, 0, size), NOW + 500);
        let b = r.reply(&out);
        assert_eq!(
            (b["ok"].clone(), b["code"].clone()),
            (json!(false), json!("busy"))
        );
        // The window slides.
        let out = r.cmd(up_part(UP1, 0, size), NOW + 1_000);
        assert_eq!(data_of(&mut r, &out)["result"], "more");
        r.e.tick(NOW + 61_000);
        let a = audits(&r.e.drain());
        assert!(a.iter().any(|a| a.code == "busy" && a.count == 1), "{a:?}");
    }

    #[test]
    fn upload_limits_answer_full() {
        let mut r = up_rig();
        let size = 2 * PART_BYTES as u64;
        for n in 0..upload::STAGING_PER_DEVICE {
            let out = r.cmd(up_part(&format!("uploadnumber{n:04}"), 0, size), NOW);
            assert_eq!(data_of(&mut r, &out)["result"], "more");
            // Keep the per-second rate out of the way.
        }
        let out = r.cmd(up_part("uploadnumber9999", 0, size), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"full"}));
    }

    #[test]
    fn staging_expires_after_120_s_idle_and_a_handle_after_30_minutes() {
        let mut r = up_rig();
        r.cmd(up_part(UP1, 0, TWO), NOW);
        r.e.tick(NOW + 121_000);
        r.e.drain();
        let out = r.cmd(up_part(UP1, 1, TWO), NOW + 121_001);
        assert_eq!(data_of(&mut r, &out), json!({"result":"gone"}));
        // A finished one expires and its file is deleted.
        make_handle(&mut r, UP2, NOW + 200_000);
        r.e.tick(NOW + 200_000 + upload::HANDLE_TTL_MS - 1);
        assert!(deleted(&r.e.drain()).is_empty());
        r.e.tick(NOW + 200_000 + upload::HANDLE_TTL_MS);
        assert_eq!(
            deleted(&r.e.drain()),
            vec![std::path::PathBuf::from(format!("/x/{UP2}.png"))]
        );
        let out = prompt_with(&mut r, &[UP2], NOW + 200_000 + upload::HANDLE_TTL_MS + 1);
        assert!(!has_request(&out));
        assert_eq!(data_of(&mut r, &out), json!({"result":"missing"}));
    }

    #[test]
    fn the_page_cannot_answer_an_upload_and_a_late_save_is_deleted() {
        let mut r = up_rig();
        let out = r.cmd(up_part(UP1, 0, SMALL), NOW);
        let (id, ..) = upload_out(&out).unwrap();
        r.e.frontend_reply(id, &json!({"result":"done"}), NOW + 1);
        assert!(frames(&r.e.drain()).is_empty());
        // The app never answered: timeout, staging dropped.
        r.e.tick(NOW + 5_000);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "timeout");
        assert_eq!(r.e.uploads.stage_count(), 0);
        // The save finishes late: the file is deleted, nothing is answered.
        r.e.upload_saved(id, Outcome::Saved(saved_as(UP1)), NOW + 6_000);
        let out = r.e.drain();
        assert!(frames(&out).is_empty());
        assert_eq!(deleted(&out).len(), 1);
        assert_eq!(r.e.uploads.handle_count(), 0);
    }

    #[test]
    fn a_refused_or_failed_save_answers_and_drops_the_staging() {
        for (outcome, want) in [
            (Outcome::Invalid, json!({"result":"invalid"})),
            (Outcome::Full, json!({"result":"full"})),
        ] {
            let mut r = up_rig();
            let out = r.cmd(up_part(UP1, 0, SMALL), NOW);
            let (id, ..) = upload_out(&out).unwrap();
            r.e.upload_saved(id, outcome, NOW + 1);
            let out = r.e.drain();
            assert_eq!(data_of(&mut r, &out), want);
            assert_eq!(
                (r.e.uploads.stage_count(), r.e.uploads.handle_count()),
                (0, 0)
            );
        }
        let mut r = up_rig();
        let out = r.cmd(up_part(UP1, 0, SMALL), NOW);
        let (id, ..) = upload_out(&out).unwrap();
        r.e.upload_saved(id, Outcome::Failed, NOW + 1);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "internal");
        assert_eq!(r.e.uploads.stage_count(), 0);
    }

    #[test]
    fn a_completion_with_no_inflight_room_is_busy_and_keeps_the_part_unstored() {
        let mut r = up_rig();
        let size = 2 * PART_BYTES as u64;
        r.cmd(up_part(UP1, 0, size), NOW);
        for _ in 0..MAX_INFLIGHT {
            assert!(has_request(&r.cmd(json!({"op":"list"}), NOW)));
        }
        let out = r.cmd(up_part(UP1, 1, size), NOW);
        assert_eq!(r.reply(&out)["code"], "busy");
        // An ordinary part still goes through with no slot.
        let out = r.cmd(up_part(UP1, 0, size), NOW);
        assert_eq!(data_of(&mut r, &out)["next"], 1);
    }

    #[test]
    fn a_prompt_with_pictures_gets_their_paths_is_never_queued_and_spends_them() {
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        make_handle(&mut r, UP2, NOW);
        let out = prompt_with(&mut r, &[UP1, UP2], NOW + 1);
        let payload = out
            .iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .expect("the page is asked");
        assert_eq!(
            payload["images"],
            json!([format!("/x/{UP1}.png"), format!("/x/{UP2}.png")])
        );
        assert_eq!(payload["queue"], false);
        assert_eq!(payload["text"], "look");
        assert!(r.e.uploads.is_reserved(DEV, UP1));
        let id = request_id(&out);
        r.e.frontend_reply(id, &json!({"result":"sent"}), NOW + 2);
        let out = r.e.drain();
        assert_eq!(data_of(&mut r, &out), json!({"result":"sent"}));
        // Spent: the file stays, the handle does not.
        assert!(deleted(&out).is_empty());
        let out = prompt_with(&mut r, &[UP1], NOW + 3);
        assert!(!has_request(&out));
        assert_eq!(data_of(&mut r, &out), json!({"result":"missing"}));
    }

    #[test]
    fn handles_are_released_or_spent_by_what_the_page_answers() {
        for (result, spent) in [
            ("sent", true),
            ("failed", true),
            ("waiting", false),
            ("blocked", false),
            ("gone", false),
        ] {
            let mut r = up_rig();
            make_handle(&mut r, UP1, NOW);
            let out = prompt_with(&mut r, &[UP1], NOW + 1);
            let id = request_id(&out);
            // Reserved meanwhile: a second prompt cannot take it.
            let out2 = prompt_with(&mut r, &[UP1], NOW + 1);
            assert_eq!(data_of(&mut r, &out2)["result"], "missing");
            r.e.frontend_reply(id, &json!({"result":result}), NOW + 2);
            r.e.drain();
            let out = prompt_with(&mut r, &[UP1], NOW + 3);
            assert_eq!(has_request(&out), !spent, "{result}");
        }
    }

    #[test]
    fn with_uploads_off_a_prompt_with_pictures_reserves_nothing_and_a_waiting_handle_is_deleted() {
        // A prompt naming pictures while the switch is off: missing, nothing reserved.
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        let out = prompt_with(&mut r, &[UP1], NOW + 1);
        let id = request_id(&out);
        // Switched off while the prompt is out: its handle is reserved, so it stays.
        r.e.set_accept_images(false);
        assert!(deleted(&r.e.drain()).is_empty());
        assert!(r.e.uploads.is_reserved(DEV, UP1));
        // The pane did not take it: with the switch off it is deleted, not released.
        r.e.frontend_reply(id, &json!({"result":"waiting"}), NOW + 2);
        let out = r.e.drain();
        assert_eq!(
            deleted(&out),
            vec![std::path::PathBuf::from(format!("/x/{UP1}.png"))]
        );
        assert_eq!(r.e.uploads.handle_count(), 0);
        // Another prompt naming pictures answers missing without reserving.
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        r.e.accept_images = false;
        let out = prompt_with(&mut r, &[UP1], NOW + 1);
        assert!(!has_request(&out));
        assert_eq!(data_of(&mut r, &out), json!({"result":"missing"}));
        assert!(!r.e.uploads.is_reserved(DEV, UP1));
    }

    #[test]
    fn leftover_files_include_reserved_handles_and_queued_deletions() {
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        make_handle(&mut r, UP2, NOW);
        prompt_with(&mut r, &[UP1], NOW + 1);
        r.e.drain();
        let mut gone = r.e.take_leftover_files();
        gone.sort();
        assert_eq!(
            gone,
            vec![
                std::path::PathBuf::from(format!("/x/{UP1}.png")),
                std::path::PathBuf::from(format!("/x/{UP2}.png")),
            ]
        );
        assert_eq!(r.e.uploads.handle_count(), 0);
    }

    #[test]
    fn a_timeout_an_internal_error_a_dropped_reply_and_a_reconnect_spend_the_handle() {
        // timeout
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        prompt_with(&mut r, &[UP1], NOW + 1);
        r.e.tick(NOW + 6_001);
        r.e.drain();
        assert_eq!(r.e.uploads.handle_count(), 0);
        // internal (an answer that does not fit)
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        let id = request_id(&prompt_with(&mut r, &[UP1], NOW + 1));
        r.e.frontend_reply(id, &json!({"result":"typed everything"}), NOW + 2);
        r.e.drain();
        assert_eq!(r.e.uploads.handle_count(), 0);
        // the page says waiting, but the session ended meanwhile
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        let id = request_id(&prompt_with(&mut r, &[UP1], NOW + 1));
        r.open(NOW + 2);
        r.e.frontend_reply(id, &json!({"result":"waiting"}), NOW + 3);
        r.e.drain();
        assert_eq!(r.e.uploads.handle_count(), 0);
        // the connection dropped
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        prompt_with(&mut r, &[UP1], NOW + 1);
        r.e.on_disconnect(NOW + 2);
        assert_eq!(r.e.uploads.handle_count(), 0);
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        prompt_with(&mut r, &[UP1], NOW + 1);
        r.e.on_connect();
        assert_eq!(r.e.uploads.handle_count(), 0);
    }

    #[test]
    fn rust_side_rejections_never_reserve_a_handle() {
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        // A bang text is refused before the pictures are looked at.
        let out = r.cmd(
            json!({"op":"prompt","pane":PANE,"text":"!ls","images":[UP1]}),
            NOW + 1,
        );
        assert_eq!(data_of(&mut r, &out)["result"], "refused");
        assert!(!r.e.uploads.is_reserved(DEV, UP1));
        // No in-flight room: busy, not reserved.
        for _ in 0..MAX_INFLIGHT {
            r.cmd(json!({"op":"list"}), NOW + 2);
        }
        let out = prompt_with(&mut r, &[UP1], NOW + 2);
        assert_eq!(r.reply(&out)["code"], "busy");
        assert!(!r.e.uploads.is_reserved(DEV, UP1));
        // One id missing: nothing is reserved, the page is not asked.
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        let out = prompt_with(&mut r, &[UP1, UP2], NOW + 1);
        assert!(!has_request(&out));
        assert_eq!(data_of(&mut r, &out), json!({"result":"missing"}));
        assert!(!r.e.uploads.is_reserved(DEV, UP1));
        // Pictures only, no text.
        let out = r.cmd(
            json!({"op":"prompt","pane":PANE,"text":"","images":[UP1]}),
            NOW + 2,
        );
        assert!(has_request(&out));
    }

    #[test]
    fn a_handle_belongs_to_the_device_that_made_it() {
        let mut r = up_rig();
        make_handle(&mut r, UP1, NOW);
        // Another device naming the same id does not find it.
        assert!(r.e.uploads.reserve(DEV2, &[UP1.to_string()]).is_none());
        assert!(!r.e.uploads.is_reserved(DEV, UP1));
        assert!(r.e.uploads.reserve(DEV, &[UP1.to_string()]).is_some());
    }

    #[test]
    fn switching_off_removing_lowering_or_changing_server_drops_uploads_and_files() {
        let setup = || {
            let mut r = up_rig();
            make_handle(&mut r, UP1, NOW);
            r.cmd(up_part(UP2, 0, TWO), NOW);
            r
        };
        let path = vec![std::path::PathBuf::from(format!("/x/{UP1}.png"))];
        // switch off
        let mut r = setup();
        r.e.set_accept_images(false);
        assert_eq!(deleted(&r.e.drain()), path);
        assert_eq!(
            (r.e.uploads.stage_count(), r.e.uploads.handle_count()),
            (0, 0)
        );
        let out = r.cmd(up_part(UP2, 1, TWO), NOW + 1);
        assert_eq!(data_of(&mut r, &out)["result"], "off");
        // device removed
        let mut r = setup();
        r.e.set_devices(vec![]);
        r.e.device_removed(DEV, NOW + 1);
        assert_eq!(deleted(&r.e.drain()), path);
        assert_eq!(
            (r.e.uploads.stage_count(), r.e.uploads.handle_count()),
            (0, 0)
        );
        // capability lowered below prompt
        let mut r = setup();
        r.e.set_devices(vec![(device(DEV, &r.phone, "respond"), link())]);
        r.e.device_cap_changed(DEV, NOW + 1);
        assert_eq!(deleted(&r.e.drain()), path);
        assert_eq!(
            (r.e.uploads.stage_count(), r.e.uploads.handle_count()),
            (0, 0)
        );
        // capability kept at prompt: nothing dropped
        let mut r = setup();
        r.e.set_devices(vec![(device(DEV, &r.phone, "prompt"), link())]);
        r.e.device_cap_changed(DEV, NOW + 1);
        assert!(deleted(&r.e.drain()).is_empty());
        assert_eq!(
            (r.e.uploads.stage_count(), r.e.uploads.handle_count()),
            (1, 1)
        );
        // the device list replaced without it (server switch)
        let mut r = setup();
        r.e.set_devices(vec![]);
        assert_eq!(deleted(&r.e.drain()), path);
        assert_eq!(
            (r.e.uploads.stage_count(), r.e.uploads.handle_count()),
            (0, 0)
        );
    }

    #[test]
    fn a_gone_device_loses_every_per_device_budget() {
        let mut r = pic_rig();
        r.cmd(image_cmd(), NOW);
        r.e.work.charge(NOW, DEV, 5);
        r.cmd(json!({"op":"chat","pane":PANE}), NOW);
        assert!(!r.e.image_times.is_empty() && !r.e.work.by_device.is_empty());
        r.e.set_devices(vec![]);
        assert!(r.e.image_times.is_empty());
        assert!(r.e.chat_times.is_empty());
        assert!(r.e.work.by_device.is_empty());
        assert!(r.e.upload_times.is_empty());
    }

    // ------------------------------------------- frames the relay can forge

    #[test]
    fn a_forged_or_tampered_relay_frame_does_nothing() {
        let mut r = Rig::new("prompt");
        let plain = r.cmd_plain(json!({"op":"prompt","pane":PANE,"text":"hi"}), NOW);
        let body = r.sealed(&plain);
        let sig = r.phone.sign(&proto::cmd_signed(&body));
        // The relay invents a command signed by nobody.
        let stranger = Keypair::generate();
        let bad = stranger.sign(&proto::cmd_signed(&body));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":bad}).to_string(),
            NOW,
        );
        let out = r.e.drain();
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "bad_sig");
        // One flipped character in the sealed body breaks the signature.
        let mut chars: Vec<char> = body.chars().collect();
        chars[20] = if chars[20] == 'A' { 'B' } else { 'A' };
        let tampered: String = chars.into_iter().collect();
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":tampered,"sig":sig}).to_string(),
            NOW,
        );
        assert!(!has_request(&r.e.drain()));
        // A validly signed body that does not open under the link key
        // (sealed by someone else) is dropped and answered bad_sig.
        let alien = LinkKey::from_bytes([9u8; 32])
            .seal(&proto::aad_p2d(DESK, DEV), plain.to_string().as_bytes())
            .unwrap();
        let alien_sig = r.phone.sign(&proto::cmd_signed(&alien));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":alien,"sig":alien_sig})
                .to_string(),
            NOW,
        );
        let out = r.e.drain();
        assert!(!has_request(&out));
        assert_eq!(r.opened(&out)[0]["code"], "bad_sig");
        // Sealed for the wrong direction or the wrong device does not open.
        let wrong_aad = r
            .link
            .seal(&proto::aad_d2p(DESK, DEV), plain.to_string().as_bytes())
            .unwrap();
        let s2 = r.phone.sign(&proto::cmd_signed(&wrong_aad));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":wrong_aad,"sig":s2}).to_string(),
            NOW,
        );
        assert!(!has_request(&r.e.drain()));
        // The genuine frame still works afterwards.
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":sig}).to_string(),
            NOW,
        );
        assert!(has_request(&r.e.drain()));
    }

    #[test]
    fn a_plaintext_command_is_never_accepted() {
        let mut r = Rig::new("prompt");
        let plain = r.cmd_plain(json!({"op":"list"}), NOW).to_string();
        let sig = r.phone.sign(&proto::cmd_signed(&plain));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":plain,"sig":sig}).to_string(),
            NOW,
        );
        assert!(!has_request(&r.e.drain()));
    }

    #[test]
    fn unknown_device_frames_are_dropped_and_counted_once_a_minute() {
        let mut r = Rig::new("view");
        let body = r.sealed(&json!({"k":"cmd"}));
        for i in 0..500 {
            r.e.on_text(
                &json!({"t":"cmd","device_id":DEV2,"conn":"x","body":body,"sig":"AA"}).to_string(),
                NOW + i,
            );
        }
        let out = r.e.drain();
        assert!(frames(&out).is_empty(), "no reply to a stranger");
        assert!(audits(&out).is_empty());
        r.e.tick(NOW + 61_000);
        let a = audits(&r.e.drain());
        assert_eq!(a.len(), 1);
        assert_eq!((a[0].code, a[0].count), ("unknown_device", 500));
    }

    #[test]
    fn bad_signatures_and_seals_are_counted_not_logged_one_by_one() {
        let mut r = Rig::new("view");
        let stranger = Keypair::generate();
        let body = r.sealed(&json!({"k":"cmd"}));
        let sig = stranger.sign(&proto::cmd_signed(&body));
        for i in 0..50 {
            r.e.on_text(
                &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":sig}).to_string(),
                NOW + i,
            );
        }
        let out = r.e.drain();
        assert!(audits(&out).is_empty());
        assert_eq!(
            r.opened(&out).len(),
            FAIL_REPLIES_PER_WINDOW as usize,
            "the first few get the sealed bad_sig, the rest are dropped silently"
        );
        r.e.on_disconnect(NOW + 1_000);
        let a = audits(&r.e.drain());
        let bad: Vec<_> = a.iter().filter(|a| a.code == "bad_sig").collect();
        assert_eq!(bad.len(), 1);
        assert_eq!(bad[0].count, 50);
        assert_eq!(bad[0].device, DEV);
    }

    #[test]
    fn a_bad_sig_reply_carries_the_ref_of_the_signature_it_answers() {
        let mut r = Rig::new("view");
        let stranger = Keypair::generate();
        let body = r.sealed(&json!({"k":"cmd"}));
        let sig = stranger.sign(&proto::cmd_signed(&body));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":sig}).to_string(),
            NOW,
        );
        let out = r.e.drain();
        let b = r.opened(&out).remove(0);
        assert_eq!(b["code"], "bad_sig");
        assert_eq!(b["re"], 0);
        assert_eq!(b["session"], "");
        assert!(b.get("n").is_none(), "no n on a re:0 reply");
        assert!(
            b.get("at_ms").is_none(),
            "nor at_ms (the fixtures' reading of 5.1)"
        );
        // First 16 bytes of SHA-256 of the sig string as received.
        let digest = {
            use sha2::{Digest, Sha256};
            Sha256::digest(sig.as_bytes())
        };
        assert_eq!(b["ref"], keys::b64u(&digest[..16]));
        assert_eq!(b["ref"].as_str().unwrap().len(), 22);
        // A different sig string gives a different ref.
        let other = stranger.sign(&proto::cmd_signed(&format!("{body}x")));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":other}).to_string(),
            NOW,
        );
        let out = r.e.drain();
        assert_ne!(r.opened(&out)[0]["ref"], b["ref"]);
    }

    #[test]
    fn bad_seal_replies_are_bad_sig_with_a_ref_too() {
        let mut r = Rig::new("view");
        let alien = LinkKey::from_bytes([9u8; 32])
            .seal(&proto::aad_p2d(DESK, DEV), b"{}")
            .unwrap();
        let sig = r.phone.sign(&proto::cmd_signed(&alien));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":alien,"sig":sig}).to_string(),
            NOW,
        );
        let out = r.e.drain();
        let b = r.opened(&out).remove(0);
        assert_eq!(
            (b["code"].as_str(), b["re"].as_u64()),
            (Some("bad_sig"), Some(0))
        );
        assert_eq!(b["ref"], proto::sig_ref(&sig));
    }

    #[test]
    fn re_zero_replies_for_a_bad_session_carry_the_ref_too() {
        let mut r = Rig::new("view");
        r.session = "guessed".into();
        let plain = r.cmd_plain(json!({"op":"list"}), NOW);
        let frame = r.frame_for(&r.sealed(&plain));
        let sig = serde_json::from_str::<Value>(&frame).unwrap()["sig"]
            .as_str()
            .unwrap()
            .to_string();
        r.e.on_text(&frame, NOW);
        let out = r.e.drain();
        let b = r.opened(&out).remove(0);
        assert_eq!(b["code"], "bad_session");
        assert_eq!(b["ref"], proto::sig_ref(&sig));
        // A reply for a command that did get a `seq` is by `re`, with no ref.
        r.open(NOW + 1);
        let ok = r.cmd(json!({"op":"prompt","pane":PANE,"text":"x"}), NOW + 1);
        let b = r.opened(&ok).remove(0);
        assert_eq!(
            (b["code"].as_str(), b["re"].as_u64()),
            (Some("forbidden"), Some(1))
        );
        assert!(b.get("ref").is_none());
    }

    #[test]
    fn bad_sig_replies_are_budgeted_apart_from_the_other_failure_replies() {
        let mut r = Rig::new("view");
        let stranger = Keypair::generate();
        let body = r.sealed(&json!({"k":"cmd"}));
        let sig = stranger.sign(&proto::cmd_signed(&body));
        let bad = json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":sig}).to_string();
        let mut replies = 0;
        for i in 0..100 {
            r.e.on_text(&bad, NOW + i);
            let out = r.e.drain();
            replies += r.opened(&out).len();
        }
        assert_eq!(replies, 20);
        // The budget is per device and per minute: a later minute gets 20 more.
        r.e.on_text(&bad, NOW + 61_000);
        let out = r.e.drain();
        assert_eq!(r.opened(&out).len(), 1);
        // Using it up does not take the replay budget with it.
        let plain = r.cmd_plain(json!({"op":"list"}), NOW + 61_000);
        let frame = r.frame_for(&r.sealed(&plain));
        r.e.on_text(&frame, NOW + 61_000);
        assert!(has_request(&r.e.drain()));
        r.e.on_text(&frame, NOW + 61_001);
        let out = r.e.drain();
        assert_eq!(r.opened(&out)[0]["code"], "replay");
    }

    #[test]
    fn every_body_after_the_session_carries_at_ms() {
        let mut r = Rig::new("prompt");
        let at = NOW + 7_000;
        let out = r.cmd(json!({"op":"list"}), at);
        let id = request_id(&out);
        r.e.frontend_reply(id, &json!({"panes":[]}), at + 5);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(b["at_ms"], at + 5, "a reply");
        r.e.publish_panes(&json!([pane_json(PANE, "working")]), at + 2_000);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(
            (b["k"].as_str(), b["at_ms"].as_u64()),
            (Some("panes"), Some(at + 2_000))
        );
        r.e.set_devices(vec![(device(DEV, &r.phone, "view"), link())]);
        r.e.device_cap_changed(DEV, at + 3_000);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(
            (b["k"].as_str(), b["at_ms"].as_u64()),
            (Some("reopen"), Some(at + 3_000))
        );
        // A failure reply too.
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"prompt","pane":PANE,"text":"x"}), at);
        assert_eq!(r.opened(&out)[0]["at_ms"], at);
    }

    #[test]
    fn a_new_session_reports_what_the_revoked_one_accepted() {
        let mut r = Rig::new("view");
        let first = r.session.clone();
        // Three commands accepted in the first session, then a fourth that
        // the relay dropped (never arrived).
        for _ in 0..3 {
            let out = r.cmd(json!({"op":"list"}), NOW);
            r.e.frontend_reply(request_id(&out), &json!({"panes":[]}), NOW);
            r.e.drain();
        }
        r.seq += 1;
        // The device opens again (it lost an answer).
        let out = r.open(NOW + 1_000);
        let b = r.opened(&out);
        assert_eq!(b[0]["prev"], json!({"session": first, "seq": 3}));
        // A capability change ends this one with `reopen`; the next open says so.
        let second = r.session.clone();
        r.e.set_devices(vec![(device(DEV, &r.phone, "prompt"), link())]);
        r.e.device_cap_changed(DEV, NOW + 2_000);
        r.e.drain();
        let out = r.open(NOW + 3_000);
        assert_eq!(
            r.opened(&out)[0]["prev"],
            json!({"session": second, "seq": 0})
        );
    }

    #[test]
    fn prev_survives_the_desktop_reconnecting() {
        let mut r = Rig::new("view");
        let first = r.session.clone();
        let out = r.cmd(json!({"op":"list"}), NOW);
        r.e.frontend_reply(request_id(&out), &json!({"panes":[]}), NOW);
        r.e.drain();
        r.e.on_disconnect(NOW + 1);
        r.e.on_connect();
        r.e.on_text(&challenge(), NOW + 2);
        r.e.on_text(&json!({"t":"ready","devices":[]}).to_string(), NOW + 2);
        r.e.drain();
        let out = r.open(NOW + 3);
        assert_eq!(
            r.opened(&out)[0]["prev"],
            json!({"session": first, "seq": 1})
        );
    }

    #[test]
    fn the_session_reply_is_still_the_only_body_without_n() {
        let mut r = Rig::bare("view");
        let out = r.open(NOW);
        let b = r.opened(&out);
        assert!(b[0].get("n").is_none());
        assert!(b[0].get("at_ms").is_none(), "it carries now_ms instead");
    }

    #[test]
    fn an_oversize_body_is_dropped_before_any_crypto() {
        let mut r = Rig::new("view");
        let big = "A".repeat(proto::MAX_SEALED + 1);
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":big,"sig":"AA"}).to_string(),
            NOW,
        );
        assert!(frames(&r.e.drain()).is_empty());
    }

    // -------------------------------------------------------------- devices

    #[test]
    fn capability_change_sends_reopen_then_ends_the_session() {
        let mut r = Rig::new("view");
        let old = r.session.clone();
        r.e.set_devices(vec![(device(DEV, &r.phone, "prompt"), link())]);
        r.e.device_cap_changed(DEV, NOW + 5);
        let out = r.e.drain();
        assert!(audits(&out).iter().any(|a| a.op == "cap"));
        let b = r.reply(&out);
        assert_eq!(b["k"], "reopen");
        assert_eq!(b["session"], old.as_str());
        // The old session is dead.
        let out = r.cmd(json!({"op":"list"}), NOW + 6);
        assert_eq!(r.opened(&out)[0]["code"], "bad_session");
        // The device opens again and is served at the new level.
        let out = r.open(NOW + 7);
        assert_eq!(r.opened(&out)[0]["cap"], "prompt");
        let out = r.cmd(json!({"op":"prompt","pane":PANE,"text":"hi"}), NOW + 8);
        assert!(has_request(&out));
    }

    #[test]
    fn a_cap_change_without_a_session_sends_nothing() {
        let mut r = Rig::bare("view");
        r.e.set_devices(vec![(device(DEV, &r.phone, "prompt"), link())]);
        r.e.device_cap_changed(DEV, NOW);
        assert!(frames(&r.e.drain()).is_empty());
    }

    #[test]
    fn removing_a_device_tells_the_server_and_kills_the_session() {
        let mut r = Rig::new("prompt");
        r.e.set_devices(vec![]);
        r.e.device_removed(DEV, NOW + 9);
        let f = frames(&r.e.drain());
        assert_eq!(f, vec![json!({"t":"device_remove","device_id":DEV})]);
        // Anything it sends now is from nobody.
        let plain = r.cmd_plain(json!({"op":"list"}), NOW + 10);
        let out = r.send_plain(&plain, NOW + 10);
        assert!(frames(&out).is_empty());
        assert!(r.e.sessions.current(DEV).is_none());
    }

    // ------------------------------------------------------------- pairing

    /// A phone's keys: the one it signs commands with and its `ek`.
    struct Phone {
        sign: Keypair,
        ek: keys::EcdhKey,
    }

    fn new_phone() -> Phone {
        Phone {
            sign: Keypair::generate(),
            ek: keys::EcdhKey::generate(),
        }
    }

    /// An engine with an open window: the engine, the code and `dk`.
    struct Window {
        e: Engine,
        code: String,
        dk: String,
    }

    fn pairing_rig() -> Window {
        let mut e = engine_with(vec![]);
        handshake(&mut e);
        let (code, dk, expires) = e.pair_open(1_000).unwrap();
        assert_eq!(expires, 121_000);
        assert_eq!(
            frames(&e.drain()),
            vec![json!({"t":"pair_open","ttl_s":120})]
        );
        Window { e, code, dk }
    }

    fn pair_request_as(w: &mut Window, phone: &Phone, device_id: &str, now: u64) -> Vec<Out> {
        let code = keys::b64u_decode(&w.code).unwrap();
        let (pk, ek) = (phone.sign.public_b64u(), phone.ek.public_b64u());
        w.e.on_text(
            &json!({"t":"pair_request","device_id":device_id,"pubkey":pk,"ek":ek,
                "name":"iPhone","proof":pair_proof(&code, DESK, device_id, &pk, &ek)})
            .to_string(),
            now,
        );
        w.e.drain()
    }

    fn pair_request(w: &mut Window, phone: &Phone, now: u64) -> Vec<Out> {
        pair_request_as(w, phone, DEV, now)
    }

    /// The key the phone derives from its `ek` and the QR's code and `dk`.
    fn phone_link(w: &Window, phone: &Phone, device_id: &str) -> LinkKey {
        let (pk, ek) = (phone.sign.public_b64u(), phone.ek.public_b64u());
        LinkKey::derive(
            &phone.ek,
            &w.dk,
            &keys::b64u_decode(&w.code).unwrap(),
            &keys::LinkParams {
                desktop_id: DESK,
                device_id,
                pubkey: &pk,
                ek: &ek,
                dk: &w.dk,
            },
        )
        .unwrap()
    }

    /// What the phone sees: the number from the sealed `pair_challenge`.
    fn challenge_number(out: &[Out], link: &LinkKey, device_id: &str) -> String {
        let f: Vec<Value> = frames(out)
            .into_iter()
            .filter(|f| f["t"] == "pair_challenge")
            .collect();
        assert_eq!(f.len(), 1, "exactly one challenge: {f:?}");
        assert_eq!(f[0]["device_id"], device_id);
        let plain = link
            .open(
                &proto::aad_d2p(DESK, device_id),
                f[0]["body"].as_str().unwrap(),
            )
            .expect("opens under the phone's key");
        let v: Value = serde_json::from_slice(&plain).unwrap();
        assert_eq!(v["k"], "pair_check");
        assert_eq!(v.as_object().unwrap().len(), 2, "only k and check");
        v["check"].as_str().unwrap().to_string()
    }

    /// Request, read the number off the phone, return it.
    fn request_and_number(w: &mut Window, phone: &Phone, device_id: &str, now: u64) -> String {
        let out = pair_request_as(w, phone, device_id, now);
        challenge_number(&out, &phone_link(w, phone, device_id), device_id)
    }

    fn approve(
        e: &mut Engine,
        id: &str,
        cap: &str,
        check: &str,
        now: u64,
    ) -> (PairOutcome, Vec<LinkKey>) {
        let mut keys_seen = Vec::new();
        let d = e
            .pair_decide(id, true, cap, check, now, &mut |_, k| {
                keys_seen.push(k.clone());
                true
            })
            .unwrap();
        (d, keys_seen)
    }

    fn deny(e: &mut Engine, id: &str, now: u64) -> Result<PairOutcome, &'static str> {
        e.pair_decide(id, false, "", "", now, &mut |_, _| true)
    }

    fn wrong_number(n: &str) -> &'static str {
        if n == "000000" {
            "000001"
        } else {
            "000000"
        }
    }

    #[test]
    fn pairing_needs_a_connection() {
        let mut e = engine_with(vec![]);
        assert_eq!(e.pair_open(0), Err("offline"));
    }

    #[test]
    fn pairing_happy_path_the_phone_shows_the_number_the_user_types() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let out = pair_request(&mut w, &phone, 2_000);
        // The page is told only who asks, never the number.
        assert!(out.contains(&Out::PairRequest {
            device_id: DEV.into(),
            name: "iPhone".into(),
        }));
        let link = phone_link(&w, &phone, DEV);
        let number = challenge_number(&out, &link, DEV);
        assert_eq!(number.len(), 6);
        assert!(number.bytes().all(|b| b.is_ascii_digit()));
        assert_eq!(
            frames(&out).len(),
            1,
            "only the challenge goes to the phone yet"
        );
        let (outcome, stored) = approve(&mut w.e, DEV, "respond", &number, 3_000);
        let PairOutcome::Approved(dev) = outcome else {
            panic!("{outcome:?}")
        };
        assert_eq!(dev.cap, "respond");
        assert_eq!(dev.pubkey, phone.sign.public_b64u());
        assert_eq!(dev.name, "iPhone");
        assert_eq!(dev.added_ms, 3_000);
        assert_eq!(stored.len(), 1, "the link key went to the store");
        let f = frames(&w.e.drain());
        assert_eq!(
            f,
            vec![
                json!({"t":"pair_result","device_id":DEV,"ok":true,
                       "pubkey":phone.sign.public_b64u(),"name":"iPhone"}),
                json!({"t":"pair_close"}),
            ]
        );
        assert!(w.e.pairing_window().is_none());
        // The key the phone derived from its private half is the stored one.
        assert_eq!(link, stored[0]);
        let Window { e, .. } = w;
        let mut r = Rig {
            e,
            phone: phone.sign,
            link,
            session: String::new(),
            seq: 0,
            last_n: 0,
        };
        r.e.on_text(
            &json!({"t":"device_online","device_id":DEV,"conn":"c9"}).to_string(),
            4_000,
        );
        let out = r.open(NOW);
        assert_eq!(r.opened(&out)[0]["cap"], "respond");
    }

    #[test]
    fn a_wrong_number_stores_nothing_and_three_refuse_the_request() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let number = request_and_number(&mut w, &phone, DEV, 2_000);
        let wrong = wrong_number(&number);
        let mut stored = 0;
        let mut persist = |_: &RemoteDevice, _: &LinkKey| {
            stored += 1;
            true
        };
        assert_eq!(
            w.e.pair_decide(DEV, true, "view", wrong, 3_000, &mut persist),
            Ok(PairOutcome::Wrong { tries_left: 2 })
        );
        assert_eq!(
            w.e.pair_decide(DEV, true, "view", "12", 3_001, &mut persist),
            Ok(PairOutcome::Wrong { tries_left: 1 })
        );
        // Nothing was said to the phone yet, the window is still open.
        assert!(frames(&w.e.drain()).is_empty());
        assert!(w.e.pairing_window().is_some());
        // The third wrong one refuses and closes the window.
        assert_eq!(
            w.e.pair_decide(DEV, true, "view", "", 3_002, &mut persist),
            Ok(PairOutcome::Refused)
        );
        let f = frames(&w.e.drain());
        assert_eq!(f[0], json!({"t":"pair_result","device_id":DEV,"ok":false}));
        assert_eq!(f.last().unwrap(), &json!({"t":"pair_close"}));
        assert!(w.e.pairing_window().is_none());
        // The right number now is too late; nothing was ever stored.
        assert_eq!(
            w.e.pair_decide(DEV, true, "view", &number, 3_003, &mut persist),
            Err("unknown_request")
        );
        assert_eq!(stored, 0);
        assert!(w.e.devices.is_empty() && w.e.links.is_empty());
    }

    #[test]
    fn a_right_number_after_two_wrong_ones_still_pairs() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let number = request_and_number(&mut w, &phone, DEV, 2_000);
        for i in 0..2 {
            let r = w.e.pair_decide(
                DEV,
                true,
                "view",
                wrong_number(&number),
                3_000 + i,
                &mut |_, _| true,
            );
            assert!(matches!(r, Ok(PairOutcome::Wrong { .. })));
        }
        assert!(matches!(
            approve(&mut w.e, DEV, "view", &number, 3_100).0,
            PairOutcome::Approved(_)
        ));
    }

    #[test]
    fn the_check_number_is_not_in_any_event_status_or_audit() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let out = pair_request(&mut w, &phone, 2_000);
        let number = challenge_number(&out, &phone_link(&w, &phone, DEV), DEV);
        let mut seen = format!("{out:?}");
        // Wrong tries, a rejection-free approval and the window's own state.
        let r = w.e.pair_decide(
            DEV,
            true,
            "view",
            wrong_number(&number),
            3_000,
            &mut |_, _| true,
        );
        assert!(matches!(r, Ok(PairOutcome::Wrong { .. })));
        seen.push_str(&format!("{:?}", w.e.drain()));
        let (outcome, _) = approve(&mut w.e, DEV, "view", &number, 3_100);
        seen.push_str(&format!("{outcome:?}"));
        let after = w.e.drain();
        seen.push_str(&format!("{after:?}"));
        // Audit lines as they would be written (small clock values: a big
        // epoch time could contain six digits by chance).
        w.e.tick(200_000);
        let tail = w.e.drain();
        seen.push_str(&format!("{tail:?}"));
        for a in audits(&after).iter().chain(audits(&tail).iter()) {
            assert!(!format!("{a:?}").contains(&number));
        }
        // The only place it may appear is the sealed body of the challenge,
        // which is opaque on the wire: strip that frame from the text first.
        let sealed = frames(&out)
            .iter()
            .find(|f| f["t"] == "pair_challenge")
            .map(|f| f["body"].as_str().unwrap().to_string())
            .unwrap();
        let wire: String = seen.replace(&sealed, "");
        assert!(!wire.contains(&number), "the check number leaked: {number}");
    }

    #[test]
    fn a_failed_store_refuses_the_phone_and_keeps_nothing() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let number = request_and_number(&mut w, &phone, DEV, 2_000);
        let r =
            w.e.pair_decide(DEV, true, "view", &number, 3_000, &mut |_, _| false);
        assert_eq!(r, Err("store_failed"));
        assert_eq!(
            frames(&w.e.drain()),
            vec![json!({"t":"pair_result","device_id":DEV,"ok":false})]
        );
        assert!(w.e.devices.is_empty() && w.e.links.is_empty());
    }

    #[test]
    fn a_bad_proof_shows_nothing_says_no_and_is_only_counted() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let good_code = w.code.clone();
        w.code = keys::b64u(&keys::random_bytes(16));
        let out = pair_request(&mut w, &phone, 2_000);
        w.code = good_code;
        assert!(!out.iter().any(|o| matches!(o, Out::PairRequest { .. })));
        assert!(!out.contains(&Out::PairConflict));
        assert_eq!(
            frames(&out),
            vec![json!({"t":"pair_result","device_id":DEV,"ok":false})]
        );
        // No audit line per request: it is counted for the minute.
        assert!(audits(&out).is_empty());
        w.e.tick(NOW);
        let a = audits(&w.e.drain());
        assert_eq!(a.len(), 1);
        assert_eq!(
            (a[0].code, a[0].count, a[0].device.as_str()),
            ("bad_proof", 1, "")
        );
        assert_eq!(deny(&mut w.e, DEV, 2_500), Err("unknown_request"));
    }

    #[test]
    fn an_ek_that_is_not_a_point_gets_no_challenge() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let code = keys::b64u_decode(&w.code).unwrap();
        let pk = phone.sign.public_b64u();
        let bad_ek = keys::b64u(&[4u8; 65]);
        w.e.on_text(
            &json!({"t":"pair_request","device_id":DEV,"pubkey":pk,"ek":bad_ek,
                "name":"x","proof":pair_proof(&code, DESK, DEV, &pk, &bad_ek)})
            .to_string(),
            2_000,
        );
        let out = w.e.drain();
        assert!(!out.iter().any(|o| matches!(o, Out::PairRequest { .. })));
        assert_eq!(
            frames(&out),
            vec![json!({"t":"pair_result","device_id":DEV,"ok":false})]
        );
        // A request with no `ek` at all (an old phone) is refused the same way.
        w.e.on_text(
            &json!({"t":"pair_request","device_id":DEV,"pubkey":pk,"name":"x",
                "proof":pair_proof(&code, DESK, DEV, &pk, "")})
            .to_string(),
            2_001,
        );
        assert!(!w
            .e
            .drain()
            .iter()
            .any(|o| matches!(o, Out::PairRequest { .. })));
    }

    #[test]
    fn two_devices_with_a_valid_proof_refuse_both_and_close_the_window() {
        let mut w = pairing_rig();
        let (a, b) = (new_phone(), new_phone());
        let out = pair_request_as(&mut w, &a, DEV, 2_000);
        assert!(out.iter().any(|o| matches!(o, Out::PairRequest { .. })));
        let out = pair_request_as(&mut w, &b, DEV2, 3_000);
        assert!(out.contains(&Out::PairConflict));
        assert!(!out.iter().any(|o| matches!(o, Out::PairRequest { .. })));
        let f = frames(&out);
        // Both refused, then the window closed.
        assert!(f.contains(&json!({"t":"pair_result","device_id":DEV,"ok":false})));
        assert!(f.contains(&json!({"t":"pair_result","device_id":DEV2,"ok":false})));
        assert_eq!(f.last().unwrap(), &json!({"t":"pair_close"}));
        assert!(w.e.pairing_window().is_none());
        // Neither can be approved afterwards.
        assert_eq!(
            w.e.pair_decide(DEV, true, "view", "123456", 4_000, &mut |_, _| true),
            Err("unknown_request")
        );
        assert!(w.e.devices.is_empty());
        // A third request finds no window.
        let c = new_phone();
        let out = pair_request_as(&mut w, &c, "11111111-1111-4111-8111-111111111111", 5_000);
        assert!(!out.iter().any(|o| matches!(o, Out::PairRequest { .. })));
    }

    #[test]
    fn a_replay_of_a_victims_public_fields_with_another_ek_is_a_conflict() {
        let mut w = pairing_rig();
        let victim = new_phone();
        pair_request(&mut w, &victim, 2_000);
        // Someone who read the QR sends the victim's id and signing key with
        // an `ek` of their own.
        let thief = Phone {
            sign: Keypair::from_b64u(&victim.sign.secret_b64u()).unwrap(),
            ek: keys::EcdhKey::generate(),
        };
        let out = pair_request(&mut w, &thief, 2_500);
        assert!(out.contains(&Out::PairConflict));
        assert!(w.e.pairing_window().is_none());
    }

    #[test]
    fn a_retry_by_the_same_device_is_not_a_conflict() {
        let mut w = pairing_rig();
        let phone = new_phone();
        pair_request(&mut w, &phone, 2_000);
        let out = pair_request(&mut w, &phone, 2_500);
        assert!(!out.contains(&Out::PairConflict));
        assert!(w.e.pairing_window().is_some());
    }

    #[test]
    fn an_expired_window_refuses_and_cannot_be_approved() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let number = request_and_number(&mut w, &phone, DEV, 2_000);
        assert_eq!(
            w.e.pair_decide(DEV, true, "view", &number, 122_000, &mut |_, _| true),
            Err("expired")
        );
        let f = frames(&w.e.drain());
        assert!(f.contains(&json!({"t":"pair_result","device_id":DEV,"ok":false})));
        let mut w = pairing_rig();
        let out = pair_request(&mut w, &phone, 125_000);
        assert!(!out.iter().any(|o| matches!(o, Out::PairRequest { .. })));
    }

    #[test]
    fn denying_tells_the_phone_no_and_keeps_the_window() {
        let mut w = pairing_rig();
        let phone = new_phone();
        pair_request(&mut w, &phone, 2_000);
        assert_eq!(deny(&mut w.e, DEV, 3_000), Ok(PairOutcome::Rejected));
        assert_eq!(
            frames(&w.e.drain()),
            vec![json!({"t":"pair_result","device_id":DEV,"ok":false})]
        );
        assert!(w.e.pairing_window().is_some());
    }

    #[test]
    fn approving_with_a_bad_capability_changes_nothing_and_costs_no_try() {
        let mut w = pairing_rig();
        let phone = new_phone();
        let number = request_and_number(&mut w, &phone, DEV, 2_000);
        assert_eq!(
            w.e.pair_decide(DEV, true, "root", &number, 3_000, &mut |_, _| true),
            Err("bad_cap")
        );
        assert!(matches!(
            approve(&mut w.e, DEV, "view", &number, 3_500).0,
            PairOutcome::Approved(_)
        ));
    }

    #[test]
    fn cancelling_closes_the_window_and_refuses_the_waiting() {
        let mut w = pairing_rig();
        let phone = new_phone();
        pair_request(&mut w, &phone, 2_000);
        let e = &mut w.e;
        e.pair_cancel();
        let f = frames(&e.drain());
        assert_eq!(
            f,
            vec![
                json!({"t":"pair_result","device_id":DEV,"ok":false}),
                json!({"t":"pair_close"})
            ]
        );
        assert!(e.pairing_window().is_none());
    }

    #[test]
    fn pairing_expiry_is_noticed_by_the_tick() {
        let Window { mut e, .. } = pairing_rig();
        e.tick(100_000);
        assert!(e.pairing_window().is_some());
        e.tick(121_000);
        assert!(e.pairing_window().is_none());
    }

    // ----------------------------------------------------- panes + notices

    fn pane_json(id: &str, status: &str) -> Value {
        json!({"pane":id,"ws":"proj","title":format!("Task {id}"),"kind":"claude",
               "status":status,"since_ms":1,"queued":0})
    }

    fn notify_frames(out: &[Out]) -> Vec<Value> {
        frames(out)
            .into_iter()
            .filter(|f| f["t"] == "notify")
            .collect()
    }

    #[test]
    fn waiting_notifies_with_a_clean_title_even_with_no_device_online() {
        let mut e = engine_with(vec![]);
        handshake(&mut e);
        e.publish_panes(&json!([pane_json(PANE, "working")]), 0);
        e.drain();
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
        let mut p = pane_json(PANE, "waiting");
        p["title"] = json!(format!("use {key} now"));
        e.publish_panes(&json!([p]), 5_000);
        let n = notify_frames(&e.drain());
        assert_eq!(n.len(), 1);
        assert_eq!(n[0]["kind"], "waiting");
        assert_eq!(n[0]["pane"], PANE);
        assert_eq!(n[0]["body"], "proj");
        assert!(!n[0].to_string().contains("abcdefghijklmnop"));
    }

    #[test]
    fn done_is_off_by_default_and_switchable() {
        let mut e = engine_with(vec![]);
        handshake(&mut e);
        e.publish_panes(&json!([pane_json(PANE, "working")]), 0);
        e.publish_panes(&json!([pane_json(PANE, "done")]), 1_000);
        assert!(notify_frames(&e.drain()).is_empty());
        e.set_notify(true, true);
        e.publish_panes(&json!([pane_json(PANE, "working")]), 2_000);
        e.publish_panes(&json!([pane_json(PANE, "done")]), 40_000);
        let n = notify_frames(&e.drain());
        assert_eq!(n.len(), 1);
        assert_eq!(n[0]["kind"], "done");
        e.set_notify(false, false);
        e.publish_panes(&json!([pane_json(PANE, "working")]), 50_000);
        e.publish_panes(&json!([pane_json(PANE, "waiting")]), 90_000);
        assert!(notify_frames(&e.drain()).is_empty());
    }

    #[test]
    fn notices_are_not_sent_while_offline() {
        let mut e = engine_with(vec![]);
        e.publish_panes(&json!([pane_json(PANE, "working")]), 0);
        e.publish_panes(&json!([pane_json(PANE, "waiting")]), 1_000);
        assert!(e.drain().is_empty());
    }

    #[test]
    fn panes_are_sealed_per_device_and_only_for_devices_with_a_session() {
        let (p1, p2) = (Keypair::generate(), Keypair::generate());
        let k2 = LinkKey::from_bytes([8u8; 32]);
        let mut e = engine_with(vec![
            (device(DEV, &p1, "view"), link()),
            (device(DEV2, &p2, "view"), k2.clone()),
        ]);
        handshake(&mut e);
        // Both are online as far as the server says, only DEV has a session.
        for (d, c) in [(DEV, "c1"), (DEV2, "c2")] {
            e.on_text(
                &json!({"t":"device_online","device_id":d,"conn":c}).to_string(),
                NOW,
            );
        }
        e.drain();
        let mut r = Rig {
            e,
            phone: p1,
            link: link(),
            session: String::new(),
            seq: 0,
            last_n: 0,
        };
        r.open(NOW);
        r.e.publish_panes(&json!([pane_json(PANE, "working")]), NOW + 10_000);
        let out = r.e.drain();
        let f = frames(&out);
        assert_eq!(f.len(), 1, "one frame, for the device with a session");
        assert_eq!(f[0]["to"], DEV);
        assert!(!f[0].to_string().contains("working"));
        let b = r.reply(&out);
        assert_eq!(b["k"], "panes");
        assert_eq!(b["panes"][0]["pane"], PANE);
        // A device that opens too gets its own, sealed under its own key.
        let body = k2
            .seal(
                &proto::aad_p2d(DESK, DEV2),
                json!({"k":"open","desktop_id":DESK,"device_id":DEV2,"nonce":OPEN_NONCE})
                    .to_string()
                    .as_bytes(),
            )
            .unwrap();
        let sig = p2.sign(&proto::cmd_signed(&body));
        r.e.on_text(
            &json!({"t":"cmd","device_id":DEV2,"conn":"c2","body":body,"sig":sig}).to_string(),
            NOW + 11_000,
        );
        r.e.drain();
        r.e.publish_panes(&json!([pane_json(PANE, "waiting")]), NOW + 12_000);
        let out = r.e.drain();
        // (the working -> waiting change also sends a `notify` frame)
        let f: Vec<Value> = frames(&out)
            .into_iter()
            .filter(|x| x["t"] == "msg")
            .collect();
        let to: Vec<&str> = f.iter().map(|x| x["to"].as_str().unwrap()).collect();
        assert!(to.contains(&DEV) && to.contains(&DEV2), "{to:?}");
        for x in &f {
            if x["to"] == DEV2 {
                let plain = k2
                    .open(&proto::aad_d2p(DESK, DEV2), x["body"].as_str().unwrap())
                    .unwrap();
                let v: Value = serde_json::from_slice(&plain).unwrap();
                assert_eq!(v["k"], "panes");
                assert_eq!(v["n"], 1);
            } else {
                // DEV's own key does not open DEV2's body and vice versa.
                assert!(k2
                    .open(&proto::aad_d2p(DESK, DEV2), x["body"].as_str().unwrap())
                    .is_none());
            }
        }
    }

    #[test]
    fn panes_frames_are_throttled_to_once_a_second() {
        let mut r = Rig::new("view");
        r.e.publish_panes(&json!([pane_json(PANE, "working")]), NOW + 10_000);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["k"], "panes");
        r.e.publish_panes(&json!([pane_json(PANE, "waiting")]), NOW + 10_300);
        assert!(notify_frames(&r.e.drain()).len() <= 1);
        r.e.tick(NOW + 10_900);
        assert!(frames(&r.e.drain()).is_empty());
        r.e.tick(NOW + 11_000);
        let out = r.e.drain();
        let b = r.reply(&out);
        assert_eq!(b["panes"][0]["status"], "waiting");
        // Identical content is not resent.
        r.e.publish_panes(&json!([pane_json(PANE, "waiting")]), NOW + 20_000);
        assert!(frames(&r.e.drain()).is_empty());
    }

    #[test]
    fn panes_are_not_pushed_with_no_session() {
        let mut r = Rig::bare("view");
        r.e.publish_panes(&json!([pane_json(PANE, "working")]), NOW + 10_000);
        assert!(frames(&r.e.drain()).is_empty());
    }

    #[test]
    fn a_non_list_publish_is_ignored() {
        let mut e = engine_with(vec![]);
        handshake(&mut e);
        e.publish_panes(&json!("nope"), 0);
        e.publish_panes(&Value::Null, 0);
        assert!(e.drain().is_empty());
    }

    // ----------------------------------------------------------------- fuzz

    #[test]
    fn garbage_frames_never_panic() {
        let phone = Keypair::generate();
        let mut e = engine_with(vec![(device(DEV, &phone, "prompt"), link())]);
        handshake(&mut e);
        e.pair_open(0).unwrap();
        let mut seeds: Vec<String> = vec![
            String::new(),
            "{".into(),
            "null".into(),
            "[]".into(),
            "\"x\"".into(),
            "{\"t\":null}".into(),
            "{\"t\":\"cmd\"}".into(),
            "{\"t\":\"cmd\",\"device_id\":1,\"conn\":2,\"body\":3,\"sig\":4}".into(),
            format!("{{\"t\":\"cmd\",\"device_id\":\"{DEV}\",\"conn\":\"c\",\"body\":\"\",\"sig\":\"\"}}"),
            format!("{{\"t\":\"cmd\",\"device_id\":\"{DEV}\",\"conn\":\"c\",\"body\":\"{{}}\",\"sig\":\"AAAA\"}}"),
            "{\"t\":\"pair_request\",\"device_id\":\"\",\"pubkey\":\"\",\"proof\":\"\"}".into(),
            "{\"t\":\"device_online\",\"device_id\":\"\\u0000\",\"conn\":\"\"}".into(),
            "{\"t\":\"challenge\",\"nonce\":\"\\ud800\"}".into(),
            "\u{0}\u{1}\u{2}".into(),
            "x".repeat(proto::MAX_FRAME + 1),
            format!("{{\"t\":\"{}\"}}", "z".repeat(10_000)),
        ];
        // Deterministic byte noise, valid and invalid UTF-8-ish.
        let mut x: u32 = 0x1234_5678;
        for _ in 0..300 {
            let mut s = String::new();
            for _ in 0..(x % 200) {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                s.push(char::from_u32(32 + (x >> 24) % 95).unwrap_or('?'));
            }
            seeds.push(s);
            x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        }
        for (i, s) in seeds.iter().enumerate() {
            e.on_text(s, i as u64);
            e.tick(i as u64);
            e.drain();
        }
        // Still functional afterwards.
        assert!(e.connected());
    }

    #[test]
    fn garbage_signed_and_sealed_bodies_never_panic() {
        let mut r = Rig::new("prompt");
        let weird = [
            json!(null),
            json!([]),
            json!("x"),
            json!({"op":null}),
            json!({"op":"peek","pane":PANE,"lines":1e300}),
            json!({"op":"peek","pane":PANE,"lines":u64::MAX}),
            json!({"op":"answer","pane":PANE,"n":u64::MAX,"label":"x","menu_id":"m"}),
            json!({"op":"prompt","pane":PANE,"text":"\u{0}"}),
            json!({"op":"prompt","pane":PANE,"text":"\u{1F600}".repeat(16_000)}),
        ];
        for w in weird {
            let out = r.cmd(w, NOW);
            // Whatever happened, only sealed protocol shapes left.
            for f in frames(&out) {
                assert!(f["t"] == "msg");
            }
        }
        // Signed and sealed noise as the whole plaintext.
        for plain in [
            "",
            "\u{0}",
            "{\"seq\":1e999}",
            "{\"seq\":18446744073709551616}",
            "[1]",
        ] {
            let body = r
                .link
                .seal(&proto::aad_p2d(DESK, DEV), plain.as_bytes())
                .unwrap();
            let sig = r.phone.sign(&proto::cmd_signed(&body));
            r.e.on_text(
                &json!({"t":"cmd","device_id":DEV,"conn":CONN,"body":body,"sig":sig}).to_string(),
                NOW,
            );
            r.e.drain();
        }
    }

    // --------------------------------------------------------------- files

    use crate::remote::file_store::FileOutcome;
    use crate::remote::files::FILE_PART_BYTES as FP;

    const F1: &str = "filenumber000001";
    const F2: &str = "filenumber000002";
    const F_SMALL: u64 = 10;
    const F_TWO: u64 = FP as u64 + 10;

    fn file_part(id: &str, idx: u64, size: u64, name: &str) -> Value {
        let parts = size.div_ceil(FP as u64);
        let want = if idx + 1 < parts {
            FP as u64
        } else {
            size - (parts - 1) * FP as u64
        };
        json!({"op":"file","file":id,"idx":idx,"size":size,"name":name,
               "sha256":keys::b64u(&[5u8; 32]),"data":keys::b64u(&vec![7u8; want as usize])})
    }

    fn file_rig() -> Rig {
        let mut r = Rig::new("prompt");
        r.e.set_accept_images(true);
        r.e.set_accept_files(true);
        r
    }

    fn finish_out(out: &[Out]) -> Option<(u64, u64, String, u64)> {
        out.iter().find_map(|o| match o {
            Out::FileFinish {
                id,
                gen,
                leaf,
                size,
                ..
            } => Some((*id, *gen, leaf.clone(), *size)),
            _ => None,
        })
    }

    fn appends(out: &[Out]) -> Vec<(u64, u64, usize)> {
        out.iter()
            .filter_map(|o| match o {
                Out::FileAppend {
                    gen, offset, bytes, ..
                } => Some((*gen, *offset, bytes.0.len())),
                _ => None,
            })
            .collect()
    }

    fn drops(out: &[Out]) -> Vec<u64> {
        out.iter()
            .filter_map(|o| match o {
                Out::FileDrop(g) => Some(g.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    }

    fn kept(path: &str) -> FileOutcome {
        FileOutcome::Saved {
            path: std::path::PathBuf::from(path),
            page_path: std::path::PathBuf::from(path.replacen("/f/", "/real/f/", 1)),
            size: F_SMALL,
        }
    }

    /// A one-part file, kept at `/f/<id>/<name>`: the handle exists afterwards.
    fn make_file_handle(r: &mut Rig, id: &str, now: u64) {
        let out = r.cmd(file_part(id, 0, F_SMALL, "notes.txt"), now);
        let (fid, ..) = finish_out(&out).expect("the last part completes");
        r.e.file_saved(fid, kept(&format!("/f/{id}/notes.txt")), now);
        let out = r.e.drain();
        assert_eq!(data_of(r, &out)["result"], "done");
    }

    fn prompt_files(r: &mut Rig, images: &[&str], files: &[&str], now: u64) -> Vec<Out> {
        r.cmd(
            json!({"op":"prompt","pane":PANE,"text":"see","queue":true,
                   "images":images,"files":files}),
            now,
        )
    }

    fn payload_of(out: &[Out]) -> Value {
        out.iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .expect("a request event")
    }

    #[test]
    fn file_parts_are_appended_in_order_and_the_last_is_finished_by_the_desktop() {
        let mut r = file_rig();
        let out = r.cmd(file_part(F1, 0, F_TWO, "clip.mp4"), NOW);
        assert!(!has_request(&out), "the page is never asked");
        let a = appends(&out);
        assert_eq!((a.len(), a[0].1, a[0].2), (1, 0, FP));
        assert_eq!(data_of(&mut r, &out), json!({"result":"more","next":1}));
        let out = r.cmd(file_part(F1, 1, F_TWO, "clip.mp4"), NOW + 1);
        let a = appends(&out);
        assert_eq!((a.len(), a[0].1, a[0].2), (1, FP as u64, 10));
        let (id, gen, leaf, size) = finish_out(&out).expect("finish action");
        assert_eq!((leaf.as_str(), size, gen), ("clip.mp4", F_TWO, a[0].0));
        assert!(
            frames(&out).is_empty(),
            "no reply until the desktop is done"
        );
        r.e.file_saved(id, kept("/f/x/clip.mp4"), NOW + 2);
        let out = r.e.drain();
        let au = audits(&out);
        assert_eq!(au.len(), 1);
        assert_eq!(
            (au[0].op, au[0].code, au[0].pane.as_str()),
            ("file", "ok", "")
        );
        assert_eq!(
            data_of(&mut r, &out),
            json!({"result":"done","name":"clip.mp4","size":F_TWO})
        );
        // The last part again: done again, nothing appended.
        let out = r.cmd(file_part(F1, 1, F_TWO, "clip.mp4"), NOW + 3);
        assert!(appends(&out).is_empty() && finish_out(&out).is_none());
        assert_eq!(data_of(&mut r, &out)["result"], "done");
    }

    #[test]
    fn file_is_off_by_default_and_for_low_capabilities() {
        let mut r = Rig::new("prompt");
        r.e.set_accept_images(true);
        let out = r.cmd(file_part(F1, 0, F_SMALL, "a.txt"), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"off"}));
        assert!(appends(&out).is_empty() && finish_out(&out).is_none());
        for cap in ["view", "respond"] {
            let mut r = Rig::new(cap);
            r.e.set_accept_files(true);
            let out = r.cmd(file_part(F1, 0, F_SMALL, "a.txt"), NOW);
            let b = r.reply(&out);
            assert_eq!(
                (b["ok"].clone(), b["code"].clone()),
                (json!(false), json!("forbidden"))
            );
            assert!(appends(&out).is_empty());
        }
    }

    #[test]
    fn file_refused_invalid_gone_and_full_answers() {
        let mut r = file_rig();
        // A refused type stores nothing.
        let out = r.cmd(file_part(F1, 0, F_SMALL, "setup.exe"), NOW);
        assert_eq!(data_of(&mut r, &out), json!({"result":"refused"}));
        assert!(appends(&out).is_empty() && finish_out(&out).is_none());
        let out = r.cmd(file_part(F1, 0, F_SMALL, "desktop.ini"), NOW);
        assert_eq!(data_of(&mut r, &out)["result"], "refused");
        // Scripts are kept.
        let out = r.cmd(file_part(F2, 0, F_TWO, "run.ps1"), NOW);
        assert_eq!(data_of(&mut r, &out)["result"], "more");
        // A changed size: invalid, staging dropped, its data told to go.
        let out = r.cmd(file_part(F2, 1, F_TWO + 1, "run.ps1"), NOW + 1);
        assert_eq!(data_of(&mut r, &out), json!({"result":"invalid"}));
        assert_eq!(drops(&out).len(), 1);
        // An unknown id past part 0: gone.
        let out = r.cmd(file_part(F2, 1, F_TWO, "run.ps1"), NOW + 2);
        assert_eq!(data_of(&mut r, &out), json!({"result":"gone"}));
        // Staging limit per device: full.
        for n in 0..files::FILE_STAGING_PER_DEVICE {
            let out = r.cmd(
                file_part(&format!("filenumber{n:06}"), 0, F_TWO, "a.bin"),
                NOW + 3,
            );
            assert_eq!(data_of(&mut r, &out)["result"], "more");
        }
        let out = r.cmd(file_part("filenumber999999", 0, F_TWO, "a.bin"), NOW + 3);
        assert_eq!(data_of(&mut r, &out), json!({"result":"full"}));
    }

    #[test]
    fn a_disk_full_part_answers_full_on_the_next_part_and_clears() {
        let mut r = file_rig();
        let out = r.cmd(file_part(F1, 0, F_TWO, "a.bin"), NOW);
        let gen = appends(&out)[0].0;
        r.e.file_io_failed(gen, true);
        assert_eq!(drops(&r.e.drain()), vec![gen]);
        let out = r.cmd(file_part(F1, 1, F_TWO, "a.bin"), NOW + 1);
        assert_eq!(data_of(&mut r, &out), json!({"result":"full"}));
        let out = r.cmd(file_part(F1, 1, F_TWO, "a.bin"), NOW + 2);
        assert_eq!(data_of(&mut r, &out)["result"], "gone");
    }

    #[test]
    fn cancel_drops_the_staging_and_answers_gone() {
        let mut r = file_rig();
        let out = r.cmd(file_part(F1, 0, F_TWO, "a.bin"), NOW);
        let gen = appends(&out)[0].0;
        let out = r.cmd(json!({"op":"file","file":F1,"cancel":true}), NOW + 1);
        assert_eq!(drops(&out), vec![gen]);
        assert_eq!(data_of(&mut r, &out), json!({"result":"gone"}));
        // Cancelling what does not exist is also gone; and works with files off.
        let out = r.cmd(json!({"op":"file","file":F2,"cancel":true}), NOW + 2);
        assert_eq!(data_of(&mut r, &out)["result"], "gone");
        r.e.set_accept_files(false);
        let out = r.cmd(json!({"op":"file","file":F2,"cancel":true}), NOW + 3);
        assert_eq!(data_of(&mut r, &out)["result"], "gone");
    }

    #[test]
    fn the_last_part_has_a_30_s_deadline_and_a_late_result_is_deleted() {
        let mut r = file_rig();
        let out = r.cmd(file_part(F1, 0, F_SMALL, "a.bin"), NOW);
        let (id, gen, ..) = finish_out(&out).unwrap();
        r.e.frontend_reply(id, &json!({"result":"done"}), NOW + 1);
        assert!(
            frames(&r.e.drain()).is_empty(),
            "the page cannot answer a file"
        );
        r.e.tick(NOW + files::FILE_FINISH_MS - 1);
        assert!(frames(&r.e.drain()).is_empty());
        r.e.tick(NOW + files::FILE_FINISH_MS);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "timeout");
        assert!(drops(&out).contains(&gen));
        r.e.file_saved(id, kept("/f/late/a.bin"), NOW + files::FILE_FINISH_MS + 1);
        let out = r.e.drain();
        assert!(frames(&out).is_empty());
        assert_eq!(
            deleted(&out),
            vec![std::path::PathBuf::from("/f/late/a.bin")]
        );
        assert_eq!(r.e.file_uploads.handle_count(), 0);
    }

    #[test]
    fn a_refused_failed_or_invalid_finish_answers_and_drops() {
        for (outcome, want) in [
            (FileOutcome::Invalid, "invalid"),
            (FileOutcome::Full, "full"),
        ] {
            let mut r = file_rig();
            let out = r.cmd(file_part(F1, 0, F_SMALL, "a.bin"), NOW);
            let (id, ..) = finish_out(&out).unwrap();
            r.e.file_saved(id, outcome, NOW + 1);
            let out = r.e.drain();
            assert_eq!(data_of(&mut r, &out)["result"], want);
            assert_eq!(r.e.file_uploads.handle_count(), 0);
        }
        let mut r = file_rig();
        let out = r.cmd(file_part(F1, 0, F_SMALL, "a.bin"), NOW);
        let (id, ..) = finish_out(&out).unwrap();
        r.e.file_saved(id, FileOutcome::Failed, NOW + 1);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["code"], "internal");
    }

    #[test]
    fn prompt_with_files_reserves_types_and_spends() {
        let mut r = file_rig();
        make_file_handle(&mut r, F1, NOW);
        make_handle(&mut r, UP1, NOW);
        let out = prompt_files(&mut r, &[UP1], &[F1], NOW + 1);
        let p = payload_of(&out);
        assert_eq!(p["queue"], false);
        assert_eq!(p["images"], json!([format!("/x/{UP1}.png")]));
        assert_eq!(p["files"], json!([format!("/real/f/{F1}/notes.txt")]));
        // Both are reserved meanwhile.
        let out2 = prompt_files(&mut r, &[], &[F1], NOW + 1);
        assert_eq!(data_of(&mut r, &out2)["result"], "missing");
        let id = request_id(&out);
        r.e.frontend_reply(id, &json!({"result":"sent"}), NOW + 2);
        r.e.drain();
        assert_eq!(r.e.file_uploads.handle_count(), 0);
        assert_eq!(r.e.uploads.handle_count(), 0);
        // Files alone, text empty.
        make_file_handle(&mut r, F2, NOW + 3);
        let out = r.cmd(
            json!({"op":"prompt","pane":PANE,"text":"","files":[F2]}),
            NOW + 4,
        );
        assert!(has_request(&out));
    }

    #[test]
    fn prompt_reserves_images_and_files_all_or_nothing() {
        let mut r = file_rig();
        make_handle(&mut r, UP1, NOW);
        // The file does not exist: the picture reserved a moment ago is back.
        let out = prompt_files(&mut r, &[UP1], &[F1], NOW + 1);
        assert!(!has_request(&out));
        assert_eq!(data_of(&mut r, &out)["result"], "missing");
        assert!(!r.e.uploads.is_reserved(DEV, UP1));
        let out = prompt_files(&mut r, &[UP1], &[], NOW + 2);
        assert!(has_request(&out));
    }

    #[test]
    fn prompt_with_files_missing_when_off_and_released_by_waiting() {
        let mut r = file_rig();
        make_file_handle(&mut r, F1, NOW);
        let id = request_id(&prompt_files(&mut r, &[], &[F1], NOW + 1));
        r.e.frontend_reply(id, &json!({"result":"waiting"}), NOW + 2);
        r.e.drain();
        assert_eq!(r.e.file_uploads.handle_count(), 1, "released, still usable");
        r.e.accept_files = false;
        let out = prompt_files(&mut r, &[], &[F1], NOW + 3);
        assert!(!has_request(&out));
        assert_eq!(data_of(&mut r, &out)["result"], "missing");
    }

    #[test]
    fn switching_files_off_or_the_link_off_deletes_stagings_and_handles() {
        let mut r = file_rig();
        make_file_handle(&mut r, F1, NOW);
        let out = r.cmd(file_part(F2, 0, F_TWO, "a.bin"), NOW + 1);
        let gen = appends(&out)[0].0;
        r.e.set_accept_files(false);
        let out = r.e.drain();
        assert_eq!(drops(&out), vec![gen]);
        assert_eq!(
            deleted(&out),
            vec![std::path::PathBuf::from(format!("/f/{F1}/notes.txt"))]
        );
        // Link off: the leftovers are handed over for deletion.
        let mut r = file_rig();
        make_file_handle(&mut r, F1, NOW);
        r.cmd(file_part(F2, 0, F_TWO, "a.bin"), NOW + 1);
        let gone = r.e.take_leftover_files();
        assert_eq!(
            gone,
            vec![std::path::PathBuf::from(format!("/f/{F1}/notes.txt"))]
        );
        assert_eq!(r.e.file_uploads.handle_count(), 0);
    }

    #[test]
    fn file_parts_share_the_per_second_budget_with_uploads() {
        let mut r = file_rig();
        let size = 2 * FP as u64;
        for _ in 0..upload::PARTS_PER_SECOND {
            let out = r.cmd(file_part(F1, 0, size, "a.bin"), NOW);
            assert_eq!(data_of(&mut r, &out)["result"], "more");
        }
        let out = r.cmd(file_part(F1, 0, size, "a.bin"), NOW + 500);
        assert_eq!(r.reply(&out)["code"], "busy");
    }

    #[test]
    fn a_file_is_cleaned_before_it_is_named_in_the_reply() {
        let mut r = file_rig();
        let out = r.cmd(file_part(F1, 0, F_SMALL, "..\\..\\evil name?.TXT"), NOW);
        let (id, _, leaf, _) = finish_out(&out).unwrap();
        assert_eq!(leaf, "evil_name_.txt");
        r.e.file_saved(id, kept("/f/y/evil_name_.txt"), NOW + 1);
        let out = r.e.drain();
        assert_eq!(data_of(&mut r, &out)["name"], "evil_name_.txt");
    }

    #[test]
    fn a_failed_last_part_answers_full_and_frees_the_staging() {
        let mut r = file_rig();
        let out = r.cmd(file_part(F1, 0, F_SMALL, "a.bin"), NOW);
        let (id, gen, ..) = finish_out(&out).unwrap();
        // The runtime could not write the only part: full, not gone.
        r.e.file_io_failed(gen, true);
        r.e.file_saved(id, FileOutcome::Failed, NOW + 1);
        let out = r.e.drain();
        assert_eq!(data_of(&mut r, &out)["result"], "full");
        assert_eq!(
            r.e.file_uploads.stage_count(),
            0,
            "the dead staging is gone"
        );
        // Not full: gone.
        let out = r.cmd(file_part(F2, 0, F_SMALL, "a.bin"), NOW + 2);
        let (id, gen, ..) = finish_out(&out).unwrap();
        r.e.file_io_failed(gen, false);
        r.e.file_saved(id, FileOutcome::Failed, NOW + 3);
        let out = r.e.drain();
        assert_eq!(data_of(&mut r, &out)["result"], "gone");
        assert_eq!(r.e.file_uploads.stage_count(), 0);
    }

    // ------------------------------------------------------ phone parity ops

    fn set_model_cmd(pane: &str) -> Value {
        json!({"op":"set_model","pane":pane,"agent":"claude","what":"model",
               "id":"opus","effort":""})
    }

    #[test]
    fn each_new_op_needs_its_capability() {
        let cases = [
            (json!({"op":"models","pane":PANE}), Cap::View),
            (json!({"op":"subagents","pane":PANE}), Cap::View),
            (set_model_cmd(PANE), Cap::Prompt),
            (
                json!({"op":"commands","pane":PANE,"lang":"ko"}),
                Cap::Prompt,
            ),
        ];
        for (cmd, needs) in cases {
            for cap in [Cap::View, Cap::Respond, Cap::Prompt] {
                let mut r = Rig::new(cap.as_str());
                let out = r.cmd(cmd.clone(), NOW);
                assert_eq!(has_request(&out), cap >= needs, "{cmd} {}", cap.as_str());
                if cap < needs {
                    assert_eq!(r.reply(&out)["code"], "forbidden");
                }
            }
        }
    }

    #[test]
    fn set_model_event_keeps_both_ids_and_its_audit_line_has_no_model() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(set_model_cmd(PANE), NOW);
        let payload = out
            .iter()
            .find_map(|o| match o {
                Out::Request { payload, .. } => Some(payload.clone()),
                _ => None,
            })
            .unwrap();
        let id = request_id(&out);
        assert_eq!(
            payload,
            json!({"id": id, "op": "set_model", "pane": PANE, "agent": "claude",
                   "what": "model", "model": "opus", "effort": "",
                   "deadline_ms": NOW + 5000})
        );
        // A second one for the same pane does not reach the page.
        let second = r.cmd(set_model_cmd(PANE), NOW);
        assert!(!has_request(&second));
        assert_eq!(r.reply(&second)["data"], json!({"result": "busy"}));
        r.e.frontend_reply(id, &json!({"result": "confirm"}), NOW);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["data"], json!({"result": "confirm"}));
        let lines = audits(&out);
        assert_eq!(lines.len(), 1);
        assert_eq!((lines[0].op, lines[0].code), ("set_model", "ok"));
        assert!(!format!("{lines:?}").contains("opus"));
        assert!(has_request(&r.cmd(set_model_cmd(PANE), NOW)));
    }

    #[test]
    fn models_subagents_and_commands_share_four_a_second() {
        let mut r = Rig::new("prompt");
        let cmds = [
            json!({"op":"models","pane":PANE}),
            json!({"op":"subagents","pane":PANE}),
            json!({"op":"commands","pane":PANE,"lang":"en"}),
            json!({"op":"models","pane":PANE}),
        ];
        for c in cmds {
            let out = r.cmd(c, NOW);
            r.e.frontend_reply(request_id(&out), &json!({}), NOW);
            r.e.drain();
        }
        let out = r.cmd(json!({"op":"subagents","pane":PANE}), NOW);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["code"], "busy");
        assert!(has_request(
            &r.cmd(json!({"op":"models","pane":PANE}), NOW + 1001)
        ));
    }

    #[test]
    fn accepted_reads_and_their_timeouts_are_counted_not_logged_one_by_one() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(json!({"op":"models","pane":PANE}), NOW);
        r.e.frontend_reply(request_id(&out), &json!({"agent":"agy","models":[]}), NOW);
        assert!(audits(&r.e.drain()).is_empty());
        r.cmd(json!({"op":"subagents","pane":PANE}), NOW);
        r.cmd(json!({"op":"commands","pane":PANE,"lang":"en"}), NOW);
        r.e.tick(NOW + 5_001);
        assert!(audits(&r.e.drain()).is_empty());
        r.e.tick(NOW + 70_000);
        let lines = audits(&r.e.drain());
        assert_eq!(lines.iter().filter(|l| l.code == "timeout").count(), 2);
        assert!(lines.iter().any(|l| l.op == "models" && l.code == "ok"));
    }

    #[test]
    fn with_sharing_off_subagents_and_own_commands_stay_here() {
        let mut r = Rig::new("prompt");
        r.e.set_share_chat(false);
        let out = r.cmd(json!({"op":"subagents","pane":PANE}), NOW);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["data"], json!({"agents": []}));
        let out = r.cmd(json!({"op":"chat","pane":PANE,"sub":"a1"}), NOW);
        assert_eq!(r.reply(&out)["data"], json!({"conv": "", "sub": "a1"}));
        // models is still the page's.
        assert!(has_request(&r.cmd(json!({"op":"models","pane":PANE}), NOW)));

        let page = json!({"more": false, "commands": [
            {"name":"/clear","args":"","desc":"d","source":"builtin"},
            {"name":"/mine","args":"","desc":"d","source":"user"}]});
        // Off at the request, then on; and on at the request, then off.
        for (at_request, at_reply) in [(false, true), (true, false), (false, false)] {
            let mut r = Rig::new("prompt");
            r.e.set_share_chat(at_request);
            let out = r.cmd(json!({"op":"commands","pane":PANE,"lang":"en"}), NOW);
            let flag = out.iter().any(
                |o| matches!(o, Out::Request { payload, .. } if payload["builtin_only"] == true),
            );
            assert_eq!(flag, !at_request);
            r.e.set_share_chat(at_reply);
            r.e.frontend_reply(request_id(&out), &page, NOW);
            let out = r.e.drain();
            let data = r.reply(&out)["data"].clone();
            assert_eq!(data["commands"].as_array().unwrap().len(), 1, "{data}");
            assert_eq!(data["commands"][0]["name"], "/clear");
        }
        // Switched off while the page was listing subagents.
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"subagents","pane":PANE}), NOW);
        r.e.set_share_chat(false);
        r.e.frontend_reply(
            request_id(&out),
            &json!({"agents":[{"id":"a1","status":"done","task":"t"}]}),
            NOW,
        );
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["data"], json!({"agents": []}));
    }

    #[test]
    fn a_sub_chat_reaches_the_reader_and_is_always_echoed() {
        for reply in [
            json!({"conv": ""}),
            json!({"conv":"c","agent":"claude","items":[],"start":0,"end":0,
                   "older":false,"newer":false,"sub":"other"}),
        ] {
            let mut r = Rig::new("view");
            let out = r.cmd(json!({"op":"chat","pane":PANE,"sub":"a1b2c3"}), NOW);
            assert!(out
                .iter()
                .any(|o| matches!(o, Out::Chat { sub: Some(s), .. } if s == "a1b2c3")));
            r.e.chat_reply(chat_id(&out), &reply, NOW);
            let out = r.e.drain();
            assert_eq!(r.reply(&out)["data"]["sub"], "a1b2c3");
        }
        // No `sub`, no key.
        let mut r = Rig::new("view");
        let out = r.cmd(json!({"op":"chat","pane":PANE}), NOW);
        r.e.chat_reply(chat_id(&out), &json!({"conv": ""}), NOW);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["data"], json!({"conv": ""}));
    }

    fn start_cmd() -> Value {
        json!({"op":"start_agent","pane":PANE,"agent":"codex"})
    }

    #[test]
    fn start_agent_is_off_in_rust_and_needs_prompt() {
        let mut r = Rig::new("prompt");
        let out = r.cmd(start_cmd(), NOW);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["data"], json!({"result": "off"}));
        for cap in ["view", "respond"] {
            let mut r = Rig::new(cap);
            r.e.set_allow_start_agent(true);
            let out = r.cmd(start_cmd(), NOW);
            assert!(!has_request(&out));
            assert_eq!(r.reply(&out)["code"], "forbidden");
        }
    }

    #[test]
    fn start_agent_is_one_per_pane_six_a_minute_and_logged_one_by_one() {
        let mut r = Rig::new("prompt");
        r.e.set_allow_start_agent(true);
        let out = r.cmd(start_cmd(), NOW);
        let id = request_id(&out);
        assert!(out.iter().any(|o| matches!(o, Out::Request { payload, .. }
            if payload["agent"] == "codex" && payload["deadline_ms"] == NOW + 5000)));
        let again = r.cmd(start_cmd(), NOW);
        assert!(!has_request(&again));
        assert_eq!(r.reply(&again)["data"], json!({"result": "busy"}));
        r.e.frontend_reply(id, &json!({"result": "sent"}), NOW);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["data"], json!({"result": "sent"}));
        let lines = audits(&out);
        assert_eq!((lines.len(), lines[0].op), (1, "start_agent"));
        for i in 0..5 {
            let out = r.cmd(start_cmd(), NOW + i);
            r.e.frontend_reply(request_id(&out), &json!({"result": "busy"}), NOW + i);
            r.e.drain();
        }
        assert!(!has_request(&r.cmd(start_cmd(), NOW + 10)));
        assert!(has_request(&r.cmd(start_cmd(), NOW + 60_001)));
    }

    #[test]
    fn terminals_are_pushed_and_listed_only_while_the_switch_is_on() {
        let page = json!({"panes": [], "start": ["claude"],
            "terminals": [{"pane": PANE, "ws": "w", "title": "t", "free": true}]});
        let mut r = Rig::new("view");
        let push = |r: &mut Rig, at: u64| {
            r.e.tick(at);
            let out = r.e.drain();
            r.opened(&out).into_iter().find(|b| b["k"] == "panes")
        };
        r.e.publish_panes(&page, NOW);
        let first = r.e.drain();
        let off = r.opened(&first);
        assert!(off
            .iter()
            .all(|b| b.get("terminals").is_none() && b.get("start").is_none()));
        // Switching on pushes what the page last sent.
        r.e.set_allow_start_agent(true);
        let on = push(&mut r, NOW + 60_000).expect("a push");
        assert_eq!(on["start"], json!(["claude"]));
        assert_eq!(on["terminals"][0]["free"], true);
        let out = r.cmd(json!({"op":"list"}), NOW + 60_000);
        r.e.frontend_reply(request_id(&out), &page, NOW + 60_000);
        let out = r.e.drain();
        assert_eq!(r.opened(&out)[0]["data"]["start"], json!(["claude"]));
        r.e.set_allow_start_agent(false);
        let gone = push(&mut r, NOW + 120_000).expect("a push");
        assert!(gone.get("terminals").is_none() && gone.get("start").is_none());
    }

    #[test]
    fn one_device_holds_two_page_reads_at_most() {
        let mut r = Rig::new("prompt");
        let models = json!({"op":"models","pane":PANE});
        let first = request_id(&r.cmd(models.clone(), NOW));
        assert!(has_request(
            &r.cmd(json!({"op":"subagents","pane":PANE}), NOW)
        ));
        let out = r.cmd(models.clone(), NOW + 1001);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["code"], "busy");
        // Other commands still go through, and a reply frees the place.
        assert!(has_request(&r.cmd(json!({"op":"list"}), NOW + 1001)));
        r.e.frontend_reply(first, &json!({}), NOW + 1001);
        r.e.drain();
        assert!(has_request(&r.cmd(models, NOW + 1002)));
    }

    #[test]
    fn system_is_answered_by_the_desktop_and_shares_the_read_budget_only() {
        let system = json!({"op":"system"});
        let not_ready = json!({"ready":false});
        let id_of = |out: &[Out]| {
            out.iter()
                .find_map(|o| match o {
                    Out::System { id } => Some(*id),
                    _ => None,
                })
                .expect("a system read")
        };
        let mut r = Rig::new("view");
        let out = r.cmd(system.clone(), NOW);
        assert!(!has_request(&out));
        let id = id_of(&out);
        r.e.frontend_reply(id, &not_ready, NOW);
        assert!(r.e.drain().is_empty(), "the page cannot answer it");

        // Left unanswered, it takes neither a `usage` nor a `models` place.
        assert!(has_request(&r.cmd(json!({"op":"usage"}), NOW)));
        for op in ["models", "subagents"] {
            let out = r.cmd(json!({"op":op,"pane":PANE}), NOW);
            assert!(has_request(&out), "{op}");
        }
        // Those four reads spent this second's budget.
        let out = r.cmd(system.clone(), NOW);
        assert_eq!(r.reply(&out)["code"], "busy");
        // Nor do waiting reads keep `system` out.
        id_of(&r.cmd(system, NOW + 1001));

        r.e.system_reply(id, &not_ready, NOW + 1001);
        let out = r.e.drain();
        assert_eq!(r.reply(&out)["data"], not_ready);
    }

    #[test]
    fn usage_is_a_view_read_counted_with_the_others_and_needs_no_pane() {
        let usage = json!({"op":"usage"});
        let not_ready = json!({"ready":false,"at_ms":0,"accounts":[]});
        let mut r = Rig::new("view");
        r.e.set_share_chat(false);
        for _ in 0..4 {
            let out = r.cmd(usage.clone(), NOW);
            r.e.frontend_reply(request_id(&out), &not_ready, NOW);
            let out = r.e.drain();
            assert_eq!(r.reply(&out)["data"], not_ready);
            assert!(audits(&out).is_empty());
        }
        let out = r.cmd(usage.clone(), NOW);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["code"], "busy");

        // One waiting at most, and it takes none of the other reads' places.
        assert!(has_request(&r.cmd(usage.clone(), NOW + 1001)));
        let out = r.cmd(usage, NOW + 1001);
        assert!(!has_request(&out));
        assert_eq!(r.reply(&out)["code"], "busy");
        for op in ["subagents", "models"] {
            r.e.set_share_chat(true);
            assert!(
                has_request(&r.cmd(json!({"op":op,"pane":PANE}), NOW + 2002)),
                "{op}"
            );
        }
        r.e.tick(NOW + 9_000);
        assert!(audits(&r.e.drain()).is_empty());
        r.e.tick(NOW + 70_000);
        let lines = audits(&r.e.drain());
        assert!(lines.iter().any(|l| l.op == "usage" && l.code == "timeout"));
    }
}
