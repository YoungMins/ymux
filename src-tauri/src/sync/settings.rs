//! Display settings that follow the owner's PCs (PROTOCOL.md 9.2, record
//! `settings`, epoch 0): what is stored in `<config>/sync-settings.json` and how
//! the page's reports and the server's record are merged. The page owns
//! `Config`, so a value from the server waits here (`applied: false`) until the
//! page reports it back.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The settings this build reports and applies.
pub const KEYS: [&str; 13] = [
    "appearance",
    "notify_on_bell",
    "bottom_anchor",
    "canvas_minimap",
    "canvas_bg",
    "canvas_grid",
    "canvas_grid_color",
    "canvas_shadow",
    "default_layout_mode",
    "chat_color_user",
    "chat_color_agent",
    "chat_color_command",
    "chat_color_code",
];
const VERSION: u64 = 1;
const MAX_KEYS: usize = 64;
const MAX_KEY: usize = 64;
const MAX_VALUE: usize = 200;

pub type Values = BTreeMap<String, Value>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Stamped {
    pub v: Value,
    pub ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    #[serde(flatten)]
    set: Stamped,
    /// The page's `Config` is known to hold it.
    applied: bool,
}

/// The payload of the record.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Record {
    v: u64,
    id: String,
    kind: String,
    #[serde(default)]
    pub values: BTreeMap<String, Stamped>,
    #[serde(default)]
    by: String,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Saved {
    version: u64,
    on: bool,
    /// Not met the space yet: its values win over this PC's.
    fresh: bool,
    /// The server version last merged or written; "" for none.
    hash: String,
    /// The server does not have what is here.
    dirty: bool,
    #[serde(default)]
    values: BTreeMap<String, Entry>,
    /// Unknown fields of the record.
    #[serde(default)]
    extra: Map<String, Value>,
}

impl Default for Saved {
    fn default() -> Self {
        Saved {
            version: VERSION,
            on: true,
            fresh: true,
            hash: String::new(),
            dirty: false,
            values: BTreeMap::new(),
            extra: Map::new(),
        }
    }
}

pub struct Store {
    path: PathBuf,
    saved: Saved,
    /// What the page last reported while `fresh`; not written.
    held: Values,
    /// The file is unreadable or from a newer yMux: left as it is.
    paused: bool,
}

fn fits(key: &str, v: &Value) -> bool {
    !key.is_empty() && key.len() <= MAX_KEY && v.to_string().len() <= MAX_VALUE
}

/// The record in a verified payload. `Err(true)`: from a newer yMux or beyond
/// the limits, to be left alone; `Err(false)`: nonsense.
pub fn parse(payload: &str) -> Result<Record, bool> {
    #[derive(Deserialize)]
    struct Head {
        v: u64,
    }
    let head: Head = serde_json::from_str(payload).map_err(|_| false)?;
    if head.v > VERSION {
        return Err(true);
    }
    let r: Record = serde_json::from_str(payload).map_err(|_| false)?;
    if r.id != "settings" || r.kind != "settings" {
        return Err(false);
    }
    if r.values.len() > MAX_KEYS || !r.values.iter().all(|(k, s)| fits(k, &s.v)) {
        return Err(true);
    }
    Ok(r)
}

impl Store {
    pub fn load(path: PathBuf) -> Self {
        let (saved, paused) = match std::fs::read(&path) {
            Err(e) => (Saved::default(), e.kind() != std::io::ErrorKind::NotFound),
            Ok(bytes) => match serde_json::from_slice::<Saved>(&bytes) {
                Ok(s) if s.version <= VERSION => (s, false),
                _ => (Saved::default(), true),
            },
        };
        Store {
            path,
            saved,
            held: Values::new(),
            paused,
        }
    }

    fn write(&self) {
        if self.paused {
            return;
        }
        let written = serde_json::to_vec(&self.saved)
            .map_err(std::io::Error::other)
            .and_then(|b| crate::durable::write_atomic(&self.path, &b));
        if let Err(e) = written {
            tracing::warn!(error = %e.kind(), "sync: settings could not be written");
        }
    }

    /// The switch, or `None` when the file cannot be used.
    pub fn switch(&self) -> Option<bool> {
        (!self.paused).then_some(self.saved.on)
    }

    pub fn active(&self) -> bool {
        self.switch() == Some(true)
    }

    /// Forget what was agreed with a space; the switch stays.
    pub fn clear(&mut self) {
        self.held.clear();
        let s = &self.saved;
        if s.fresh && s.values.is_empty() && s.hash.is_empty() {
            return;
        }
        self.saved = Saved {
            on: s.on,
            ..Saved::default()
        };
        self.write();
    }

    /// Turning it on again is like joining.
    pub fn set_on(&mut self, on: bool) {
        if self.paused || on == self.saved.on {
            return;
        }
        self.held.clear();
        self.saved = Saved {
            on,
            ..Saved::default()
        };
        self.write();
    }

    /// The page says its `Config` holds these (all of [`KEYS`], or one it just
    /// applied). Nothing while switched off.
    pub fn report(&mut self, values: Values, now: u64) {
        if !self.active() {
            return;
        }
        let known = values
            .into_iter()
            .filter(|(k, v)| KEYS.contains(&k.as_str()) && fits(k, v));
        if self.saved.fresh {
            self.held.extend(known);
            return;
        }
        let mut changed = false;
        for (k, v) in known {
            let room = self.saved.values.len() < MAX_KEYS;
            match self.saved.values.get_mut(&k) {
                Some(e) if e.set.v == v => {
                    changed |= !e.applied;
                    e.applied = true;
                }
                // Still waiting to be applied: it wins.
                Some(e) if !e.applied => {}
                Some(e) => {
                    // Later than what this PC saw, whatever its clock says.
                    let ms = now.max(e.set.ms.saturating_add(1));
                    e.set = Stamped { v, ms };
                    (self.saved.dirty, changed) = (true, true);
                }
                None if room => {
                    let set = Stamped { v, ms: now };
                    self.saved.values.insert(k, Entry { set, applied: true });
                    (self.saved.dirty, changed) = (true, true);
                }
                None => {}
            }
        }
        if changed {
            self.write();
        }
    }

    /// What the page has yet to apply.
    pub fn pending(&self) -> Values {
        let waiting = self.saved.values.iter();
        waiting
            .filter(|(k, e)| !e.applied && KEYS.contains(&k.as_str()))
            .map(|(k, e)| (k.clone(), e.set.v.clone()))
            .collect()
    }

    pub fn hash(&self) -> &str {
        &self.saved.hash
    }

    pub fn dirty(&self) -> bool {
        !self.saved.fresh && self.saved.dirty
    }

    /// A verified server version.
    pub fn merge(&mut self, remote: Record, hash: String, now: u64) {
        // Switched off while it was on its way.
        if !self.active() {
            return;
        }
        let joining = std::mem::replace(&mut self.saved.fresh, false);
        let held = std::mem::take(&mut self.held);
        for (k, set) in &remote.values {
            let old = self.saved.values.get(k);
            let take = old.map_or(true, |e| {
                (set.ms, set.v.to_string()) > (e.set.ms, e.set.v.to_string())
            });
            if take {
                let applied = match old {
                    Some(e) => e.applied && e.set.v == set.v,
                    None => held.get(k) == Some(&set.v),
                };
                let set = set.clone();
                self.saved.values.insert(k.clone(), Entry { set, applied });
            }
        }
        if joining {
            // Keys the space does not have are added.
            self.add(held, now);
        }
        // A key the record lacks, or an older value of one, goes up.
        let mine = &self.saved.values;
        let ahead = mine.len() != remote.values.len()
            || mine
                .iter()
                .any(|(k, e)| remote.values.get(k) != Some(&e.set));
        self.saved.dirty = ahead;
        self.saved.extra.extend(remote.extra);
        self.saved.hash = hash;
        self.write();
    }

    fn add(&mut self, held: Values, now: u64) {
        for (k, v) in held {
            if self.saved.values.len() < MAX_KEYS {
                let set = Stamped { v, ms: now };
                let e = Entry { set, applied: true };
                self.saved.values.entry(k).or_insert(e);
            }
        }
    }

    /// The server has no record: this PC's values are the first version, or
    /// go up again.
    pub fn missing(&mut self, now: u64) {
        if self.saved.fresh {
            if self.held.is_empty() {
                return;
            }
            self.saved.fresh = false;
            let held = std::mem::take(&mut self.held);
            self.add(held, now);
        } else if self.saved.hash.is_empty() {
            return;
        }
        self.saved.hash.clear();
        self.saved.dirty = !self.saved.values.is_empty();
        self.write();
    }

    /// The record to upload, and what of it counts as its content.
    pub fn record(&self, by: &str) -> (Record, Option<String>) {
        let values = self.saved.values.iter();
        let r = Record {
            v: VERSION,
            id: "settings".into(),
            kind: "settings".into(),
            values: values.map(|(k, e)| (k.clone(), e.set.clone())).collect(),
            by: by.to_string(),
            extra: self.saved.extra.clone(),
        };
        let payload = serde_json::to_string(&r).ok();
        (r, payload)
    }

    /// `sent` is on the server as `hash`.
    pub fn acked(&mut self, sent: &Record, hash: String) {
        // Off, or off and on again, since it was sent.
        if !self.active() || self.saved.fresh {
            return;
        }
        let mine = &self.saved.values;
        // An edit made while it was out stays to be sent.
        self.saved.dirty = mine.len() != sent.values.len()
            || mine.iter().any(|(k, e)| sent.values.get(k) != Some(&e.set));
        self.saved.hash = hash;
        self.write();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn one(key: &str, v: Value) -> Values {
        Values::from([(key.to_string(), v)])
    }

    fn remote(values: Value) -> Record {
        let p = json!({"v":1,"id":"settings","kind":"settings","values":values,"z":1});
        parse(&p.to_string()).unwrap()
    }

    #[test]
    fn reports_and_server_versions_merge_key_by_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sync-settings.json");
        let mut s = Store::load(path.clone());
        let held = |s: &Store, k: &str| s.saved.values[k].set.clone();
        let at = |v: &str, ms| Stamped { v: json!(v), ms };

        s.report(one("appearance", json!("dark")), 10);
        s.missing(100);
        assert_eq!((held(&s, "appearance"), s.dirty()), (at("dark", 100), true));

        // A local edit is stamped later than what was seen, even by a slow clock.
        s.report(one("appearance", json!("light")), 5);
        assert_eq!(held(&s, "appearance"), at("light", 101));

        // A later version waits for the page, which may still say the old value.
        let r = json!({"appearance":{"v":"system","ms":200},"later_key":{"v":1,"ms":1}});
        s.merge(remote(r), "h1".into(), 300);
        assert_eq!(s.pending(), one("appearance", json!("system")));
        s.report(one("appearance", json!("light")), 400);
        assert_eq!(held(&s, "appearance"), at("system", 200));
        assert!(!s.dirty());
        s.report(one("appearance", json!("system")), 401);
        assert!(s.pending().is_empty() && !s.dirty());

        // Tie: the greater JSON text; the loser goes up again.
        let tie =
            |v: &str| remote(json!({"appearance":{"v":v,"ms":200},"later_key":{"v":1,"ms":1}}));
        s.merge(tie("light"), "h2".into(), 500);
        assert_eq!(
            (held(&s, "appearance"), s.dirty()),
            (at("system", 200), true)
        );

        // Unknown keys and fields go back; the file survives a restart.
        let s = Store::load(path);
        let sent: Value = serde_json::from_str(&s.record("me").1.unwrap()).unwrap();
        assert_eq!(
            (&sent["values"]["later_key"]["v"], &sent["z"]),
            (&json!(1), &json!(1))
        );
    }

    #[test]
    fn a_file_or_record_this_build_cannot_use_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sync-settings.json");
        std::fs::write(&path, br#"{"version":2}"#).unwrap();
        let mut s = Store::load(path.clone());
        s.set_on(false);
        s.clear();
        assert_eq!(s.switch(), None);
        assert_eq!(std::fs::read(&path).unwrap(), br#"{"version":2}"#);

        let long = json!({"v":1,"id":"settings","kind":"settings",
            "values":{"x":{"v":"a".repeat(MAX_VALUE),"ms":1}}});
        assert!(matches!(parse(&long.to_string()), Err(true)));
        assert!(matches!(parse(r#"{"v":9}"#), Err(true)));
        assert!(matches!(parse("[]"), Err(false)));
    }
}
