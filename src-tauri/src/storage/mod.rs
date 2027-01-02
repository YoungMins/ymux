//! AI storage: what the agent CLIs keep on disk, and the one way to delete a
//! part of it (CLAUDE.md rule 24). Pure: roots, processes and the token index
//! are injected; the commands are in `storage_commands.rs`.
//!
//! [`classify`] is the allowlist. Only what it returns an [`Item`] for can
//! ever be deleted, and deletion runs it again on the real path.

mod delete;
mod owners;
mod protect;
mod scan;
#[cfg(test)]
mod tests;
mod walk;

pub use delete::{delete, DeleteCtx, Failure, Report};
pub use owners::OwnerCache;
pub use protect::{guard, read_pid_files, remembered_ids, Guard, GuardInput, PidFile, DAY_SECS};
pub use scan::{
    scan, total, Entry, KindTotal, Scan, ScanInput, Target, WorkspaceFolders, WorkspaceTotal,
};

use std::path::PathBuf;

use serde::Serialize;

/// Debug builds only: look at `<this>/{claude,codex,agy,temp}` instead of the
/// real folders, and allow deleting there.
pub const DEV_ROOT_ENV: &str = "YMUX_DEV_STORAGE_ROOT";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Roots {
    pub claude: Vec<PathBuf>,
    pub codex: Vec<PathBuf>,
    pub agy: Vec<PathBuf>,
    /// `<temp>/claude`.
    pub temp: Vec<PathBuf>,
    /// Every Claude folder, nested ones included (`claude` may drop those):
    /// where conversations are looked for.
    pub claude_all: Vec<PathBuf>,
}

/// The roots to scan and whether anything may be deleted: a debug build
/// without the override reads the real folders and deletes nothing.
pub fn resolve_roots(debug_build: bool, dev_root: Option<&str>, real: Roots) -> (Roots, bool) {
    match dev_root.filter(|r| debug_build && !r.trim().is_empty()) {
        Some(root) => {
            let root = PathBuf::from(root);
            let one = |name: &str| vec![root.join(name)];
            let roots = Roots {
                claude_all: one("claude"),
                claude: one("claude"),
                codex: one("codex"),
                agy: one("agy"),
                temp: one("temp"),
            };
            (roots, root.is_absolute())
        }
        None => (real, !debug_build),
    }
}

/// Roots that are one folder, or lie inside another, are walked once: the
/// first spelling of the outermost one. A folder listed twice would offer its
/// items twice and count them twice.
pub fn distinct_roots(roots: Roots) -> Roots {
    let resolved = |p: &PathBuf| std::fs::canonicalize(p).unwrap_or_else(|_| p.clone());
    let mut claude_all: Vec<PathBuf> = Vec::new();
    for dir in &roots.claude {
        let key = |p: &PathBuf| resolved(p).to_string_lossy().into_owned();
        if !claude_all
            .iter()
            .any(|seen| ypath::same_path(&key(seen), &key(dir)))
        {
            claude_all.push(dir.clone());
        }
    }
    let lists = [roots.claude, roots.codex, roots.agy, roots.temp];
    let all: Vec<(usize, PathBuf, String)> = lists
        .iter()
        .enumerate()
        .flat_map(|(list, dirs)| dirs.iter().map(move |d| (list, d.clone())))
        .map(|(list, dir)| {
            let key = resolved(&dir).to_string_lossy().into_owned();
            (list, dir, key)
        })
        .collect();
    let mut out: [Vec<PathBuf>; 4] = Default::default();
    for (i, (list, dir, key)) in all.iter().enumerate() {
        let taken = all.iter().enumerate().any(|(j, (_, _, other))| {
            let same = ypath::same_path(other, key);
            j != i && (same && j < i || !same && crate::fsx::is_within(other, key))
        });
        if !taken {
            out[*list].push(dir.clone());
        }
    }
    let [claude, codex, agy, temp] = out;
    Roots {
        claude,
        codex,
        agy,
        temp,
        claude_all,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tool {
    Claude,
    Codex,
    Agy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    ClaudeTemp,
    ClaudeConversations,
    ClaudeSubagents,
    ClaudeToolResults,
    CodexConversations,
    CodexImages,
    Plugins,
    Antigravity,
    Other,
}

/// The shapes that may be deleted. Codex has none: a rollout can be the
/// history another thread was forked from (`history_base`), which Codex's own
/// delete refuses, and compressed rollouts cannot be read here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Shape {
    /// `<temp>/claude/<folder>/<session uuid>/`
    TempTask,
    /// `<temp>/claude/s/<digits>/`
    TempShared,
    /// `projects/<dir>/<uuid>.jsonl` with its `<uuid>/` folder.
    Conversation,
    /// `projects/<dir>/<uuid>/subagents/`
    Subagents,
    /// `projects/<dir>/<uuid>/tool-results/`
    ToolResults,
}

/// One deletable thing, named by its parts below a root.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Item {
    pub shape: Shape,
    /// The project folder name, or the temp top folder.
    pub group: String,
    /// A session uuid, or the digits of a shared temp folder.
    pub name: String,
}

impl Item {
    /// The folder below the root that holds the item's files.
    pub fn dir_parts(&self) -> Vec<&str> {
        let (group, name) = (self.group.as_str(), self.name.as_str());
        match self.shape {
            Shape::TempTask | Shape::TempShared => vec![group, name],
            Shape::Conversation => vec!["projects", group, name],
            Shape::Subagents => vec!["projects", group, name, "subagents"],
            Shape::ToolResults => vec!["projects", group, name, "tool-results"],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RootKind {
    Claude,
    Codex,
    Agy,
    Temp,
}

/// What a file below a root is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Class {
    pub kind: Kind,
    /// The innermost deletable item holding the file. A conversation also
    /// holds its subagents and tool results.
    pub item: Option<Item>,
}

/// Temp folders that belong to no session.
const TEMP_RESERVED: [&str; 2] = ["bash-edit-diff", "bundled-skills"];

/// A session id as Claude spells its files: 8-4-4-4-12 hex.
pub fn is_uuid(name: &str) -> bool {
    name.len() == 36 && uuid::Uuid::try_parse(name).is_ok()
}

fn is_digits(name: &str) -> bool {
    (6..=20).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_digit())
}

/// The allowlist. `parts` are the names from the root down to a file.
pub fn classify(root: RootKind, parts: &[&str]) -> Class {
    let show = |kind| Class { kind, item: None };
    let item = |kind, shape, group: &str, name: &str| Class {
        kind,
        item: Some(Item {
            shape,
            group: group.into(),
            name: name.into(),
        }),
    };
    match root {
        RootKind::Claude => match parts {
            ["projects", project, file] => match file.strip_suffix(".jsonl") {
                Some(id) if is_uuid(id) => {
                    item(Kind::ClaudeConversations, Shape::Conversation, project, id)
                }
                _ => show(Kind::Other),
            },
            ["projects", project, id, rest @ ..] if is_uuid(id) && !rest.is_empty() => {
                let (kind, shape) = match rest[0] {
                    "subagents" if rest.len() > 1 => (Kind::ClaudeSubagents, Shape::Subagents),
                    "tool-results" if rest.len() > 1 => {
                        (Kind::ClaudeToolResults, Shape::ToolResults)
                    }
                    _ => (Kind::ClaudeConversations, Shape::Conversation),
                };
                item(kind, shape, project, id)
            }
            ["plugins", ..] => show(Kind::Plugins),
            _ => show(Kind::Other),
        },
        RootKind::Temp => match parts {
            ["s", digits, _, ..] if is_digits(digits) => {
                item(Kind::ClaudeTemp, Shape::TempShared, "s", digits)
            }
            [top, id, _, ..] if *top != "s" && !TEMP_RESERVED.contains(top) && is_uuid(id) => {
                item(Kind::ClaudeTemp, Shape::TempTask, top, id)
            }
            _ => show(Kind::ClaudeTemp),
        },
        RootKind::Codex => match parts.first().copied() {
            Some("sessions" | "archived_sessions") => show(Kind::CodexConversations),
            Some("generated_images" | "visualizations") => show(Kind::CodexImages),
            Some("plugins" | "packages" | "vendor_imports") => show(Kind::Plugins),
            _ => show(Kind::Other),
        },
        RootKind::Agy => show(Kind::Antigravity),
    }
}
