//! The wire shapes of the remote protocol (version 1) and the strings that get
//! signed. Pure: no I/O, no clock. See `PROTOCOL.md` in the yMux-Server repo.
//!
//! Frames from the server are parsed leniently (unknown fields are ignored,
//! an unknown `t` becomes [`ServerFrame::Unknown`]); everything this side
//! sends is built from the helpers at the bottom so the outgoing JSON stays
//! strictly within the protocol's shapes.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{chat::subagents, files, upload};
use crate::agent_models;

pub const VERSION: u32 = 1;
/// Largest WebSocket frame either way.
pub const MAX_FRAME: usize = 256 * 1024;
/// Largest command plaintext of every op but `file`.
pub const MAX_BODY: usize = 64 * 1024;
/// Largest `file` command plaintext: a 96 KiB part is 131 072 chars of
/// base64url and a 200-char name escapes to at most 2 400 bytes.
pub const MAX_BODY_FILE: usize = 136 * 1024;
/// Longest sealed body worth looking at: the base64 of the largest plaintext
/// (a `file` part) plus nonce and tag, with a little slack. Longer is dropped
/// before any crypto, so a huge body costs nothing.
pub const MAX_SEALED: usize = (MAX_BODY_FILE + 28) / 3 * 4 + 8;
pub const MENU_ID_MAX: usize = 32;
/// A device clock and ours may differ by this much before a command is stale.
pub const TS_WINDOW_MS: u64 = 30_000;
pub const PROMPT_MAX_CHARS: usize = 16_000;
pub const LINES_MAX: u64 = 200;
pub const LINES_DEFAULT: u64 = 80;

// ------------------------------------------------------------ signed strings

/// What the desktop signs to log in:
/// `ymux-remote-v1|desktop|<id>|<origin>|<nonce>` (its own configured origin,
/// so a challenge passed through from another server does not verify there).
pub fn hello_signed(desktop_id: &str, origin: &str, nonce: &str) -> String {
    format!("ymux-remote-v1|desktop|{desktop_id}|{origin}|{nonce}")
}

/// The HKDF `info` of the link key (section 1). Every field is the string as
/// it travelled: the device's signing key, its `ek`, this window's `dk`.
pub fn link_info(desktop_id: &str, device_id: &str, pubkey: &str, ek: &str, dk: &str) -> String {
    format!("ymux-remote-v1|link|{desktop_id}|{device_id}|{pubkey}|{ek}|{dk}")
}

/// Additional data of a sealed body, device to desktop.
pub fn aad_p2d(desktop_id: &str, device_id: &str) -> String {
    format!("ymux-remote-v1|p2d|{desktop_id}|{device_id}")
}

/// Additional data of a sealed body, desktop to device.
pub fn aad_d2p(desktop_id: &str, device_id: &str) -> String {
    format!("ymux-remote-v1|d2p|{desktop_id}|{device_id}")
}

/// A menu id: 1 to 32 chars of `[A-Za-z0-9_-]`.
pub fn is_menu_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MENU_ID_MAX
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// A chat item or picture id: 1 to 40 chars of `[0-9.]`.
pub fn is_picture_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 40 && s.chars().all(|c| c.is_ascii_digit() || c == '.')
}

/// Largest `part` of an `image` request (PROTOCOL.md: 0 to 255).
pub const IMAGE_PART_MAX: u64 = 255;

/// What a device signs for a command: the prefix plus the body string.
pub fn cmd_signed(body: &str) -> Vec<u8> {
    let mut v = b"ymux-remote-v1|cmd|".to_vec();
    v.extend_from_slice(body.as_bytes());
    v
}

/// The message the pairing proof is an HMAC of.
pub fn pair_proof_msg(desktop_id: &str, device_id: &str, pubkey: &str, ek: &str) -> String {
    format!("ymux-remote-v1|pair|{desktop_id}|{device_id}|{pubkey}|{ek}")
}

/// A lowercase hyphenated UUID, the only spelling ids may have.
pub fn is_uuid(s: &str) -> bool {
    s.len() == 36 && uuid::Uuid::parse_str(s).is_ok() && s == s.to_ascii_lowercase()
}

// ------------------------------------------------------------- capabilities

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Cap {
    View,
    Respond,
    Prompt,
}

impl Cap {
    pub fn parse(s: &str) -> Option<Cap> {
        match s {
            "view" => Some(Cap::View),
            "respond" => Some(Cap::Respond),
            "prompt" => Some(Cap::Prompt),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Cap::View => "view",
            Cap::Respond => "respond",
            Cap::Prompt => "prompt",
        }
    }
}

/// The ops there are. Nothing else (raw keys, new panes, files) exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Op {
    List,
    Peek,
    /// The agent conversation of a pane, read from its transcript file. Answered
    /// by the desktop itself (`remote::chat`), never by the page.
    Chat,
    /// One part of one picture of that conversation (`remote::chat::pics`).
    /// Answered by the desktop itself, like `Chat`.
    Image,
    Answer,
    /// One step through an agent's question form (a Right or Left arrow).
    Form,
    /// Types the phone's own answer into the agent's free-text row.
    Fill,
    Interrupt,
    /// One part of a picture for a later `prompt` (`remote::upload`). Answered
    /// by the desktop itself, never by the page.
    Upload,
    /// One part of any file for a later `prompt` (`remote::files`). Answered by
    /// the desktop itself, never by the page.
    File,
    Prompt,
    /// Starts or stops agent-link conversations, carried out by the page.
    Link,
    /// Starts or stops the manager agent, carried out by the page.
    Manager,
    /// The model list and the current choice, answered by the page.
    Models,
    /// Changes the model or effort by the CLI's own command, typed by the page.
    SetModel,
    /// The subagents of a pane's conversation, answered by the page.
    Subagents,
    /// Slash command hints, answered by the page.
    Commands,
    /// Starts an agent CLI in a bare terminal, typed by the page.
    StartAgent,
    /// Each account's usage limits, answered by the page.
    Usage,
    /// The computer's load, answered by the desktop.
    System,
}

impl Op {
    pub fn parse(s: &str) -> Option<Op> {
        match s {
            "list" => Some(Op::List),
            "peek" => Some(Op::Peek),
            "chat" => Some(Op::Chat),
            "image" => Some(Op::Image),
            "answer" => Some(Op::Answer),
            "form" => Some(Op::Form),
            "fill" => Some(Op::Fill),
            "interrupt" => Some(Op::Interrupt),
            "upload" => Some(Op::Upload),
            "file" => Some(Op::File),
            "prompt" => Some(Op::Prompt),
            "link" => Some(Op::Link),
            "manager" => Some(Op::Manager),
            "models" => Some(Op::Models),
            "set_model" => Some(Op::SetModel),
            "subagents" => Some(Op::Subagents),
            "commands" => Some(Op::Commands),
            "start_agent" => Some(Op::StartAgent),
            "usage" => Some(Op::Usage),
            "system" => Some(Op::System),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Op::List => "list",
            Op::Peek => "peek",
            Op::Chat => "chat",
            Op::Image => "image",
            Op::Answer => "answer",
            Op::Form => "form",
            Op::Fill => "fill",
            Op::Interrupt => "interrupt",
            Op::Upload => "upload",
            Op::File => "file",
            Op::Prompt => "prompt",
            Op::Link => "link",
            Op::Manager => "manager",
            Op::Models => "models",
            Op::SetModel => "set_model",
            Op::Subagents => "subagents",
            Op::Commands => "commands",
            Op::StartAgent => "start_agent",
            Op::Usage => "usage",
            Op::System => "system",
        }
    }

    /// The lowest capability that may run this op.
    pub fn needs(self) -> Cap {
        match self {
            Op::List
            | Op::Peek
            | Op::Chat
            | Op::Image
            | Op::Models
            | Op::Subagents
            | Op::Usage
            | Op::System => Cap::View,
            Op::Answer | Op::Form | Op::Interrupt | Op::Link | Op::Manager => Cap::Respond,
            Op::Upload
            | Op::File
            | Op::Prompt
            | Op::Fill
            | Op::SetModel
            | Op::Commands
            | Op::StartAgent => Cap::Prompt,
        }
    }
}

// -------------------------------------------------------------------- codes

/// Why a command did not run (the `code` of a failed reply).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    BadSig,
    BadSession,
    Replay,
    /// `ts_ms` is not within 30 s of this desktop's clock.
    Expired,
    Forbidden,
    BadRequest,
    UnknownOp,
    Timeout,
    /// Too many commands waiting on the app at once.
    Busy,
    /// The app's answer did not fit the protocol.
    Internal,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Code::BadSig => "bad_sig",
            Code::BadSession => "bad_session",
            Code::Replay => "replay",
            Code::Expired => "expired",
            Code::Forbidden => "forbidden",
            Code::BadRequest => "bad_request",
            Code::UnknownOp => "unknown_op",
            Code::Timeout => "timeout",
            Code::Busy => "busy",
            Code::Internal => "internal",
        }
    }
}

// ----------------------------------------------------------- server frames

/// A text frame from the server. Missing required fields make the whole
/// frame fail to parse, which the caller treats as "ignore".
#[derive(Debug, Deserialize)]
#[serde(tag = "t")]
pub enum ServerFrame {
    #[serde(rename = "challenge")]
    Challenge {
        nonce: String,
        #[serde(default)]
        v: u32,
        /// The server's public origin; empty when an old server omits it.
        #[serde(default)]
        origin: String,
    },
    #[serde(rename = "ready")]
    Ready {
        #[serde(default)]
        devices: Vec<String>,
        /// The server's version, for display only; absent from an older
        /// server. Any JSON value is accepted here (a frame is never dropped
        /// for it); only a string passing [`is_version`] is kept.
        #[serde(default)]
        server: Value,
        /// `1` when the server supports sync (section 9); any JSON accepted.
        #[serde(default)]
        sync: Value,
    },
    #[serde(rename = "error")]
    Error {
        #[serde(default)]
        code: String,
    },
    #[serde(rename = "device_online")]
    DeviceOnline { device_id: String, conn: String },
    #[serde(rename = "device_offline")]
    DeviceOffline { device_id: String, conn: String },
    #[serde(rename = "pair_request")]
    PairRequest {
        device_id: String,
        pubkey: String,
        /// The device's key-agreement key; empty from an old PWA (refused).
        #[serde(default)]
        ek: String,
        #[serde(default)]
        name: String,
        proof: String,
    },
    #[serde(rename = "cmd")]
    Cmd {
        device_id: String,
        conn: String,
        body: String,
        sig: String,
    },
    #[serde(other)]
    Unknown,
}

pub fn parse_server_frame(text: &str) -> Option<ServerFrame> {
    if text.len() > MAX_FRAME {
        return None;
    }
    serde_json::from_str(text).ok()
}

// ------------------------------------------------------------ command body

/// The envelope of a signed command body.
#[derive(Debug, Deserialize)]
pub struct CmdBody {
    #[serde(default)]
    pub k: String,
    pub desktop_id: String,
    pub device_id: String,
    pub session: String,
    pub seq: u64,
    /// The device's estimate of this desktop's clock, epoch ms.
    pub ts_ms: i64,
    pub cmd: Value,
}

/// The plaintext a device opens a session with.
#[derive(Debug, Deserialize)]
pub struct OpenBody {
    pub desktop_id: String,
    pub device_id: String,
    pub nonce: String,
}

/// The nonce a device picked for its `open`: 16 random bytes as `b64u`; the
/// desktop only echoes it, so any short URL-safe token is fine.
pub fn is_open_nonce(s: &str) -> bool {
    (8..=64).contains(&s.len())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// Largest `after` / `before` position: 2^53 - 1, what a JS number holds exactly.
pub const CHAT_POS_MAX: u64 = (1 << 53) - 1;

/// Where in a conversation a `chat` request reads (`conv` names the file).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatPos {
    /// Items after this position, oldest first.
    After(u64),
    /// The items just before this position.
    Before(u64),
}

/// A validated command, ready to hand to the app.
#[derive(Debug, Clone, PartialEq)]
pub enum Request {
    List,
    Peek {
        pane: String,
        lines: u64,
    },
    /// `conv` is empty when the device names none (then `pos` is `None` too).
    Chat {
        pane: String,
        conv: String,
        pos: Option<ChatPos>,
        /// A subagent's own conversation ([`subagents::valid_id`]).
        sub: Option<String>,
    },
    /// One part of one picture; every field is validated ([`is_picture_id`]).
    Image {
        pane: String,
        conv: String,
        id: String,
        part: u32,
    },
    Answer {
        pane: String,
        n: u32,
        label: String,
        menu_id: String,
    },
    /// Moves a question form one step; `menu_id` is checked like an answer's.
    Form {
        pane: String,
        menu_id: String,
        action: FormAction,
    },
    /// Types `text` (clean, not blank, at most [`FILL_MAX_CHARS`]) into the
    /// free-text row of the question the `menu_id` names.
    Fill {
        pane: String,
        menu_id: String,
        text: FillText,
    },
    Interrupt {
        pane: String,
    },
    /// `text` is empty only when `images` or `files` is not. Both are
    /// distinct upload ids ([`upload::is_upload_id`]), at most 4 each.
    Prompt {
        pane: String,
        text: String,
        queue: bool,
        images: Vec<String>,
        files: Vec<String>,
    },
    /// One part of a picture. Validated: ids, `idx` < parts(`size`), `data`
    /// exactly 32 KiB (the last: what is left of `size`).
    Upload {
        upload: String,
        idx: u32,
        size: u64,
        sha256: [u8; 32],
        data: upload::Blob,
    },
    /// One part of a file, or (`part` is `None`) a cancel of that upload.
    File {
        file: String,
        part: Option<FilePart>,
    },
    /// Start or stop the agent-link conversations of a pane.
    Link {
        pane: String,
        action: LinkAction,
    },
    /// Start or stop the manager agent (no pane: there is only one).
    Manager {
        action: ManagerAction,
    },
    Models {
        pane: String,
    },
    /// Shapes only: the page checks `id` and `effort` against the list it
    /// served. `effort` is empty only for `What::Model`.
    SetModel {
        pane: String,
        agent: &'static str,
        what: What,
        model: String,
        effort: String,
    },
    Subagents {
        pane: String,
    },
    Commands {
        pane: String,
        lang: &'static str,
    },
    StartAgent {
        pane: String,
        agent: &'static str,
    },
    /// No pane: it is about the accounts.
    Usage,
    /// No pane: it is about the computer.
    System,
}

/// Which of the two a [`Request::SetModel`] changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum What {
    Model,
    Effort,
}

impl What {
    pub fn as_str(self) -> &'static str {
        match self {
            What::Model => "model",
            What::Effort => "effort",
        }
    }
}

/// The languages a `commands` request may name (CLAUDE.md rule 7).
const LANGS: [&str; 13] = [
    "en", "ko", "ja", "zh", "hi", "es", "fr", "ar", "pt", "ru", "tr", "de", "vi",
];

/// What a [`Request::Manager`] asks for. `resume: false` is a new conversation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagerAction {
    Start {
        resume: bool,
    },
    Stop,
    /// The PC's "Stop everything": every link chain, Escape to the manager.
    StopAll,
}

impl ManagerAction {
    /// The audit word of the action (fixed, never from the wire).
    pub fn audit_op(self) -> &'static str {
        match self {
            ManagerAction::Start { .. } => "manager_start",
            ManagerAction::Stop => "manager_stop",
            ManagerAction::StopAll => "manager_stop_all",
        }
    }
}

/// One validated part of a file: ids, `idx` < parts(`size`), `data` exactly
/// 96 KiB (the last: what is left of `size`), `name` 1 to 200 characters
/// without control characters.
#[derive(Debug, Clone, PartialEq)]
pub struct FilePart {
    pub idx: u32,
    pub size: u64,
    pub sha256: [u8; 32],
    pub name: String,
    pub data: upload::Blob,
}

/// Longest `fill` text, in characters as received.
pub const FILL_MAX_CHARS: usize = 500;

/// The text of a [`Request::Fill`]: an answer, so it never reaches a log
/// (rule 19), only its length.
#[derive(Clone, PartialEq)]
pub struct FillText(pub String);

impl std::fmt::Debug for FillText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "<{} chars>", self.0.chars().count())
    }
}

/// Which way a [`Request::Form`] moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormAction {
    Next,
    Back,
}

impl FormAction {
    pub fn as_str(self) -> &'static str {
        match self {
            FormAction::Next => "next",
            FormAction::Back => "back",
        }
    }
}

/// What a [`Request::Link`] asks for. `Start` text is already cleaned and
/// not blank.
#[derive(Clone, PartialEq)]
pub enum LinkAction {
    Start { text: String },
    Stop,
}

// The text is a prompt: it never reaches a log (rule 19), only its length.
impl std::fmt::Debug for LinkAction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LinkAction::Start { text } => {
                write!(f, "Start {{ text: <{} chars> }}", text.chars().count())
            }
            LinkAction::Stop => f.write_str("Stop"),
        }
    }
}

impl Request {
    pub fn op(&self) -> Op {
        match self {
            Request::List => Op::List,
            Request::Peek { .. } => Op::Peek,
            Request::Chat { .. } => Op::Chat,
            Request::Image { .. } => Op::Image,
            Request::Answer { .. } => Op::Answer,
            Request::Form { .. } => Op::Form,
            Request::Fill { .. } => Op::Fill,
            Request::Interrupt { .. } => Op::Interrupt,
            Request::Upload { .. } => Op::Upload,
            Request::File { .. } => Op::File,
            Request::Prompt { .. } => Op::Prompt,
            Request::Link { .. } => Op::Link,
            Request::Manager { .. } => Op::Manager,
            Request::Models { .. } => Op::Models,
            Request::SetModel { .. } => Op::SetModel,
            Request::Subagents { .. } => Op::Subagents,
            Request::Commands { .. } => Op::Commands,
            Request::StartAgent { .. } => Op::StartAgent,
            Request::Usage => Op::Usage,
            Request::System => Op::System,
        }
    }

    pub fn pane(&self) -> &str {
        match self {
            Request::List
            | Request::Upload { .. }
            | Request::File { .. }
            | Request::Manager { .. }
            | Request::Usage
            | Request::System => "",
            Request::Peek { pane, .. }
            | Request::Chat { pane, .. }
            | Request::Image { pane, .. }
            | Request::Answer { pane, .. }
            | Request::Form { pane, .. }
            | Request::Fill { pane, .. }
            | Request::Interrupt { pane }
            | Request::Prompt { pane, .. }
            | Request::Link { pane, .. }
            | Request::Models { pane }
            | Request::SetModel { pane, .. }
            | Request::Subagents { pane }
            | Request::Commands { pane, .. }
            | Request::StartAgent { pane, .. } => pane,
        }
    }

    /// The lowest capability that may run this request: starting a link
    /// conversation sends a prompt, so it needs `prompt`.
    pub fn needs(&self) -> Cap {
        match self {
            Request::Link {
                action: LinkAction::Start { .. },
                ..
            }
            | Request::Manager {
                action: ManagerAction::Start { .. },
            } => Cap::Prompt,
            _ => self.op().needs(),
        }
    }

    /// The `remote://request` event payload.
    pub fn event(&self, id: u64) -> Value {
        match self {
            Request::List => json!({"id": id, "op": "list"}),
            Request::Peek { pane, lines } => {
                json!({"id": id, "op": "peek", "pane": pane, "lines": lines})
            }
            // Never sent to the page (the desktop answers a chat itself).
            Request::Chat { pane, .. } => json!({"id": id, "op": "chat", "pane": pane}),
            Request::Image { pane, .. } => json!({"id": id, "op": "image", "pane": pane}),
            Request::Answer {
                pane,
                n,
                label,
                menu_id,
            } => {
                json!({"id": id, "op": "answer", "pane": pane, "n": n, "label": label,
                       "menu_id": menu_id})
            }
            Request::Form {
                pane,
                menu_id,
                action,
            } => {
                json!({"id": id, "op": "form", "pane": pane, "menu_id": menu_id,
                       "action": action.as_str()})
            }
            Request::Fill {
                pane,
                menu_id,
                text,
            } => {
                json!({"id": id, "op": "fill", "pane": pane, "menu_id": menu_id,
                       "text": text.0})
            }
            Request::Interrupt { pane } => json!({"id": id, "op": "interrupt", "pane": pane}),
            // Never sent to the page (the desktop answers an upload itself).
            Request::Upload { .. } => json!({"id": id, "op": "upload"}),
            Request::File { .. } => json!({"id": id, "op": "file"}),
            // The upload ids stay here: the engine adds the real paths.
            Request::Prompt {
                pane, text, queue, ..
            } => {
                json!({"id": id, "op": "prompt", "pane": pane, "text": text, "queue": queue})
            }
            Request::Link { pane, action } => match action {
                LinkAction::Start { text } => {
                    json!({"id": id, "op": "link", "pane": pane, "action": "start", "text": text})
                }
                LinkAction::Stop => json!({"id": id, "op": "link", "pane": pane, "action": "stop"}),
            },
            Request::Manager { action } => match action {
                ManagerAction::Start { resume } => {
                    json!({"id": id, "op": "manager", "action": "start", "resume": resume})
                }
                ManagerAction::Stop => json!({"id": id, "op": "manager", "action": "stop"}),
                ManagerAction::StopAll => json!({"id": id, "op": "manager", "action": "stop_all"}),
            },
            Request::Models { pane } => json!({"id": id, "op": "models", "pane": pane}),
            // `id` is the request's own, so the model id goes as `model`.
            Request::SetModel {
                pane,
                agent,
                what,
                model,
                effort,
            } => {
                json!({"id": id, "op": "set_model", "pane": pane, "agent": agent,
                       "what": what.as_str(), "model": model, "effort": effort})
            }
            Request::Subagents { pane } => json!({"id": id, "op": "subagents", "pane": pane}),
            Request::Commands { pane, lang } => {
                json!({"id": id, "op": "commands", "pane": pane, "lang": lang})
            }
            Request::StartAgent { pane, agent } => {
                json!({"id": id, "op": "start_agent", "pane": pane, "agent": agent})
            }
            Request::Usage => json!({"id": id, "op": "usage"}),
            // Never sent to the page (the desktop answers it itself).
            Request::System => json!({"id": id, "op": "system"}),
        }
    }
}

/// The op name of a command value, for rejection logging only.
pub fn op_of(cmd: &Value) -> Option<Op> {
    cmd.get("op")?.as_str().and_then(Op::parse)
}

fn pane_field(cmd: &Value) -> Result<String, Code> {
    let p = cmd
        .get("pane")
        .and_then(Value::as_str)
        .ok_or(Code::BadRequest)?;
    if is_uuid(p) {
        Ok(p.to_string())
    } else {
        Err(Code::BadRequest)
    }
}

/// `cmd` holds no key but `op` and `keys`.
fn only(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Result<(), Code> {
    if obj.keys().any(|k| k != "op" && !keys.contains(&k.as_str())) {
        return Err(Code::BadRequest);
    }
    Ok(())
}

/// Validate the `cmd` object. `Err(UnknownOp)` for an op that does not exist,
/// `Err(BadRequest)` for a field that is missing or out of range.
pub fn parse_request(cmd: &Value) -> Result<Request, Code> {
    let obj = cmd.as_object().ok_or(Code::BadRequest)?;
    let op = obj
        .get("op")
        .and_then(Value::as_str)
        .ok_or(Code::BadRequest)?;
    let op = Op::parse(op).ok_or(Code::UnknownOp)?;
    match op {
        Op::List => Ok(Request::List),
        Op::Peek => {
            let lines = match obj.get("lines") {
                None | Some(Value::Null) => LINES_DEFAULT,
                Some(v) => v.as_u64().ok_or(Code::BadRequest)?,
            };
            if !(1..=LINES_MAX).contains(&lines) {
                return Err(Code::BadRequest);
            }
            Ok(Request::Peek {
                pane: pane_field(cmd)?,
                lines,
            })
        }
        Op::Chat => {
            let pos_field = |k: &str| -> Result<Option<u64>, Code> {
                match obj.get(k) {
                    None | Some(Value::Null) => Ok(None),
                    Some(v) => v
                        .as_u64()
                        .filter(|n| *n <= CHAT_POS_MAX)
                        .map(Some)
                        .ok_or(Code::BadRequest),
                }
            };
            let pos = match (pos_field("after")?, pos_field("before")?) {
                (None, None) => None,
                (Some(a), None) => Some(ChatPos::After(a)),
                (None, Some(b)) => Some(ChatPos::Before(b)),
                (Some(_), Some(_)) => return Err(Code::BadRequest),
            };
            let conv = match obj.get("conv") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(c)) if is_menu_id(c) => c.clone(),
                Some(_) => return Err(Code::BadRequest),
            };
            if pos.is_some() && conv.is_empty() {
                return Err(Code::BadRequest);
            }
            let sub = match obj.get("sub") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if subagents::valid_id(s) => Some(s.clone()),
                Some(_) => return Err(Code::BadRequest),
            };
            Ok(Request::Chat {
                pane: pane_field(cmd)?,
                conv,
                pos,
                sub,
            })
        }
        Op::Image => {
            let conv = obj
                .get("conv")
                .and_then(Value::as_str)
                .filter(|c| is_menu_id(c))
                .ok_or(Code::BadRequest)?;
            let id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|i| is_picture_id(i))
                .ok_or(Code::BadRequest)?;
            let part = obj
                .get("part")
                .and_then(Value::as_u64)
                .filter(|p| *p <= IMAGE_PART_MAX)
                .and_then(|p| u32::try_from(p).ok())
                .ok_or(Code::BadRequest)?;
            Ok(Request::Image {
                pane: pane_field(cmd)?,
                conv: conv.to_string(),
                id: id.to_string(),
                part,
            })
        }
        Op::Answer => {
            let n = obj
                .get("n")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| (1..=9).contains(n))
                .ok_or(Code::BadRequest)?;
            let label = obj
                .get("label")
                .and_then(Value::as_str)
                .ok_or(Code::BadRequest)?;
            if label.chars().count() > 400 {
                return Err(Code::BadRequest);
            }
            let menu_id = obj
                .get("menu_id")
                .and_then(Value::as_str)
                .filter(|m| is_menu_id(m))
                .ok_or(Code::BadRequest)?;
            Ok(Request::Answer {
                pane: pane_field(cmd)?,
                n,
                label: label.to_string(),
                menu_id: menu_id.to_string(),
            })
        }
        Op::Form => {
            let action = match obj.get("action").and_then(Value::as_str) {
                Some("next") => FormAction::Next,
                Some("back") => FormAction::Back,
                _ => return Err(Code::BadRequest),
            };
            let menu_id = obj
                .get("menu_id")
                .and_then(Value::as_str)
                .filter(|m| is_menu_id(m))
                .ok_or(Code::BadRequest)?;
            Ok(Request::Form {
                pane: pane_field(cmd)?,
                menu_id: menu_id.to_string(),
                action,
            })
        }
        Op::Fill => {
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or(Code::BadRequest)?;
            if text.chars().count() > FILL_MAX_CHARS {
                return Err(Code::BadRequest);
            }
            // One line: tab, CR and LF become spaces, other controls and
            // invisible format characters go, then the ends are trimmed.
            let text = super::clip::clean_field(text).trim().to_string();
            if text.is_empty() {
                return Err(Code::BadRequest);
            }
            let menu_id = obj
                .get("menu_id")
                .and_then(Value::as_str)
                .filter(|m| is_menu_id(m))
                .ok_or(Code::BadRequest)?;
            Ok(Request::Fill {
                pane: pane_field(cmd)?,
                menu_id: menu_id.to_string(),
                text: FillText(text),
            })
        }
        Op::Interrupt => Ok(Request::Interrupt {
            pane: pane_field(cmd)?,
        }),
        Op::Upload => {
            let upload = obj
                .get("upload")
                .and_then(Value::as_str)
                .filter(|u| upload::is_upload_id(u))
                .ok_or(Code::BadRequest)?;
            let idx = obj
                .get("idx")
                .and_then(Value::as_u64)
                .filter(|i| *i <= upload::IDX_MAX)
                .and_then(|i| u32::try_from(i).ok())
                .ok_or(Code::BadRequest)?;
            let size = obj
                .get("size")
                .and_then(Value::as_u64)
                .filter(|s| (1..=upload::SIZE_MAX).contains(s))
                .ok_or(Code::BadRequest)?;
            let sha256: [u8; 32] = obj
                .get("sha256")
                .and_then(Value::as_str)
                .filter(|s| s.len() == 43)
                .and_then(super::keys::b64u_decode)
                .and_then(|b| b.try_into().ok())
                .ok_or(Code::BadRequest)?;
            let parts = upload::parts(size);
            if u64::from(idx) >= parts {
                return Err(Code::BadRequest);
            }
            let want = if u64::from(idx) + 1 < parts {
                upload::PART_BYTES as u64
            } else {
                size - (parts - 1) * upload::PART_BYTES as u64
            };
            // 4/3 of a part plus slack: a longer string is not even decoded.
            let data = obj
                .get("data")
                .and_then(Value::as_str)
                .filter(|d| d.len() as u64 <= want.div_ceil(3) * 4)
                .and_then(super::keys::b64u_decode)
                .filter(|d| d.len() as u64 == want)
                .ok_or(Code::BadRequest)?;
            Ok(Request::Upload {
                upload: upload.to_string(),
                idx,
                size,
                sha256,
                data: upload::Blob::new(data),
            })
        }
        Op::File => {
            let file = obj
                .get("file")
                .and_then(Value::as_str)
                .filter(|u| upload::is_upload_id(u))
                .ok_or(Code::BadRequest)?;
            if let Some(c) = obj.get("cancel") {
                // `{"op":"file","file":id,"cancel":true}` and nothing else.
                return match c {
                    Value::Bool(true) if obj.len() == 3 => Ok(Request::File {
                        file: file.to_string(),
                        part: None,
                    }),
                    _ => Err(Code::BadRequest),
                };
            }
            let idx = obj
                .get("idx")
                .and_then(Value::as_u64)
                .filter(|i| *i <= files::FILE_IDX_MAX)
                .and_then(|i| u32::try_from(i).ok())
                .ok_or(Code::BadRequest)?;
            let size = obj
                .get("size")
                .and_then(Value::as_u64)
                .filter(|s| (1..=files::FILE_SIZE_MAX).contains(s))
                .ok_or(Code::BadRequest)?;
            let sha256: [u8; 32] = obj
                .get("sha256")
                .and_then(Value::as_str)
                .filter(|s| s.len() == 43)
                .and_then(super::keys::b64u_decode)
                .and_then(|b| b.try_into().ok())
                .ok_or(Code::BadRequest)?;
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .filter(|n| {
                    let c = n.chars().count();
                    (1..=files::FILE_NAME_MAX).contains(&c) && !n.chars().any(char::is_control)
                })
                .ok_or(Code::BadRequest)?;
            let parts = files::parts(size);
            if u64::from(idx) >= parts {
                return Err(Code::BadRequest);
            }
            let want = if u64::from(idx) + 1 < parts {
                files::FILE_PART_BYTES as u64
            } else {
                size - (parts - 1) * files::FILE_PART_BYTES as u64
            };
            // 4/3 of a part plus slack: a longer string is not even decoded.
            let data = obj
                .get("data")
                .and_then(Value::as_str)
                .filter(|d| d.len() as u64 <= want.div_ceil(3) * 4)
                .and_then(super::keys::b64u_decode)
                .filter(|d| d.len() as u64 == want)
                .ok_or(Code::BadRequest)?;
            Ok(Request::File {
                file: file.to_string(),
                part: Some(FilePart {
                    idx,
                    size,
                    sha256,
                    name: name.to_string(),
                    data: upload::Blob::new(data),
                }),
            })
        }
        Op::Prompt => {
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or(Code::BadRequest)?;
            let id_list = |key: &str, max: usize| -> Result<Vec<String>, Code> {
                match obj.get(key) {
                    None | Some(Value::Null) => Ok(Vec::new()),
                    Some(Value::Array(a)) if a.len() <= max => {
                        let mut ids: Vec<String> = Vec::with_capacity(a.len());
                        for v in a {
                            let id = v
                                .as_str()
                                .filter(|i| upload::is_upload_id(i))
                                .ok_or(Code::BadRequest)?;
                            if ids.iter().any(|x| x == id) {
                                return Err(Code::BadRequest);
                            }
                            ids.push(id.to_string());
                        }
                        Ok(ids)
                    }
                    Some(_) => Err(Code::BadRequest),
                }
            };
            let images = id_list("images", upload::IMAGES_PER_PROMPT)?;
            let files = id_list("files", files::FILES_PER_PROMPT)?;
            let attached = !images.is_empty() || !files.is_empty();
            let n = text.chars().count();
            if n > PROMPT_MAX_CHARS || (n == 0 && !attached) {
                return Err(Code::BadRequest);
            }
            // Controls out (CR and CRLF become a newline) before anything
            // else looks at the text; what is left may still be blank.
            let mut text = super::clip::clean_prompt(text);
            if text.trim().is_empty() {
                if !attached {
                    return Err(Code::BadRequest);
                }
                text.clear();
            }
            let queue = match obj.get("queue") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(b)) => *b,
                Some(_) => return Err(Code::BadRequest),
            };
            Ok(Request::Prompt {
                pane: pane_field(cmd)?,
                text,
                queue,
                images,
                files,
            })
        }
        Op::Link => {
            let action = match obj.get("action").and_then(Value::as_str) {
                Some("start") => {
                    let text = obj
                        .get("text")
                        .and_then(Value::as_str)
                        .ok_or(Code::BadRequest)?;
                    if text.chars().count() > PROMPT_MAX_CHARS {
                        return Err(Code::BadRequest);
                    }
                    let text = super::clip::clean_prompt(text);
                    if text.trim().is_empty() {
                        return Err(Code::BadRequest);
                    }
                    LinkAction::Start { text }
                }
                Some("stop") if !obj.contains_key("text") => LinkAction::Stop,
                _ => return Err(Code::BadRequest),
            };
            Ok(Request::Link {
                pane: pane_field(cmd)?,
                action,
            })
        }
        Op::Manager => {
            // Exactly the contract's fields, nothing else: no pane, no agent,
            // folder, account or command line can ride along.
            if obj
                .keys()
                .any(|k| !matches!(k.as_str(), "op" | "action" | "resume"))
            {
                return Err(Code::BadRequest);
            }
            let resume = obj.get("resume");
            let action = match (obj.get("action").and_then(Value::as_str), resume) {
                (Some("start"), Some(Value::Bool(resume))) => {
                    ManagerAction::Start { resume: *resume }
                }
                (Some("stop"), None) => ManagerAction::Stop,
                (Some("stop_all"), None) => ManagerAction::StopAll,
                _ => return Err(Code::BadRequest),
            };
            Ok(Request::Manager { action })
        }
        Op::Models => {
            only(obj, &["pane"])?;
            Ok(Request::Models {
                pane: pane_field(cmd)?,
            })
        }
        Op::SetModel => {
            only(obj, &["pane", "agent", "what", "id", "effort"])?;
            let field = |k: &str| obj.get(k).and_then(Value::as_str).ok_or(Code::BadRequest);
            let agent = agent_models::agent_kind(field("agent")?).ok_or(Code::BadRequest)?;
            let what = match field("what")? {
                "model" => What::Model,
                "effort" => What::Effort,
                _ => return Err(Code::BadRequest),
            };
            let model = Some(field("id")?)
                .filter(|m| agent_models::valid_id(m))
                .ok_or(Code::BadRequest)?;
            let effort = Some(field("effort")?)
                .filter(|e| agent_models::valid_effort(e) || (what == What::Model && e.is_empty()))
                .ok_or(Code::BadRequest)?;
            Ok(Request::SetModel {
                pane: pane_field(cmd)?,
                agent: agent.as_str(),
                what,
                model: model.to_string(),
                effort: effort.to_string(),
            })
        }
        Op::Subagents => {
            only(obj, &["pane"])?;
            Ok(Request::Subagents {
                pane: pane_field(cmd)?,
            })
        }
        Op::StartAgent => {
            only(obj, &["pane", "agent"])?;
            let agent = obj
                .get("agent")
                .and_then(Value::as_str)
                .and_then(agent_models::agent_kind)
                .ok_or(Code::BadRequest)?;
            Ok(Request::StartAgent {
                pane: pane_field(cmd)?,
                agent: agent.as_str(),
            })
        }
        Op::Usage => {
            only(obj, &[])?;
            Ok(Request::Usage)
        }
        Op::System => {
            only(obj, &[])?;
            Ok(Request::System)
        }
        Op::Commands => {
            only(obj, &["pane", "lang"])?;
            let lang = obj
                .get("lang")
                .and_then(Value::as_str)
                .and_then(|l| LANGS.into_iter().find(|k| *k == l))
                .ok_or(Code::BadRequest)?;
            Ok(Request::Commands {
                pane: pane_field(cmd)?,
                lang,
            })
        }
    }
}

// ------------------------------------------------------------ shared shapes

/// Agent-link counts of a pane: conversations it starts (`out`) and whether
/// one is running (`active`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PaneLinks {
    pub out: u32,
    pub active: bool,
}

/// A pane as the phone sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Pane {
    pub pane: String,
    pub ws: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    pub since_ms: u64,
    pub queued: u32,
    /// Display name of the account profile the pane's agent runs under;
    /// empty (and then not sent) when none applies.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub account: String,
    /// `#rrggbb` of that account, empty (not sent) when absent or invalid.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub account_color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub links: Option<PaneLinks>,
}

// ---------------------------------------------------------- outgoing frames

pub fn hello_frame(
    desktop_id: &str,
    pubkey: &str,
    name: &str,
    setup_token: &str,
    sig: &str,
) -> String {
    let mut v = json!({
        "t": "hello", "role": "desktop", "v": VERSION,
        "desktop_id": desktop_id, "pubkey": pubkey, "name": name, "sig": sig,
    });
    if !setup_token.is_empty() {
        v["setup_token"] = Value::String(setup_token.to_string());
    }
    v.to_string()
}

pub fn pair_open_frame(ttl_s: u32) -> String {
    json!({"t": "pair_open", "ttl_s": ttl_s}).to_string()
}

pub fn pair_close_frame() -> String {
    json!({"t": "pair_close"}).to_string()
}

/// `ok:true` carries the key and name the server stores.
pub fn pair_result_frame(device_id: &str, approved: Option<(&str, &str)>) -> String {
    match approved {
        Some((pubkey, name)) => json!({
            "t": "pair_result", "device_id": device_id, "ok": true,
            "pubkey": pubkey, "name": name,
        }),
        None => json!({"t": "pair_result", "device_id": device_id, "ok": false}),
    }
    .to_string()
}

pub fn device_remove_frame(device_id: &str) -> String {
    json!({"t": "device_remove", "device_id": device_id}).to_string()
}

/// `to` is a device id; `body` is a sealed body, carried as a string.
pub fn msg_frame_str(to: &str, body: &str) -> String {
    json!({"t": "msg", "to": to, "body": body}).to_string()
}

pub fn notify_frame(kind: &str, title: &str, body: &str, pane: &str) -> String {
    json!({"t": "notify", "kind": kind, "title": title, "body": body, "pane": pane}).to_string()
}

/// What happened to the session a new one revoked: the device uses it to
/// settle commands whose outcome it does not know (section 5.1).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Prev {
    /// The revoked session, or empty when there was none.
    pub session: String,
    /// The last `seq` accepted in it, or 0.
    pub seq: u64,
}

/// The answer to a device's `open`: echoes its nonce and carries this
/// desktop's clock so the device can stamp commands.
pub fn session_body(
    open: &str,
    session: &str,
    cap: Cap,
    name: &str,
    now_ms: u64,
    prev: &Prev,
) -> Value {
    json!({"k": "session", "open": open, "session": session, "cap": cap.as_str(),
           "name": name, "now_ms": now_ms,
           "prev": {"session": prev.session, "seq": prev.seq}, "v": VERSION,
           "app": APP_VERSION})
}

/// This desktop app's version, sent in the `session` reply for display only
/// (PROTOCOL.md 5.1): nothing is decided from it, on either side.
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// A version string a peer sent, as it may be kept and shown: 1 to 32 chars of
/// `[0-9A-Za-z.+-]` (anything else is "unknown").
pub fn is_version(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 32
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'+' | b'-'))
}

/// `pair_challenge`: the check number, sealed for the one device that can
/// derive the link key. The server forwards `body` to that pairing socket.
pub fn pair_challenge_frame(device_id: &str, sealed: &str) -> String {
    json!({"t": "pair_challenge", "device_id": device_id, "body": sealed}).to_string()
}

/// What a failed `re:0` reply carries so the device can tell which of its
/// commands it answers: the first 16 bytes of SHA-256 of the signature string
/// as received, base64url.
pub fn sig_ref(sig: &str) -> String {
    use sha2::{Digest, Sha256};
    super::keys::b64u(&Sha256::digest(sig.as_bytes())[..16])
}

pub fn reopen_body() -> Value {
    json!({"k": "reopen"})
}

pub fn reply_ok(re: u64, data: Value) -> Value {
    json!({"k": "reply", "re": re, "ok": true, "data": data})
}

pub fn reply_err(re: u64, code: Code) -> Value {
    json!({"k": "reply", "re": re, "ok": false, "code": code.as_str()})
}

/// A `re:0` failure: `ref` names the command's signature (see [`sig_ref`]).
pub fn reply_err_ref(code: Code, sig_ref: &str) -> Value {
    json!({"k": "reply", "re": 0, "ok": false, "code": code.as_str(), "ref": sig_ref})
}

pub fn panes_body(panes: &[Pane]) -> Value {
    json!({"k": "panes", "panes": panes})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::keys;

    const P: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    #[test]
    fn link_parses_start_and_stop() {
        assert_eq!(Op::parse("link"), Some(Op::Link));
        assert_eq!(Op::Link.as_str(), "link");
        assert_eq!(Op::Link.needs(), Cap::Respond);
        let s = parse_request(
            &json!({"op":"link","pane":P,"action":"start","text":"a\u{1b}[2Jb\r\nc"}),
        )
        .unwrap();
        assert_eq!(
            s,
            Request::Link {
                pane: P.into(),
                action: LinkAction::Start {
                    text: "a[2Jb\nc".into()
                }
            }
        );
        assert_eq!(s.needs(), Cap::Prompt);
        assert_eq!(s.pane(), P);
        assert_eq!(
            s.event(7),
            json!({"id":7,"op":"link","pane":P,"action":"start","text":"a[2Jb\nc"})
        );
        let t = parse_request(&json!({"op":"link","pane":P,"action":"stop"})).unwrap();
        assert_eq!(t.needs(), Cap::Respond);
        assert_eq!(
            t.event(8),
            json!({"id":8,"op":"link","pane":P,"action":"stop"})
        );
    }

    #[test]
    fn bad_link_requests_are_bad_request() {
        for bad in [
            json!({"op":"link","pane":P}),
            json!({"op":"link","pane":P,"action":"stop_all"}),
            json!({"op":"link","pane":"nope","action":"stop"}),
            json!({"op":"link","pane":P,"action":"start"}),
            json!({"op":"link","pane":P,"action":"start","text":""}),
            json!({"op":"link","pane":P,"action":"start","text":" \u{1b}\r\n "}),
            json!({"op":"link","pane":P,"action":"start","text":"x".repeat(PROMPT_MAX_CHARS + 1)}),
            json!({"op":"link","pane":P,"action":"start","text":7}),
            json!({"op":"link","pane":P,"action":"stop","text":"hi"}),
            json!({"op":"link","pane":P,"action":"stop","text":null}),
        ] {
            assert_eq!(parse_request(&bad), Err(Code::BadRequest), "{bad}");
        }
        assert!(parse_request(
            &json!({"op":"link","pane":P,"action":"start","text":"x".repeat(PROMPT_MAX_CHARS)})
        )
        .is_ok());
    }

    #[test]
    fn link_text_never_reaches_debug() {
        let r = parse_request(&json!({"op":"link","pane":P,"action":"start","text":"secret plan"}))
            .unwrap();
        let d = format!("{r:?}");
        assert!(!d.contains("secret"), "{d}");
        assert!(d.contains("11 chars"), "{d}");
    }

    #[test]
    fn signed_strings_are_exact() {
        assert_eq!(
            hello_signed("d", "https://h.example", "n"),
            "ymux-remote-v1|desktop|d|https://h.example|n"
        );
        assert_eq!(cmd_signed("{}"), b"ymux-remote-v1|cmd|{}".to_vec());
        assert_eq!(
            pair_proof_msg("a", "b", "c", "e"),
            "ymux-remote-v1|pair|a|b|c|e"
        );
        assert_eq!(
            link_info("a", "b", "c", "e", "d"),
            "ymux-remote-v1|link|a|b|c|e|d"
        );
        assert_eq!(aad_p2d("a", "b"), "ymux-remote-v1|p2d|a|b");
        assert_eq!(aad_d2p("a", "b"), "ymux-remote-v1|d2p|a|b");
    }

    #[test]
    fn menu_ids_are_short_url_safe_tokens() {
        assert!(is_menu_id("aB3_-x"));
        assert!(is_menu_id(&"a".repeat(32)));
        assert!(!is_menu_id(&"a".repeat(33)));
        assert!(!is_menu_id(""));
        assert!(!is_menu_id("a b"));
        assert!(!is_menu_id("a/b"));
        assert!(!is_menu_id("é"));
    }

    #[test]
    fn uuid_must_be_lowercase_hyphenated() {
        assert!(is_uuid(P));
        assert!(!is_uuid(&P.to_uppercase()));
        assert!(!is_uuid(&P.replace('-', "")));
        assert!(!is_uuid("{aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa}"));
        assert!(!is_uuid(""));
    }

    #[test]
    fn capabilities_are_ordered_and_ops_map_to_them() {
        assert!(Cap::View < Cap::Respond && Cap::Respond < Cap::Prompt);
        assert_eq!(Op::List.needs(), Cap::View);
        assert_eq!(Op::Peek.needs(), Cap::View);
        assert_eq!(Op::Answer.needs(), Cap::Respond);
        assert_eq!(Op::Interrupt.needs(), Cap::Respond);
        assert_eq!(Op::Prompt.needs(), Cap::Prompt);
        assert_eq!(Cap::parse("admin"), None);
    }

    #[test]
    fn parses_each_op() {
        let r = parse_request(&json!({"op":"peek","pane":P})).unwrap();
        assert_eq!(
            r,
            Request::Peek {
                pane: P.into(),
                lines: 80
            }
        );
        let r = parse_request(&json!({"op":"answer","pane":P,"n":2,"label":"Yes","menu_id":"m-1"}))
            .unwrap();
        assert_eq!(r.op(), Op::Answer);
        assert_eq!(
            r,
            Request::Answer {
                pane: P.into(),
                n: 2,
                label: "Yes".into(),
                menu_id: "m-1".into()
            }
        );
        let r = parse_request(&json!({"op":"prompt","pane":P,"text":"hi"})).unwrap();
        assert_eq!(
            r,
            Request::Prompt {
                pane: P.into(),
                text: "hi".into(),
                queue: false,
                images: vec![],
                files: vec![],
            }
        );
        assert_eq!(parse_request(&json!({"op":"list"})).unwrap(), Request::List);
    }

    #[test]
    fn form_parses_only_next_and_back() {
        assert_eq!(Op::parse("form"), Some(Op::Form));
        assert_eq!(Op::Form.needs(), Cap::Respond);
        let r =
            parse_request(&json!({"op":"form","pane":P,"menu_id":"m-1","action":"next"})).unwrap();
        assert_eq!(r.op(), Op::Form);
        assert_eq!(r.needs(), Cap::Respond);
        assert_eq!(r.pane(), P);
        assert_eq!(
            r.event(4),
            json!({"id":4,"op":"form","pane":P,"menu_id":"m-1","action":"next"})
        );
        let b =
            parse_request(&json!({"op":"form","pane":P,"menu_id":"m-1","action":"back"})).unwrap();
        assert!(matches!(
            b,
            Request::Form {
                action: FormAction::Back,
                ..
            }
        ));
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        bad(json!({"op":"form","pane":P,"menu_id":"m"}));
        bad(json!({"op":"form","pane":P,"menu_id":"m","action":"submit"}));
        bad(json!({"op":"form","pane":P,"menu_id":"m","action":"Next"}));
        bad(json!({"op":"form","pane":P,"menu_id":"m","action":5}));
        bad(json!({"op":"form","pane":P,"action":"next"}));
        bad(json!({"op":"form","pane":P,"menu_id":"","action":"next"}));
        bad(json!({"op":"form","pane":P,"menu_id":"a b","action":"next"}));
        bad(json!({"op":"form","pane":"nope","menu_id":"m","action":"next"}));
    }

    #[test]
    fn fill_parses_cleans_and_bounds() {
        assert_eq!(Op::parse("fill"), Some(Op::Fill));
        assert_eq!(Op::Fill.needs(), Cap::Prompt);
        let ok = |t: &str| parse_request(&json!({"op":"fill","pane":P,"menu_id":"m-1","text":t}));
        let r = ok("  three\tdays\r\nplease\x1b[2J\u{200B} ").unwrap();
        assert_eq!(r.op(), Op::Fill);
        assert_eq!(r.needs(), Cap::Prompt);
        assert_eq!(r.pane(), P);
        assert_eq!(
            r.event(4),
            json!({"id":4,"op":"fill","pane":P,"menu_id":"m-1","text":"three days  please[2J"})
        );
        // Debug never shows the text.
        let dbg = format!("{r:?}");
        assert!(
            !dbg.contains("three") && dbg.contains("<21 chars>"),
            "{dbg}"
        );
        assert!(ok(&"x".repeat(FILL_MAX_CHARS)).is_ok());
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        bad(json!({"op":"fill","pane":P,"menu_id":"m","text":"x".repeat(FILL_MAX_CHARS + 1)}));
        bad(json!({"op":"fill","pane":P,"menu_id":"m","text":""}));
        bad(json!({"op":"fill","pane":P,"menu_id":"m","text":" \t\r\n\x07\u{200B}"}));
        bad(json!({"op":"fill","pane":P,"menu_id":"m","text":5}));
        bad(json!({"op":"fill","pane":P,"menu_id":"m"}));
        bad(json!({"op":"fill","pane":P,"text":"x"}));
        bad(json!({"op":"fill","pane":P,"menu_id":"a b","text":"x"}));
        bad(json!({"op":"fill","pane":"nope","menu_id":"m","text":"x"}));
    }

    #[test]
    fn rejects_out_of_range_fields() {
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        bad(json!({"op":"peek","pane":P,"lines":0}));
        bad(json!({"op":"peek","pane":P,"lines":201}));
        bad(json!({"op":"peek","pane":P,"lines":-3}));
        bad(json!({"op":"peek","pane":P,"lines":1.5}));
        bad(json!({"op":"peek","pane":"nope"}));
        bad(json!({"op":"peek"}));
        bad(json!({"op":"answer","pane":P,"n":-1,"label":"x","menu_id":"m"}));
        bad(json!({"op":"answer","pane":P,"n":"1","label":"x","menu_id":"m"}));
        bad(json!({"op":"answer","pane":P,"n":1,"menu_id":"m"}));
        // n is 1..=9: "10" would press "1" first.
        bad(json!({"op":"answer","pane":P,"n":0,"label":"x","menu_id":"m"}));
        bad(json!({"op":"answer","pane":P,"n":10,"label":"x","menu_id":"m"}));
        // menu_id is required and well-formed.
        bad(json!({"op":"answer","pane":P,"n":1,"label":"x"}));
        bad(json!({"op":"answer","pane":P,"n":1,"label":"x","menu_id":""}));
        bad(json!({"op":"answer","pane":P,"n":1,"label":"x","menu_id":"a b"}));
        bad(json!({"op":"answer","pane":P,"n":1,"label":"x","menu_id":"a".repeat(33)}));
        bad(json!({"op":"answer","pane":P,"n":1,"label":"x","menu_id":5}));
        bad(json!({"op":"prompt","pane":P,"text":"\u{1b}\u{7}"}));
        bad(json!({"op":"prompt","pane":P,"text":""}));
        bad(json!({"op":"prompt","pane":P,"text":"x".repeat(16_001)}));
        bad(json!({"op":"prompt","pane":P,"text":"x","queue":"yes"}));
        bad(json!({"op":5}));
        bad(json!([]));
        bad(json!("list"));
        // The limits themselves are fine.
        assert!(parse_request(&json!({"op":"peek","pane":P,"lines":200})).is_ok());
        assert!(parse_request(&json!({"op":"peek","pane":P,"lines":1})).is_ok());
        assert!(parse_request(&json!({"op":"prompt","pane":P,"text":"x".repeat(16_000)})).is_ok());
        assert!(parse_request(
            &json!({"op":"answer","pane":P,"n":9,"label":"x","menu_id":"a".repeat(32)})
        )
        .is_ok());
        assert_eq!(
            parse_request(&json!({"op":"keys","pane":P})),
            Err(Code::UnknownOp)
        );
    }

    #[test]
    fn chat_needs_only_view_and_parses_its_cursor() {
        assert_eq!(Op::parse("chat"), Some(Op::Chat));
        assert_eq!(Op::Chat.needs(), Cap::View);
        assert_eq!(Op::Chat.as_str(), "chat");
        let chat = |pos| Request::Chat {
            sub: None,
            pane: P.into(),
            conv: "abc_-1".into(),
            pos,
        };
        assert_eq!(
            parse_request(&json!({"op":"chat","pane":P})).unwrap(),
            Request::Chat {
                sub: None,
                pane: P.into(),
                conv: String::new(),
                pos: None
            }
        );
        assert_eq!(
            parse_request(&json!({"op":"chat","pane":P,"conv":null,"after":null})).unwrap(),
            Request::Chat {
                sub: None,
                pane: P.into(),
                conv: String::new(),
                pos: None
            }
        );
        // A conv alone is "the newest of that conversation".
        assert_eq!(
            parse_request(&json!({"op":"chat","pane":P,"conv":"abc_-1"})).unwrap(),
            chat(None)
        );
        assert_eq!(
            parse_request(&json!({"op":"chat","pane":P,"conv":"abc_-1","after":0})).unwrap(),
            chat(Some(ChatPos::After(0)))
        );
        assert_eq!(
            parse_request(
                &json!({"op":"chat","pane":P,"conv":"abc_-1","before":9007199254740991u64})
            )
            .unwrap(),
            chat(Some(ChatPos::Before(CHAT_POS_MAX)))
        );
        let r = parse_request(&json!({"op":"chat","pane":P})).unwrap();
        assert_eq!(r.op(), Op::Chat);
        assert_eq!(r.pane(), P);
        assert_eq!(r.event(4), json!({"id":4,"op":"chat","pane":P}));
    }

    #[test]
    fn chat_rejects_bad_fields() {
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        bad(json!({"op":"chat"}));
        bad(json!({"op":"chat","pane":"nope"}));
        // Both cursors, or a cursor without a conv.
        bad(json!({"op":"chat","pane":P,"conv":"c","after":1,"before":2}));
        bad(json!({"op":"chat","pane":P,"after":1}));
        bad(json!({"op":"chat","pane":P,"before":1}));
        bad(json!({"op":"chat","pane":P,"conv":"","after":1}));
        // Range and type.
        bad(json!({"op":"chat","pane":P,"conv":"c","after":9007199254740992u64}));
        bad(json!({"op":"chat","pane":P,"conv":"c","after":-1}));
        bad(json!({"op":"chat","pane":P,"conv":"c","after":1.5}));
        bad(json!({"op":"chat","pane":P,"conv":"c","after":2.0}));
        bad(json!({"op":"chat","pane":P,"conv":"c","before":"3"}));
        // conv is a short token.
        bad(json!({"op":"chat","pane":P,"conv":"a".repeat(33)}));
        bad(json!({"op":"chat","pane":P,"conv":"a b"}));
        bad(json!({"op":"chat","pane":P,"conv":""}));
        bad(json!({"op":"chat","pane":P,"conv":7}));
    }

    #[test]
    fn image_needs_only_view_and_validates_every_field() {
        assert_eq!(Op::parse("image"), Some(Op::Image));
        assert_eq!(Op::Image.needs(), Cap::View);
        assert_eq!(Op::Image.as_str(), "image");
        let ok =
            parse_request(&json!({"op":"image","pane":P,"conv":"abc_-1","id":"1100.100","part":0}));
        let want = Request::Image {
            pane: P.into(),
            conv: "abc_-1".into(),
            id: "1100.100".into(),
            part: 0,
        };
        assert_eq!(ok.unwrap(), want);
        assert_eq!(want.op(), Op::Image);
        assert_eq!(want.pane(), P);
        // The page is never asked (the desktop answers an image itself).
        assert_eq!(want.event(3), json!({"id":3,"op":"image","pane":P}));
        let edge = parse_request(
            &json!({"op":"image","pane":P,"conv":"c","id":"0".repeat(40),"part":255}),
        );
        assert!(matches!(edge, Ok(Request::Image { part: 255, .. })));
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        let base = json!({"op":"image","pane":P,"conv":"c","id":"10.100","part":1});
        for (k, v) in [
            ("pane", json!("nope")),
            ("pane", json!(null)),
            ("conv", json!("")),
            ("conv", json!("a".repeat(33))),
            ("conv", json!("a b")),
            ("conv", json!(7)),
            ("conv", json!(null)),
            ("id", json!("")),
            ("id", json!("1".repeat(41))),
            ("id", json!("1a.100")),
            ("id", json!("1 .100")),
            ("id", json!("../x")),
            ("id", json!(100)),
            ("id", json!(null)),
            ("part", json!(256)),
            ("part", json!(-1)),
            ("part", json!(1.5)),
            ("part", json!("1")),
            ("part", json!(null)),
            ("part", json!(u64::MAX)),
        ] {
            let mut c = base.clone();
            c[k] = v;
            bad(c);
        }
        for k in ["pane", "conv", "id", "part"] {
            let mut c = base.clone();
            c.as_object_mut().unwrap().remove(k);
            bad(c);
        }
    }

    const UP: &str = "abcdefghijklmnop";

    fn up_cmd(idx: u64, size: u64, data_len: usize) -> Value {
        json!({"op":"upload","upload":UP,"idx":idx,"size":size,
               "sha256":keys::b64u(&[3u8; 32]),"data":keys::b64u(&vec![7u8; data_len])})
    }

    #[test]
    fn upload_needs_prompt_and_parses_a_whole_part() {
        assert_eq!(Op::parse("upload"), Some(Op::Upload));
        assert_eq!(Op::Upload.needs(), Cap::Prompt);
        assert_eq!(Op::Upload.as_str(), "upload");
        let r = parse_request(&up_cmd(0, 40_000, 32_768)).unwrap();
        assert_eq!(r.op(), Op::Upload);
        assert_eq!(r.pane(), "");
        assert_eq!(r.event(2), json!({"id":2,"op":"upload"}));
        let Request::Upload {
            upload,
            idx,
            size,
            sha256,
            data,
        } = r
        else {
            panic!()
        };
        assert_eq!((upload.as_str(), idx, size), (UP, 0, 40_000));
        assert_eq!((sha256, data.0.len()), ([3u8; 32], 32_768));
        // The last part holds what is left of `size`.
        assert!(parse_request(&up_cmd(1, 40_000, 40_000 - 32_768)).is_ok());
        // Edges: one byte; 8 MiB, last index.
        assert!(parse_request(&up_cmd(0, 1, 1)).is_ok());
        assert!(parse_request(&up_cmd(255, upload::SIZE_MAX, 32_768)).is_ok());
        // Debug never prints the picture.
        let s = format!("{:?}", parse_request(&up_cmd(0, 1, 1)).unwrap());
        assert!(!s.contains("[7"), "{s}");
    }

    #[test]
    fn upload_rejects_every_malformed_field() {
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        // Wrong part length: short, long, last part not what is left.
        bad(up_cmd(0, 40_000, 32_767));
        bad(up_cmd(0, 40_000, 32_769));
        bad(up_cmd(1, 40_000, 32_768));
        bad(up_cmd(1, 40_000, 7_231));
        bad(up_cmd(0, 10, 11));
        bad(up_cmd(0, 10, 0));
        // idx beyond the parts / the protocol maximum.
        bad(up_cmd(2, 40_000, 100));
        bad(up_cmd(256, upload::SIZE_MAX, 32_768));
        // size bounds.
        bad(up_cmd(0, 0, 0));
        bad(up_cmd(0, upload::SIZE_MAX + 1, 32_768));
        let base = up_cmd(0, 10, 10);
        for (k, v) in [
            ("upload", json!("short")),
            ("upload", json!("a".repeat(33))),
            ("upload", json!("abcdefghijklmno!")),
            ("upload", json!(5)),
            ("idx", json!(-1)),
            ("idx", json!(1.5)),
            ("idx", json!("0")),
            ("size", json!("10")),
            ("size", json!(-10)),
            ("sha256", json!(keys::b64u(&[3u8; 31]))),
            ("sha256", json!(keys::b64u(&[3u8; 33]))),
            ("sha256", json!("!".repeat(43))),
            ("sha256", json!(null)),
            ("data", json!("!!!!")),
            ("data", json!(null)),
            ("data", json!(12)),
            ("data", json!("A".repeat(60_000))),
        ] {
            let mut c = base.clone();
            c[k] = v;
            bad(c);
        }
        for k in ["upload", "idx", "size", "sha256", "data"] {
            let mut c = base.clone();
            c.as_object_mut().unwrap().remove(k);
            bad(c);
        }
        // Padding is not b64u.
        let mut c = base.clone();
        c["data"] = json!(format!("{}=", keys::b64u(&[7u8; 10])));
        bad(c);
    }

    #[test]
    fn prompt_images_are_distinct_upload_ids_and_text_may_then_be_empty() {
        let ids = |v: Value| parse_request(&json!({"op":"prompt","pane":P,"text":"hi","images":v}));
        let Ok(Request::Prompt { images, .. }) = ids(json!([UP, "bcdefghijklmnopq"])) else {
            panic!()
        };
        assert_eq!(images, vec![UP.to_string(), "bcdefghijklmnopq".to_string()]);
        assert!(ids(json!([])).is_ok());
        assert!(ids(json!(null)).is_ok());
        let four: Vec<String> = (0..4).map(|n| format!("image-number-{n:04}")).collect();
        assert!(ids(json!(four)).is_ok());
        let five: Vec<String> = (0..5).map(|n| format!("image-number-{n:04}")).collect();
        assert_eq!(ids(json!(five)), Err(Code::BadRequest));
        assert_eq!(ids(json!([UP, UP])), Err(Code::BadRequest));
        assert_eq!(ids(json!(["short"])), Err(Code::BadRequest));
        assert_eq!(ids(json!([5])), Err(Code::BadRequest));
        assert_eq!(ids(json!("abcdefghijklmnop")), Err(Code::BadRequest));
        // Empty (or control-only, or blank) text needs a picture.
        for t in ["", "\u{1b}", "  \n"] {
            let c = json!({"op":"prompt","pane":P,"text":t});
            assert_eq!(parse_request(&c), Err(Code::BadRequest), "{t:?}");
            let c = json!({"op":"prompt","pane":P,"text":t,"images":[UP]});
            let Ok(Request::Prompt { text, images, .. }) = parse_request(&c) else {
                panic!("{t:?}")
            };
            assert_eq!((text.as_str(), images.len()), ("", 1));
        }
        let c = json!({"op":"prompt","pane":P,"text":"x".repeat(16_001),"images":[UP]});
        assert_eq!(parse_request(&c), Err(Code::BadRequest));
        // The ids never reach the page through the event.
        let r = parse_request(&json!({"op":"prompt","pane":P,"text":"hi","images":[UP]})).unwrap();
        assert_eq!(
            r.event(1),
            json!({"id":1,"op":"prompt","pane":P,"text":"hi","queue":false})
        );
    }

    fn file_cmd(idx: u64, size: u64, data_len: usize) -> Value {
        json!({"op":"file","file":UP,"idx":idx,"size":size,"name":"clip.mp4",
               "sha256":keys::b64u(&[3u8; 32]),"data":keys::b64u(&vec![7u8; data_len])})
    }

    const FP: usize = files::FILE_PART_BYTES;

    #[test]
    fn file_needs_prompt_and_parses_a_whole_part() {
        assert_eq!(Op::parse("file"), Some(Op::File));
        assert_eq!(Op::File.needs(), Cap::Prompt);
        assert_eq!(Op::File.as_str(), "file");
        let r = parse_request(&file_cmd(0, 200_000, FP)).unwrap();
        assert_eq!(r.op(), Op::File);
        assert_eq!(r.pane(), "");
        assert_eq!(r.needs(), Cap::Prompt);
        // The page is never asked.
        assert_eq!(r.event(2), json!({"id":2,"op":"file"}));
        let Request::File {
            file,
            part: Some(p),
        } = r
        else {
            panic!()
        };
        assert_eq!(file, UP);
        assert_eq!(
            (p.idx, p.size, p.sha256, p.data.0.len()),
            (0, 200_000, [3u8; 32], FP)
        );
        assert_eq!(p.name, "clip.mp4");
        // The last part holds what is left of `size`; the edges.
        assert!(parse_request(&file_cmd(2, 200_000, 200_000 - 2 * FP)).is_ok());
        assert!(parse_request(&file_cmd(0, 1, 1)).is_ok());
        assert!(parse_request(&file_cmd(
            files::FILE_IDX_MAX,
            files::FILE_SIZE_MAX,
            files::FILE_SIZE_MAX as usize - 2133 * FP
        ))
        .is_ok());
        // Debug never prints the bytes.
        let s = format!("{:?}", parse_request(&file_cmd(0, 1, 1)).unwrap());
        assert!(!s.contains("[7"), "{s}");
    }

    #[test]
    fn file_part_length_is_exact() {
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        bad(file_cmd(0, 200_000, FP - 1));
        bad(file_cmd(0, 200_000, FP + 1));
        bad(file_cmd(1, 200_000, FP + 1));
        bad(file_cmd(2, 200_000, 200_000 - 2 * FP + 1));
        bad(file_cmd(2, 200_000, 200_000 - 2 * FP - 1));
        bad(file_cmd(0, 10, 11));
        bad(file_cmd(0, 10, 0));
        // A part of an upload's length is not a file part.
        bad(file_cmd(0, 200_000, 32_768));
        bad(file_cmd(0, 0, 0));
    }

    #[test]
    fn file_idx_beyond_parts_is_bad_request() {
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        bad(file_cmd(3, 200_000, 100));
        bad(file_cmd(files::FILE_IDX_MAX + 1, files::FILE_SIZE_MAX, FP));
        bad(file_cmd(0, files::FILE_SIZE_MAX + 1, FP));
    }

    #[test]
    fn file_name_with_control_chars_is_bad_request() {
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        for n in [
            json!(""),
            json!("a\u{0}b"),
            json!("a\nb"),
            json!("a\u{1b}[0m"),
            json!("x".repeat(201)),
            json!(7),
            json!(null),
        ] {
            let mut c = file_cmd(0, 10, 10);
            c["name"] = n;
            bad(c);
        }
        let mut c = file_cmd(0, 10, 10);
        c.as_object_mut().unwrap().remove("name");
        bad(c);
        // 200 characters of a wide script is fine (the plaintext cap allows it).
        let mut c = file_cmd(0, 10, 10);
        c["name"] = json!("가".repeat(200));
        assert!(parse_request(&c).is_ok());
        // Other malformed fields.
        for (k, v) in [
            ("file", json!("short")),
            ("file", json!("abcdefghijklmno!")),
            ("file", json!(5)),
            ("idx", json!(-1)),
            ("idx", json!("0")),
            ("size", json!("10")),
            ("sha256", json!(keys::b64u(&[3u8; 31]))),
            ("sha256", json!(null)),
            ("data", json!("!!!!")),
            ("data", json!(null)),
        ] {
            let mut c = file_cmd(0, 10, 10);
            c[k] = v;
            bad(c);
        }
    }

    #[test]
    fn file_cancel_is_exactly_cancel_true() {
        let r = parse_request(&json!({"op":"file","file":UP,"cancel":true})).unwrap();
        assert_eq!(
            r,
            Request::File {
                file: UP.into(),
                part: None
            }
        );
        assert_eq!(r.op(), Op::File);
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        bad(json!({"op":"file","file":UP,"cancel":false}));
        bad(json!({"op":"file","file":UP,"cancel":"yes"}));
        bad(json!({"op":"file","file":UP,"cancel":null}));
        // A cancel that also carries a part is not one.
        let mut c = file_cmd(0, 10, 10);
        c["cancel"] = json!(true);
        bad(c);
        bad(json!({"op":"file","cancel":true}));
        bad(json!({"op":"file","file":"short","cancel":true}));
    }

    #[test]
    fn manager_parses_exactly_the_contract() {
        assert_eq!(Op::parse("manager"), Some(Op::Manager));
        assert_eq!(Op::Manager.as_str(), "manager");
        assert_eq!(Op::Manager.needs(), Cap::Respond);
        let start = |resume| json!({"op":"manager","action":"start","resume":resume});
        let r = parse_request(&start(json!(false))).unwrap();
        assert_eq!(
            r,
            Request::Manager {
                action: ManagerAction::Start { resume: false }
            }
        );
        assert_eq!(r.needs(), Cap::Prompt);
        assert_eq!(r.pane(), "");
        assert_eq!(
            r.event(3),
            json!({"id":3,"op":"manager","action":"start","resume":false})
        );
        let r = parse_request(&start(json!(true))).unwrap();
        assert_eq!(
            r.event(4),
            json!({"id":4,"op":"manager","action":"start","resume":true})
        );
        for (a, want) in [
            ("stop", ManagerAction::Stop),
            ("stop_all", ManagerAction::StopAll),
        ] {
            let r = parse_request(&json!({"op":"manager","action":a})).unwrap();
            assert_eq!(r, Request::Manager { action: want });
            assert_eq!(r.needs(), Cap::Respond, "{a}");
            assert_eq!(r.event(5), json!({"id":5,"op":"manager","action":a}));
        }
    }

    #[test]
    fn manager_refuses_anything_off_contract() {
        let bad = |v: Value| assert_eq!(parse_request(&v), Err(Code::BadRequest), "{v}");
        bad(json!({"op":"manager"}));
        bad(json!({"op":"manager","action":"restart"}));
        bad(json!({"op":"manager","action":7}));
        // `resume` is required, boolean, and only on start.
        bad(json!({"op":"manager","action":"start"}));
        bad(json!({"op":"manager","action":"start","resume":null}));
        bad(json!({"op":"manager","action":"start","resume":"true"}));
        bad(json!({"op":"manager","action":"start","resume":1}));
        bad(json!({"op":"manager","action":"stop","resume":false}));
        bad(json!({"op":"manager","action":"stop_all","resume":true}));
        // Nothing else is configurable from a phone.
        for (k, v) in [
            ("pane", json!(P)),
            ("agent", json!("codex")),
            ("work_root", json!("C:/")),
            ("cmd", json!("rm -rf")),
            ("text", json!("hi")),
        ] {
            let mut c = json!({"op":"manager","action":"start","resume":true});
            c[k] = v.clone();
            bad(c);
            let mut c = json!({"op":"manager","action":"stop"});
            c[k] = v;
            bad(c);
        }
    }

    #[test]
    fn a_sealed_96k_part_fits_the_cap() {
        // The largest `file` command: a full part and a 200-char name whose
        // every character escapes to six bytes in JSON.
        let mut c = file_cmd(0, files::FILE_SIZE_MAX, FP);
        c["name"] = json!("\u{1}".repeat(200));
        let plain = json!({"k":"cmd","desktop_id":"d","device_id":"e","session":"s",
                           "seq":1,"ts_ms":1_700_000_000_000u64,"cmd":c})
        .to_string();
        assert!(
            plain.len() > MAX_BODY && plain.len() <= MAX_BODY_FILE,
            "{}",
            plain.len()
        );
        let sealed_chars = (plain.len() + 28).div_ceil(3) * 4;
        assert!(sealed_chars <= MAX_SEALED, "{sealed_chars} > {MAX_SEALED}");
        assert_eq!(MAX_SEALED, 185_728);
        // Still under the relay's limits (PROTOCOL.md: body 204 800, frame 262 144).
        const _: () = assert!(MAX_SEALED <= 204_800 && MAX_SEALED + 1024 <= MAX_FRAME);
    }

    #[test]
    fn prompt_files_are_distinct_ids() {
        let ids = |v: Value| parse_request(&json!({"op":"prompt","pane":P,"text":"hi","files":v}));
        let Ok(Request::Prompt { files, images, .. }) = ids(json!([UP, "bcdefghijklmnopq"])) else {
            panic!()
        };
        assert_eq!(files, vec![UP.to_string(), "bcdefghijklmnopq".to_string()]);
        assert!(images.is_empty());
        assert!(ids(json!([])).is_ok());
        assert!(ids(json!(null)).is_ok());
        let four: Vec<String> = (0..4).map(|n| format!("file-number-{n:05}")).collect();
        assert!(ids(json!(four)).is_ok());
        let five: Vec<String> = (0..5).map(|n| format!("file-number-{n:05}")).collect();
        assert_eq!(ids(json!(five)), Err(Code::BadRequest));
        assert_eq!(ids(json!([UP, UP])), Err(Code::BadRequest));
        assert_eq!(ids(json!(["short"])), Err(Code::BadRequest));
        assert_eq!(ids(json!([5])), Err(Code::BadRequest));
        assert_eq!(ids(json!(UP)), Err(Code::BadRequest));
        // Text may be empty when files (or images) are attached, not otherwise.
        let c = json!({"op":"prompt","pane":P,"text":"","files":[UP]});
        let Ok(Request::Prompt { text, files, .. }) = parse_request(&c) else {
            panic!()
        };
        assert_eq!((text.as_str(), files.len()), ("", 1));
        let c = json!({"op":"prompt","pane":P,"text":"  ","images":[UP],"files":[]});
        assert!(parse_request(&c).is_ok());
        let c = json!({"op":"prompt","pane":P,"text":"","files":[]});
        assert_eq!(parse_request(&c), Err(Code::BadRequest));
        // The ids never reach the page through the event.
        let r = parse_request(&json!({"op":"prompt","pane":P,"text":"hi","files":[UP]})).unwrap();
        assert_eq!(
            r.event(1),
            json!({"id":1,"op":"prompt","pane":P,"text":"hi","queue":false})
        );
    }

    #[test]
    fn unknown_server_frames_are_not_errors() {
        assert!(matches!(
            parse_server_frame(r#"{"t":"something_new","x":1}"#),
            Some(ServerFrame::Unknown)
        ));
        assert!(parse_server_frame(r#"{"t":"cmd","device_id":"x"}"#).is_none());
        assert!(parse_server_frame("not json").is_none());
        assert!(parse_server_frame(r#"{"no_t":1}"#).is_none());
        assert!(matches!(
            parse_server_frame(r#"{"t":"ready","devices":["a"]}"#),
            Some(ServerFrame::Ready { .. })
        ));
    }

    #[test]
    fn event_payloads_match_the_ipc_contract() {
        let e = Request::Prompt {
            pane: P.into(),
            text: "go".into(),
            queue: true,
            images: vec!["abcdefghijklmnop".into()],
            files: vec!["bcdefghijklmnopq".into()],
        }
        .event(7);
        assert_eq!(
            e,
            json!({"id":7,"op":"prompt","pane":P,"text":"go","queue":true})
        );
        assert_eq!(Request::List.event(1), json!({"id":1,"op":"list"}));
        let e = Request::Answer {
            pane: P.into(),
            n: 2,
            label: "Yes".into(),
            menu_id: "m-1".into(),
        }
        .event(3);
        assert_eq!(
            e,
            json!({"id":3,"op":"answer","pane":P,"n":2,"label":"Yes","menu_id":"m-1"})
        );
    }

    #[test]
    fn prompt_text_is_cleaned_when_parsed() {
        let r =
            parse_request(&json!({"op":"prompt","pane":P,"text":"a\u{1b}[31m\r\nb\rc\u{7}\td"}))
                .unwrap();
        let Request::Prompt { text, .. } = r else {
            panic!()
        };
        assert_eq!(text, "a[31m\nb\nc\td");
    }

    #[test]
    fn session_body_echoes_the_open_nonce_and_carries_the_clock() {
        let prev = Prev {
            session: "old".into(),
            seq: 4,
        };
        let b = session_body(
            "nonce123",
            "sess",
            Cap::Respond,
            "My PC",
            1_700_000_000_000,
            &prev,
        );
        assert_eq!(
            b,
            json!({"k":"session","open":"nonce123","session":"sess","cap":"respond",
                   "name":"My PC","now_ms":1_700_000_000_000u64,
                   "prev":{"session":"old","seq":4},"v":1,"app":APP_VERSION})
        );
        assert!(is_version(APP_VERSION), "{APP_VERSION}");
        for ok in ["0.19.0", "1.2.3-rc.1+build5", "a", &"9".repeat(32)] {
            assert!(is_version(ok), "{ok}");
        }
        for bad in [
            "",
            " 1.0",
            "1.0 ",
            "1_0",
            "é",
            "1.0\n",
            &"9".repeat(33),
            "<b>",
        ] {
            assert!(!is_version(bad), "{bad:?}");
        }
        // No earlier session: empty and 0.
        let b = session_body("n", "s", Cap::View, "x", 1, &Prev::default());
        assert_eq!(b["prev"], json!({"session":"","seq":0}));
        assert!(is_open_nonce("AAAAAAAAAAAAAAAAAAAAAA"));
        assert!(!is_open_nonce("short"));
        assert!(!is_open_nonce("has space here!!"));
    }

    #[test]
    fn sig_ref_is_the_first_16_bytes_of_the_sha256_of_the_string() {
        // SHA-256("abc") = ba7816bf 8f01cfea 414140de 5dae2223 b00361a3 ...
        let want = super::super::keys::b64u(&[
            0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde, 0x5d, 0xae,
            0x22, 0x23,
        ]);
        assert_eq!(sig_ref("abc"), want);
        assert_eq!(want.len(), 22);
        assert_ne!(sig_ref("abc"), sig_ref("abd"));
        let r = reply_err_ref(Code::BadSig, &want);
        assert_eq!(
            r,
            json!({"k":"reply","re":0,"ok":false,"code":"bad_sig","ref":want})
        );
    }

    #[test]
    fn hello_omits_an_empty_setup_token() {
        let v: Value = serde_json::from_str(&hello_frame("d", "pk", "n", "", "s")).unwrap();
        assert!(v.get("setup_token").is_none());
        let v: Value = serde_json::from_str(&hello_frame("d", "pk", "n", "tok", "s")).unwrap();
        assert_eq!(v["setup_token"], "tok");
        assert_eq!(v["role"], "desktop");
        assert_eq!(v["v"], 1);
    }

    #[test]
    fn the_new_ops_refuse_extra_keys_and_bad_shapes() {
        const P: &str = "7f1d3a52-0b1e-4c7e-9a55-1f2e3d4c5b6a";
        let good = [
            json!({"op":"models","pane":P}),
            json!({"op":"set_model","pane":P,"agent":"claude","what":"model","id":"opus","effort":""}),
            json!({"op":"set_model","pane":P,"agent":"claude","what":"effort","id":"opus","effort":"high"}),
            json!({"op":"subagents","pane":P}),
            json!({"op":"commands","pane":P,"lang":"ko"}),
            json!({"op":"chat","pane":P,"sub":"a1b2c3"}),
            json!({"op":"start_agent","pane":P,"agent":"codex"}),
        ];
        for cmd in &good {
            assert!(parse_request(cmd).is_ok(), "{cmd}");
        }
        for cmd in &good[..5] {
            let mut extra = cmd.clone();
            extra["text"] = json!("x");
            assert_eq!(parse_request(&extra), Err(Code::BadRequest), "{extra}");
        }
        let bad = |base: &Value, key: &str, v: Value| {
            let mut c = base.clone();
            c[key] = v;
            assert_eq!(parse_request(&c), Err(Code::BadRequest), "{c}");
        };
        bad(&good[1], "agent", json!("gemini"));
        bad(&good[1], "what", json!("raw"));
        bad(&good[1], "id", json!("opus\r/clear"));
        bad(&good[1], "effort", json!("High"));
        bad(&good[1], "effort", Value::Null);
        bad(&good[2], "effort", json!(""));
        bad(&good[4], "lang", json!("xx"));
        bad(&good[6], "agent", json!("gemini"));
        bad(&good[6], "agent", json!("claude --x"));
        bad(&good[6], "text", json!("x"));
        for sub in [
            json!(""),
            json!("../a"),
            json!("a.jsonl"),
            json!("a".repeat(129)),
            json!(1),
        ] {
            bad(&good[5], "sub", sub);
        }
    }

    #[test]
    fn system_takes_no_field_not_even_a_pane() {
        let r = parse_request(&json!({"op":"system"})).unwrap();
        assert_eq!((r.op(), r.pane(), r.needs()), (Op::System, "", Cap::View));
        assert_eq!(Op::parse(Op::System.as_str()), Some(Op::System));
        assert_eq!(
            parse_request(&json!({"op":"system","pane":"p"})),
            Err(Code::BadRequest)
        );
    }

    #[test]
    fn usage_takes_no_field_not_even_a_pane() {
        let r = parse_request(&json!({"op":"usage"})).unwrap();
        assert_eq!((r.op(), r.pane(), r.needs()), (Op::Usage, "", Cap::View));
        assert_eq!(r.event(3), json!({"id": 3, "op": "usage"}));
        assert_eq!(Op::parse(Op::Usage.as_str()), Some(Op::Usage));
        for extra in ["pane", "refresh", "account"] {
            let mut c = json!({"op":"usage"});
            c[extra] = json!("7f1d3a52-0b1e-4c7e-9a55-1f2e3d4c5b6a");
            assert_eq!(parse_request(&c), Err(Code::BadRequest), "{c}");
        }
    }
}
