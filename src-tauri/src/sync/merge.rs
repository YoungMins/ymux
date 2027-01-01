//! What a local item and a server version of it become. Content is decided by
//! ancestry (PROTOCOL.md 9.2, `past`), never by the order the server showed the
//! versions in, so two PCs resolving the same pair reach the same result.

use std::collections::BTreeSet;

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::envelope::{content_hash, extra_hash, past_of, short_content, Remote, PAST};
use crate::library::{self, Agreed, Prev, Record, HOTKEY, MEMO};

/// A tombstone older than this is not uploaded again.
const TOMBSTONE_MS: u64 = 180 * 24 * 60 * 60 * 1000;

/// Only these items are synced; others stay as they are.
pub(crate) fn syncable(r: &Record) -> bool {
    library::known(&r.kind) && uuid::Uuid::parse_str(&r.id).is_ok_and(|u| u.to_string() == r.id)
}

pub(crate) fn old_tombstone(r: &Record, now: u64) -> bool {
    r.deleted && now.saturating_sub(r.updated_ms) > TOMBSTONE_MS
}

/// `r` as the server holds it under `hash`. The ancestry is not part of this.
pub(crate) fn agreed(r: &Record, hash: &str) -> Agreed {
    Agreed {
        hash: hash.to_string(),
        content: content_hash(r),
        extra: extra_hash(&r.extra),
        pos: r.pos,
        pos_ms: r.pos_ms,
        updated_ms: r.updated_ms,
        past: Vec::new(),
        old: Vec::new(),
        left_hash: String::new(),
        left_content: String::new(),
    }
}

/// Newest first from both lines, each content once, with room for the current
/// one, which is left out on the way to the server.
pub(crate) fn lineage(first: &[String], a: &[String], b: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let paired = (0..a.len().max(b.len())).flat_map(|i| [a.get(i), b.get(i)]);
    first
        .iter()
        .map(Some)
        .chain(paired)
        .flatten()
        .filter(|p| seen.insert(p.as_str()))
        .take(PAST + 1)
        .cloned()
        .collect()
}

pub(crate) fn needs_upload(r: &Record, a: Option<&Agreed>) -> bool {
    a.map_or(true, |a| {
        a.hash.is_empty()
            || a.content != content_hash(r)
            || a.extra != extra_hash(&r.extra)
            || a.pos_ms != r.pos_ms
            || a.pos != r.pos
    })
}

/// Folds the server version `s` into `items`. False when the local item of
/// that id is of another kind and is left alone.
pub(crate) fn merge(items: &mut Vec<Record>, s: &Remote, now: u64) -> bool {
    let theirs = &s.rec;
    let mut synced = agreed(theirs, &s.hash);
    let new = short_content(theirs);
    let Some(i) = items.iter().position(|r| r.id == theirs.id) else {
        synced.past = lineage(&[new], &s.past, &[]);
        items.push(Record {
            sync: Some(synced),
            ..theirs.clone()
        });
        return true;
    };
    let l = &items[i];
    if l.kind != theirs.kind {
        return false;
    }
    let (mine, past) = (short_content(l), past_of(l));
    let unchanged = l
        .sync
        .as_ref()
        .is_some_and(|a| a.content == content_hash(l));
    let later = (theirs.updated_ms, &synced.content) > (l.updated_ms, &content_hash(l));
    let mut loser = None;
    // Edited apart: neither version was made knowing the other.
    let mut conflict = false;
    let take = if mine == new {
        false
    } else {
        // Was each one made knowing the other?
        let ancestry = if edited_since_left(l, s, &new, &past) {
            (false, true)
        } else {
            (built_on(l, s, &mine), had(l, s, &new))
        };
        // The agreed words again, under a newer clock: made knowing `mine` only
        // as something older, so a change here is not theirs to drop.
        let again = l.sync.as_ref().is_some_and(|a| a.content == synced.content);
        match ancestry {
            (true, false) if !again => true,
            (false, true) => false,
            (true, true) => later,
            // A full list may have dropped the answer.
            _ if unchanged && (s.past.len() >= PAST || past.len() >= PAST) => l
                .sync
                .as_ref()
                .is_some_and(|a| theirs.updated_ms >= a.updated_ms),
            _ => {
                let (take, lost) = apart(l, theirs, later);
                loser = lost;
                conflict = true;
                take
            }
        }
    };
    // Whatever was chosen now stands for both lines, and heads the list.
    let head = if take {
        [new.clone(), mine.clone()]
    } else {
        [mine.clone(), new.clone()]
    };
    synced.past = lineage(&head, &past, &s.past);
    synced.old = l.sync.as_ref().map_or_else(Vec::new, |a| a.old.clone());
    synced.old.retain(|p| *p != new && !s.past.contains(p));

    let untouched = l
        .sync
        .as_ref()
        .map_or(true, |a| a.extra == extra_hash(&l.extra));
    let server_same = mine == new || l.sync.as_ref().is_some_and(|a| a.content == synced.content);
    let mark = mark_of(l, theirs, take, mine == new, conflict);
    let r = &mut items[i];
    if take || (untouched && server_same) {
        r.extra = theirs.extra.clone();
    }
    if take {
        r.label = theirs.label.clone();
        r.text = theirs.text.clone();
        r.batch = theirs.batch;
        r.color = theirs.color.clone();
        r.deleted = theirs.deleted;
        r.updated_ms = theirs.updated_ms;
    } else if mine == new {
        // Never back: another PC's same content (every delete looks alike)
        // may carry an older clock, and "both" is settled by time.
        r.updated_ms = r.updated_ms.max(theirs.updated_ms);
    }
    // Position, apart from content: the later move wins.
    if theirs.pos_ms >= r.pos_ms {
        r.pos = theirs.pos;
        r.pos_ms = theirs.pos_ms;
    }
    r.set_mark(mark);
    r.sync = Some(synced);
    if let Some(lost) = loser {
        add_copy(items, i, lost, now);
    }
    true
}

/// Two versions edited apart: whether `theirs` is taken, and the memo whose
/// text would otherwise be lost. An edit beats a delete.
pub(crate) fn apart(l: &Record, theirs: &Record, later: bool) -> (bool, Option<Record>) {
    if l.deleted || theirs.deleted {
        return (l.deleted && (!theirs.deleted || later), None);
    }
    let (won, lost) = if later { (theirs, l) } else { (l, theirs) };
    let differs = lost.text != won.text || lost.label != won.label;
    let copy = lost.kind == MEMO && differs && !lost.text.is_empty();
    (later, copy.then(|| lost.clone()))
}

/// Whether a phone's change still waits for the owner follows the content, not
/// the other unknown fields: a newer text must not lose the question because an
/// older one was answered elsewhere.
fn mark_of(
    l: &Record,
    theirs: &Record,
    take: bool,
    same: bool,
    conflict: bool,
) -> Map<String, Value> {
    if take {
        // A phone's text wins over one typed here without knowing of it:
        // that one is what putting back restores.
        if conflict && theirs.asks() && !l.asks() && !l.deleted {
            let mut asked = theirs.clone();
            let from = theirs.mark();
            let from = from.get("ask_from").and_then(Value::as_str);
            asked.set_ask(from.unwrap_or(""), Some(Prev::of(l)));
            return asked.mark();
        }
        return theirs.mark();
    }
    if same {
        // The same words, vouched for by one side, are answered, unless that
        // side is older than the question (an old copy, or a replay of one).
        return match (l.asks(), theirs.asks()) {
            (true, true) => theirs.mark(),
            (true, false) if theirs.updated_ms < l.updated_ms => l.mark(),
            (false, true) if l.updated_ms < theirs.updated_ms => theirs.mark(),
            _ => Map::new(),
        };
    }
    let mut mine = l.clone();
    let accepted = l.sync.as_ref().map_or(0, |a| a.updated_ms);
    // The version accepted elsewhere is now what putting back restores.
    if l.asks() && !theirs.asks() && !theirs.deleted && theirs.updated_ms >= accepted {
        let from = l
            .mark()
            .get("ask_from")
            .and_then(Value::as_str)
            .map(str::to_string);
        mine.set_ask(from.as_deref().unwrap_or(""), Some(Prev::of(theirs)));
    }
    mine.mark()
}

/// Is theirs the very version `l` was agreed with in a space since left, so
/// that anything different in `l` was done on top of it?
fn edited_since_left(l: &Record, s: &Remote, new: &str, past: &[String]) -> bool {
    let Some(a) = &l.sync else { return false };
    // The same words elsewhere count unless their past holds a version never
    // seen here: then they were put back, which is a change of its own.
    !l.deleted
        && (!a.left_hash.is_empty() && a.left_hash == s.hash
            || a.left_content.get(..8) == Some(new)
                && (s.rec.updated_ms == a.updated_ms || s.past.iter().all(|p| past.contains(p))))
}

/// Was their version made on top of the content `l` holds?
fn built_on(l: &Record, s: &Remote, mine: &str) -> bool {
    let at = |short: &str| s.past.iter().position(|p| p == short);
    let (Some(a), Some(found)) = (&l.sync, at(mine)) else {
        return false;
    };
    // Text put back after something else was sent looks like the older
    // version: only the last one sent, or agreed, counts.
    // Since sync was stopped the version agreed is the one kept then.
    let base = if a.content.is_empty() {
        &a.left_content
    } else {
        &a.content
    };
    let unchanged = *base == content_hash(l);
    if !a.past.first().map_or(unchanged, |sent| sent == mine) {
        return false;
    }
    // One sent since agreeing may never have arrived: their past then lists it
    // behind the agreed version, not ahead of it.
    unchanged
        || base
            .get(..8)
            .and_then(at)
            .map_or(true, |agreed| found < agreed)
}

/// Was `l` made on top of their version?
fn had(l: &Record, s: &Remote, new: &str) -> bool {
    let Some(a) = &l.sync else { return false };
    if a.old.iter().any(|p| p == new) || !past_of(l).iter().any(|p| p == new) {
        return false;
    }
    let content = content_hash(&s.rec);
    let agreed = a.content.get(..8);
    // A version newer than the agreed one, or built on it, that only matches
    // something older here is that text put back, unless this PC sent it since
    // (its answer was lost).
    // The same words as agreed are that version unless their clock moved on.
    let same = content == a.content;
    let put_back = if same || a.content.is_empty() {
        let fresh = if same {
            s.rec.updated_ms != a.updated_ms
        } else {
            !s.past.contains(&short_content(l))
        };
        // Put back once their past holds something that came later here.
        let mut since = a.past.iter().take_while(|p| *p != new);
        fresh && since.any(|p| s.past.contains(p))
    } else {
        s.rec.updated_ms > a.updated_ms || agreed.is_some_and(|g| s.past.iter().any(|p| p == g))
    };
    let at = |short: &str| a.past.iter().position(|p| p == short);
    !put_back || at(new) < agreed.and_then(at)
}

/// The id of the copy made of one losing version, the same on every PC.
fn copy_id(of: &str, lost: &Record) -> String {
    let d = Sha256::digest(format!(
        "ymux-sync-copy|{of}|{}|{}",
        content_hash(lost),
        lost.updated_ms
    ));
    let mut b = [0u8; 16];
    b.copy_from_slice(&d[..16]);
    uuid::Builder::from_random_bytes(b).into_uuid().to_string()
}

/// `lost` becomes a memo of its own directly below `items[winner]`.
pub(crate) fn add_copy(items: &mut Vec<Record>, winner: usize, lost: Record, now: u64) {
    let id = copy_id(&items[winner].id, &lost);
    // Already made, here or elsewhere, even if edited or deleted since.
    if items.iter().any(|r| r.id == id) {
        return;
    }
    let mut order = library::ordered(items, MEMO);
    let Some(k) = order.iter().position(|&j| j == winner) else {
        return;
    };
    let above = items[winner].pos;
    let below = order.get(k + 1).map(|&j| items[j].pos);
    order.insert(k + 1, items.len());
    items.push(Record {
        id,
        pos: below.map_or(above + 1.0, |p| (above + p) / 2.0),
        pos_ms: now,
        sync: None,
        extra: Map::new(),
        ..lost
    });
    library::place(items, &order, now);
}

/// Drops or marks what the server does not have; `gone` says which ids.
pub(crate) fn forget_missing(items: &mut Vec<Record>, gone: impl Fn(&str) -> bool, now: u64) {
    items.retain_mut(|r| {
        if !syncable(r) || !gone(&r.id) {
            return true;
        }
        let old = old_tombstone(r, now);
        match &mut r.sync {
            // Deleted before it was ever uploaded.
            None => !r.deleted,
            Some(_) if old => false,
            // Upload it again.
            Some(a) => {
                a.hash.clear();
                true
            }
        }
    });
}

/// The first merge with a space that already has items. Returns how many local
/// items turned out to be ones the space has.
pub(crate) fn join(items: &mut Vec<Record>, remotes: &[&Remote], now: u64) -> usize {
    items.retain(|r| !(library::known(&r.kind) && r.deleted));
    let there = |id: &str| remotes.iter().find(|s| s.rec.id == id);
    let mut used = BTreeSet::new();
    let mut merged = 0;
    for r in items.iter_mut() {
        r.sync = r.sync.take().and_then(Agreed::left);
        if let Some(s) = there(&r.id) {
            used.insert(s.rec.id.clone());
            merged += usize::from(content_hash(r) == content_hash(&s.rec));
            // The space's order wins.
            r.pos_ms = 0;
        }
    }
    items.retain(|l| {
        if !syncable(l) || there(&l.id).is_some() {
            return true;
        }
        let same = remotes.iter().find(|s| {
            let r = &s.rec;
            !r.deleted
                // One's own command is not swapped for one still waiting.
                && (!r.asks() || l.asks())
                && !used.contains(&r.id)
                && r.kind == l.kind
                && r.text == l.text
                && (l.kind != HOTKEY || (r.label == l.label && r.batch == l.batch))
        });
        let Some(same) = same else { return true };
        used.insert(same.rec.id.clone());
        merged += 1;
        false
    });
    // The rest goes after the space's items, in its own order.
    for kind in [HOTKEY, MEMO] {
        let mut last = remotes
            .iter()
            .filter(|s| !s.rec.deleted && s.rec.kind == kind)
            .map(|s| s.rec.pos)
            .max_by(f64::total_cmp);
        for i in library::ordered(items, kind) {
            if there(&items[i].id).is_some() {
                continue;
            }
            if let Some(p) = last {
                let r = &mut items[i];
                r.pos = p + 1.0;
                r.pos_ms = library::later(r.pos_ms, now);
                last = Some(r.pos);
            }
        }
    }
    for s in remotes {
        merge(items, s, now);
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "00000000-0000-4000-8000-000000000001";

    fn rec(text: &str, updated: u64) -> Record {
        Record {
            id: ID.into(),
            kind: MEMO.into(),
            label: String::new(),
            // "-" stands for a tombstone.
            text: text.replace('-', ""),
            batch: false,
            color: String::new(),
            pos: 0.0,
            pos_ms: 1,
            updated_ms: updated,
            deleted: text == "-",
            sync: None,
            extra: Map::new(),
        }
    }

    /// `texts` as a `past`.
    fn past(texts: &str) -> Vec<String> {
        let each = texts.split_whitespace();
        each.map(|t| short_content(&rec(t, 0))).collect()
    }

    fn remote(text: &str, updated: u64, before: &str) -> Remote {
        Remote {
            rec: rec(text, updated),
            past: past(before),
            hash: "s".into(),
        }
    }

    fn shown(r: &Record) -> String {
        if r.deleted {
            "-".into()
        } else {
            r.text.clone()
        }
    }

    /// Local (text, time), the agreed text, what came before the local one,
    /// the server's (text, time, past) -> (the id's text, the copy).
    type Row = (
        &'static str,
        (&'static str, u64),
        Option<&'static str>,
        &'static str,
        (&'static str, u64, &'static str),
        (&'static str, Option<&'static str>),
    );

    #[test]
    fn the_merge_table() {
        #[rustfmt::skip]
        let rows: &[Row] = &[
            ("equal",                  ("m", 7), Some("a"), "a",   ("m", 9, "a"),     ("m", None)),
            ("theirs built on mine",   ("a", 9), Some("a"), "",    ("b", 4, "a"),     ("b", None)),
            // Unsent text that looks like an ancestor of theirs: put back.
            ("unsent, looks older",    ("m", 9), Some("a"), "a",   ("s", 4, "m a"),   ("m", Some("s"))),
            ("put back, never stored",  ("a", 9), Some("b"), "a",   ("c", 7, "b a"),   ("a", Some("c"))),
            ("theirs puts text back",  ("c", 7), Some("b"), "a",   ("a", 9, "b"),     ("a", Some("c"))),
            ("sent, answer lost",      ("c", 9), Some("a"), "b",   ("b", 7, "a"),     ("c", None)),
            ("theirs is older",        ("m", 5), Some("m"), "a",   ("a", 4, ""),      ("m", None)),
            ("my delete, then older",  ("-", 5), Some("a"), "a",   ("a", 4, ""),      ("-", None)),
            ("each built on the other",("m", 7), Some("s"), "s",   ("s", 5, "m"),     ("m", None)),
            ("apart, mine later",      ("m", 9), Some("a"), "a",   ("s", 7, "a"),     ("m", Some("s"))),
            ("apart, theirs later",    ("m", 7), Some("a"), "a",   ("s", 9, "a"),     ("s", Some("m"))),
            ("hidden from the writer", ("v", 5), Some("v"), "a",   ("b", 9, "a"),     ("b", Some("v"))),
            ("never agreed",           ("m", 7), None,      "",    ("s", 9, ""),      ("s", Some("m"))),
            ("edit beats their delete",("m", 7), Some("a"), "a",   ("-", 9, "a"),     ("m", None)),
            ("edit beats my delete",   ("-", 9), Some("a"), "a",   ("s", 7, "a"),     ("s", None)),
        ];
        for &(name, local, base, before, server, want) in rows {
            let mut l = rec(local.0, local.1);
            l.sync = base.map(|b| Agreed {
                // "sent, answer lost": `before` was sent after the agreed one.
                past: if name == "sent, answer lost" || name == "put back, never stored" {
                    lineage(&past(before), &past(b), &[])
                } else {
                    lineage(&past(b), &past(before), &[])
                },
                ..agreed(&rec(b, 5), "a")
            });
            let mut items = vec![l];
            let s = remote(server.0, server.1, server.2);
            assert!(merge(&mut items, &s, 100));
            assert_eq!(shown(&items[0]), want.0, "{name}");
            assert_eq!(items.get(1).map(shown).as_deref(), want.1, "{name}");
            // The same pair again makes no second copy.
            let n = items.len();
            merge(&mut items, &s, 200);
            assert_eq!(items.len(), n, "{name}");
        }
    }

    #[test]
    fn a_full_past_falls_back_to_the_clock_and_copies_get_one_id() {
        let full: Vec<String> = (0..PAST).map(|n| format!("x{n:07}")).collect();
        for (updated, want) in [(6, "s"), (4, "a")] {
            let mut l = rec("a", 5);
            l.sync = Some(agreed(&l, "a"));
            let mut items = vec![l];
            let mut s = remote("s", updated, "");
            s.past = full.clone();
            merge(&mut items, &s, 100);
            assert_eq!((items.len(), shown(&items[0])), (1, want.into()));
        }
        // Two PCs holding the losing text.
        let copy = || {
            let mut items = vec![rec("m", 7)];
            merge(&mut items, &remote("s", 9, ""), 100);
            items.remove(1).id
        };
        assert_eq!(copy(), copy());
    }

    #[test]
    fn position_follows_the_later_move_and_a_hotkey_is_never_copied() {
        for (mine, theirs, want) in [(1, 2, 5.0), (3, 2, 0.0), (2, 2, 5.0)] {
            let mut l = rec("m", 9);
            l.kind = HOTKEY.into();
            l.pos_ms = mine;
            let mut items = vec![l];
            let mut s = remote("s", 7, "");
            s.rec.kind = HOTKEY.into();
            (s.rec.pos, s.rec.pos_ms) = (5.0, theirs);
            merge(&mut items, &s, 100);
            assert_eq!((items.len(), items[0].pos), (1, want));
            assert_eq!(items[0].text, "m");
        }
    }

    #[test]
    fn missing_items_are_uploaded_again_or_forgotten() {
        let now = TOMBSTONE_MS * 2;
        for (text, updated, was_synced, kept) in [
            ("a", 1, false, true),
            ("-", now, false, false),
            ("a", 1, true, true),
            ("-", now - 1, true, true),
            ("-", 1, true, false),
        ] {
            let mut r = rec(text, updated);
            r.sync = was_synced.then(|| agreed(&r, "h"));
            let mut items = vec![r];
            forget_missing(&mut items, |_| true, now);
            assert_eq!(items.len(), usize::from(kept), "{text} {updated}");
            assert!(items.iter().all(|r| needs_upload(r, r.sync.as_ref())));
        }
    }
}
