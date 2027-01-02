use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::*;
use crate::agent_binding::ClaudePidFile;
use crate::agent_scan::ProcEntry;

const A: &str = "11111111-1111-4111-8111-111111111111";
const B: &str = "22222222-2222-4222-8222-222222222222";
const C: &str = "33333333-3333-4333-8333-333333333333";

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs()
}

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
    fs::write(path, text).expect("write");
}

fn age(path: &Path, days: u64) {
    let file = fs::File::options().write(true).open(path).expect("open");
    let then = SystemTime::now() - Duration::from_secs(days * DAY_SECS);
    file.set_modified(then).expect("mtime");
    // Age is the later of the two, where there is a creation time to set.
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTimesExt;
        file.set_times(fs::FileTimes::new().set_created(then))
            .expect("created");
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::FileTimesExt;
        file.set_times(fs::FileTimes::new().set_created(then))
            .expect("created");
    }
}

/// A file last written ten days ago.
fn old(path: &Path, text: &str) {
    write(path, text);
    age(path, 10);
}

/// `rel` with the platform's separators (`mklink` wants them).
fn native(root: &Path, rel: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    path.extend(rel.split('/'));
    path
}

struct World {
    dir: tempfile::TempDir,
    roots: Roots,
}

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let (roots, can_delete) = resolve_roots(
            true,
            Some(&dir.path().display().to_string()),
            Roots::default(),
        );
        assert!(can_delete);
        Self { dir, roots }
    }

    fn claude(&self, rel: &str) -> PathBuf {
        native(&self.roots.claude[0], rel)
    }

    fn temp(&self, rel: &str) -> PathBuf {
        native(&self.roots.temp[0], rel)
    }

    fn conversation(&self, id: &str, cwd: &str) -> PathBuf {
        let path = self.claude(&format!("projects/p/{id}.jsonl"));
        let line = serde_json::json!({ "cwd": cwd, "entrypoint": "cli" });
        old(&path, &format!("{line}\n"));
        path
    }

    fn scan(&self, guard: &Guard) -> Scan {
        scan(ScanInput {
            roots: &self.roots,
            guard,
            workspaces: &[
                WorkspaceFolders {
                    name: "one".into(),
                    folders: vec!["C:\\repo".into()],
                },
                WorkspaceFolders {
                    name: "two".into(),
                    folders: vec!["c:/repo".into()],
                },
            ],
            owners: &mut OwnerCache::default(),
            work: &crate::git::holds_work,
            on_totals: &|_| {},
        })
    }

    fn delete(&self, scan: &Scan, ids: &[String], confirmed: bool, guard: &Guard) -> Report {
        delete(
            scan,
            &self.roots,
            ids,
            confirmed,
            DeleteCtx {
                guard: &mut || guard.clone(),
                owners: &mut OwnerCache::default(),
                work: &crate::git::holds_work,
                index_ready: true,
                covers: &|_| true,
            },
            &|_, _| {},
        )
    }
}

fn idle() -> Guard {
    Guard {
        now: now(),
        ..Guard::default()
    }
}

fn entry<'a>(scan: &'a Scan, kind: Kind, label: &str) -> &'a Entry {
    scan.entries
        .iter()
        .find(|e| e.kind == kind && (e.session == label || e.label.contains(label)))
        .unwrap_or_else(|| panic!("no {kind:?} {label}: {:#?}", scan.entries))
}

/// The id of the one entry holding `rel`'s item.
fn id_of(scan: &Scan, shape: Shape, name: &str) -> String {
    scan.targets
        .iter()
        .find(|(_, t)| t.item.shape == shape && t.item.name == name)
        .map(|(id, _)| id.clone())
        .expect("target")
}

#[test]
fn only_the_allowlist_makes_an_item() {
    let deletable = |root, path: &str| {
        let parts: Vec<&str> = path.split('/').collect();
        classify(root, &parts).item.map(|i| i.shape)
    };
    use RootKind::*;
    for path in [
        "settings.json",
        ".credentials.json",
        "history.jsonl",
        "projects/p/memory/MEMORY.md",
        "projects/p/agent-abc.jsonl",
        "projects/p/notes.txt",
        "plugins/x/y",
        "sessions/123.json",
        "file-history/a/b",
    ] {
        assert_eq!(deletable(Claude, path), None, "{path}");
    }
    // Codex and Antigravity are show-only as a whole.
    for path in [
        "sessions/2026/01/01/rollout-2026-01-01T00-00-00-x.jsonl",
        "archived_sessions/rollout-x.jsonl.zst",
        "auth.json",
        "state_5.sqlite",
        "generated_images/a.png",
    ] {
        assert_eq!(deletable(Codex, path), None, "{path}");
    }
    assert_eq!(deletable(Agy, &format!("brain/{A}/x")), None);
    for path in [
        format!("bundled-skills/{A}/f"),
        format!("bash-edit-diff/{A}/f"),
        "hash/not-a-uuid/f".to_string(),
        "s/abc/f".to_string(),
        "s/123456".to_string(),
        "loose.txt".to_string(),
    ] {
        assert_eq!(deletable(Temp, &path), None, "{path}");
    }
    assert_eq!(
        deletable(Temp, &format!("h/{A}/tasks/o")),
        Some(Shape::TempTask)
    );
    assert_eq!(
        deletable(Temp, "s/123456789/scratchpad/f"),
        Some(Shape::TempShared)
    );
    let conv = format!("projects/p/{A}");
    assert_eq!(
        deletable(Claude, &format!("{conv}.jsonl")),
        Some(Shape::Conversation)
    );
    assert_eq!(
        deletable(Claude, &format!("{conv}/subagents/agent-1.jsonl")),
        Some(Shape::Subagents)
    );
    assert_eq!(
        deletable(Claude, &format!("{conv}/tool-results/a.txt")),
        Some(Shape::ToolResults)
    );
    assert_eq!(
        deletable(Claude, &format!("{conv}/other/a")),
        Some(Shape::Conversation)
    );
}

#[test]
fn a_debug_build_without_the_override_deletes_nothing() {
    let real = Roots {
        claude: vec!["x".into()],
        ..Roots::default()
    };
    assert_eq!(
        resolve_roots(true, None, real.clone()),
        (real.clone(), false)
    );
    assert!(!resolve_roots(true, Some("  "), real.clone()).1);
    // A release build ignores the override.
    assert_eq!(
        resolve_roots(false, Some("/tmp/x"), real.clone()),
        (real, true)
    );
}

fn claude_proc(pid: u32, start: u64, args: &[&str]) -> ProcEntry {
    ProcEntry {
        pid,
        parent: Some(1),
        exe_stem: "claude".into(),
        argv: std::iter::once("claude")
            .chain(args.iter().copied())
            .map(String::from)
            .collect(),
        start_secs: start,
        cwd: None,
    }
}

fn pid_file(pid: u32, id: &str, start: u64, entrypoint: &str) -> PidFile {
    PidFile {
        pid,
        written: 0,
        file: Some(ClaudePidFile {
            pid,
            session_id: id.into(),
            started_at_ms: start * 1000,
            proc_start_secs: Some(start),
            entrypoint: Some(entrypoint.into()),
        }),
    }
}

fn guard_of(procs: &[ProcEntry], pid_files: &[PidFile]) -> Guard {
    guard(GuardInput {
        now: 1_000_000,
        procs,
        pid_files,
        bound: HashSet::new(),
        blind: false,
    })
}

#[test]
fn a_running_claude_protects_its_conversation_whatever_started_it() {
    let procs = [claude_proc(10, 500_000, &[])];
    let g = guard_of(&procs, &[pid_file(10, A, 500_000, "sdk-cli")]);
    assert_eq!(g.reason(&[A], Some(1), false), Some("live"));
    assert_eq!(g.reason(&[B], Some(1), false), None);
    assert_eq!(g.unknown_since, None);
    // No owner known: protected if written since the oldest Claude started.
    assert_eq!(g.reason(&[], Some(500_001), false), Some("since_start"));
    assert_eq!(g.reason(&[], Some(1), false), None);

    // The pid now belongs to a later process: the file is stale, and that
    // process's conversation is unknown.
    let g = guard_of(&procs, &[pid_file(10, A, 400_000, "cli")]);
    assert_eq!(g.reason(&[A], Some(1), false), None);
    assert_eq!(g.unknown_since, Some(500_000));
}

#[test]
fn a_claude_whose_conversation_is_unknown_protects_what_it_may_have_written() {
    let procs = [claude_proc(10, 500_000, &[])];
    for files in [
        vec![],
        vec![PidFile {
            pid: 10,
            file: None,
            written: 0,
        }],
    ] {
        let g = guard_of(&procs, &files);
        assert_eq!(g.reason(&[B], Some(500_001), false), Some("since_start"));
        assert_eq!(g.reason(&[B], Some(499_999), false), None);
    }
    // Its argv still names the id it was started on.
    let g = guard_of(&[claude_proc(10, 500_000, &["--resume", A])], &[]);
    assert_eq!(g.reason(&[A], Some(1), false), Some("live"));
    assert_eq!(g.unknown_since, Some(500_000));
}

#[test]
fn bound_recent_blind_and_ageless_items_are_protected() {
    let mut g = guard_of(&[], &[]);
    g.bound.insert(A.into());
    assert_eq!(g.reason(&[A], Some(1), false), Some("bound"));
    assert_eq!(g.reason(&[B, A], Some(1), false), Some("bound"));
    assert_eq!(
        g.reason(&[B], Some(g.now - DAY_SECS + 5), false),
        Some("recent")
    );
    assert_eq!(g.reason(&[B], None, false), Some("unknown"));
    assert_eq!(g.reason(&[B], Some(0), false), Some("unknown"));
    g.blind = true;
    assert_eq!(g.reason(&[B], Some(1), false), Some("unknown"));
}

#[test]
fn a_remembered_id_protects_and_an_unreadable_record_blinds() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (store, manager) = (dir.path().join("s.json"), dir.path().join("m.json"));
    assert_eq!(remembered_ids(&store, &manager), (HashSet::new(), false));
    write(&store, &format!(r#"{{"pane":{{"session_id":"{A}"}}}}"#));
    write(
        &manager,
        &format!(r#"{{"agent":"claude","session_id":"{B}"}}"#),
    );
    let (ids, blind) = remembered_ids(&store, &manager);
    assert!(!blind && ids.contains(A) && ids.contains(B));
    write(&manager, "{not json");
    assert!(remembered_ids(&store, &manager).1);
}

#[test]
fn totals_add_up_and_age_is_the_newest_file() {
    let w = World::new();
    w.conversation(A, "C:\\repo\\sub");
    old(
        &w.claude(&format!("projects/p/{A}/subagents/agent-1.jsonl")),
        "12345",
    );
    old(
        &w.claude(&format!("projects/p/{A}/tool-results/r.txt")),
        "123",
    );
    old(&w.claude("projects/p/memory/MEMORY.md"), "1234567");
    old(&w.claude("settings.json"), "{}");
    old(
        &w.roots.codex[0].join("sessions/2026/rollout-a.jsonl.zst"),
        "zz",
    );
    old(&w.roots.agy[0].join("brain/x"), "abcd");
    old(&w.temp(&format!("h/{B}/tasks/out")), "123456");
    write(&w.temp(&format!("h/{B}/tasks/new")), "1");

    let scan = w.scan(&idle());
    let on_disk = |root: &Path| {
        let mut sum = 0;
        walk::walk(root, &[], &mut |f| {
            if let walk::Found::File { size, .. } = f {
                sum += size;
            }
        });
        sum
    };
    let real: u64 = [&w.roots.claude, &w.roots.codex, &w.roots.agy, &w.roots.temp]
        .iter()
        .map(|r| on_disk(&r[0]))
        .sum();
    assert_eq!(scan.total, real);
    assert_eq!(scan.kinds.iter().map(|k| k.bytes).sum::<u64>(), real);

    let conv = entry(&scan, Kind::ClaudeConversations, "repo");
    assert_eq!(conv.workspaces, ["one", "two"]);
    let sub = entry(&scan, Kind::ClaudeSubagents, "repo");
    assert_eq!(sub.parent.as_ref(), Some(&conv.id));
    assert_eq!(sub.size, 5);
    // One old file and one new one: the folder counts as new.
    let temp = entry(&scan, Kind::ClaudeTemp, &B[..8]);
    assert_eq!(temp.protected, Some("recent"));
    // Nothing of Codex or agy is ever offered.
    assert!(scan.entries.iter().all(|e| e.tool == Tool::Claude));
}

#[test]
fn a_shared_temp_folder_belongs_to_every_session_that_names_it() {
    let w = World::new();
    let mention = r#"{"cwd":"C:\\repo","out":"C:\\Temp\\claude\\s\\123456789\\scratchpad"}"#;
    old(&w.claude(&format!("projects/p/{A}.jsonl")), mention);
    old(
        &w.claude(&format!("projects/p/{B}.jsonl")),
        "/tmp/claude/s/123456789/x",
    );
    old(&w.temp("s/123456789/scratchpad/f"), "abc");
    old(&w.temp("s/987654321/scratchpad/f"), "abc");

    let mut guard = idle();
    guard.bound.insert(B.into());
    let scan = w.scan(&guard);
    let id = id_of(&scan, Shape::TempShared, "123456789");
    let of = |id: &str| scan.entries.iter().find(|e| e.id == id).expect("entry");
    assert_eq!(of(&id).protected, Some("bound"));
    let unlinked = id_of(&scan, Shape::TempShared, "987654321");
    assert_eq!(of(&unlinked).protected, None);

    guard.oldest_claude = Some(1);
    assert_eq!(
        w.delete(&scan, &[unlinked], false, &guard).failed[0].code,
        "since_start"
    );
}

#[test]
fn delete_removes_exactly_the_item_and_checks_again() {
    let w = World::new();
    let main = w.conversation(A, "C:\\repo");
    old(
        &w.claude(&format!("projects/p/{A}/subagents/agent-1.jsonl")),
        "12345",
    );
    old(&w.claude("projects/p/memory/MEMORY.md"), "keep");
    let other = w.conversation(B, "C:\\repo");
    let scan = w.scan(&idle());
    let id = id_of(&scan, Shape::Conversation, A);
    let child = id_of(&scan, Shape::Subagents, A);

    // An id the scan did not mint.
    let report = w.delete(&scan, &["nope".into()], false, &idle());
    assert_eq!(report.failed[0].code, "stale");

    // Protection that appeared after the scan.
    let mut live = idle();
    live.live.insert(A.into());
    let report = w.delete(&scan, std::slice::from_ref(&id), false, &live);
    assert_eq!((report.freed, report.failed[0].code), (0, "live"));
    assert!(main.exists());

    // A write that appeared after the scan.
    let late = w.claude(&format!("projects/p/{A}/subagents/late.jsonl"));
    write(&late, "new");
    let report = w.delete(&scan, std::slice::from_ref(&id), false, &idle());
    assert_eq!(report.failed[0].code, "recent");
    fs::remove_file(&late).expect("remove");

    let size = fs::metadata(&main).expect("meta").len() + 5;
    let report = w.delete(&scan, &[child, id.clone()], false, &idle());
    assert_eq!(report.failed, []);
    assert_eq!((report.freed, report.deleted.len()), (size, 2));
    assert!(!main.exists() && !w.claude(&format!("projects/p/{A}")).exists());
    assert!(other.exists() && w.claude("projects/p/memory/MEMORY.md").exists());
    assert_eq!(
        w.delete(&scan, &[id], false, &idle()).failed[0].code,
        "stale"
    );
}

#[test]
fn a_transcript_the_index_does_not_hold_stays() {
    let w = World::new();
    let main = w.conversation(A, "C:\\repo");
    let scan = w.scan(&idle());
    let id = [id_of(&scan, Shape::Conversation, A)];
    let run = |ready: bool, covered: bool| {
        delete(
            &scan,
            &w.roots,
            &id,
            false,
            DeleteCtx {
                guard: &mut idle,
                owners: &mut OwnerCache::default(),
                work: &crate::git::holds_work,
                index_ready: ready,
                covers: &|_| covered,
            },
            &|_, _| {},
        )
        .failed
    };
    assert_eq!(run(false, true)[0].code, "indexing");
    // Tool results hold no tokens, unless a transcript is among them.
    old(
        &w.claude(&format!("projects/p/{A}/tool-results/r.txt")),
        "x",
    );
    old(
        &w.claude(&format!("projects/p/{B}/tool-results/r.jsonl")),
        "x",
    );
    let scan2 = w.scan(&idle());
    let parts = [
        id_of(&scan2, Shape::ToolResults, A),
        id_of(&scan2, Shape::ToolResults, B),
    ];
    let report = delete(
        &scan2,
        &w.roots,
        &parts,
        false,
        DeleteCtx {
            guard: &mut idle,
            owners: &mut OwnerCache::default(),
            work: &crate::git::holds_work,
            index_ready: false,
            covers: &|_| false,
        },
        &|_, _| {},
    );
    assert_eq!(report.deleted, [parts[0].clone()]);
    assert_eq!(report.failed[0].code, "indexing");
    assert_eq!(run(true, false)[0].code, "not_indexed");
    assert!(main.exists());
}

/// A directory link: a junction on Windows (no privilege needed).
fn link_dir(link: &Path, target: &Path) {
    #[cfg(windows)]
    {
        let ok = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link.as_os_str())
            .arg(target.as_os_str())
            .output()
            .expect("mklink")
            .status
            .success();
        assert!(ok, "mklink /J failed");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("symlink");
}

#[test]
fn a_link_is_never_followed_or_deleted_through() {
    let w = World::new();
    let outside = w.dir.path().join("outside");
    let precious = outside.join("precious.txt");
    old(&precious, "precious");

    // A link inside an item: its target is neither counted nor touched.
    old(&w.temp(&format!("h/{A}/f")), "abc");
    link_dir(&w.temp(&format!("h/{A}/node_modules")), &outside);
    // An item that is itself a link.
    old(&w.temp(&format!("h/{B}/f")), "abc");
    let scan = w.scan(&idle());
    assert_eq!(scan.total, 6);

    let inside = id_of(&scan, Shape::TempTask, A);
    let report = w.delete(&scan, &[inside], false, &idle());
    assert_eq!(report.failed, []);
    assert_eq!(report.freed, 3);
    // The link itself went, nothing behind it did.
    assert!(!w.temp(&format!("h/{A}")).exists());
    assert_eq!(fs::read_to_string(&precious).expect("target"), "precious");

    // The item is swapped for a link after the scan.
    let item = w.temp(&format!("h/{B}"));
    fs::remove_dir_all(&item).expect("remove");
    link_dir(&item, &outside);
    let swapped = id_of(&scan, Shape::TempTask, B);
    assert_eq!(
        w.delete(&scan, &[swapped], false, &idle()).failed[0].code,
        "link"
    );
    // And a folder above the item.
    old(&w.conversation(C, "x"), "{}");
    let scan = w.scan(&idle());
    let id = id_of(&scan, Shape::Conversation, C);
    let project = w.claude("projects/p");
    let moved = w.dir.path().join("moved");
    fs::rename(&project, &moved).expect("rename");
    link_dir(&project, &moved);
    assert_eq!(
        w.delete(&scan, &[id], false, &idle()).failed[0].code,
        "link"
    );
    assert!(moved.join(format!("{C}.jsonl")).exists() && precious.exists());
}

fn git(dir: &Path, args: &[&str]) {
    let ok = std::process::Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(args)
        .output()
        .expect("git")
        .status
        .success();
    assert!(ok, "git {args:?}");
}

#[test]
fn a_repository_with_unsaved_work_needs_its_own_confirmation() {
    let w = World::new();
    let item = w.temp(&format!("h/{A}"));
    let upstream = w.dir.path().join("upstream");
    fs::create_dir_all(&upstream).expect("mkdir");
    git(&upstream, &["init", "--quiet"]);
    write(&upstream.join("a.txt"), "a");
    git(&upstream, &["add", "."]);
    git(&upstream, &["commit", "--quiet", "-m", "a"]);
    fs::create_dir_all(&item).expect("mkdir");
    git(
        &item,
        &["clone", "--quiet", &upstream.display().to_string(), "clone"],
    );
    let clone = item.join("clone");
    // A clean clone holds nothing of its own.
    assert!(!crate::git::holds_work(&clone));
    write(&clone.join("untracked"), "u");
    assert!(crate::git::holds_work(&clone));
    fs::remove_file(clone.join("untracked")).expect("remove");
    git(
        &clone,
        &["commit", "--quiet", "--allow-empty", "-m", "unpushed"],
    );
    assert!(crate::git::holds_work(&clone));
    // Dropped by a reset, the commit is only in the reflog.
    git(&clone, &["reset", "--quiet", "--hard", "origin/main"]);
    assert!(crate::git::holds_work(&clone));
    let fresh = |name: &str| {
        let url = upstream.display().to_string();
        git(&item, &["clone", "--quiet", &url, name]);
        item.join(name)
    };
    // Rebuildable ignored folders are nothing of value, a `.env` is.
    let built = fresh("built");
    write(&built.join(".git/info/exclude"), "node_modules/\n.env\n");
    write(&built.join("node_modules/x/index.js"), "x");
    assert!(!crate::git::holds_work(&built));
    write(&built.join(".env"), "KEY=1");
    assert!(crate::git::holds_work(&built));
    fs::remove_file(built.join(".env")).expect("remove");
    // An edit git was told not to look at.
    git(&built, &["update-index", "--skip-worktree", "a.txt"]);
    write(&built.join("a.txt"), "changed");
    assert!(crate::git::holds_work(&built));
    // A program the repository names for git to run is not run.
    let hostile = fresh("hostile");
    let marker = w.dir.path().join("ran");
    let program = format!(
        "echo ran > '{}'",
        marker.display().to_string().replace('\\', "/")
    );
    git(&hostile, &["config", "core.fsmonitor", &program]);
    assert!(!crate::git::holds_work(&hostile));
    assert!(!marker.exists());
    // A partial clone would fetch: not looked into.
    git(&hostile, &["config", "remote.origin.promisor", "true"]);
    assert!(crate::git::holds_work(&hostile));
    // A repo with its own filter driver is not looked into.
    let clone = fresh("filtered");
    git(&clone, &["config", "filter.x.clean", "cat"]);
    assert!(crate::git::holds_work(&clone));
    // `.git` as a file: a linked worktree.
    let linked = w.dir.path().join("linked");
    write(&linked.join(".git"), "gitdir: elsewhere");
    assert!(crate::git::holds_work(&linked));

    // Age everything, then delete: refused, then only alone and confirmed.
    let mut files = Vec::new();
    walk::walk(&item, &[], &mut |f| {
        if let walk::Found::File { path, .. } = f {
            files.push(path);
        }
    });
    old(&w.temp(&format!("h/{B}/f")), "x");
    for file in &files {
        let mut perms = fs::metadata(file).expect("meta").permissions();
        if perms.readonly() {
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            fs::set_permissions(file, perms.clone()).expect("perms");
            age(file, 10);
            perms.set_readonly(true);
            fs::set_permissions(file, perms).expect("perms");
        } else {
            age(file, 10);
        }
    }
    let scan = w.scan(&idle());
    let repo = id_of(&scan, Shape::TempTask, A);
    let plain = id_of(&scan, Shape::TempTask, B);
    assert!(scan.entries.iter().any(|e| e.id == repo && e.has_work));
    let report = w.delete(&scan, &[repo.clone(), plain], true, &idle());
    assert_eq!(report.failed[0].code, "has_work");
    assert_eq!(report.failed.len(), 1);
    let report = w.delete(&scan, &[repo], true, &idle());
    // Git's read-only objects go too.
    assert_eq!(report.failed, []);
    assert!(!item.exists());
}

#[test]
fn a_memory_folder_inside_a_conversation_keeps_it() {
    let w = World::new();
    w.conversation(A, "x");
    old(&w.claude(&format!("projects/p/{A}/memory/m.md")), "m");
    let scan = w.scan(&idle());
    let conv = id_of(&scan, Shape::Conversation, A);
    assert_eq!(
        w.delete(&scan, &[conv], false, &idle()).failed[0].code,
        "not_allowed"
    );
}

#[test]
fn old_parts_of_a_recently_used_conversation_stay() {
    let w = World::new();
    let main = w.conversation(A, "C:\\repo");
    old(
        &w.claude(&format!("projects/p/{A}/subagents/a.jsonl")),
        "{}\n",
    );
    old(&w.temp(&format!("p/{A}/scratchpad/n.txt")), "n");
    let before = w.scan(&idle());
    let parts = [
        id_of(&before, Shape::Subagents, A),
        id_of(&before, Shape::TempTask, A),
    ];
    write(&main, "{}\n");
    let after = w.scan(&idle());
    assert_eq!(
        entry(&after, Kind::ClaudeSubagents, "11111111").protected,
        Some("recent")
    );
    // Used after the scan the owner is looking at: checked again.
    let report = w.delete(&before, &parts, false, &idle());
    assert_eq!(report.freed, 0, "{report:?}");
    assert!(
        report.failed.iter().all(|f| f.code == "recent"),
        "{report:?}"
    );
}

#[test]
fn what_starts_during_a_deletion_is_seen() {
    let w = World::new();
    old(&w.temp(&format!("p/{A}/scratchpad/n.txt")), "n");
    old(&w.temp(&format!("p/{B}/scratchpad/n.txt")), "n");
    let scan = w.scan(&idle());
    let ids = [
        id_of(&scan, Shape::TempTask, A),
        id_of(&scan, Shape::TempTask, B),
    ];
    let mut asked = 0;
    let report = delete(
        &scan,
        &w.roots,
        &ids,
        false,
        DeleteCtx {
            guard: &mut || {
                asked += 1;
                let mut guard = idle();
                if asked > 1 {
                    guard.live.insert(B.into());
                }
                guard
            },
            owners: &mut OwnerCache::default(),
            work: &crate::git::holds_work,
            index_ready: true,
            covers: &|_| true,
        },
        &|_, _| {},
    );
    assert_eq!(report.deleted, [ids[0].clone()]);
    assert_eq!(report.failed[0].code, "live");
    assert!(w.temp(&format!("p/{B}/scratchpad/n.txt")).exists());
}

#[test]
fn a_running_claude_keeps_temp_folders_whoever_else_names_them() {
    let w = World::new();
    // The finished session B names the folder; the running one has not (yet).
    old(
        &w.claude(&format!("projects/p/{B}.jsonl")),
        "/tmp/claude/s/123456789/x",
    );
    old(&w.temp("s/123456789/scratchpad/f"), "abc");
    old(&w.temp(&format!("h/{C}/f")), "abc");
    let scan = w.scan(&idle());
    let ids = [
        id_of(&scan, Shape::TempShared, "123456789"),
        id_of(&scan, Shape::TempTask, C),
    ];
    // A runs since before these were written (`/clear` changed its id).
    let mut running = idle();
    running.live.insert(A.into());
    running.oldest_claude = Some(1);
    let report = w.delete(&scan, &ids, false, &running);
    assert_eq!(report.freed, 0);
    assert!(
        report.failed.iter().all(|f| f.code == "since_start"),
        "{report:?}"
    );
    assert!(w
        .scan(&running)
        .entries
        .iter()
        .all(|e| e.kind != Kind::ClaudeTemp || e.protected == Some("since_start")));
}

#[test]
fn only_a_launcher_or_a_shim_is_covered_by_a_childs_pid_file() {
    let proc = |pid, parent, stem: &str, start| ProcEntry {
        parent: Some(parent),
        exe_stem: stem.into(),
        ..claude_proc(pid, start, &[])
    };
    let file = [pid_file(30, A, 500_000, "cli")];
    // The launcher, directly or through a `cmd` shim: one Claude.
    let direct = [
        claude_proc(10, 400_000, &[]),
        proc(30, 10, "claude", 500_000),
    ];
    assert_eq!(guard_of(&direct, &file).unknown_since, None);
    let shim = [
        claude_proc(10, 400_000, &[]),
        ProcEntry {
            argv: vec!["cmd".into()],
            ..proc(20, 10, "cmd", 450_000)
        },
        proc(30, 20, "claude", 500_000),
    ];
    assert_eq!(guard_of(&shim, &file).unknown_since, None);
    // Helpers of a known Claude and Claude Desktop are not unknown ones.
    let exe = |pid, parent, path: &str| ProcEntry {
        parent: Some(parent),
        argv: vec![path.into(), "--type=renderer".into()],
        ..claude_proc(pid, 100_000, &[])
    };
    let others = [
        claude_proc(30, 500_000, &[]),
        proc(31, 30, "claude", 500_001),
        claude_proc(40, 100_000, &["--ant-search-server"]),
        exe(
            50,
            1,
            r"C:\Users\u\AppData\Local\AnthropicClaude\app-1.0\claude.exe",
        ),
    ];
    let g = guard_of(&others, &file);
    assert_eq!((g.unknown_since, g.oldest_claude), (None, Some(500_000)));
    let cli = [exe(60, 1, r"C:\Users\u\.local\bin\claude.exe")];
    assert_eq!(guard_of(&cli, &[]).unknown_since, Some(100_000));
    // Through a shell it is another Claude: the outer one is unknown, and so
    // is a nested one with no pid file of its own.
    let shell = [
        claude_proc(10, 400_000, &[]),
        ProcEntry {
            argv: vec!["bash".into()],
            ..proc(20, 10, "bash", 450_000)
        },
        proc(30, 20, "claude", 500_000),
    ];
    assert_eq!(guard_of(&shell, &file).unknown_since, Some(400_000));
    let nested = [
        proc(30, 1, "claude", 500_000),
        ProcEntry {
            argv: vec!["bash".into()],
            ..proc(40, 30, "bash", 550_000)
        },
        proc(50, 40, "claude", 600_000),
    ];
    assert_eq!(guard_of(&nested, &file).unknown_since, Some(600_000));
}

#[test]
fn a_claude_that_is_not_in_the_process_list_keeps_its_conversation_a_week() {
    let of = |written| {
        let mut file = pid_file(77, A, 500_000, "cli");
        file.written = written;
        guard_of(&[], &[file]).reason(&[A], Some(1), false)
    };
    assert_eq!(of(1_000_000 - 6 * DAY_SECS), Some("elsewhere"));
    assert_eq!(of(1_000_000 - 8 * DAY_SECS), None);
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn an_old_file_that_only_just_arrived_is_new() {
    let w = World::new();
    let path = w.temp(&format!("h/{A}/unpacked"));
    write(&path, "x");
    fs::File::options()
        .write(true)
        .open(&path)
        .expect("open")
        .set_modified(SystemTime::now() - Duration::from_secs(10 * DAY_SECS))
        .expect("mtime");
    assert_eq!(w.scan(&idle()).entries[0].protected, Some("recent"));
}

#[test]
fn a_hard_linked_file_frees_nothing_and_a_temp_memory_folder_is_ordinary() {
    let w = World::new();
    let kept = w.dir.path().join("kept");
    old(&kept, "12345");
    old(&w.temp(&format!("h/{A}/memory/m")), "abc");
    fs::hard_link(&kept, w.temp(&format!("h/{A}/linked"))).expect("hard link");
    let mut perms = fs::metadata(&kept).expect("meta").permissions();
    perms.set_readonly(true);
    fs::set_permissions(&kept, perms).expect("read only");

    let scan = w.scan(&idle());
    // Totals are what is listed on disk; an item is what deleting it frees.
    assert_eq!((scan.total, total(&w.roots)), (8, 8));
    assert_eq!(scan.entries[0].size, 3);
    let id = id_of(&scan, Shape::TempTask, A);
    assert_eq!(scan.entries[0].protected, None);
    let report = w.delete(&scan, &[id], false, &idle());
    assert_eq!(report.freed, 3);
    // The other name is as it was: there, and still read only.
    assert!(fs::metadata(&kept).expect("meta").permissions().readonly());
}

#[test]
fn a_root_inside_or_equal_to_another_is_walked_once() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (a, b) = (dir.path().join("a"), dir.path().join("b"));
    fs::create_dir_all(a.join("inner")).expect("mkdir");
    fs::create_dir_all(&b).expect("mkdir");
    let roots = distinct_roots(Roots {
        claude: vec![a.clone(), a.join("."), a.join("inner")],
        codex: vec![b.clone()],
        agy: vec![b.clone()],
        temp: vec![a.join("inner")],
        claude_all: Vec::new(),
    });
    assert_eq!(
        roots,
        Roots {
            claude_all: vec![a.clone(), a.join("inner")],
            claude: vec![a],
            codex: vec![b],
            ..Roots::default()
        }
    );
}

#[test]
fn an_appended_transcript_is_searched_from_where_it_ended() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("t.jsonl");
    write(&path, "/tmp/claude/s/111111111/a\n");
    let len = || fs::metadata(&path).expect("meta").len();
    let mut cache = OwnerCache::default();
    assert_eq!(cache.mentions(&path, len(), 1).expect("read").len(), 1);
    let more = format!("{}/tmp/claude/s/222222222/b\n", "x".repeat(500));
    let text = fs::read_to_string(&path).expect("read") + &more;
    write(&path, &text);
    assert_eq!(cache.mentions(&path, len(), 2).expect("read").len(), 2);
}

#[test]
fn a_conversation_and_its_parts_carry_its_title() {
    let w = World::new();
    let line = serde_json::json!({
        "type": "user",
        "cwd": "x",
        "entrypoint": "cli",
        "message": { "role": "user", "content": "fix the parser" },
    });
    old(
        &w.claude(&format!("projects/p/{A}.jsonl")),
        &format!("{line}\n"),
    );
    old(
        &w.claude(&format!("projects/p/{A}/subagents/a.jsonl")),
        "{}",
    );
    w.conversation(B, "x");
    let scan = w.scan(&idle());
    let titles = |kind| entry(&scan, kind, "11111111").title.as_str();
    assert_eq!(titles(Kind::ClaudeConversations), "fix the parser");
    assert_eq!(titles(Kind::ClaudeSubagents), "fix the parser");
    assert_eq!(
        entry(&scan, Kind::ClaudeConversations, "22222222").title,
        ""
    );
}

/// Reads the real agent folders of this machine and changes nothing. Prints
/// counts and seconds only, never a name.
/// `cargo test --release --no-default-features --lib -p ymux real_scan_timing -- --ignored --nocapture`
#[test]
#[ignore = "reads the real agent folders"]
fn real_scan_timing() {
    use std::cell::Cell;
    use std::time::Instant;
    let home = dirs::home_dir().expect("home");
    let roots = distinct_roots(Roots {
        claude: vec![home.join(".claude")],
        codex: vec![home.join(".codex")],
        agy: vec![home.join(".gemini/antigravity-cli")],
        temp: vec![std::env::temp_dir().join("claude")],
        claude_all: Vec::new(),
    });
    for _ in 0..2 {
        let start = Instant::now();
        let bytes = total(&roots);
        println!(
            "full walk without names: {:.1}s ({} MB)",
            start.elapsed().as_secs_f64(),
            bytes / 1_000_000
        );
    }
    let mut owners = OwnerCache::default();
    for run in ["first", "second"] {
        let start = Instant::now();
        let (totals, git, repos) = (Cell::new(0.0), Cell::new(0.0), Cell::new(0));
        let work = |dir: &Path| {
            let at = Instant::now();
            let held = crate::git::holds_work(dir);
            git.set(git.get() + at.elapsed().as_secs_f64());
            repos.set(repos.get() + 1);
            held
        };
        let scan = scan(ScanInput {
            roots: &roots,
            guard: &idle(),
            workspaces: &[],
            owners: &mut owners,
            work: &work,
            on_totals: &|_| totals.set(start.elapsed().as_secs_f64()),
        });
        let all = start.elapsed().as_secs_f64();
        println!(
            "{run}: totals {:.1}s, all {all:.1}s (git {:.1}s in {} repos); files {}, items {}",
            totals.get(),
            git.get(),
            repos.get(),
            scan.kinds.iter().map(|k| k.files).sum::<u64>(),
            scan.entries.len(),
        );
    }
    let (list, _) = super::scan::transcripts(&roots.claude_all);
    let bytes: u64 = list.iter().map(|t| t.len).sum();
    let start = Instant::now();
    let (found, missed) = super::scan::shared_owners(&list, 0, &mut OwnerCache::default());
    println!("folders named: {}, some unread: {missed}", found.len());
    println!(
        "full search: {:.1}s, {} transcripts, {} MB",
        start.elapsed().as_secs_f64(),
        list.len(),
        bytes / 1_000_000
    );
}
