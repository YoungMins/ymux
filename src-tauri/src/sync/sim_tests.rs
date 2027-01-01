//! Several engines, each with its own library, against a small server that
//! follows PROTOCOL.md section 9.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use parking_lot::Mutex;
use serde_json::{json, Value};

use super::engine::{Engine, JoinError, Mode, Out, State};
use super::envelope::{content_hash, open, record_hash, seal, seal_payload, Keys};
use super::keys::{enter_string, space_id, SpaceKey};
use crate::library::{Library, PutItem, Record, MAX_HOTKEYS};
use crate::remote::keys::verify;

const ORIGIN: &str = "https://sync.test";
const DAY: u64 = 24 * 60 * 60 * 1000;

/// id -> (epoch, body).
type Records = BTreeMap<String, (u64, String)>;

#[derive(Default)]
struct Server {
    items: Records,
    /// Records whose `get` answers `storage`.
    damaged: BTreeSet<String>,
    /// Answer every `put` with this code.
    refuse_put: Option<&'static str>,
    /// Answer `put` with a hash that is not the body's.
    lie: bool,
    /// `put`s received, and those stored.
    asked: usize,
    puts: usize,
    /// Grants, proposals and answers of phones (`sim_tests/phones.rs`).
    phones: phones::Side,
}

struct Pc {
    name: String,
    lib: Mutex<Library>,
    engine: Engine,
    online: bool,
    entered: bool,
    up: VecDeque<String>,
    down: VecDeque<String>,
    /// This PC's clock minus the true time.
    skew: u64,
    /// False until a join is confirmed: what a restart resumes as.
    joined: bool,
    mode: Mode,
    /// The server shows this PC these instead: newer versions are hidden.
    lag: Option<Records>,
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        // splitmix64
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    fn chance(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
}

struct World {
    key: SpaceKey,
    keys: Keys,
    server: Server,
    pcs: Vec<Pc>,
    now: u64,
    rng: Rng,
    /// Percent of answers and of hints that are lost.
    loss: u64,
    serial: u64,
    /// Memo texts typed and not since edited or deleted by a PC showing them,
    /// each with the memo it was typed into.
    alive: BTreeMap<String, String>,
    /// Memos a user deleted.
    deleted: BTreeSet<String>,
    /// Memos that got a text from the small pool.
    pooled: BTreeSet<String>,
    /// Every edit or delete of a memo.
    over: Vec<Over>,
    /// Text typed -> the edits made over those very words the typist had not seen.
    unseen: BTreeMap<String, Vec<usize>>,
    /// Kept texts somebody is typing over: typed back unsent, kept again.
    parked: BTreeMap<String, (usize, String)>,
}

/// A user replaced `words` by `new` (short content hashes).
struct Over {
    id: String,
    words: String,
    new: String,
    by: usize,
    seen: BTreeSet<usize>,
}

const BY_PHONE: usize = usize::MAX;

impl World {
    fn new(seed: u64) -> Self {
        let key = SpaceKey::generate();
        World {
            keys: Keys::new(key.clone()),
            key,
            server: Server::default(),
            pcs: Vec::new(),
            now: 400 * DAY,
            rng: Rng(seed),
            loss: 0,
            serial: 0,
            alive: BTreeMap::new(),
            deleted: BTreeSet::new(),
            pooled: BTreeSet::new(),
            over: Vec::new(),
            unseen: BTreeMap::new(),
            parked: BTreeMap::new(),
        }
    }

    fn add(&mut self, mode: Mode, lib: Library, skew: u64) -> usize {
        let n = self.pcs.len();
        let name = format!("00000000-0000-4000-9000-{n:012x}");
        let lib = Mutex::new(lib);
        let engine = Engine::new(self.key.clone(), &name, mode, &lib);
        self.pcs.push(Pc {
            name,
            lib,
            engine,
            online: false,
            entered: false,
            up: VecDeque::new(),
            down: VecDeque::new(),
            skew,
            joined: mode != Mode::Join,
            mode,
            lag: None,
        });
        n
    }

    fn time(&self, i: usize) -> u64 {
        self.now + self.pcs[i].skew
    }

    fn collect(&mut self, i: usize) {
        let pc = &mut self.pcs[i];
        for out in pc.engine.drain() {
            if let Out::Send(text) = out {
                if pc.online {
                    pc.up.push_back(text);
                }
            }
        }
    }

    fn connect(&mut self, i: usize) {
        let now = self.time(i);
        let pc = &mut self.pcs[i];
        if !pc.online {
            pc.online = true;
            pc.engine.on_connect(ORIGIN, "nonce", true, now, &pc.lib);
        }
        self.collect(i);
    }

    /// The app dies and starts again: only the library is left.
    fn crash(&mut self, i: usize) {
        let pc = &mut self.pcs[i];
        pc.online = false;
        pc.entered = false;
        pc.up.clear();
        pc.down.clear();
        let mode = match (pc.joined, pc.mode) {
            (true, _) => Mode::Resume,
            (false, mode) => mode,
        };
        pc.engine = Engine::new(self.key.clone(), &pc.name, mode, &pc.lib);
        self.attach(i);
    }

    /// Sync is stopped on `i` and the code typed in again later.
    fn leave(&mut self, i: usize) {
        self.disconnect(i);
        let pc = &mut self.pcs[i];
        pc.lib.lock().failing = false;
        pc.lib.lock().clear_sync().unwrap();
        (pc.mode, pc.joined, pc.lag) = (Mode::Join, false, None);
        pc.engine = Engine::new(self.key.clone(), &pc.name, Mode::Join, &pc.lib);
    }

    /// `i` starts a new space from what it has; the others follow later.
    fn replace(&mut self, i: usize) {
        self.key = SpaceKey::generate();
        self.keys = Keys::new(self.key.clone());
        self.server.items.clear();
        for j in 0..self.pcs.len() {
            self.leave(j);
        }
        let pc = &mut self.pcs[i];
        (pc.mode, pc.joined) = (Mode::Create, true);
        pc.engine = Engine::new(self.key.clone(), &pc.name, Mode::Create, &pc.lib);
    }

    /// With everybody quiet, sync is stopped on `i`, a memo edited there and
    /// the code typed in again: nothing else changed, so there is no copy.
    fn leave_at_rest(&mut self, i: usize) {
        let loss = self.loss;
        self.settle();
        self.leave(i);
        let memos = |w: &World| {
            let mut items = w.pcs[i].lib.lock().snapshot().items;
            items.retain(|x| x.kind == "memo");
            items
        };
        let before = memos(self);
        if let Some(old) = before.get(self.rng.below(before.len().max(1))) {
            self.serial += 1;
            let text = format!("t{}", self.serial);
            self.alive.remove(&old.text);
            self.alive.insert(text.clone(), old.id.clone());
            self.put(i, item(&old.id, "memo", &text));
        }
        self.settle();
        assert_eq!(memos(self).len(), before.len(), "copy after a stopped edit");
        self.loss = loss;
    }

    fn confirm(&mut self, i: usize) {
        let now = self.time(i);
        let pc = &mut self.pcs[i];
        if pc.engine.preview(now, &pc.lib).is_some() && pc.engine.confirm(now, &pc.lib).is_ok() {
            pc.joined = true;
        }
        self.collect(i);
    }

    /// `ms` pass for `i`, with the server answering at once.
    fn pass(&mut self, i: usize, ms: u64) {
        for _ in 0..ms / 1000 {
            self.now += 1000;
            self.tick(i);
            while !self.pcs[i].up.is_empty() || !self.pcs[i].down.is_empty() {
                self.serve(i);
                self.receive(i);
            }
        }
    }

    /// Time passes until `i` uploads something; the server's answer is lost.
    fn pass_unanswered(&mut self, i: usize) {
        for _ in 0..10 {
            self.now += 1000;
            self.tick(i);
            while let Some(next) = self.pcs[i].up.front() {
                let put = next.contains(r#""k":"put""#);
                self.serve(i);
                if put {
                    self.pcs[i].down.clear();
                    return;
                }
                self.receive(i);
            }
        }
        panic!("nothing was uploaded");
    }

    fn disconnect(&mut self, i: usize) {
        let now = self.time(i);
        let pc = &mut self.pcs[i];
        if pc.online {
            pc.online = false;
            pc.entered = false;
            pc.up.clear();
            pc.down.clear();
            pc.engine.on_disconnect(now, &pc.lib);
        }
        self.collect(i);
    }

    fn tick(&mut self, i: usize) {
        let now = self.time(i);
        let pc = &mut self.pcs[i];
        pc.engine.on_tick(now, &pc.lib);
        self.collect(i);
    }

    /// The server takes one request of `i`; its answer may be lost.
    fn serve(&mut self, i: usize) {
        let Some(text) = self.pcs[i].up.pop_front() else {
            return;
        };
        let f: Value = serde_json::from_str(&text).unwrap();
        let answer = self.answer(i, &f);
        if !self.rng.chance(self.loss) {
            self.pcs[i].down.push_back(answer.to_string());
        }
    }

    fn answer(&mut self, i: usize, f: &Value) -> Value {
        let re = &f["re"];
        let no = |code: &str| json!({"t":"sync","k":"no","re":re,"code":code});
        let s = |k: &str| f[k].as_str().unwrap().to_string();
        let hash_of = |records: &Records, id: &str| {
            records
                .get(id)
                .map_or_else(String::new, |r| record_hash(&r.1))
        };
        let lag = self.pcs[i].lag.clone();
        let shown = &lag.unwrap_or_else(|| self.server.items.clone());
        match f["k"].as_str().unwrap() {
            "enter" => {
                let vk = s("vk");
                let signed = enter_string(&space_id(&vk), &self.pcs[i].name, ORIGIN, "nonce");
                assert!(verify(&vk, signed.as_bytes(), &s("sig")));
                assert_eq!(vk, self.keys.vk);
                self.pcs[i].entered = true;
                let fresh = shown.is_empty();
                json!({"t":"sync","k":"ok","re":re,"fresh":fresh,"pcs":[]})
            }
            _ if !self.pcs[i].entered => no("not_entered"),
            "index" => {
                let items: Vec<Value> = shown
                    .keys()
                    .map(|id| json!([id, hash_of(shown, id)]))
                    .collect();
                json!({"t":"sync","k":"index","re":re,"items":items})
            }
            "get" => {
                let ids: Vec<&str> = f["ids"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap())
                    .collect();
                assert!((1..=32).contains(&ids.len()));
                if ids.iter().any(|&id| self.server.damaged.contains(id)) {
                    return no("storage");
                }
                let mut items = Vec::new();
                let mut more = Vec::new();
                for id in ids {
                    let Some((e, body)) = shown.get(id) else {
                        continue;
                    };
                    if items.len() >= 3 {
                        more.push(id);
                    } else {
                        items.push(json!({"id":id,"e":e,"body":body}));
                    }
                }
                json!({"t":"sync","k":"items","re":re,"items":items,"more":more})
            }
            "put" => {
                self.server.asked += 1;
                let id = s("id");
                let current = hash_of(shown, &id);
                let conflict =
                    json!({"t":"sync","k":"no","re":re,"code":"conflict","hash":current});
                match self.server.refuse_put {
                    Some("conflict") => return conflict,
                    Some(code) => return no(code),
                    None if s("base") != current => return conflict,
                    None => {}
                }
                let record = (f["e"].as_u64().unwrap(), s("body"));
                if let Some(lag) = &mut self.pcs[i].lag {
                    lag.insert(id.clone(), record.clone());
                }
                self.server.items.insert(id.clone(), record);
                self.server.puts += 1;
                let hash = hash_of(&self.server.items, &id);
                for j in 0..self.pcs.len() {
                    let pc = &self.pcs[j];
                    if j != i && pc.entered && pc.lag.is_none() && !self.rng.chance(self.loss) {
                        let hint = json!({"t":"sync","k":"changed","id":id,"hash":hash});
                        self.pcs[j].down.push_back(hint.to_string());
                    }
                }
                let hash = if self.server.lie { "x".into() } else { hash };
                json!({"t":"sync","k":"ok","re":re,"hash":hash})
            }
            _ => self.phone_answer(i, f),
        }
    }

    fn receive(&mut self, i: usize) {
        let now = self.time(i);
        let pc = &mut self.pcs[i];
        if let Some(text) = pc.down.pop_front() {
            pc.engine.on_frame(&text, now, &pc.lib);
        }
        self.collect(i);
    }

    fn put(&mut self, i: usize, item: PutItem) {
        let now = self.time(i);
        let pc = &mut self.pcs[i];
        if pc.lib.lock().put(item, now).unwrap() {
            pc.engine.library_changed(now);
        }
    }

    fn remove(&mut self, i: usize, id: &str) {
        let now = self.time(i);
        let pc = &mut self.pcs[i];
        if pc.lib.lock().remove(id, now).unwrap() {
            pc.engine.library_changed(now);
        }
    }

    /// Somebody replaced those very words, unseen by whoever typed them again,
    /// and what the memo holds now was made of that.
    fn excused(&self, text: &str, id: &str) -> bool {
        let Some((now, past)) = self.short(0, id) else {
            return false;
        };
        let edits = self
            .unseen
            .get(text)
            .into_iter()
            .flatten()
            .map(|&n| &self.over[n]);
        edits
            .into_iter()
            .any(|o| o.new == now || past.contains(&o.new))
    }

    fn short(&self, i: usize, id: &str) -> Option<(String, Vec<String>)> {
        let lib = self.pcs[i].lib.lock();
        let r = lib.records().iter().find(|r| r.id == id)?;
        Some((
            super::envelope::short_content(r),
            r.sync.as_ref().map_or(vec![], |a| a.past.clone()),
        ))
    }

    /// What `i` shows of `id` now counts as seen there.
    fn look(&mut self, i: usize, id: &str) -> (String, Vec<String>) {
        let (now, past) = self.short(i, id).unwrap();
        for o in self.over.iter_mut().filter(|o| o.id == id) {
            let at = |h: &String| past.iter().position(|p| p == h);
            let known = at(&o.new).is_some_and(|n| at(&o.words).is_some_and(|w| n < w));
            if o.by == i || o.new == now || known {
                o.seen.insert(i);
            }
        }
        (now, past)
    }

    fn replaced(&mut self, by: usize, id: &str, words: String, past: &[String], new: String) {
        // Edits nobody was sent are one edit.
        let open = self
            .over
            .iter_mut()
            .rev()
            .find(|o| o.by == by && o.id == id);
        match open {
            Some(o) if by != BY_PHONE && o.new == words && past.first() != Some(&words) => {
                o.new = new
            }
            _ => self.over.push(Over {
                id: id.into(),
                words,
                new,
                by,
                seen: BTreeSet::new(),
            }),
        }
    }

    /// One random thing a user does on `i`.
    fn edit(&mut self, i: usize) {
        let failing = std::mem::take(&mut self.pcs[i].lib.lock().failing);
        let items = self.pcs[i].lib.lock().snapshot().items;
        let pick = (!items.is_empty()).then(|| items[self.rng.below(items.len())].clone());
        self.serial += 1;
        // Some come from a few words, so texts are put back and repeated.
        let pool = self.rng.chance(25);
        let text = if pool {
            format!("p{}", self.rng.below(4))
        } else {
            format!("t{}", self.serial)
        };
        match (self.rng.below(10), pick) {
            (0..=2, _) | (_, None) => {
                let memo = self.rng.chance(70);
                let id = format!("00000000-0000-4000-8000-{:012x}", self.serial);
                if memo && pool {
                    self.pooled.insert(id.clone());
                }
                if memo {
                    self.alive.insert(text.clone(), id.clone());
                }
                self.put(i, item(&id, if memo { "memo" } else { "hotkey" }, &text));
            }
            (3..=6, Some(old)) => {
                // Typing what is already there is no edit.
                let memo = old.kind == "memo" && old.text != text;
                if memo {
                    self.parked.remove(&old.text);
                    if self.alive.remove(&old.text).is_some() {
                        self.parked.insert(old.text.clone(), (i, old.id.clone()));
                    }
                }
                if old.kind == "memo" && pool {
                    self.pooled.insert(old.id.clone());
                }
                let (words, past) = self.look(i, &old.id);
                let same = self.pcs[i].lib.lock().records().iter().any(|r| {
                    let mut typed = r.clone();
                    typed.text = text.clone();
                    let typed = content_hash(&typed);
                    r.id == old.id
                        && r.sync.as_ref().is_some_and(|a| {
                            a.past
                                .first()
                                .map_or(a.content == typed, |sent| typed.starts_with(sent))
                        })
                });
                // No edit: kept only if it was before.
                if memo && (!same || self.parked.get(&text) == Some(&(i, old.id.clone()))) {
                    self.alive.insert(text.clone(), old.id.clone());
                }
                self.put(i, item(&old.id, &old.kind, &text));
                if memo {
                    let new = self.short(i, &old.id).unwrap().0;
                    let unseen = self.over.iter().enumerate().filter(|(_, o)| {
                        o.id == old.id && o.words == new && o.by != i && !o.seen.contains(&i)
                    });
                    let unseen = unseen.map(|(n, _)| n).collect();
                    self.unseen.insert(text, unseen);
                    self.replaced(i, &old.id, words, &past, new);
                }
            }
            (7, Some(old)) => {
                if old.kind == "memo" {
                    self.alive.remove(&old.text);
                    self.parked.remove(&old.text);
                }
                if old.kind == "memo" {
                    self.deleted.insert(old.id.clone());
                }
                let (words, past) = self.look(i, &old.id);
                self.remove(i, &old.id);
                if let Some((new, _)) = self.short(i, &old.id).filter(|_| old.kind == "memo") {
                    self.replaced(i, &old.id, words, &past, new);
                }
            }
            (_, Some(old)) => {
                let mut ids: Vec<String> = items
                    .iter()
                    .filter(|x| x.kind == old.kind)
                    .map(|x| x.id.clone())
                    .collect();
                let from = self.rng.below(ids.len());
                let moved = ids.remove(from);
                ids.insert(self.rng.below(ids.len() + 1), moved);
                let now = self.time(i);
                let pc = &mut self.pcs[i];
                if pc.lib.lock().reorder(&old.kind, &ids, now).unwrap() {
                    pc.engine.library_changed(now);
                }
            }
        }
        self.pcs[i].lib.lock().failing = failing;
    }

    /// `i` alone, online, until it has nothing more to say.
    fn drive(&mut self, i: usize) {
        self.connect(i);
        self.pass(i, 60_000);
    }

    /// Everybody online and well, nothing lost, until long after the last hint.
    fn settle(&mut self) {
        let loss = std::mem::take(&mut self.loss);
        for i in 0..self.pcs.len() {
            self.pcs[i].lib.lock().failing = false;
            if self.pcs[i].lag.take().is_some() {
                self.disconnect(i);
            }
            self.connect(i);
        }
        // Past the ten-minute index twice.
        for _ in 0..300 {
            self.now += 5000;
            for i in 0..self.pcs.len() {
                self.tick(i);
                for _ in 0..200 {
                    if self.pcs[i].up.is_empty() && self.pcs[i].down.is_empty() {
                        break;
                    }
                    self.serve(i);
                    self.receive(i);
                }
                self.confirm(i);
            }
        }
        self.loss = loss;
    }

    /// All copies equal to each other and to the server, and no more uploads.
    fn assert_rest(&mut self, what: &str) {
        let puts = self.server.puts;
        self.settle();
        assert_eq!(self.server.puts, puts, "{what}: still uploading");
        let shown = |pc: &Pc| {
            let mut items = pc.lib.lock().snapshot().items;
            items.iter_mut().for_each(|x| x.updated_ms = 0);
            items
        };
        let first = shown(&self.pcs[0]);
        let first_view: Vec<_> = first.iter().map(view).collect();
        for pc in &self.pcs {
            let got: Vec<_> = shown(pc).iter().map(view).collect();
            assert_eq!(got, first_view, "{what}: {}", pc.name);
            let status = pc.engine.status(&pc.lib);
            assert_eq!((status.state, status.waiting), (State::On, 0), "{what}");
        }
        let records: Vec<Record> = self.pcs[0].lib.lock().records().to_vec();
        let items = self.server.items.iter().filter(|(id, _)| *id != "space");
        for (id, (e, body)) in items {
            let there = open(&self.keys, id, *e as u32, body)
                .unwrap_or_else(|_| panic!("{what}: {id} does not open"));
            match records.iter().find(|r| r.id == *id) {
                Some(here) => assert_eq!(content_hash(here), content_hash(&there.rec), "{what}"),
                None => assert!(there.rec.deleted, "{what}: {id} is not on the PC"),
            }
        }
        for r in records.iter().filter(|r| !r.deleted) {
            assert!(self.server.items.contains_key(&r.id), "{what}: not stored");
        }
    }

    fn memo_texts(&self, i: usize) -> BTreeSet<String> {
        let items = self.pcs[i].lib.lock().snapshot().items;
        items
            .into_iter()
            .filter(|x| x.kind == "memo")
            .map(|x| x.text)
            .collect()
    }
}

fn view(x: &crate::library::Item) -> (String, String, String, String, bool) {
    (
        x.id.clone(),
        x.kind.clone(),
        x.label.clone(),
        x.text.clone(),
        x.batch,
    )
}

fn item(id: &str, kind: &str, text: &str) -> PutItem {
    PutItem {
        id: id.into(),
        kind: kind.into(),
        label: String::new(),
        text: text.into(),
        batch: false,
        color: String::new(),
        base: None,
    }
}

fn id(n: u32) -> String {
    format!("00000000-0000-4000-8000-{n:012x}")
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Honesty {
    Faithful,
    /// Put back to an earlier state at any moment.
    Restored,
    /// Shows one PC earlier versions for a while.
    Hiding,
    /// Faithful, while sync is stopped, joined again and replaced.
    Left,
}

/// Through lost answers and hints, disconnects, restarts, failed saves and
/// clocks being set, asserted at the end with everybody online and quiet: every
/// library shows the same items in the same order, they are what the server
/// holds and nobody uploads again. A memo text is *kept* when the latest thing
/// any user did with that very text was to type it (not to edit it away or
/// delete it), and it was not merely typed back to the version the PC agreed
/// on with nothing sent since (`parked`): every kept text is still in some memo,
/// unless somebody had replaced those very words unseen by whoever typed them
/// again (`excused`). Texts from the pool are
/// exempt where the server is not faithful: a version it hid that was built on
/// the same words cannot be told from one built on these. No text typed only
/// once is in two memos (one copy for one lost version), and a deleted memo
/// nobody typed into apart stays deleted, unless it got a pool text or sync was
/// left (a join forgets deletions).
fn random_run(seed: u64, server: Honesty, phone: bool) {
    let mut w = World::new(seed);
    let skews = [0, 100 * DAY, 30_000];
    let pcs = 2 + (seed % 2) as usize;
    for i in 0..pcs {
        let mode = if i == 0 { Mode::Create } else { Mode::Join };
        w.add(mode, Library::in_memory(), skews[(i + seed as usize) % 3]);
    }
    // Items made before the PC ever synced.
    for i in 1..pcs {
        for _ in 0..3 {
            w.edit(i);
        }
    }
    if phone {
        w.pair_phone(0);
    }
    w.connect(0);
    w.settle();
    w.loss = 8;
    let mut backup = w.server.items.clone();
    for _ in 0..800 {
        let i = w.rng.below(pcs);
        match w.rng.below(100) {
            0..=11 => w.edit(i),
            12..=13 => w.disconnect(i),
            14..=19 => w.connect(i),
            20..=48 => w.serve(i),
            49..=77 => w.receive(i),
            78..=92 => {
                w.now += 1 + w.rng.below(3000) as u64;
                w.tick(i);
            }
            93 => w.confirm(i),
            94 => w.crash(i),
            95 => {
                let failing = &mut w.pcs[i].lib.lock().failing;
                *failing = !*failing;
            }
            // The clock is set, up to a day either way.
            96 => {
                let skew = w.pcs[i].skew + w.rng.below(2 * DAY as usize) as u64;
                w.pcs[i].skew = skew.saturating_sub(DAY);
            }
            97 => backup = w.server.items.clone(),
            _ => match server {
                Honesty::Faithful if phone => w.phone_edit(),
                Honesty::Faithful => {}
                Honesty::Left if w.rng.chance(30) => w.leave(i),
                Honesty::Left if w.rng.chance(10) => w.replace(i),
                Honesty::Left if w.rng.chance(10) => w.leave_at_rest(i),
                Honesty::Left => {}
                Honesty::Restored if w.rng.chance(40) => {
                    w.server.items = backup.clone();
                    for j in 0..pcs {
                        w.disconnect(j);
                    }
                }
                Honesty::Restored => {}
                Honesty::Hiding => {
                    w.disconnect(i);
                    let hidden = w.pcs[i].lag.is_none();
                    w.pcs[i].lag = hidden.then(|| backup.clone());
                    w.connect(i);
                }
            },
        }
    }
    w.settle();
    let what = format!("seed {seed}, {server:?} server, phone {phone}");
    w.assert_rest(&what);
    let items = w.pcs[0].lib.lock().snapshot().items;
    let memos: Vec<_> = items.iter().filter(|x| x.kind == "memo").collect();
    let texts: BTreeSet<&String> = memos.iter().map(|x| &x.text).collect();
    let faithful = matches!(server, Honesty::Faithful | Honesty::Left);
    let lost: Vec<&String> = w
        .alive
        .iter()
        // A pool text is also exempt where a join folded its item into an
        // equal one: the id never reached the space.
        .filter(|(t, id)| {
            !texts.contains(t)
                && (t.starts_with('t') || (faithful && w.server.items.contains_key(*id)))
                && !w.excused(t, id)
        })
        .map(|(t, _)| t)
        .collect();
    assert!(lost.is_empty(), "{what}: lost {lost:?}");
    let once = memos.iter().filter(|m| m.text.starts_with('t'));
    let once: Vec<&String> = once.map(|m| &m.text).collect();
    let distinct: BTreeSet<&&String> = once.iter().collect();
    assert_eq!(distinct.len(), once.len(), "{what}: copied twice");
    let deleted = w.deleted.iter().filter(|_| server != Honesty::Left);
    for id in deleted.filter(|id| !w.pooled.contains(*id)) {
        if !w.alive.values().any(|typed_in| typed_in == id) {
            assert!(memos.iter().all(|m| m.id != *id), "{what}: {id} is back");
        }
    }
}

#[test]
fn random_histories_converge_and_keep_every_text() {
    for seed in 0..8 {
        use Honesty::{Faithful, Hiding, Left, Restored};
        for server in [Faithful, Restored, Hiding, Left] {
            random_run(seed, server, false);
        }
        random_run(seed, Honesty::Faithful, true);
    }
}

/// Two PCs in one space, both synced.
fn pair() -> World {
    let mut w = World::new(1);
    w.add(Mode::Create, Library::in_memory(), 0);
    w.connect(0);
    w.settle();
    w.add(Mode::Resume, Library::in_memory(), 0);
    w.settle();
    w
}

#[test]
fn typing_while_the_other_pcs_edit_arrives_keeps_both_texts() {
    let mut w = pair();
    w.put(0, item(&id(1), "memo", "start"));
    w.settle();
    w.put(0, item(&id(1), "memo", "from a"));
    w.now += 20_000;
    w.tick(0);
    while !w.pcs[0].up.is_empty() {
        w.serve(0);
        w.receive(0);
    }
    // B has the hint and asks; the user types before the answer is there.
    w.receive(1);
    w.serve(1);
    w.put(1, item(&id(1), "memo", "from b"));
    w.receive(1);
    w.settle();
    w.assert_rest("typing");
    let both: BTreeSet<String> = ["from a".into(), "from b".into()].into();
    assert_eq!(w.memo_texts(0), both);
}

#[test]
fn a_month_apart_makes_one_copy_for_each_real_conflict() {
    let mut w = pair();
    for n in 1..=3 {
        w.put(0, item(&id(n), "memo", &format!("m{n}")));
    }
    w.settle();
    w.disconnect(1);
    w.put(1, item(&id(1), "memo", "b1"));
    w.put(1, item(&id(2), "memo", "b2"));
    w.now += 30 * DAY;
    w.put(0, item(&id(1), "memo", "a1"));
    w.put(0, item(&id(3), "memo", "a3"));
    w.settle();
    w.assert_rest("month");
    let want: BTreeSet<String> = ["a1", "b1", "b2", "a3"].map(String::from).into();
    assert_eq!(w.memo_texts(1), want);
    assert_eq!(w.pcs[1].lib.lock().snapshot().items.len(), 4);
}

#[test]
fn a_restored_or_wiped_server_gets_todays_edits_back() {
    let mut w = pair();
    w.put(0, item(&id(1), "memo", "yesterday"));
    w.settle();
    let backup = w.server.items.clone();
    w.put(0, item(&id(1), "memo", "today"));
    w.put(1, item(&id(2), "memo", "new today"));
    w.settle();
    for (what, server) in [("restored", backup), ("wiped", BTreeMap::new())] {
        w.server.items = server;
        w.disconnect(0);
        w.disconnect(1);
        w.settle();
        w.assert_rest(what);
        assert_eq!(w.server.items.len(), 2, "{what}");
        let want: BTreeSet<String> = ["today", "new today"].map(String::from).into();
        assert_eq!(w.memo_texts(1), want, "{what}");
    }
}

#[test]
fn after_a_wipe_an_edit_is_not_a_conflict_with_the_other_pcs_old_copy() {
    let mut w = pair();
    w.put(0, item(&id(1), "memo", "base"));
    w.settle();
    w.disconnect(0);
    w.disconnect(1);
    w.server.items.clear();
    w.put(0, item(&id(1), "memo", "edited"));
    // Both read the index; PC 0 still waits for its typing to pause.
    for i in [0, 1] {
        w.connect(i);
        for _ in 0..2 {
            w.serve(i);
            w.receive(i);
        }
    }
    assert!(w.pcs[0].up.is_empty() && !w.pcs[1].up.is_empty());
    w.serve(1);
    w.settle();
    w.assert_rest("wipe then edit");
    assert_eq!(w.memo_texts(1), ["edited".to_string()].into());
}

#[test]
fn an_unclean_record_is_cleaned_once_and_both_pcs_come_to_rest() {
    let mut w = pair();
    let rec = Record {
        id: id(1),
        kind: "memo".into(),
        label: "a\u{7}b".into(),
        text: "x\r\ny".into(),
        batch: false,
        color: "NOT A COLOUR".into(),
        pos: 0.0,
        pos_ms: u64::MAX,
        updated_ms: u64::MAX,
        deleted: false,
        sync: None,
        extra: Default::default(),
    };
    let body = seal(&w.keys, 1, &rec, "another pc").unwrap();
    w.server.items.insert(id(1), (1, body));
    w.disconnect(0);
    w.disconnect(1);
    w.settle();
    assert_eq!(w.server.puts, 0);
    assert_eq!(w.memo_texts(0), ["x\ny".to_string()].into());
    for (i, text) in [(1, "from b"), (0, "from a")] {
        w.put(i, item(&id(1), "memo", text));
        w.settle();
        w.assert_rest(text);
        assert_eq!(w.memo_texts(1 - i), [text.to_string()].into());
    }
}

#[test]
fn joining_previews_then_merges_the_same_hotkey_into_one() {
    let mut w = World::new(2);
    let mut a = Library::in_memory();
    a.put(item(&id(1), "hotkey", "ls"), 10).unwrap();
    a.put(item(&id(2), "memo", "from a"), 10).unwrap();
    let mut b = Library::in_memory();
    b.put(item(&id(3), "hotkey", "ls"), 10).unwrap();
    b.put(item(&id(4), "hotkey", "pwd"), 10).unwrap();
    w.add(Mode::Create, a, 0);
    w.connect(0);
    w.settle();
    w.add(Mode::Join, b, 0);
    w.connect(1);
    let puts = w.server.puts;
    // Cut off with the records asked for: half a space is never offered.
    for _ in 0..2 {
        w.serve(1);
        w.receive(1);
    }
    assert!(w.pcs[1].up[0].contains(r#""k":"get""#));
    w.disconnect(1);
    let pc = &w.pcs[1];
    assert_eq!(pc.engine.preview(w.now, &pc.lib), None);
    w.connect(1);
    for _ in 0..10 {
        w.serve(1);
        w.receive(1);
        w.tick(1);
    }
    let now = w.time(1);
    let pc = &mut w.pcs[1];
    assert_eq!(pc.engine.status(&pc.lib).state, State::Confirm);
    let preview = pc.engine.preview(now, &pc.lib).unwrap();
    assert_eq!((preview.hotkeys, preview.memos, preview.merged), (2, 1, 1));
    assert!(!preview.over_limit && !preview.fresh);
    // Nothing written or sent before the user agrees.
    assert_eq!(
        (pc.lib.lock().snapshot().items.len(), w.server.puts),
        (2, puts)
    );
    assert_eq!(pc.engine.confirm(now, &pc.lib), Ok(preview));
    w.collect(1);
    w.settle();
    w.assert_rest("join");
    let texts: Vec<String> = w.pcs[0]
        .lib
        .lock()
        .snapshot()
        .items
        .into_iter()
        .map(|x| x.text)
        .collect();
    assert_eq!(texts, ["ls", "pwd", "from a"]);
}

#[test]
fn an_unreadable_library_deletes_nothing() {
    let mut w = pair();
    w.put(0, item(&id(1), "memo", "keep"));
    w.settle();
    let dir = std::env::temp_dir().join(format!("ymux-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("library.json"), "not json").unwrap();
    w.disconnect(1);
    w.pcs[1].lib = Mutex::new(Library::load(dir.join("library.json")));
    let puts = w.server.puts;
    w.connect(1);
    assert!(w.pcs[1].up.is_empty(), "not even enter");
    let status = w.pcs[1].engine.status(&w.pcs[1].lib);
    assert_eq!(
        (status.state, status.code),
        (State::Paused, Some("read_only"))
    );
    w.settle();
    assert_eq!((w.server.puts, w.server.items.len()), (puts, 1));
    assert_eq!(w.memo_texts(0), ["keep".to_string()].into());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn records_the_server_cannot_serve_or_take_are_left_and_counted() {
    let mut w = pair();
    for n in 1..=4 {
        w.put(0, item(&id(n), "memo", &format!("m{n}")));
    }
    w.settle();
    w.disconnect(1);
    w.put(0, item(&id(2), "memo", "a2"));
    w.put(0, item(&id(4), "memo", "a4"));
    w.drive(0);
    w.disconnect(0);
    // Unreadable on the server's disk, forged, and from a newer yMux: PC 1
    // holds another version of each.
    w.server.damaged.insert(id(2));
    w.server.items.get_mut(&id(3)).unwrap().1 = "AAAA".repeat(16);
    let newer = format!(r#"{{"v":2,"id":"{}"}}"#, id(4));
    let newer = seal_payload(&w.keys, &id(4), 1, newer).unwrap();
    w.server.items.insert(id(4), (1, newer));
    let (damaged, newer) = (
        w.server.items[&id(2)].clone(),
        w.server.items[&id(4)].clone(),
    );
    let puts = w.server.puts;
    w.put(1, item(&id(2), "memo", "b2"));
    w.put(1, item(&id(4), "memo", "b4"));
    w.drive(1);
    let status = w.pcs[1].engine.status(&w.pcs[1].lib);
    assert_eq!((status.unreadable, status.newer), (1, 1));
    assert_eq!(w.server.items[&id(2)], damaged, "not uploaded over");
    assert_eq!(w.server.items[&id(4)], newer, "not uploaded over");
    // The forged one was replaced, once.
    assert_eq!(w.server.puts, puts + 1);

    // A server that keeps refusing one item is not asked about it forever.
    for (n, refusal) in ["full", "storage", "conflict", "lie"].iter().enumerate() {
        let mut w = pair();
        w.server.lie = *refusal == "lie";
        w.server.refuse_put = (*refusal != "lie").then_some(*refusal);
        w.put(0, item(&id(n as u32), "memo", "kept back"));
        w.pass(0, 120_000);
        // Three tries at most for each index, and one may fall in here.
        assert!(
            (1..=6).contains(&w.server.asked),
            "{refusal}: {}",
            w.server.asked
        );
        // A lie still stored it, which the next index may already have shown.
        if *refusal != "lie" {
            let status = w.pcs[0].engine.status(&w.pcs[0].lib);
            assert_eq!(
                (status.code, status.waiting),
                (Some(*refusal), 1),
                "{refusal}"
            );
        }
        // Tried again with the next index, without reconnecting or editing.
        w.server.lie = false;
        w.server.refuse_put = None;
        w.pass(0, 11 * 60_000);
        let status = w.pcs[0].engine.status(&w.pcs[0].lib);
        assert_eq!((status.code, status.waiting), (None, 0), "{refusal}");
    }
}

#[test]
fn records_that_could_not_be_saved_are_saved_without_asking_again() {
    let mut w = pair();
    w.pcs[1].lib.lock().failing = true;
    w.put(0, item(&id(1), "memo", "arrives"));
    w.pass(0, 5000);
    w.pass(1, 5000);
    assert!(w.memo_texts(1).is_empty());
    w.pcs[1].lib.lock().failing = false;
    // Well inside the ten minutes between indexes.
    w.pass(1, 70_000);
    assert_eq!(w.memo_texts(1), ["arrives".to_string()].into());
}

#[test]
fn a_join_over_the_limit_writes_nothing_and_a_new_space_stays_flagged() {
    let mut w = World::new(3);
    let mut b = Library::in_memory();
    for n in 0..MAX_HOTKEYS as u32 {
        b.put(item(&id(n), "hotkey", &format!("b{n}")), 10).unwrap();
    }
    w.add(Mode::Join, b, 0);
    w.drive(0);
    // The code made an empty space; that is still said after a reconnect.
    w.disconnect(0);
    w.drive(0);
    let pc = &w.pcs[0];
    assert!(pc.engine.preview(w.now, &pc.lib).unwrap().fresh);
    // Another PC fills it with one more than fits.
    let mut a = Library::in_memory();
    a.put(item(&id(999), "hotkey", "a"), 10).unwrap();
    w.add(Mode::Resume, a, 0);
    w.drive(1);
    w.disconnect(0);
    w.drive(0);
    let now = w.now;
    let pc = &mut w.pcs[0];
    assert!(matches!(
        pc.engine.confirm(now, &pc.lib),
        Err(JoinError::TooMany(p)) if p.hotkeys == MAX_HOTKEYS + 1
    ));
    assert_eq!(pc.lib.lock().snapshot().items.len(), MAX_HOTKEYS);
}

#[test]
fn a_server_without_sync_and_a_silent_one() {
    let lib = Mutex::new(Library::in_memory());
    let mut engine = Engine::new(SpaceKey::generate(), "pc", Mode::Resume, &lib);
    engine.on_connect(ORIGIN, "n", false, 0, &lib);
    assert_eq!(engine.status(&lib).state, State::ServerTooOld);
    assert!(engine.drain().is_empty());
    let start = DAY;
    engine.on_connect(ORIGIN, "n", true, start, &lib);
    assert_eq!(engine.drain().len(), 1);
    // The 30 s are counted in ticks, so setting the clock back stops nothing.
    for from in [start, 0] {
        engine.on_tick(from, &lib);
        for step in 1..30 {
            engine.on_tick(from + step * 1000, &lib);
            assert!(engine.drain().is_empty(), "one request at a time");
        }
        engine.on_tick(from + 30_000, &lib);
        assert_eq!(engine.drain().len(), 1, "from {from}");
    }
}

#[test]
fn a_big_space_is_read_below_the_servers_rate_limit() {
    let lib = Mutex::new(Library::in_memory());
    let mut engine = Engine::new(SpaceKey::generate(), "pc", Mode::Resume, &lib);
    engine.on_connect(ORIGIN, "n", true, 0, &lib);
    let index: Vec<Value> = (0..4000).map(|n| json!([id(n), "h"])).collect();
    // Answers arrive at once, ids in neither list, for three seconds.
    let mut sent = 0;
    for now in (0..3000).step_by(200) {
        engine.on_tick(now, &lib);
        while let Some(Out::Send(text)) = engine.drain().pop() {
            sent += 1;
            let re = serde_json::from_str::<Value>(&text).unwrap()["re"].clone();
            let answer = match re.as_u64().unwrap() {
                1 => json!({"t":"sync","k":"ok","re":re}),
                2 => json!({"t":"sync","k":"index","re":re,"items":index}),
                _ => json!({"t":"sync","k":"items","re":re,"items":[],"more":[]}),
            };
            engine.on_frame(&answer.to_string(), now, &lib);
        }
    }
    // Burst 30, then one per 60 ms: inside the server's 40 and 20 a second.
    assert!((60..=30 + 3000 / 60).contains(&sent), "{sent}");
    assert_eq!(engine.status(&lib).state, State::Syncing);
}

#[test]
fn text_put_back_while_the_other_pc_writes_keeps_both_in_either_order() {
    for first in [0, 1] {
        let mut w = pair();
        w.put(0, item(&id(1), "memo", "a"));
        w.settle();
        w.put(0, item(&id(1), "memo", "b"));
        w.settle();
        w.disconnect(0);
        w.disconnect(1);
        w.put(0, item(&id(1), "memo", "a"));
        w.now += 1000;
        w.put(1, item(&id(1), "memo", "c"));
        w.drive(first);
        w.settle();
        w.assert_rest("put back");
        let want: BTreeSet<String> = ["a", "c"].map(String::from).into();
        assert_eq!(w.memo_texts(0), want, "{first} first");
    }
}

#[test]
fn text_put_back_after_an_unanswered_upload_is_not_lost() {
    let mut w = pair();
    w.put(0, item(&id(1), "memo", "a"));
    w.settle();
    // "b" is stored and its answer never arrives.
    w.put(0, item(&id(1), "memo", "b"));
    w.pass_unanswered(0);
    w.disconnect(0);
    w.put(0, item(&id(1), "memo", "a"));
    w.drive(1);
    assert_eq!(w.memo_texts(1), ["b".to_string()].into());
    w.put(1, item(&id(1), "memo", "c"));
    w.drive(1);
    w.settle();
    w.assert_rest("unanswered");
    let want: BTreeSet<String> = ["a", "c"].map(String::from).into();
    assert_eq!(w.memo_texts(0), want);
}

#[test]
fn an_edit_made_while_stopped_rejoins_without_a_copy() {
    let mut w = pair();
    w.put(0, item(&id(1), "memo", "x1"));
    w.settle();
    w.leave(1);
    w.put(1, item(&id(1), "memo", "x1 edited"));
    w.settle();
    w.assert_rest("stopped edit");
    assert_eq!(w.memo_texts(0), ["x1 edited".to_string()].into());

    // The same across a space replaced by a PC that was up to date.
    w.leave(1);
    w.put(1, item(&id(1), "memo", "x2"));
    w.replace(0);
    w.connect(0);
    w.pass(0, 10_000);
    w.settle();
    w.assert_rest("stopped edit, replaced");
    assert_eq!(w.memo_texts(0), ["x2".to_string()].into());

    // Put back in the space meanwhile: theirs is a change too.
    w.leave(1);
    w.put(1, item(&id(1), "memo", "mine"));
    w.put(0, item(&id(1), "memo", "y"));
    w.drive(0);
    w.put(0, item(&id(1), "memo", "x2"));
    w.settle();
    w.assert_rest("stopped edit, put back");
    let want: BTreeSet<String> = ["mine", "x2"].map(String::from).into();
    assert_eq!(w.memo_texts(0), want);
}

#[test]
fn a_pc_left_behind_rejoins_without_copies() {
    let mut w = pair();
    w.put(0, item(&id(1), "memo", "a"));
    w.settle();
    w.leave(1);
    w.put(0, item(&id(1), "memo", "b"));
    w.settle();
    assert_eq!(w.memo_texts(1), ["b".to_string()].into());
    // The same after the space was replaced.
    w.leave(1);
    w.put(0, item(&id(1), "memo", "c"));
    w.replace(0);
    w.connect(0);
    w.pass(0, 10_000);
    w.settle();
    w.assert_rest("replaced");
    assert_eq!(w.memo_texts(1), ["c".to_string()].into());
    // A late `ended` from the old space is not about the new one.
    let pc = &mut w.pcs[1];
    pc.engine = Engine::new(w.key.clone(), &pc.name, Mode::Join, &pc.lib);
    pc.engine.on_connect(ORIGIN, "nonce", true, w.now, &pc.lib);
    pc.engine
        .on_frame(r#"{"t":"sync","k":"ended"}"#, w.now, &pc.lib);
    assert_ne!(pc.engine.status(&pc.lib).state, State::Ended);
}

mod phones;
mod settings;

#[test]
fn a_text_put_back_survives_a_lost_answer_elsewhere() {
    // PC 1's B arrived, its answer did not; PC 0 puts A back over B.
    for (last, want) in [(Some("C"), &["A", "C"][..]), (None, &["A"][..])] {
        let mut w = pair();
        w.put(0, item(&id(1), "memo", "A"));
        w.settle();
        w.put(1, item(&id(1), "memo", "B"));
        w.pass_unanswered(1);
        w.disconnect(1);
        w.drive(0);
        w.put(0, item(&id(1), "memo", "A"));
        w.drive(0);
        match last {
            Some(text) => w.put(1, item(&id(1), "memo", text)),
            None => w.remove(1, &id(1)),
        }
        w.settle();
        w.assert_rest("put back elsewhere");
        assert_eq!(
            w.memo_texts(0),
            want.iter().map(|t| t.to_string()).collect()
        );
    }
}

#[test]
fn a_text_put_back_here_survives_a_stop() {
    // Sent, never stored, then sync is stopped and joined again.
    let mut w = pair();
    w.put(0, item(&id(1), "memo", "A"));
    w.settle();
    w.put(1, item(&id(1), "memo", "B"));
    w.settle();
    w.put(1, item(&id(1), "memo", "A"));
    let stored = w.server.items.clone();
    w.pass_unanswered(1);
    w.server.items = stored;
    w.leave(1);
    w.put(0, item(&id(1), "memo", "C"));
    w.drive(0);
    w.settle();
    w.assert_rest("put back, stopped");
    assert_eq!(w.memo_texts(0), ["A", "C"].map(String::from).into());
}

#[test]
fn a_text_put_back_on_both_sides_keeps_both() {
    // PC 0 retypes the agreed A after X; PC 1, unaware, puts B back.
    let mut w = pair();
    for text in ["B", "A"] {
        w.put(0, item(&id(1), "memo", text));
        w.settle();
    }
    for text in ["X", "A"] {
        w.put(0, item(&id(1), "memo", text));
        w.drive(0);
    }
    w.pcs[1].down.clear(); // the hints are lost
    w.put(1, item(&id(1), "memo", "B"));
    w.settle();
    w.assert_rest("put back on both sides");
    assert_eq!(w.memo_texts(0), ["A", "B"].map(String::from).into());
}
