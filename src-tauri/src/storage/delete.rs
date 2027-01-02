//! The one way anything is removed. Everything the scan decided is decided
//! again here, on the files as they are now.
use std::collections::BTreeSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

use super::scan::{shared_owners, transcripts, with_conversation, Facts};
use super::walk::{self, age_secs, is_link, Found};
use super::{classify, Guard, Item, OwnerCache, RootKind, Roots, Scan, Shape, Target, DAY_SECS};

pub struct DeleteCtx<'a> {
    /// What is in use now. Asked for each item, just before it is decided.
    pub guard: &'a mut dyn FnMut() -> Guard,
    pub owners: &'a mut OwnerCache,
    pub work: &'a dyn Fn(&Path) -> bool,
    /// The token index is complete and usable.
    pub index_ready: bool,
    /// Does the token index hold this transcript as it is now?
    pub covers: &'a dyn Fn(&Path) -> bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Failure {
    pub id: String,
    pub code: &'static str,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Report {
    pub freed: u64,
    pub deleted: Vec<String>,
    pub failed: Vec<Failure>,
}

fn is_plain_name(name: &str) -> bool {
    let mut parts = Path::new(name).components();
    matches!(parts.next(), Some(Component::Normal(_))) && parts.next().is_none()
}

fn join(root: &Path, parts: &[&str]) -> PathBuf {
    let mut path = root.to_path_buf();
    path.extend(parts);
    path
}

/// A conversation's own file.
fn main_file(target: &Target) -> Option<PathBuf> {
    (target.item.shape == Shape::Conversation).then(|| {
        let item = &target.item;
        join(
            &target.root,
            &["projects", &item.group, &format!("{}.jsonl", item.name)],
        )
    })
}

/// `path` exists below `root` with no link on the way and resolves inside it.
/// `Ok(false)`: not there.
fn contained(root: &Path, path: &Path) -> Result<bool, &'static str> {
    let rel = path.strip_prefix(root).map_err(|_| "not_allowed")?;
    let mut at = root.to_path_buf();
    for part in rel.components() {
        if !matches!(part, Component::Normal(_)) {
            return Err("not_allowed");
        }
        at.push(part);
        match fs::symlink_metadata(&at) {
            Ok(meta) if is_link(&meta) => return Err("link"),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(_) => return Err("unknown"),
        }
    }
    let (Ok(root), Ok(path)) = (fs::canonicalize(root), fs::canonicalize(path)) else {
        return Err("unknown");
    };
    let (root, path) = (root.to_string_lossy(), path.to_string_lossy());
    if ypath::same_path(&root, &path) || !crate::fsx::is_within(&root, &path) {
        return Err("not_allowed");
    }
    Ok(true)
}

/// When each of `sessions`' own conversation files was last written, as they
/// are now.
fn conversation_mtimes(claude: &[PathBuf], sessions: &[&str]) -> Result<Vec<u64>, &'static str> {
    let missing = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    let mut out = Vec::new();
    for root in claude {
        let groups = match fs::read_dir(root.join("projects")) {
            Ok(groups) => groups,
            Err(e) if missing(&e) => continue,
            Err(_) => return Err("unknown"),
        };
        for group in groups {
            let group = group.map_err(|_| "unknown")?;
            if !group.file_type().map_err(|_| "unknown")?.is_dir() {
                continue;
            }
            for session in sessions {
                match fs::symlink_metadata(group.path().join(format!("{session}.jsonl"))) {
                    Ok(meta) => out.push(age_secs(&meta)),
                    Err(e) if missing(&e) => {}
                    Err(_) => return Err("unknown"),
                }
            }
        }
    }
    Ok(out)
}

/// The item's files as they are now.
struct Now {
    facts: Facts,
    transcripts: Vec<PathBuf>,
    dir: bool,
    main: Option<PathBuf>,
}

fn inspect(target: &Target, root_kind: RootKind) -> Result<Option<Now>, &'static str> {
    let item = &target.item;
    let parts = item.dir_parts();
    let mut probe = parts.clone();
    probe.push("_");
    // The allowlist, once more: the names must make exactly this item.
    let named = is_plain_name(&item.group) && is_plain_name(&item.name);
    if !named || classify(root_kind, &probe).item.as_ref() != Some(item) {
        return Err("not_allowed");
    }
    let dir = contained(&target.root, &join(&target.root, &parts))?;
    let mut now = Now {
        facts: Facts::default(),
        transcripts: Vec::new(),
        dir,
        main: None,
    };
    if let Some(main) = main_file(target) {
        if !contained(&target.root, &main)? {
            return Ok(None);
        }
        let meta = fs::symlink_metadata(&main).map_err(|_| "unknown")?;
        if !meta.is_file() {
            return Err("not_allowed");
        }
        now.facts.add(meta.len(), age_secs(&meta));
        now.transcripts.push(main.clone());
        now.main = Some(main);
    } else if !dir {
        return Ok(None);
    }
    let claude = root_kind == RootKind::Claude;
    if dir {
        walk::walk(&target.root, &parts, &mut |found| match found {
            Found::File {
                parts,
                path,
                size,
                mtime,
            } => {
                now.facts.add(size, mtime);
                now.facts.memory |= claude && parts.iter().any(|p| p == "memory");
                if path.extension().is_some_and(|e| e == "jsonl") {
                    now.transcripts.push(path);
                }
            }
            Found::Link { parts } => {
                now.facts.memory |= claude && parts.iter().any(|p| p == "memory")
            }
            Found::Unreadable { .. } => now.facts.unreadable = true,
            Found::Repo { path, bare, .. } => now.facts.repos.push((path, bare)),
        });
    }
    Ok(Some(now))
}

/// How often a large folder reports.
const PROGRESS_EVERY: usize = 500;

struct Removal<'a> {
    freed: u64,
    /// Why something was left.
    left: Option<&'static str>,
    /// Files handled so far, of all items.
    done: &'a mut usize,
    total: usize,
    progress: &'a dyn Fn(usize, usize),
}

impl Removal<'_> {
    fn file(&mut self, path: &Path, cutoff: u64) {
        *self.done += 1;
        if *self.done % PROGRESS_EVERY == 0 {
            (self.progress)((*self.done).min(self.total), self.total);
        }
        let Ok(meta) = fs::symlink_metadata(path) else {
            self.left = Some("failed");
            return;
        };
        if is_link(&meta) {
            self.link(path, &meta);
        } else if age_secs(&meta) > cutoff {
            // Written since it was looked at.
            self.left = Some("recent");
        } else {
            // Another name keeps the bytes (and the read-only bit is shared).
            let alone = crate::attach::link_count(path) == Some(1);
            match remove_file(path, &meta, alone) {
                Ok(()) if alone => self.freed += meta.len(),
                Ok(()) => {}
                Err(_) => self.left = Some("failed"),
            }
        }
    }

    /// A symlink or junction goes itself; what it points at is not touched.
    /// Other reparse points (cloud placeholders) are the data: left alone.
    fn link(&mut self, path: &Path, meta: &fs::Metadata) {
        if !meta.file_type().is_symlink() {
            self.left = Some("link_left");
        } else if fs::remove_dir(path)
            .or_else(|_| fs::remove_file(path))
            .is_err()
        {
            self.left = Some("failed");
        }
    }

    /// Files first, then the folders that became empty.
    fn tree(&mut self, dir: &Path, cutoff: u64) {
        match fs::symlink_metadata(dir) {
            Ok(meta) if meta.is_dir() && !is_link(&meta) => {}
            Ok(_) => {
                self.left = Some("link_left");
                return;
            }
            Err(_) => {
                self.left = Some("failed");
                return;
            }
        }
        let Ok(entries) = fs::read_dir(dir) else {
            self.left = Some("failed");
            return;
        };
        for entry in entries {
            let Ok((path, meta)) = entry.and_then(|e| e.metadata().map(|m| (e.path(), m))) else {
                self.left = Some("failed");
                continue;
            };
            if is_link(&meta) {
                self.link(&path, &meta);
            } else if meta.is_dir() {
                self.tree(&path, cutoff);
            } else {
                self.file(&path, cutoff);
            }
        }
        if fs::remove_dir(dir).is_err() && self.left.is_none() {
            self.left = Some("failed");
        }
    }
}

fn remove_file(path: &Path, meta: &fs::Metadata, alone: bool) -> std::io::Result<()> {
    fs::remove_file(path).or_else(|e| {
        // Git writes its objects read-only.
        let mut perms = meta.permissions();
        if !alone || e.kind() != std::io::ErrorKind::PermissionDenied || !perms.readonly() {
            return Err(e);
        }
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(path, perms)?;
        fs::remove_file(path)
    })
}

/// The root list an item's shape belongs to.
fn roots_of<'a>(roots: &'a Roots, item: &Item) -> (&'a [PathBuf], RootKind) {
    match item.shape {
        Shape::TempTask | Shape::TempShared => (&roots.temp, RootKind::Temp),
        _ => (&roots.claude, RootKind::Claude),
    }
}

/// Delete the entries `ids` of `scan`. `confirmed_work` allows one entry that
/// holds a repository with unsaved work, and only when it is the only one.
pub fn delete(
    scan: &Scan,
    roots: &Roots,
    ids: &[String],
    confirmed_work: bool,
    ctx: DeleteCtx<'_>,
    progress: &dyn Fn(usize, usize),
) -> Report {
    let mut report = Report::default();
    let confirmed_work = confirmed_work && ids.len() == 1;
    // Conversations first: their parts go with them.
    let mut wanted: Vec<(&String, Option<&Target>)> =
        ids.iter().map(|id| (id, scan.targets.get(id))).collect();
    wanted.sort_by_key(|(_, t)| t.is_some_and(|t| t.item.shape != Shape::Conversation));
    let mut gone: BTreeSet<(PathBuf, String, String)> = BTreeSet::new();
    let mut owners = None;
    // Progress is counted in files: one folder can hold most of them.
    let total: u64 = scan
        .entries
        .iter()
        .filter(|e| ids.contains(&e.id) && e.parent.as_ref().map_or(true, |p| !ids.contains(p)))
        .map(|e| e.files)
        .sum();
    let total = usize::try_from(total).unwrap_or(usize::MAX);
    let mut done = 0;
    for (id, target) in wanted {
        progress(done.min(total), total);
        let outcome = (|| {
            let target = target.ok_or("stale")?;
            let item = &target.item;
            let key = (target.root.clone(), item.group.clone(), item.name.clone());
            let part = matches!(item.shape, Shape::Subagents | Shape::ToolResults);
            if part && gone.contains(&key) {
                return Ok((0, None));
            }
            let (current, root_kind) = roots_of(roots, item);
            if !current.contains(&target.root) {
                return Err("stale");
            }
            let claude = root_kind == RootKind::Claude;
            let now = inspect(target, root_kind)?.ok_or("stale")?;
            // Tool results hold no tokens unless a transcript is among them.
            let counted =
                claude && (item.shape != Shape::ToolResults || !now.transcripts.is_empty());
            if counted && !ctx.index_ready {
                return Err("indexing");
            }
            let mut sessions = vec![item.name.as_str()];
            let mut missed = false;
            if item.shape == Shape::TempShared {
                let (found, unsearched) = &*owners.get_or_insert_with(|| {
                    let (list, unread) = transcripts(&roots.claude_all);
                    let (found, unsearched) = shared_owners(&list, 0, ctx.owners);
                    (found, unread || unsearched)
                });
                sessions = found
                    .get(&item.name)
                    .into_iter()
                    .flatten()
                    .map(String::as_str)
                    .collect();
                missed = *unsearched;
            }
            if now.facts.memory {
                return Err("not_allowed");
            }
            if now.facts.unreadable || missed {
                return Err("unknown");
            }
            if now.facts.has_work(ctx.work) && !confirmed_work {
                return Err("has_work");
            }
            // The usage figures must outlive the transcript.
            if claude && !now.transcripts.iter().all(|t| (ctx.covers)(t)) {
                return Err("not_indexed");
            }
            // Last, so that what took time above is not decided on old news.
            let guard = (ctx.guard)();
            let used = conversation_mtimes(&roots.claude_all, &sessions)?;
            let newest = with_conversation(now.facts.newest, used.into_iter());
            let temp = root_kind == RootKind::Temp;
            if let Some(reason) = guard.reason(&sessions, Some(newest), temp) {
                return Err(reason);
            }
            let cutoff = guard.now.saturating_sub(DAY_SECS);
            // The deciding took time: the path once more, right before.
            let folder = join(&target.root, &item.dir_parts());
            if now.dir && !contained(&target.root, &folder)? {
                return Err("stale");
            }
            if let Some(main) = &now.main {
                if !contained(&target.root, main)? {
                    return Err("stale");
                }
            }
            let mut removal = Removal {
                freed: 0,
                left: None,
                done: &mut done,
                total,
                progress,
            };
            if now.dir {
                removal.tree(&folder, cutoff);
            }
            // The conversation stays while any of its parts do.
            if let (Some(main), None) = (&now.main, removal.left) {
                removal.file(main, cutoff);
            }
            if item.shape == Shape::Conversation && removal.left.is_none() {
                gone.insert(key);
            }
            Ok((removal.freed, removal.left))
        })();
        match outcome {
            Ok((freed, left)) => {
                report.freed += freed;
                match left {
                    Some(code) => report.failed.push(Failure {
                        id: id.clone(),
                        code,
                    }),
                    None => report.deleted.push(id.clone()),
                }
            }
            Err(code) => report.failed.push(Failure {
                id: id.clone(),
                code,
            }),
        }
    }
    progress(total, total);
    report
}
