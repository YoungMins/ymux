//! A library item as a sealed, signed server record (PROTOCOL.md section 9.2).
//! What comes in is untrusted even when the signature holds, and is cleaned
//! here before anything compares or stores it.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::keys::{space_id, SpaceKey};
use crate::library::{self, Record, HOTKEY, MAX_COLOR, MAX_LABEL, MAX_TEXT};
use crate::remote::keys::{b64u, verify, Keypair};

/// The payload version this build reads and writes.
const VERSION: u64 = 1;
/// The longest `past` a record carries.
pub(crate) const PAST: usize = 64;
/// Epoch 0 is for `settings`; hotkeys and memos use this one and up.
pub const EPOCH: u32 = 1;

#[derive(Serialize, Deserialize)]
struct Payload {
    v: u64,
    id: String,
    kind: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    batch: bool,
    #[serde(default)]
    color: String,
    #[serde(default)]
    pos: f64,
    #[serde(default)]
    pos_ms: u64,
    #[serde(default)]
    updated_ms: u64,
    #[serde(default)]
    deleted: bool,
    #[serde(default)]
    by: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    past: Vec<String>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize)]
struct Inner {
    p: String,
    s: String,
}

/// A verified server record.
#[derive(Clone)]
pub struct Remote {
    pub(crate) rec: Record,
    /// The contents it replaced.
    pub(crate) past: Vec<String>,
    pub(crate) hash: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejected {
    /// Does not open, verify or make sense.
    Bad,
    /// From a newer yMux: left alone.
    Newer,
    /// The server could not read it: left alone.
    Unreadable,
}

fn short_hash(bytes: impl AsRef<[u8]>) -> String {
    b64u(&Sha256::digest(bytes.as_ref())[..16])
}

/// The version token of a record body.
pub fn record_hash(body: &str) -> String {
    short_hash(body)
}

pub(crate) fn content_hash(r: &Record) -> String {
    let flag = |b: bool| if b { "1" } else { "0" };
    let mut bytes = Vec::new();
    for part in [
        r.kind.as_str(),
        &r.label,
        &r.text,
        flag(r.batch),
        &r.color,
        flag(r.deleted),
    ] {
        bytes.extend_from_slice(&(part.len() as u32).to_le_bytes());
        bytes.extend_from_slice(part.as_bytes());
    }
    short_hash(bytes)
}

/// A content hash as `past` spells it.
pub(crate) fn short_content(r: &Record) -> String {
    content_hash(r)[..8].to_string()
}

/// The ancestry of what `r` holds now.
pub(crate) fn past_of(r: &Record) -> Vec<String> {
    let mine = short_content(r);
    let all = r.sync.iter().flat_map(|a| &a.past);
    all.filter(|&p| *p != mine).take(PAST).cloned().collect()
}

/// Hash of the unknown fields, whatever order they are in; empty for none.
pub(crate) fn extra_hash(extra: &Map<String, Value>) -> String {
    fn sorted(v: &Value) -> Value {
        match v {
            Value::Object(m) => {
                let mut keys: Vec<&String> = m.keys().collect();
                keys.sort();
                Value::Object(keys.iter().map(|&k| (k.clone(), sorted(&m[k]))).collect())
            }
            Value::Array(a) => Value::Array(a.iter().map(sorted).collect()),
            v => v.clone(),
        }
    }
    if extra.is_empty() {
        return String::new();
    }
    short_hash(sorted(&Value::Object(extra.clone())).to_string())
}

/// The space key with what every record needs of it, derived once.
pub struct Keys {
    pub(crate) key: SpaceKey,
    pub(crate) write: Keypair,
    pub(crate) vk: String,
    pub(crate) space: String,
}

impl Keys {
    pub fn new(key: SpaceKey) -> Self {
        let write = key.write_key();
        let vk = write.public_b64u();
        Keys {
            space: space_id(&vk),
            key,
            write,
            vk,
        }
    }
}

fn aad(space: &str, id: &str, e: u32) -> String {
    format!("ymux-sync-v1|item|{space}|{id}|{e}")
}

/// The body that stores `r`.
pub(crate) fn seal(keys: &Keys, e: u32, r: &Record, by: &str) -> Option<String> {
    let p = serde_json::to_string(&Payload {
        v: VERSION,
        id: r.id.clone(),
        kind: r.kind.clone(),
        label: r.label.clone(),
        text: r.text.clone(),
        batch: r.batch,
        color: r.color.clone(),
        pos: r.pos,
        pos_ms: r.pos_ms,
        updated_ms: r.updated_ms,
        deleted: r.deleted,
        by: by.to_string(),
        past: past_of(r),
        extra: r.extra.clone(),
    })
    .ok()?;
    seal_payload(keys, &r.id, e, p)
}

pub(crate) fn seal_payload(keys: &Keys, id: &str, e: u32, p: String) -> Option<String> {
    let aad = aad(&keys.space, id, e);
    let s = keys.write.sign(format!("{aad}|{p}").as_bytes());
    let plain = serde_json::to_vec(&Inner { p, s }).ok()?;
    keys.key.read_key(e).seal(&aad, &plain)
}

/// The payload of a record that opens and verifies.
pub(crate) fn open_payload(keys: &Keys, id: &str, e: u32, body: &str) -> Option<String> {
    let aad = aad(&keys.space, id, e);
    let plain = keys.key.read_key(e).open(&aad, body)?;
    let inner: Inner = serde_json::from_slice(&plain).ok()?;
    verify(&keys.vk, format!("{aad}|{}", inner.p).as_bytes(), &inner.s).then_some(inner.p)
}

/// Opens, verifies and cleans the record `id` was answered with.
pub fn open(keys: &Keys, id: &str, e: u32, body: &str) -> Result<Remote, Rejected> {
    let aad = aad(&keys.space, id, e);
    let plain = keys.key.read_key(e).open(&aad, body).ok_or(Rejected::Bad)?;
    let inner: Inner = serde_json::from_slice(&plain).map_err(|_| Rejected::Bad)?;
    if !verify(&keys.vk, format!("{aad}|{}", inner.p).as_bytes(), &inner.s) {
        return Err(Rejected::Bad);
    }
    // The version first: a newer payload may have another shape.
    #[derive(Deserialize)]
    struct Head {
        v: u64,
    }
    let head: Head = serde_json::from_str(&inner.p).map_err(|_| Rejected::Bad)?;
    if head.v > VERSION {
        return Err(Rejected::Newer);
    }
    let p: Payload = serde_json::from_str(&inner.p).map_err(|_| Rejected::Bad)?;
    if p.id != id || e < EPOCH {
        return Err(Rejected::Bad);
    }
    // Longer than this version keeps: cutting it would lose text.
    let units = |s: &str| s.replace("\r\n", "\n").encode_utf16().count();
    if !library::known(&p.kind) || units(&p.label) > MAX_LABEL || units(&p.text) > MAX_TEXT {
        return Err(Rejected::Newer);
    }
    // The cleaners are idempotent, and what is agreed is hashed after them, so
    // a record they change is not uploaded back for that.
    let label = library::clean_label(&p.label);
    let text = library::clean_text(&p.text);
    if p.kind == HOTKEY && !p.deleted && text.trim().is_empty() {
        return Err(Rejected::Bad);
    }
    let color_ok = p.color.len() <= MAX_COLOR && p.color.bytes().all(|b| b.is_ascii_lowercase());
    let mut extra = p.extra;
    // The library's own field: it must not come from outside, or twice.
    extra.remove("sync");
    Ok(Remote {
        rec: Record {
            id: p.id,
            kind: p.kind,
            label,
            text,
            batch: p.batch,
            color: if color_ok { p.color } else { String::new() },
            pos: p.pos,
            // Not clamped: what is agreed must be what was sent.
            pos_ms: p.pos_ms,
            updated_ms: p.updated_ms,
            deleted: p.deleted,
            sync: None,
            extra,
        },
        past: p.past.into_iter().take(PAST).collect(),
        hash: record_hash(body),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "00000000-0000-4000-8000-000000000001";

    fn payload(over: &str) -> String {
        format!(r#"{{"v":1,"id":"{ID}","kind":"memo","text":"t"{over}}}"#)
    }

    fn body(keys: &Keys, p: &str) -> String {
        seal_payload(keys, ID, EPOCH, p.to_string()).unwrap()
    }

    #[test]
    fn only_a_matching_signed_record_opens_and_it_comes_out_clean() {
        let key = Keys::new(SpaceKey::generate());
        let good = body(&key, &payload(r#","label":"a\nb","sync":{"x":1},"z":2"#));
        let got = open(&key, ID, EPOCH, &good).unwrap();
        assert_eq!(
            (got.rec.label.as_str(), got.rec.text.as_str()),
            ("a b", "t")
        );
        assert_eq!(got.rec.extra.keys().collect::<Vec<_>>(), ["z"]);
        assert_eq!(got.hash, record_hash(&good));

        let bad = |id: &str, e: u32, b: &str| open(&key, id, e, b).err();
        let other = "00000000-0000-4000-8000-000000000002";
        assert_eq!(bad(other, EPOCH, &good), Some(Rejected::Bad));
        assert_eq!(bad(ID, 2, &good), Some(Rejected::Bad));
        assert_eq!(
            open(&Keys::new(SpaceKey::generate()), ID, EPOCH, &good).err(),
            Some(Rejected::Bad)
        );
        // Sealed by someone who can read but not write.
        let aad = aad(&key.space, ID, EPOCH);
        let forged = serde_json::to_vec(&Inner {
            p: payload(""),
            s: SpaceKey::generate().write_key().sign(b"x"),
        })
        .unwrap();
        let forged = key.key.read_key(EPOCH).seal(&aad, &forged).unwrap();
        assert_eq!(bad(ID, EPOCH, &forged), Some(Rejected::Bad));

        for (p, want) in [
            (r#"{"v":2,"id":7}"#.to_string(), Rejected::Newer),
            (payload(r#","kind":"snippet""#), Rejected::Bad),
            (payload("").replace("memo", "snippet"), Rejected::Newer),
            (payload("").replace(ID, other), Rejected::Bad),
        ] {
            assert_eq!(bad(ID, EPOCH, &body(&key, &p)), Some(want), "{p}");
        }
    }
}
