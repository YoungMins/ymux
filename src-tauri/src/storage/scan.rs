//! One pass over every root: totals, workspace sizes and the deletable items.
//! Only per-item aggregates are kept; deleting walks again.
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::walk::{self, Found};
use super::{classify, Guard, Item, Kind, OwnerCache, RootKind, Roots, Shape, Tool, DAY_SECS};

/// A temp item with more repositories than this is not looked through.
const MAX_REPOS: usize = 16;

/// A workspace and the folders its panels start in. `name` is what comes back
/// for it in the scan: the commands pass its id, which the page labels.
#[derive(Debug, Clone, Default)]
pub struct WorkspaceFolders {
    pub name: String,
    pub folders: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    /// Opaque, new with every scan. The page never sends a path.
    pub id: String,
    /// The conversation entry that holds this one.
    pub parent: Option<String>,
    pub tool: Tool,
    pub kind: Kind,
    pub size: u64,
    pub files: u64,
    pub newest_ms: u64,
    /// For display: a conversation's folder; a temp item's own folder name.
    pub label: String,
    /// A temp item: the project its session ran in.
    pub from: String,
    /// A conversation or its parts: the conversation's title, "" when none.
    pub title: String,
    pub session: String,
    pub workspaces: Vec<String>,
    /// Why it may not be deleted.
    pub protected: Option<&'static str>,
    /// Holds a git repository with work that is nowhere else.
    pub has_work: bool,
}

/// Where an entry is; kept by the backend.
#[derive(Debug, Clone)]
pub struct Target {
    pub root: PathBuf,
    pub item: Item,
}

#[derive(Debug, Clone, Serialize)]
pub struct KindTotal {
    pub tool: Tool,
    pub kind: Kind,
    pub bytes: u64,
    pub files: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkspaceTotal {
    /// Workspaces sharing the folder; empty = other folders.
    pub names: Vec<String>,
    pub bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Scan {
    pub scanned_at_ms: u64,
    pub total: u64,
    /// Places that could not be read (so the totals are low).
    pub unreadable: u64,
    pub kinds: Vec<KindTotal>,
    pub workspaces: Vec<WorkspaceTotal>,
    pub entries: Vec<Entry>,
    /// Only the totals are in yet.
    pub partial: bool,
    #[serde(skip)]
    pub targets: HashMap<String, Target>,
}

pub struct ScanInput<'a> {
    pub roots: &'a Roots,
    pub guard: &'a Guard,
    pub workspaces: &'a [WorkspaceFolders],
    pub owners: &'a mut OwnerCache,
    /// Does the repository in this folder hold work (`git::holds_work`)?
    pub work: &'a dyn Fn(&Path) -> bool,
    /// Called once, with the totals, before the items are worked out.
    pub on_totals: &'a dyn Fn(&Scan),
}

/// What one walk learned about an item.
#[derive(Debug, Default)]
pub(super) struct Facts {
    pub size: u64,
    pub files: u64,
    pub newest: u64,
    pub oldest: Option<u64>,
    pub unreadable: bool,
    /// A `memory` folder inside: never deleted.
    pub memory: bool,
    pub repos: Vec<(PathBuf, bool)>,
}

impl Facts {
    pub fn add(&mut self, size: u64, mtime: u64) {
        self.size += size;
        self.files += 1;
        self.newest = self.newest.max(mtime);
        self.oldest = Some(self.oldest.map_or(mtime, |old| old.min(mtime)));
    }

    pub fn has_work(&self, work: &dyn Fn(&Path) -> bool) -> bool {
        self.repos.len() > MAX_REPOS || self.repos.iter().any(|(dir, bare)| *bare || work(dir))
    }
}

/// A Claude transcript: where, its size and time, and whose it is.
pub(super) struct Transcript {
    pub path: PathBuf,
    pub len: u64,
    pub mtime: u64,
    /// The conversation it belongs to.
    pub owner: Option<String>,
    /// It is the conversation's own file.
    pub main: bool,
}

/// An item's identity: root, group, name and shape.
type ItemKey = (usize, String, String, u8);

#[derive(Default)]
struct Walked {
    items: BTreeMap<ItemKey, (PathBuf, Item, Facts)>,
    kinds: BTreeMap<(u8, Kind), (u64, u64)>,
    transcripts: Vec<Transcript>,
    /// A transcript folder could not be read.
    transcripts_missed: bool,
    /// Conversations that have their own file: its place in `transcripts`.
    mains: BTreeMap<(usize, String, String), usize>,
    rollouts: Vec<(PathBuf, u64)>,
    unreadable: u64,
}

const TOOLS: [Tool; 3] = [Tool::Claude, Tool::Codex, Tool::Agy];

fn tool_of(kind: RootKind) -> u8 {
    match kind {
        RootKind::Claude | RootKind::Temp => 0,
        RootKind::Codex => 1,
        RootKind::Agy => 2,
    }
}

fn shape_order(shape: Shape) -> u8 {
    match shape {
        Shape::Conversation => 0,
        Shape::Subagents => 1,
        Shape::ToolResults => 2,
        Shape::TempTask => 3,
        Shape::TempShared => 4,
    }
}

/// Bytes below a temp item that have another name: deleting these frees
/// nothing. One handle per file, so only for what could be deleted.
fn linked_bytes(root: &Path, item: &Item) -> u64 {
    let mut bytes = 0;
    walk::walk(root, &item.dir_parts(), &mut |found| {
        if let Found::File { path, size, .. } = found {
            if crate::attach::link_count(&path).is_some_and(|n| n > 1) {
                bytes += size;
            }
        }
    });
    bytes
}

/// The items holding a file: its own and, for a conversation's parts, the
/// conversation.
fn holders(item: &Item) -> Vec<Item> {
    let mut out = vec![item.clone()];
    if matches!(item.shape, Shape::Subagents | Shape::ToolResults) {
        out.push(Item {
            shape: Shape::Conversation,
            ..item.clone()
        });
    }
    out
}

impl Walked {
    fn facts(&mut self, root_index: usize, root: &Path, item: Item) -> &mut Facts {
        let key = (
            root_index,
            item.group.clone(),
            item.name.clone(),
            shape_order(item.shape),
        );
        &mut self
            .items
            .entry(key)
            .or_insert_with(|| (root.to_path_buf(), item, Facts::default()))
            .2
    }

    fn root(&mut self, index: usize, kind: RootKind, root: &Path) {
        walk::walk(root, &[], &mut |found| {
            let (parts, below) = match &found {
                Found::File { parts, .. } | Found::Link { parts } => (*parts, false),
                Found::Unreadable { parts } | Found::Repo { parts, .. } => (*parts, true),
            };
            let mut names: Vec<&str> = parts.iter().map(String::as_str).collect();
            if below {
                // Classify as a file inside that folder.
                names.push("_");
            }
            let class = classify(kind, &names);
            let memory = names.contains(&"memory");
            match found {
                Found::File {
                    path, size, mtime, ..
                } => {
                    let total = self.kinds.entry((tool_of(kind), class.kind)).or_default();
                    total.0 += size;
                    total.1 += 1;
                    for item in class.item.iter().flat_map(holders) {
                        let facts = self.facts(index, root, item);
                        facts.add(size, mtime);
                        facts.memory |= memory && kind == RootKind::Claude;
                    }
                    let jsonl = names.last().is_some_and(|n| n.ends_with(".jsonl"));
                    if kind == RootKind::Claude && jsonl && names.first() == Some(&"projects") {
                        let main = names.len() == 3 && class.item.is_some();
                        let owner = class.item.as_ref().map(|i| i.name.clone());
                        if let (true, Some(item)) = (main, &class.item) {
                            self.mains.insert(
                                (index, item.group.clone(), item.name.clone()),
                                self.transcripts.len(),
                            );
                        }
                        self.transcripts.push(Transcript {
                            path,
                            len: size,
                            mtime,
                            owner,
                            main,
                        });
                    } else if class.kind == Kind::CodexConversations {
                        self.rollouts.push((path, size));
                    }
                }
                Found::Link { .. } => {}
                Found::Unreadable { .. } => {
                    self.unreadable += 1;
                    // Only where transcripts are (or the root itself).
                    self.transcripts_missed |=
                        kind == RootKind::Claude && (parts.is_empty() || parts[0] == "projects");
                    for item in class.item.iter().flat_map(holders) {
                        self.facts(index, root, item).unreadable = true;
                    }
                }
                Found::Repo { path, bare, .. } => {
                    for item in class.item.iter().flat_map(holders) {
                        self.facts(index, root, item)
                            .repos
                            .push((path.clone(), bare));
                    }
                }
            }
        });
    }
}

/// Every Claude transcript below `claude`, for the delete path.
pub(super) fn transcripts(claude: &[PathBuf]) -> (Vec<Transcript>, bool) {
    let mut walked = Walked::default();
    for root in claude {
        walked.root(0, RootKind::Claude, root);
    }
    (walked.transcripts, walked.transcripts_missed)
}

/// When a folder was made; 0 (search everything) where that is not known.
fn created_secs(dir: &Path) -> u64 {
    std::fs::symlink_metadata(dir)
        .and_then(|m| m.created())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs())
}

/// Digits of shared temp folders -> sessions, and whether some transcript
/// could not be searched. Those last written before `since` are left out.
pub(super) fn shared_owners(
    transcripts: &[Transcript],
    since: u64,
    cache: &mut OwnerCache,
) -> (HashMap<String, BTreeSet<String>>, bool) {
    let wanted = || {
        transcripts
            .iter()
            .filter(move |t| t.owner.is_some() && t.mtime >= since)
    };
    cache.warm(
        &wanted()
            .map(|t| (t.path.as_path(), t.len, t.mtime))
            .collect::<Vec<_>>(),
    );
    let mut owners: HashMap<String, BTreeSet<String>> = HashMap::new();
    let mut missed = false;
    for t in wanted() {
        let Some(owner) = &t.owner else { continue };
        match cache.mentions(&t.path, t.len, t.mtime) {
            Some(digits) => {
                for d in digits {
                    owners.entry(d.clone()).or_default().insert(owner.clone());
                }
            }
            None => missed = true,
        }
    }
    (owners, missed)
}

/// The workspaces whose panel folder holds `cwd`, the closest folder winning.
fn workspaces_of(cwd: &str, workspaces: &[WorkspaceFolders]) -> Vec<String> {
    let best = workspaces
        .iter()
        .flat_map(|w| &w.folders)
        .filter(|f| !f.is_empty() && crate::fsx::is_within(f, cwd))
        .max_by_key(|f| ypath::comparison_key(f).len());
    let Some(best) = best else { return Vec::new() };
    workspaces
        .iter()
        .filter(|w| w.folders.iter().any(|f| ypath::same_path(f, best)))
        .map(|w| w.name.clone())
        .collect()
}

fn claude_cwd(path: &Path) -> Option<String> {
    let head = crate::agent_scan_disk::read_head(path, crate::agent_scan_disk::MAX_HEAD_LINES)?;
    crate::agent_scan_disk::parse_claude_head(&head).cwd
}

fn codex_cwd(path: &Path) -> Option<String> {
    if path.extension()? != "jsonl" {
        return None;
    }
    let head = crate::agent_scan_disk::read_head(path, 1)?;
    crate::agent_scan_disk::parse_codex_meta(head.lines().next()?).map(|m| m.cwd)
}

/// The newest write of an item, counting its sessions' own conversation files:
/// old parts of a conversation in use are in use too. 0 stays "no age".
pub(super) fn with_conversation(newest: u64, mains: impl Iterator<Item = u64>) -> u64 {
    if newest == 0 {
        return 0;
    }
    mains.fold(newest, u64::max)
}

/// Only the bytes on disk, for the size warning: no guard, no git, no
/// transcript is opened.
pub fn total(roots: &Roots) -> u64 {
    walk_all(roots).kinds.values().map(|(bytes, _)| bytes).sum()
}

fn walk_all(roots: &Roots) -> Walked {
    let mut walked = Walked::default();
    let all = [
        (RootKind::Claude, &roots.claude),
        (RootKind::Codex, &roots.codex),
        (RootKind::Agy, &roots.agy),
        (RootKind::Temp, &roots.temp),
    ];
    let mut index = 0;
    for (kind, dirs) in all {
        for dir in dirs {
            walked.root(index, kind, dir);
            index += 1;
        }
    }
    walked
}

pub fn scan(input: ScanInput<'_>) -> Scan {
    let mut walked = walk_all(input.roots);
    let mut scan = Scan {
        scanned_at_ms: input.guard.now.saturating_mul(1000),
        unreadable: walked.unreadable,
        partial: true,
        ..Scan::default()
    };
    for ((tool, kind), (bytes, files)) in &walked.kinds {
        scan.total += bytes;
        scan.kinds.push(KindTotal {
            tool: TOOLS[usize::from(*tool)],
            kind: *kind,
            bytes: *bytes,
            files: *files,
        });
    }
    (input.on_totals)(&scan);
    scan.partial = false;
    // Conversations in Claude folders nested in another (not walked above).
    let nested: Vec<PathBuf> = input
        .roots
        .claude_all
        .iter()
        .filter(|r| !input.roots.claude.contains(r))
        .cloned()
        .collect();
    let (more, unread) = transcripts(&nested);
    walked.transcripts.extend(more);
    walked.transcripts_missed |= unread;

    // Shared temp folders that nothing else protects: only they need an owner.
    let candidates: Vec<u64> = walked
        .items
        .values()
        .filter(|(_, item, facts)| {
            item.shape == Shape::TempShared
                && input.guard.reason(&[], Some(facts.newest), true).is_none()
        })
        .map(|(root, item, facts)| {
            let dir = root.join(&item.group).join(&item.name);
            created_secs(&dir).min(facts.oldest.unwrap_or(0))
        })
        .collect();
    let (owners, missed) = if candidates.is_empty() {
        Default::default()
    } else {
        // A transcript last written before the oldest of these folders (or
        // anything in them) was made cannot name one (a day's margin).
        let since = candidates
            .iter()
            .copied()
            .min()
            .unwrap_or(0)
            .saturating_sub(DAY_SECS);
        let (owners, missed) = shared_owners(&walked.transcripts, since, input.owners);
        (owners, missed || walked.transcripts_missed)
    };
    let cwds: HashMap<&str, String> = walked
        .transcripts
        .iter()
        .filter(|t| t.main)
        .filter_map(|t| Some((t.owner.as_deref()?, claude_cwd(&t.path)?)))
        .collect();

    let mut mains: HashMap<&str, u64> = HashMap::new();
    for t in walked.transcripts.iter().filter(|t| t.main) {
        if let Some(owner) = t.owner.as_deref() {
            let newest = mains.entry(owner).or_default();
            *newest = (*newest).max(t.mtime);
        }
    }

    let mut by_folder: BTreeMap<Vec<String>, u64> = BTreeMap::new();
    for (path, size) in &walked.rollouts {
        let names = codex_cwd(path)
            .map(|cwd| workspaces_of(&cwd, input.workspaces))
            .unwrap_or_default();
        *by_folder.entry(names).or_default() += size;
    }

    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let mut conversations: HashMap<(usize, String, String), String> = HashMap::new();
    for (number, ((root_index, group, name, _), (root, item, facts))) in
        walked.items.iter().enumerate()
    {
        let key = (*root_index, group.clone(), name.clone());
        let sessions: Vec<&str> = match item.shape {
            Shape::TempShared => owners
                .get(name)
                .into_iter()
                .flatten()
                .map(String::as_str)
                .collect(),
            _ => vec![name.as_str()],
        };
        let cwd = sessions.iter().find_map(|s| cwds.get(s));
        let names = cwd
            .map(|cwd| workspaces_of(cwd, input.workspaces))
            .unwrap_or_default();
        let has_own_file = walked.mains.contains_key(&key);
        // Disjoint bytes: a conversation's parts are counted by their own
        // items, so only its remainder is added for it.
        let parts_size: u64 = if item.shape == Shape::Conversation {
            walked
                .items
                .range((*root_index, group.clone(), name.clone(), 1)..)
                .take_while(|(k, _)| k.0 == *root_index && k.1 == *group && k.2 == *name)
                .map(|(_, (_, _, f))| f.size)
                .sum()
        } else {
            0
        };
        *by_folder.entry(names.clone()).or_default() += facts.size - parts_size;
        if item.shape == Shape::Conversation && !has_own_file {
            // A `<uuid>/` folder whose conversation is gone: only its parts
            // are offered.
            continue;
        }
        let id = format!("{nonce}-{number}");
        if item.shape == Shape::Conversation {
            conversations.insert(key.clone(), id.clone());
        }
        let protected = if facts.memory {
            Some("not_allowed")
        } else if facts.unreadable || (item.shape == Shape::TempShared && missed) {
            Some("unknown")
        } else {
            let used = sessions.iter().filter_map(|s| mains.get(s).copied());
            let newest = with_conversation(facts.newest, used);
            let temp = matches!(item.shape, Shape::TempTask | Shape::TempShared);
            input.guard.reason(&sessions, Some(newest), temp)
        };
        let temp = matches!(item.shape, Shape::TempTask | Shape::TempShared);
        let from = match cwd {
            Some(cwd) if temp => cwd.clone(),
            None if item.shape == Shape::TempTask => group.clone(),
            _ => String::new(),
        };
        let label = match cwd {
            _ if temp => name.clone(),
            Some(cwd) => cwd.clone(),
            None => format!("{group}/{name}"),
        };
        let title = walked
            .mains
            .get(&key)
            .filter(|_| !temp)
            .and_then(|at| {
                let t = &walked.transcripts[*at];
                input.owners.title(&t.path, t.len, t.mtime)
            })
            .unwrap_or_default();
        // Git is asked only about what could be deleted.
        let has_work = protected.is_none() && facts.has_work(input.work);
        let linked = if temp && protected.is_none() {
            linked_bytes(root, item)
        } else {
            0
        };
        scan.entries.push(Entry {
            parent: match item.shape {
                Shape::Subagents | Shape::ToolResults => conversations.get(&key).cloned(),
                _ => None,
            },
            tool: Tool::Claude,
            kind: match item.shape {
                Shape::Conversation => Kind::ClaudeConversations,
                Shape::Subagents => Kind::ClaudeSubagents,
                Shape::ToolResults => Kind::ClaudeToolResults,
                Shape::TempTask | Shape::TempShared => Kind::ClaudeTemp,
            },
            size: facts.size.saturating_sub(linked),
            files: facts.files,
            newest_ms: facts.newest.saturating_mul(1000),
            label,
            from,
            title,
            session: sessions
                .first()
                .map(|s| s.chars().take(8).collect())
                .unwrap_or_default(),
            workspaces: names,
            protected,
            has_work,
            id: id.clone(),
        });
        scan.targets.insert(
            id,
            Target {
                root: root.clone(),
                item: item.clone(),
            },
        );
    }
    scan.workspaces = by_folder
        .into_iter()
        .filter(|(_, bytes)| *bytes > 0)
        .map(|(names, bytes)| WorkspaceTotal { names, bytes })
        .collect();
    scan.workspaces.sort_by_key(|w| std::cmp::Reverse(w.bytes));
    scan
}
