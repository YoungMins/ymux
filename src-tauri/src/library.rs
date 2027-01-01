//! App-wide hotkeys and memos, shared by every panel. Pure: the model, its
//! rules and its file. The Tauri commands are in `library_commands.rs`.
//!
//! State is backend-owned (not a `Config` field) in `library.json` beside
//! `config.toml`, replaced through `durable::write_atomic`. A file that cannot
//! be read, parsed or is from a newer yMux makes the library read-only, and
//! nothing is ever written over it. Deleted items stay as tombstones, and item
//! fields and kinds this version does not know survive a rewrite, both for
//! `sync/`. Memo and command text is never logged or put in an error.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{YmuxError, YmuxResult};
use crate::sync::phones::Handled;

const VERSION: u64 = 1;
pub(crate) const HOTKEY: &str = "hotkey";
pub(crate) const MEMO: &str = "memo";

pub const MAX_LABEL: usize = 80;
pub const MAX_TEXT: usize = 20_000;
pub const MAX_COLOR: usize = 16;
pub const MAX_HOTKEYS: usize = 200;
pub const MAX_MEMOS: usize = 500;

/// The last version of an item seen on the sync server. Never uploaded.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Agreed {
    /// The server's version token; empty once the server no longer has it.
    #[serde(default)]
    pub hash: String,
    #[serde(default)]
    pub content: String,
    /// Hash of the fields this version does not know.
    #[serde(default)]
    pub extra: String,
    #[serde(default)]
    pub pos: f64,
    #[serde(default)]
    pub pos_ms: u64,
    #[serde(default)]
    pub updated_ms: u64,
    /// Contents this item has held that went to the server or came from it,
    /// newest first (the sync ancestry of PROTOCOL.md 9.2).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub past: Vec<String>,
    /// Those of `past` known only from a sync space since left: they still say
    /// what this item was built on, not what this space has already had.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub old: Vec<String>,
    /// The version agreed in a space since left, kept until one is agreed
    /// again: its record hash and content hash. Local edits were made on it.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub left_hash: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub left_content: String,
}

impl Agreed {
    /// What survives leaving a space: the ancestry and the version agreed.
    pub(crate) fn left(self) -> Option<Agreed> {
        // Left before and nothing agreed since: what was kept then holds.
        let (left_hash, left_content) = if self.content.is_empty() {
            (self.left_hash, self.left_content)
        } else {
            (self.hash, self.content)
        };
        (!self.past.is_empty()).then(|| Agreed {
            old: self.past.clone(),
            past: self.past,
            left_hash,
            left_content,
            updated_ms: self.updated_ms,
            ..Agreed::default()
        })
    }
}

/// One item as stored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Record {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub batch: bool,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub pos: f64,
    /// When `pos` was last set, apart from `updated_ms` so a move is not an edit.
    #[serde(default)]
    pub pos_ms: u64,
    #[serde(default)]
    pub updated_ms: u64,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync: Option<Agreed>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// A hotkey as a PC last accepted it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Prev {
    pub label: String,
    pub text: String,
    pub batch: bool,
}

impl Prev {
    pub(crate) fn of(r: &Record) -> Self {
        Prev {
            label: r.label.clone(),
            text: r.text.clone(),
            batch: r.batch,
        }
    }
}

// A hotkey a phone added or changed (PROTOCOL.md 9.5) carries `ask`, `prev`
// and the phone's name until a PC answers. They live among the unknown fields,
// so they are stored, uploaded and compared like any of those.
const ASK: &str = "ask";
const PREV: &str = "prev";
/// Not in the protocol: who it came from, for display.
const ASK_FROM: &str = "ask_from";

impl Record {
    /// Anything but absent or `false` asks.
    pub(crate) fn asks(&self) -> bool {
        self.extra
            .get(ASK)
            .is_some_and(|v| v != &Value::Bool(false))
    }

    pub(crate) fn prev(&self) -> Option<Prev> {
        let p: Prev = serde_json::from_value(self.extra.get(PREV)?.clone()).ok()?;
        let text = clean_text(&p.text);
        (!text.trim().is_empty()).then(|| Prev {
            label: clean_label(&p.label),
            text,
            batch: p.batch,
        })
    }

    fn from(&self) -> String {
        clean_label(
            self.extra
                .get(ASK_FROM)
                .and_then(Value::as_str)
                .unwrap_or(""),
        )
    }

    pub(crate) fn set_ask(&mut self, from: &str, prev: Option<Prev>) {
        self.clear_ask();
        self.extra.insert(ASK.into(), true.into());
        self.extra.insert(ASK_FROM.into(), clean_label(from).into());
        if let Some(p) = prev.and_then(|p| serde_json::to_value(p).ok()) {
            self.extra.insert(PREV.into(), p);
        }
    }

    pub(crate) fn clear_ask(&mut self) {
        for key in [ASK, PREV, ASK_FROM] {
            self.extra.shift_remove(key);
        }
    }

    /// The three fields, to carry across a merge.
    pub(crate) fn mark(&self) -> Map<String, Value> {
        [ASK, PREV, ASK_FROM]
            .iter()
            .filter_map(|&k| Some((k.to_string(), self.extra.get(k)?.clone())))
            .collect()
    }

    pub(crate) fn set_mark(&mut self, mark: Map<String, Value>) {
        if self.mark() != mark {
            self.clear_ask();
            self.extra.extend(mark);
        }
    }

    fn shown(&self) -> Option<Ask> {
        self.asks().then(|| Ask {
            from: self.from(),
            prev: self.prev(),
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Disk {
    version: u64,
    #[serde(default)]
    items: Vec<Record>,
    /// Phone proposals already handled (`sync/phones.rs`).
    #[serde(default, skip_serializing_if = "Handled::is_empty")]
    handled: Handled,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

/// What the page sends to `library_put`.
#[derive(Clone, Deserialize)]
pub struct PutItem {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub batch: bool,
    #[serde(default)]
    pub color: String,
    /// Memo: the text this edit started from.
    #[serde(default)]
    pub base: Option<String>,
}

#[derive(Clone, PartialEq, Serialize)]
pub struct Item {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub text: String,
    pub batch: bool,
    pub color: String,
    pub updated_ms: u64,
    /// Set while a phone's change waits for the owner: it must not run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask: Option<Ask>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Ask {
    /// The phone's own name: unverified text.
    pub from: String,
    /// What putting back restores; `None`: putting back removes it.
    pub prev: Option<Prev>,
}

#[derive(Clone, Serialize)]
pub struct Snapshot {
    pub rev: u64,
    pub items: Vec<Item>,
    pub read_only: bool,
}

pub struct Library {
    path: PathBuf,
    items: Vec<Record>,
    handled: Handled,
    /// Top-level fields of the file this version does not know.
    extra: Map<String, Value>,
    rev: u64,
    read_only: bool,
    /// Makes every save fail, for the sync tests.
    #[cfg(test)]
    pub(crate) failing: bool,
}

/// `library.json` beside `config.toml`.
pub fn library_path() -> PathBuf {
    crate::config::config_path().with_file_name("library.json")
}

fn error(message: &str) -> YmuxError {
    YmuxError::Other(format!("library: {message}"))
}

/// The longest prefix of `s` that is at most `max` UTF-16 units (JS `length`).
fn clip(s: impl Iterator<Item = char>, max: usize) -> String {
    let mut units = 0;
    s.take_while(|c| {
        units += c.len_utf16();
        units <= max
    })
    .collect()
}

pub(crate) fn clean_label(s: &str) -> String {
    clip(
        s.chars().map(|c| if c.is_control() { ' ' } else { c }),
        MAX_LABEL,
    )
}

pub(crate) fn clean_text(s: &str) -> String {
    let s = s.replace("\r\n", "\n");
    clip(
        s.chars()
            .filter(|&c| c == '\n' || c == '\t' || !c.is_control()),
        MAX_TEXT,
    )
}

pub(crate) fn known(kind: &str) -> bool {
    kind == HOTKEY || kind == MEMO
}

pub(crate) fn later(old: u64, now_ms: u64) -> u64 {
    now_ms.max(old.saturating_add(1))
}

/// Indices of the live items of `kind`, in display order.
pub(crate) fn ordered(items: &[Record], kind: &str) -> Vec<usize> {
    let mut v: Vec<usize> = (0..items.len())
        .filter(|&i| !items[i].deleted && items[i].kind == kind)
        .collect();
    v.sort_by(|&a, &b| {
        items[a]
            .pos
            .total_cmp(&items[b].pos)
            .then_with(|| items[a].id.cmp(&items[b].id))
    });
    v
}

/// Makes `pos` rise strictly along `order`, changing as few items as it can.
/// Returns whether any changed.
pub(crate) fn place(items: &mut [Record], order: &[usize], now_ms: u64) -> bool {
    let old: Vec<f64> = order.iter().map(|&i| items[i].pos).collect();
    let n = old.len();
    // The longest increasing run of positions stays where it is.
    let mut len = vec![1; n];
    let mut from = vec![None; n];
    for i in 0..n {
        for j in 0..i {
            if old[j] < old[i] && len[j] + 1 > len[i] {
                len[i] = len[j] + 1;
                from[i] = Some(j);
            }
        }
    }
    let mut keep = vec![false; n];
    let mut at = (0..n).max_by_key(|&i| len[i]);
    while let Some(i) = at {
        keep[i] = true;
        at = from[i];
    }
    let mut new = old.clone();
    for k in 0..n {
        if keep[k] {
            continue;
        }
        let prev = k.checked_sub(1).map(|j| new[j]);
        let next = (k + 1..n).find(|&j| keep[j]).map(|j| old[j]);
        new[k] = match (prev, next) {
            (Some(a), Some(b)) => (a + b) / 2.0,
            (Some(a), None) => a + 1.0,
            (None, Some(b)) => b - 1.0,
            (None, None) => 0.0,
        };
    }
    // No room left between two neighbours: number them all again.
    if new.windows(2).any(|w| w[0] >= w[1]) {
        new = (0..n).map(|k| k as f64).collect();
    }
    let mut changed = false;
    for (&i, pos) in order.iter().zip(new) {
        let r = &mut items[i];
        if r.pos != pos {
            r.pos = pos;
            r.pos_ms = later(r.pos_ms, now_ms);
            changed = true;
        }
    }
    changed
}

impl Library {
    /// Never writes. A missing file is an empty library.
    pub fn load(path: impl Into<PathBuf>) -> Self {
        let path = path.into();
        let (disk, read_only) = match read(&path) {
            Ok(disk) => (disk, false),
            Err(why) => {
                tracing::error!(path = %path.display(), why = %why, "library is read-only");
                (None, true)
            }
        };
        let (items, handled, extra) = disk
            .map(|d| (d.items, d.handled, d.extra))
            .unwrap_or_default();
        Library {
            path,
            items,
            handled,
            extra,
            rev: 0,
            read_only,
            #[cfg(test)]
            failing: false,
        }
    }

    /// A library with no file, for the sync tests.
    #[cfg(test)]
    pub(crate) fn in_memory() -> Self {
        Library {
            path: PathBuf::new(),
            items: Vec::new(),
            handled: Handled::default(),
            extra: Map::new(),
            rev: 0,
            read_only: false,
            failing: false,
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        let items = [HOTKEY, MEMO]
            .iter()
            .flat_map(|kind| ordered(&self.items, kind))
            .map(|i| {
                let r = &self.items[i];
                Item {
                    id: r.id.clone(),
                    kind: r.kind.clone(),
                    label: r.label.clone(),
                    text: r.text.clone(),
                    batch: r.batch,
                    color: r.color.clone(),
                    updated_ms: r.updated_ms,
                    ask: r.shown(),
                }
            })
            .collect();
        Snapshot {
            rev: self.rev,
            items,
            read_only: self.read_only,
        }
    }

    /// Add `item`, or replace the one with its id. Returns whether anything
    /// changed (likewise `remove` and `reorder`).
    pub fn put(&mut self, item: PutItem, now_ms: u64) -> YmuxResult<bool> {
        self.writable()?;
        if !uuid::Uuid::parse_str(&item.id).is_ok_and(|u| u.to_string() == item.id) {
            return Err(error("id is not a lowercase UUID"));
        }
        if !known(&item.kind) {
            return Err(error("unknown kind"));
        }
        if item.color.len() > MAX_COLOR || !item.color.bytes().all(|b| b.is_ascii_lowercase()) {
            return Err(error("bad color"));
        }
        let label = clean_label(&item.label);
        let mut text = clean_text(&item.text);
        if item.kind == HOTKEY && text.trim().is_empty() {
            return Err(error("a hotkey needs a command"));
        }

        let at = self.items.iter().position(|r| r.id == item.id);
        // The stored memo, when it and this edit both left `base` behind.
        let mut displaced = None;
        if let (MEMO, Some(i), Some(base)) = (item.kind.as_str(), at, &item.base) {
            let r = &self.items[i];
            let base = clean_text(base);
            if !r.deleted && r.kind == item.kind && r.text != base && r.text != text {
                if text == base {
                    text = r.text.clone();
                } else {
                    displaced = Some(i);
                }
            }
        }
        if let Some(r) = at.map(|i| &self.items[i]) {
            if r.kind != item.kind {
                return Err(error("the id belongs to another kind"));
            }
            if !r.deleted
                && r.label == label
                && r.text == text
                && r.batch == item.batch
                && r.color == item.color
            {
                return Ok(false);
            }
        }
        let live = ordered(&self.items, &item.kind);
        let adds = at.map_or(true, |i| self.items[i].deleted);
        let max = if item.kind == HOTKEY {
            MAX_HOTKEYS
        } else {
            MAX_MEMOS
        };
        if adds && live.len() >= max {
            return Err(error("too many items"));
        }

        let mut items = self.items.clone();
        match at {
            Some(i) => {
                let r = &mut items[i];
                // A new command typed here is the owner's; a new label or
                // colour does not accept what a phone wrote.
                if r.deleted || r.text != text || r.batch != item.batch {
                    r.clear_ask();
                }
                r.label = label;
                r.text = text;
                r.batch = item.batch;
                r.color = item.color;
                r.deleted = false;
                r.updated_ms = later(r.updated_ms, now_ms);
            }
            None => {
                // A new hotkey goes last, a new memo first.
                let pos = if item.kind == HOTKEY {
                    live.last().map_or(0.0, |&i| self.items[i].pos + 1.0)
                } else {
                    live.first().map_or(0.0, |&i| self.items[i].pos - 1.0)
                };
                items.push(Record {
                    id: item.id,
                    kind: item.kind,
                    label,
                    text,
                    batch: item.batch,
                    color: item.color,
                    pos,
                    pos_ms: now_ms,
                    updated_ms: now_ms,
                    deleted: false,
                    sync: None,
                    extra: Map::new(),
                });
            }
        }
        if let Some(i) = displaced {
            // The stored text moves to a new memo directly below. Neither
            // `sync` nor `extra` may exist twice.
            let mut order = live.clone();
            let k = live.iter().position(|&j| j == i).unwrap_or(0);
            let old = &self.items[i];
            let next = live.get(k + 1).map(|&j| self.items[j].pos);
            order.insert(k + 1, items.len());
            items.push(Record {
                id: uuid::Uuid::new_v4().to_string(),
                pos: next.map_or(old.pos + 1.0, |p| (old.pos + p) / 2.0),
                pos_ms: now_ms,
                sync: None,
                extra: Map::new(),
                ..old.clone()
            });
            place(&mut items, &order, now_ms);
        }
        self.commit(items)?;
        Ok(true)
    }

    /// Leaves a tombstone. An unknown or already deleted id is a no-op.
    pub fn remove(&mut self, id: &str, now_ms: u64) -> YmuxResult<bool> {
        self.writable()?;
        let Some(i) = self
            .items
            .iter()
            .position(|r| r.id == id && !r.deleted && known(&r.kind))
        else {
            return Ok(false);
        };
        let mut items = self.items.clone();
        bury(&mut items[i], now_ms);
        self.commit(items)?;
        Ok(true)
    }

    /// The live hotkey `id`, if it still asks about exactly what was shown.
    fn asking(&self, id: &str, seen: &Prev) -> Option<usize> {
        self.items
            .iter()
            .position(|r| r.id == id && !r.deleted && r.asks() && Prev::of(r) == *seen)
    }

    /// The owner takes what a phone wrote. `seen` is what they were shown:
    /// nothing else is accepted.
    pub fn accept(&mut self, id: &str, seen: &Prev, now_ms: u64) -> YmuxResult<bool> {
        self.writable()?;
        let Some(i) = self.asking(id, seen) else {
            return Ok(false);
        };
        let mut items = self.items.clone();
        // Later than the question, whatever this PC's clock says: an older
        // unmarked version answers nothing.
        items[i].updated_ms = later(items[i].updated_ms, now_ms);
        items[i].clear_ask();
        self.commit(items)?;
        Ok(true)
    }

    /// The owner puts the old command back, or removes a new one.
    pub fn reject(&mut self, id: &str, seen: &Prev, now_ms: u64) -> YmuxResult<bool> {
        self.writable()?;
        let Some(i) = self.asking(id, seen) else {
            return Ok(false);
        };
        let mut items = self.items.clone();
        let r = &mut items[i];
        match r.prev() {
            Some(p) => {
                r.label = p.label;
                r.text = p.text;
                r.batch = p.batch;
                r.updated_ms = later(r.updated_ms, now_ms);
                r.clear_ask();
            }
            None => bury(r, now_ms),
        }
        self.commit(items)?;
        Ok(true)
    }

    /// The live items of `kind` take the order of `ids`; those not named
    /// follow in their old order.
    pub fn reorder(&mut self, kind: &str, ids: &[String], now_ms: u64) -> YmuxResult<bool> {
        self.writable()?;
        if !known(kind) {
            return Err(error("unknown kind"));
        }
        let mut rest = ordered(&self.items, kind);
        let mut order = Vec::with_capacity(rest.len());
        for id in ids {
            if let Some(at) = rest.iter().position(|&i| self.items[i].id == *id) {
                order.push(rest.remove(at));
            }
        }
        order.extend(rest);

        let mut items = self.items.clone();
        let changed = place(&mut items, &order, now_ms);
        if changed {
            self.commit(items)?;
        }
        Ok(changed)
    }

    pub fn read_only(&self) -> bool {
        self.read_only
    }

    /// The file, for the copy taken before a first sync.
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn records(&self) -> &[Record] {
        &self.items
    }

    /// One commit for a sync change, none when `f` changes nothing. Returns
    /// whether what the page sees changed; only that raises `rev`.
    pub(crate) fn apply(&mut self, f: impl FnOnce(&mut Vec<Record>)) -> YmuxResult<bool> {
        self.writable()?;
        let mut items = self.items.clone();
        f(&mut items);
        if items == self.items {
            return Ok(false);
        }
        let seen = self.snapshot().items;
        let rev = self.rev;
        self.commit(items)?;
        let visible = self.snapshot().items != seen;
        if !visible {
            self.rev = rev;
        }
        Ok(visible)
    }

    pub(crate) fn handled(&self) -> &Handled {
        &self.handled
    }

    /// One commit for a phone's proposal: the change and the note that it was
    /// handled are written together.
    pub(crate) fn apply_handled<R>(
        &mut self,
        f: impl FnOnce(&mut Vec<Record>, &mut Handled) -> R,
    ) -> YmuxResult<(R, bool)> {
        self.writable()?;
        let mut items = self.items.clone();
        let old = self.handled.clone();
        let mut handled = old.clone();
        let out = f(&mut items, &mut handled);
        if items == self.items && handled == old {
            return Ok((out, false));
        }
        let seen = self.snapshot().items;
        let rev = self.rev;
        self.handled = handled;
        if let Err(e) = self.commit(items) {
            self.handled = old;
            return Err(e);
        }
        let visible = self.snapshot().items != seen;
        if !visible {
            self.rev = rev;
        }
        Ok((out, visible))
    }

    /// Forget what was agreed with a sync space, before joining another one or
    /// after leaving.
    pub fn clear_sync(&mut self) -> YmuxResult<()> {
        self.apply(|items| {
            for r in items {
                let live = (!r.deleted).then(|| r.sync.take()).flatten();
                r.sync = live.and_then(Agreed::left);
            }
        })?;
        Ok(())
    }

    fn writable(&self) -> YmuxResult<()> {
        if self.read_only {
            return Err(error("read-only, the file could not be read"));
        }
        Ok(())
    }

    /// Write first: a failed save leaves memory as it was.
    fn commit(&mut self, items: Vec<Record>) -> YmuxResult<()> {
        let disk = Disk {
            version: VERSION,
            items,
            handled: self.handled.clone(),
            extra: self.extra.clone(),
        };
        #[cfg(test)]
        if self.failing {
            return Err(error("save failed"));
        }
        #[cfg(test)]
        let on_disk = !self.path.as_os_str().is_empty();
        #[cfg(not(test))]
        let on_disk = true;
        if on_disk {
            let bytes = serde_json::to_vec_pretty(&disk)?;
            if let Some(parent) = self.path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            crate::durable::write_atomic(&self.path, &bytes)?;
        }
        self.items = disk.items;
        self.rev += 1;
        Ok(())
    }
}

/// Leaves a tombstone.
fn bury(r: &mut Record, now_ms: u64) {
    r.deleted = true;
    r.label.clear();
    r.text.clear();
    r.color.clear();
    r.clear_ask();
    r.updated_ms = later(r.updated_ms, now_ms);
}

/// `Ok(None)`: no file yet. The error never carries file content.
fn read(path: &Path) -> Result<Option<Disk>, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read: {}", e.kind())),
    };
    let at = |e: serde_json::Error| format!("unparsable at {}:{}", e.line(), e.column());
    // The version first: a newer file may have another shape.
    #[derive(Deserialize)]
    struct Head {
        version: u64,
    }
    let head: Head = serde_json::from_slice(&bytes).map_err(at)?;
    if head.version > VERSION {
        return Err(format!("version {} is newer", head.version));
    }
    serde_json::from_slice(&bytes).map(Some).map_err(at)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ymux-library-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("library.json")
    }

    fn id(n: u32) -> String {
        format!("00000000-0000-4000-8000-{n:012x}")
    }

    fn item(n: u32, kind: &str, text: &str) -> PutItem {
        PutItem {
            id: id(n),
            kind: kind.into(),
            label: String::new(),
            text: text.into(),
            batch: false,
            color: String::new(),
            base: None,
        }
    }

    fn edit(n: u32, text: &str, base: &str, color: &str) -> PutItem {
        PutItem {
            base: Some(base.into()),
            color: color.into(),
            ..item(n, "memo", text)
        }
    }

    fn texts(lib: &Library) -> Vec<String> {
        lib.snapshot().items.into_iter().map(|i| i.text).collect()
    }

    fn ids(lib: &Library) -> Vec<String> {
        lib.snapshot().items.into_iter().map(|i| i.id).collect()
    }

    fn stored(path: &Path) -> Value {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn new_hotkey_goes_last_new_memo_first_and_reload_agrees() {
        let path = temp();
        let mut lib = Library::load(&path);
        assert!(!lib.snapshot().read_only);
        assert!(!path.exists(), "load writes nothing");
        lib.put(item(1, "memo", "a"), 10).unwrap();
        lib.put(item(9, "hotkey", "x"), 10).unwrap();
        lib.put(item(2, "memo", "b"), 10).unwrap();
        lib.put(item(3, "hotkey", "y"), 10).unwrap();
        assert_eq!(ids(&lib), [id(9), id(3), id(2), id(1)]);
        assert_eq!(lib.snapshot().rev, 4);
        assert_eq!(ids(&Library::load(&path)), ids(&lib));
        assert_eq!(stored(&path)["version"], 1);
    }

    #[test]
    fn edit_keeps_place_and_same_content_changes_nothing() {
        let path = temp();
        let mut lib = Library::load(&path);
        lib.put(item(1, "hotkey", "a"), 100).unwrap();
        lib.put(item(2, "hotkey", "b"), 100).unwrap();
        assert!(!lib.put(item(1, "hotkey", "a"), 200).unwrap());
        assert_eq!(lib.snapshot().rev, 2);
        // A clock that went back still moves `updated_ms` forward.
        assert!(lib.put(item(1, "hotkey", "c"), 50).unwrap());
        assert_eq!(ids(&lib), [id(1), id(2)]);
        assert_eq!(lib.snapshot().items[0].updated_ms, 101);
        assert!(lib.put(item(1, "memo", "c"), 300).is_err());
    }

    #[test]
    fn remove_leaves_an_empty_tombstone_and_put_revives_it_in_place() {
        let path = temp();
        let mut lib = Library::load(&path);
        for n in 1..=3 {
            lib.put(item(n, "memo", "secret"), 10).unwrap();
        }
        assert!(lib.remove(&id(2), 20).unwrap());
        assert!(!lib.remove(&id(2), 30).unwrap());
        assert!(!lib.remove(&id(7), 30).unwrap());
        assert_eq!(lib.snapshot().rev, 4);
        assert_eq!(ids(&lib), [id(3), id(1)]);
        let tomb = stored(&path)["items"][1].clone();
        assert_eq!(tomb["deleted"], true);
        assert_eq!(tomb["text"], "");
        assert!(lib.put(item(2, "memo", "secret"), 40).unwrap());
        assert_eq!(ids(&lib), [id(3), id(2), id(1)]);
    }

    #[test]
    fn input_is_checked_cleaned_and_clipped_in_utf16_units() {
        let mut lib = Library::load(temp());
        let mut bad = item(1, "hotkey", "a");
        bad.id = "00000000-0000-4000-8000-00000000000A".into();
        assert!(lib.put(bad, 1).is_err());
        assert!(lib.put(item(1, "other", "a"), 1).is_err());
        assert!(lib.put(item(1, "hotkey", " \r\n\t"), 1).is_err());
        for color in ["Red", "a b", "abcdefghijklmnopq"] {
            let mut bad = item(1, "memo", "a");
            bad.color = color.into();
            assert!(lib.put(bad, 1).is_err(), "{color}");
        }
        assert_eq!(lib.snapshot().rev, 0);

        let mut it = item(1, "memo", "a\r\nb\rc\td\u{7}e\u{9b}");
        // 79 units, then a two-unit char that does not fit in the last one.
        it.label = format!("\n{}\u{1F600}z", "x".repeat(78));
        lib.put(it, 1).unwrap();
        let got = lib.snapshot().items.remove(0);
        assert_eq!(got.text, "a\nbc\tde");
        assert_eq!(got.label, format!(" {}", "x".repeat(78)));

        lib.put(item(2, "memo", &"\u{1F600}".repeat(MAX_TEXT)), 1)
            .unwrap();
        let text = lib.snapshot().items.remove(0).text;
        assert_eq!(text.encode_utf16().count(), MAX_TEXT);
    }

    #[test]
    fn limits_count_live_items_and_allow_edits() {
        let path = temp();
        let items: Vec<Value> = (0..MAX_HOTKEYS as u32)
            .map(|n| serde_json::json!({"id": id(n), "kind": "hotkey", "text": "a", "pos": n}))
            .collect();
        let file = serde_json::json!({"version": 1, "items": items});
        std::fs::write(&path, file.to_string()).unwrap();
        let mut lib = Library::load(&path);
        assert!(lib.put(item(999, "hotkey", "a"), 1).is_err());
        assert!(lib.put(item(999, "memo", "a"), 1).unwrap());
        assert!(lib.put(item(0, "hotkey", "edited"), 1).unwrap());
        lib.remove(&id(0), 2).unwrap();
        assert!(lib.put(item(998, "hotkey", "a"), 3).unwrap());
        assert!(lib.put(item(0, "hotkey", "a"), 4).is_err(), "revival adds");
    }

    #[test]
    fn a_conflicting_edit_keeps_both_texts() {
        let path = temp();
        let mut lib = Library::load(&path);
        lib.put(item(2, "memo", "last"), 10).unwrap();
        lib.put(item(1, "memo", "old"), 10).unwrap();
        lib.put(edit(1, "theirs", "old", "pink"), 20).unwrap();
        lib.put(edit(1, "mine", "old", "blue"), 30).unwrap();
        assert_eq!(lib.snapshot().rev, 4, "one commit");
        assert_eq!(texts(&lib), ["mine", "theirs", "last"]);
        let items = lib.snapshot().items;
        assert_eq!(items[0].id, id(1));
        let copy = &items[1];
        assert!(copy.id != id(1) && copy.id != id(2));
        assert_eq!((copy.color.as_str(), copy.updated_ms), ("pink", 20));
        assert_eq!(texts(&Library::load(&path)), texts(&lib));
    }

    #[test]
    fn no_copy_without_a_real_conflict() {
        let mut lib = Library::load(temp());
        lib.put(item(1, "memo", "a\nb"), 10).unwrap();
        // CRLF in the base, a colour-only change, and the same text twice.
        lib.put(edit(1, "c", "a\r\nb", ""), 20).unwrap();
        lib.put(edit(1, "a\nb", "a\nb", "pink"), 30).unwrap();
        assert_eq!(texts(&lib), ["c"]);
        assert_eq!(lib.snapshot().items[0].color, "pink");
        assert!(!lib.put(edit(1, "c", "stale", "pink"), 40).unwrap());
        // Undo of a removed memo.
        lib.remove(&id(1), 50).unwrap();
        lib.put(edit(1, "back", "c", ""), 60).unwrap();
        assert_eq!(texts(&lib), ["back"]);
    }

    #[test]
    fn a_conflict_copy_is_stored_at_the_limit() {
        let path = temp();
        // No `pos`: every item ties, and the copy must still land below.
        let items: Vec<Value> = (0..MAX_MEMOS as u32)
            .map(|n| {
                serde_json::json!({"id": id(n), "kind": "memo",
                "text": if n == 0 { "theirs" } else { "a" }})
            })
            .collect();
        let file = serde_json::json!({"version": 1, "items": items});
        std::fs::write(&path, file.to_string()).unwrap();
        let mut lib = Library::load(&path);
        assert!(lib.put(edit(0, "mine", "older", ""), 1).unwrap());
        assert_eq!(lib.snapshot().items.len(), MAX_MEMOS + 1);
        assert_eq!(texts(&lib)[..3], ["mine", "theirs", "a"]);
        assert!(lib.put(item(999, "memo", "new"), 2).is_err());
    }

    #[test]
    fn moving_one_item_changes_one_record() {
        let path = temp();
        // A file from before `pos_ms`.
        let items: Vec<Value> = (0..5)
            .map(|n| {
                serde_json::json!({"id": id(n), "kind": "hotkey", "text": "a",
                    "pos": n, "updated_ms": 7})
            })
            .collect();
        let file = serde_json::json!({"version": 1, "items": items});
        std::fs::write(&path, file.to_string()).unwrap();
        let mut lib = Library::load(&path);
        let order = [id(4), id(0), id(1), id(2), id(3)];
        assert!(lib.reorder("hotkey", &order, 50).unwrap());
        assert_eq!(ids(&lib), order);
        let out = stored(&path);
        for n in 0..5 {
            let r = &out["items"][n];
            let moved = n == 4;
            assert_eq!(r["pos"], if moved { -1.0 } else { n as f64 });
            assert_eq!(r["pos_ms"], if moved { 50 } else { 0 });
            assert_eq!(r["updated_ms"], 7);
        }
    }

    #[test]
    fn reorder_names_some_and_only_moved_items_are_touched() {
        let mut lib = Library::load(temp());
        for n in 1..=4 {
            lib.put(item(n, "hotkey", "a"), 10).unwrap();
        }
        lib.put(item(5, "memo", "m"), 10).unwrap();
        let order = [id(1), id(3), id(5), id(8), "junk".into(), id(3)];
        assert!(lib.reorder("hotkey", &order, 50).unwrap());
        assert_eq!(ids(&lib), [id(1), id(3), id(2), id(4), id(5)]);
        let stamps: Vec<u64> = lib.snapshot().items.iter().map(|i| i.updated_ms).collect();
        assert_eq!(stamps, [10; 5]);
        assert!(!lib.reorder("hotkey", &order, 60).unwrap());
        assert_eq!(lib.snapshot().rev, 6);
        assert!(lib.reorder("other", &order, 60).is_err());
    }

    #[test]
    fn unknown_fields_and_kinds_survive_a_rewrite() {
        let path = temp();
        let future = serde_json::json!({"id": "f1", "kind": "snippet", "lang": "sh"});
        let file = serde_json::json!({
            "version": 1,
            "device": "pc",
            "items": [future, {"id": id(1), "kind": "memo", "text": "a", "origin": {"n": 1}}],
        });
        std::fs::write(&path, file.to_string()).unwrap();
        let mut lib = Library::load(&path);
        assert_eq!(ids(&lib), [id(1)]);
        assert!(!lib.remove("f1", 5).unwrap());
        lib.put(item(1, "memo", "b"), 5).unwrap();
        let out = stored(&path);
        assert_eq!(out["device"], "pc");
        assert_eq!(out["items"][0]["lang"], "sh");
        assert_eq!(out["items"][0]["kind"], "snippet");
        assert_eq!(out["items"][1]["origin"]["n"], 1);
    }

    #[test]
    fn an_unreadable_or_newer_file_is_never_written() {
        for content in [
            "not json",
            r#"{"items":[]}"#,
            r#"{"version":2,"items":{"new":"shape"}}"#,
            r#"{"version":1,"items":[{"text":"no id"}]}"#,
        ] {
            let path = temp();
            std::fs::write(&path, content).unwrap();
            let mut lib = Library::load(&path);
            let snap = lib.snapshot();
            assert!(snap.read_only && snap.items.is_empty(), "{content}");
            assert!(lib.put(item(1, "memo", "a"), 1).is_err());
            assert!(lib.remove(&id(1), 1).is_err());
            assert!(lib.reorder("memo", &[], 1).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
        }
        // Not a file at all.
        let path = temp();
        std::fs::create_dir(&path).unwrap();
        assert!(Library::load(&path).snapshot().read_only);
    }

    #[test]
    fn sync_data_is_stored_without_raising_rev_and_never_copied() {
        let path = temp();
        let mut lib = Library::load(&path);
        lib.put(item(1, "memo", "a"), 1).unwrap();
        let agree = |items: &mut Vec<Record>| {
            items[0].sync = Some(Agreed {
                hash: "h".into(),
                ..Agreed::default()
            })
        };
        assert!(!lib.apply(agree).unwrap());
        assert!(!lib.apply(agree).unwrap());
        assert_eq!(lib.snapshot().rev, 1);
        assert_eq!(stored(&path)["items"][0]["sync"]["hash"], "h");
        lib.put(edit(1, "mine", "older", ""), 2).unwrap();
        let synced: Vec<bool> = lib.records().iter().map(|r| r.sync.is_some()).collect();
        assert_eq!(synced, [true, false]);
        lib.clear_sync().unwrap();
        assert_eq!(lib.snapshot().rev, 2);
        assert!(stored(&path)["items"][0].get("sync").is_none());
    }

    #[test]
    fn a_failed_save_changes_nothing() {
        let path = temp();
        let mut lib = Library::load(&path);
        lib.put(item(1, "memo", "a"), 1).unwrap();
        // A non-empty directory in the file's place: the rename fails.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("keep"), b"x").unwrap();
        assert!(lib.put(item(1, "memo", "b"), 2).is_err());
        assert!(lib.remove(&id(1), 2).is_err());
        let snap = lib.snapshot();
        assert_eq!((snap.rev, snap.items[0].text.as_str()), (1, "a"));
    }
}
