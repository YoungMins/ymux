//! The user's own slash commands for an agent CLI, found on disk for the chat
//! view's message box (`agent_chat_commands`, `ChatCommand` of
//! `src/chat/host.ts`). Names are typed into a terminal, so only strictly
//! shaped ones are kept. Every file must lie inside the folder it was found
//! under once links are resolved; reads are bounded; nothing is logged and
//! nothing goes to a device.
//!
//! Where each CLI looks, highest priority first (the first of a name wins):
//! - Claude: skills `<dir>/skills`, then the project's `.claude/skills` (cwd
//!   up to the repository root); commands, the project's before the user's;
//!   enabled plugins (`/plugin:name`); skills synced from claude.ai
//!   (`/anthropic-skills:name`). A skill beats a command of its name, and
//!   Claude runs the personal skill over the project's.
//! - Codex: `.agents/skills` (cwd up to the root), `<CODEX_HOME>/skills`,
//!   `~/.agents/skills`, enabled plugins (all typed `$name`), and the
//!   deprecated `<CODEX_HOME>/prompts` (`/prompts:name`).
//! - agy: its own global skill folders, the workspace's, `~/.gemini/config`,
//!   `~/.agents`, plugins, then the legacy workflows.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;

use crate::accounts::AgentDirs;
use crate::agent_sessions::AgentKind;
use crate::attach::open_plain_leaf;
use crate::remote::clip::is_format_char;

const MAX_COMMANDS: usize = 500;
const FILE_MAX: u64 = 64 * 1024;
/// Claude's `installed_plugins.json` and settings, codex's `config.toml`.
const CONFIG_MAX: u64 = 1024 * 1024;
const DEPTH_MAX: usize = 4;
/// Directory entries one scan may look at.
const ENTRIES_MAX: usize = 20_000;
const ANCESTORS_MAX: usize = 32;
const DESCRIPTION_CHARS: usize = 200;
const ARGS_CHARS: usize = 80;
const TTL: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChatCommand {
    pub name: String,
    pub description: String,
    pub args: String,
    pub source: &'static str,
}

// ------------------------------------------------------------- front matter

/// The top-level `key: value` pairs between a file's opening `---` and the
/// next one. A small subset of YAML: plain (also over several indented
/// lines), quoted and block (`>`, `|`) values; anything nested is skipped.
pub fn front_matter(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut lines = text.trim_start_matches('\u{feff}').lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return out;
    }
    let body: Vec<&str> = lines
        .take_while(|l| !matches!(l.trim_end(), "---" | "..."))
        .collect();
    let mut i = 0;
    while i < body.len() {
        let line = body[i];
        i += 1;
        if line.starts_with([' ', '\t', '#', '-']) {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        // The indented (or blank) lines that belong to this key.
        let start = i;
        while i < body.len() && (body[i].starts_with([' ', '\t']) || body[i].trim().is_empty()) {
            i += 1;
        }
        let more: Vec<&str> = body[start..i].iter().map(|l| l.trim()).collect();
        out.insert(key.trim().to_string(), scalar(value.trim(), &more));
    }
    out
}

fn scalar(first: &str, more: &[&str]) -> String {
    let joined = |parts: Vec<&str>| {
        parts
            .into_iter()
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    };
    // A block: its line breaks matter not, the text is shown on one line.
    if first.starts_with(['>', '|']) {
        return joined(more.to_vec());
    }
    if first.is_empty() {
        // A nested list or map is no text.
        let nested = more
            .iter()
            .find(|l| !l.is_empty())
            .is_some_and(|l| l.starts_with("- ") || l.contains(": ") || l.ends_with(':'));
        return if nested {
            String::new()
        } else {
            let all = joined(more.to_vec());
            unquote(&all).unwrap_or(all)
        };
    }
    let all = joined(std::iter::once(first).chain(more.iter().copied()).collect());
    if let Some(s) = unquote(&all) {
        return s;
    }
    // A comment after a plain value.
    all.split(" #").next().unwrap_or_default().to_string()
}

/// The text of a `"…"` or `'…'` scalar; `None` when `s` is not quoted.
fn unquote(s: &str) -> Option<String> {
    let quote = s.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let mut out = String::new();
    let mut chars = s[1..].chars().peekable();
    while let Some(c) = chars.next() {
        if c == quote {
            if quote == '\'' && chars.peek() == Some(&'\'') {
                out.push('\'');
                chars.next();
                continue;
            }
            return Some(out);
        }
        if c == '\\' && quote == '"' {
            match chars.next() {
                Some('n' | 't') => out.push(' '),
                Some(e) => out.push(e),
                None => {}
            }
            continue;
        }
        out.push(c);
    }
    // No closing quote: not a quoted value after all.
    None
}

// ------------------------------------------------------------------- shapes

/// `^[/$][A-Za-z0-9][A-Za-z0-9._:-]{0,99}$`.
fn valid_name(s: &str) -> bool {
    let Some(rest) = s.strip_prefix(['/', '$']) else {
        return false;
    };
    rest.len() <= 100
        && rest.starts_with(|c: char| c.is_ascii_alphanumeric())
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

fn clip(s: &str, max: usize) -> String {
    let s: String = s
        .chars()
        .map(|c| if c.is_whitespace() { ' ' } else { c })
        .filter(|c| !c.is_control() && !is_format_char(*c))
        .collect();
    s.trim().chars().take(max).collect()
}

// ------------------------------------------------------------------ reading

/// `path` resolved, when that is still inside `root` (itself resolved). No
/// link on the way is followed to another machine to find out.
fn inside(root: &Path, path: &Path) -> Option<PathBuf> {
    let real = local_links(path)?.canonicalize().ok()?;
    real.starts_with(root).then_some(real)
}

fn is_local(path: &Path) -> bool {
    crate::fspath::cwd_is_local(&path.to_string_lossy())
}

/// `path` with its links followed one by one, each only to a local place.
fn local_links(path: &Path) -> Option<PathBuf> {
    crate::fspath::walk_links(
        path,
        |p| std::fs::symlink_metadata(p).map(|m| m.file_type().is_symlink()),
        |p| {
            let target = std::fs::read_link(p)?;
            if is_local(&target) {
                Ok(target)
            } else {
                Err(std::io::ErrorKind::Unsupported.into())
            }
        },
    )
    .ok()
}

/// Where the link `path` leads, when that is on this machine.
fn local_target(path: &Path) -> Option<PathBuf> {
    let real = local_links(path)?.canonicalize().ok()?;
    is_local(&real).then_some(real)
}

/// At most `max` bytes of the plain file `path` inside `root`.
fn read_in(root: &Path, path: &Path, max: u64) -> Option<String> {
    let real = inside(root, path)?;
    let mut bytes = Vec::new();
    open_plain_leaf(&real)
        .ok()??
        .take(max)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// A CLI's own configuration file in `dir`.
fn config_text(dir: &Path, name: &str) -> Option<String> {
    let path = local_links(&dir.join(name))?;
    if !std::fs::metadata(&path).ok()?.is_file() {
        return None;
    }
    let mut text = String::new();
    std::fs::File::open(path)
        .ok()?
        .take(CONFIG_MAX)
        .read_to_string(&mut text)
        .ok()?;
    Some(text)
}

fn config_json(dir: &Path, name: &str) -> Value {
    config_text(dir, name)
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

// ----------------------------------------------------------------- scanning

/// How a found file is named: what goes before its own name.
struct Naming<'a> {
    /// `/`, `$`, `/plugin:` ...
    prefix: &'a str,
    source: &'static str,
}

#[derive(Default)]
struct Scan {
    out: Vec<ChatCommand>,
    seen: HashSet<String>,
    entries: usize,
}

impl Scan {
    fn full(&self) -> bool {
        self.out.len() >= MAX_COMMANDS || self.entries >= ENTRIES_MAX
    }

    /// The entries of `dir` (inside `root`) by name, hidden ones too.
    fn list(&mut self, root: &Path, dir: &Path) -> Vec<(String, PathBuf, bool)> {
        let Some(dir) = inside(root, dir) else {
            return Vec::new();
        };
        let Ok(entries) = std::fs::read_dir(dir) else {
            return Vec::new();
        };
        let left = ENTRIES_MAX.saturating_sub(self.entries);
        let mut out: Vec<_> = entries
            .take(left)
            .flatten()
            .filter_map(|e| {
                let path = e.path();
                // A link to a share is not even looked at.
                if e.file_type().ok()?.is_symlink() {
                    local_target(&path)?;
                }
                let is_dir = std::fs::metadata(&path).ok()?.is_dir();
                Some((e.file_name().into_string().ok()?, path, is_dir))
            })
            .collect();
        self.entries += out.len();
        out.sort();
        out
    }

    /// One command. `own` is its name after the prefix; `front` may rename it
    /// (`rename`), describe it or hide it. A hidden one still holds its name.
    fn add(&mut self, naming: &Naming<'_>, own: &str, text: &str, rename: bool) {
        let front = front_matter(text);
        let get = |k: &str| front.get(k).map(String::as_str).unwrap_or_default();
        let named = format!("{}{}", naming.prefix, get("name"));
        let name = if rename && !get("name").is_empty() && valid_name(&named) {
            named
        } else {
            format!("{}{own}", naming.prefix)
        };
        if self.full() || !valid_name(&name) || !self.seen.insert(name.clone()) {
            return;
        }
        if get("user-invocable") == "false" || get("disable-slash-command") == "true" {
            return;
        }
        self.out.push(ChatCommand {
            name,
            description: clip(get("description"), DESCRIPTION_CHARS),
            args: clip(get("argument-hint"), ARGS_CHARS),
            source: naming.source,
        });
    }

    fn file(&mut self, root: &Path, path: &Path, naming: &Naming<'_>, own: &str, rename: bool) {
        if let Some(text) = read_in(root, path, FILE_MAX) {
            self.add(naming, own, &text, rename);
        }
    }

    /// `dir/**/*.md`; a sub-folder becomes `folder:name`.
    fn commands(&mut self, root: &Path, dir: &Path, naming: &Naming<'_>, depth: usize) {
        for (name, path, is_dir) in self.list(root, dir) {
            if self.full() {
                return;
            }
            if is_dir {
                if depth + 1 < DEPTH_MAX {
                    let prefix = format!("{}{name}:", naming.prefix);
                    let sub = Naming {
                        prefix: &prefix,
                        source: naming.source,
                    };
                    self.commands(root, &path, &sub, depth + 1);
                }
            } else if let Some(stem) = name.strip_suffix(".md") {
                self.file(root, &path, naming, stem, false);
            }
        }
    }

    /// `dir/<skill>/SKILL.md`, looking `depth` folders further down where a
    /// folder is no skill itself. In the user's `own` folders a skill may be a
    /// link to somewhere else on this machine, which then bounds that skill.
    fn skills(&mut self, root: &Path, dir: &Path, naming: &Naming<'_>, depth: usize, own: bool) {
        for (name, path, is_dir) in self.list(root, dir) {
            if self.full() {
                return;
            }
            if !is_dir || name.eq_ignore_ascii_case("synced") {
                continue;
            }
            if own && inside(root, &path).is_none() {
                if let Some(target) = local_target(&path) {
                    // Its `SKILL.md` must be a file of that folder.
                    let skill = target.join("SKILL.md");
                    if local_target(&skill).is_some() {
                        self.file(&target, &skill, naming, &name, true);
                    }
                }
                continue;
            }
            let skill = path.join("SKILL.md");
            if inside(root, &skill).is_some_and(|p| p.is_file()) {
                self.file(root, &skill, naming, &name, true);
            } else if depth > 0 {
                self.skills(root, &path, naming, depth - 1, own);
            }
        }
    }

    /// The skills below `base/rel`.
    fn skills_in(
        &mut self,
        base: &Path,
        rel: &str,
        prefix: &str,
        source: &'static str,
        depth: usize,
        own: bool,
    ) {
        if let Ok(root) = base.canonicalize() {
            // A linked skills folder may not lead out of `base` either.
            if let Some(dir) = inside(&root, &root.join(rel)) {
                self.skills(&dir, &dir, &Naming { prefix, source }, depth, own);
            }
        }
    }

    fn commands_in(&mut self, base: &Path, rel: &str, prefix: &str, source: &'static str) {
        if let Ok(root) = base.canonicalize() {
            if let Some(own) = inside(&root, &root.join(rel)) {
                self.commands(&own, &own, &Naming { prefix, source }, 0);
            }
        }
    }
}

/// The folder itself and its parents up to the repository root, nearest first,
/// never the home folder or above (those are the user's). Without a repository,
/// only the folder itself.
fn project_dirs(cwd: &Path, home: Option<&Path>) -> Vec<PathBuf> {
    let above_home = |d: &Path| {
        home.is_some_and(|h| crate::fsx::is_within(&d.to_string_lossy(), &h.to_string_lossy()))
    };
    let mut out = Vec::new();
    let mut repo = false;
    for d in cwd.ancestors().take(ANCESTORS_MAX) {
        if above_home(d) || d.parent().is_none() {
            break;
        }
        out.push(d.to_path_buf());
        // Its presence only: a link there is not followed.
        if std::fs::symlink_metadata(d.join(".git")).is_ok() {
            repo = true;
            break;
        }
    }
    if !repo {
        out.truncate(1);
    }
    out
}

// ------------------------------------------------------------------- Claude

/// Is `cwd` in the project a plugin was installed for?
fn in_project(entry: &Value, projects: &[PathBuf]) -> bool {
    match entry["scope"].as_str() {
        Some("project" | "local") => entry["projectPath"].as_str().is_some_and(|p| {
            projects
                .iter()
                .any(|d| ypath::same_path(&d.to_string_lossy(), p))
        }),
        _ => true,
    }
}

/// A manifest's `commands` / `skills`: one path or a list of them.
fn paths_of(v: &Value) -> Vec<&str> {
    match v {
        Value::String(s) => vec![s],
        Value::Array(a) => a.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    }
}

/// A manifest's path stays below the plugin: an absolute or `..` one would
/// make the join look (at a share, say) before the containment check does.
fn plain_relative(rel: &&str) -> bool {
    use std::path::Component;
    Path::new(rel)
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
}

fn claude_plugin(scan: &mut Scan, install: &Path, key_name: &str) {
    let Ok(root) = install.canonicalize() else {
        return;
    };
    let manifest: Value = read_in(&root, &root.join(".claude-plugin/plugin.json"), FILE_MAX)
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let name = manifest["name"].as_str().unwrap_or(key_name);
    let prefix = format!("/{name}:");
    let naming = Naming {
        prefix: &prefix,
        source: "plugin",
    };
    // `skills` adds to the default folder.
    let extra = paths_of(&manifest["skills"]);
    for rel in std::iter::once("skills")
        .chain(extra)
        .filter(plain_relative)
    {
        let dir = root.join(rel.trim_start_matches("./"));
        let skill = dir.join("SKILL.md");
        if inside(&root, &skill).is_some_and(|p| p.is_file()) {
            let own = dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            scan.file(&root, &skill, &naming, &own, true);
        } else {
            scan.skills(&root, &dir, &naming, 0, false);
        }
    }
    // `commands` replaces it.
    let listed = paths_of(&manifest["commands"]);
    let listed = if listed.is_empty() {
        vec!["commands"]
    } else {
        listed
    };
    for rel in listed.into_iter().filter(plain_relative) {
        let path = root.join(rel.trim_start_matches("./"));
        if inside(&root, &path).is_some_and(|p| p.is_dir()) {
            scan.commands(&root, &path, &naming, 0);
        } else if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
            scan.file(&root, &path, &naming, stem, false);
        }
    }
}

fn claude(scan: &mut Scan, config: &Path, projects: &[PathBuf]) {
    scan.skills_in(config, "skills", "/", "skill", 0, true);
    for p in projects {
        scan.skills_in(p, ".claude/skills", "/", "skill", 0, false);
    }
    for p in projects {
        scan.commands_in(p, ".claude/commands", "/", "project");
    }
    scan.commands_in(config, "commands", "/", "user");

    // Later files override earlier ones.
    let mut enabled: HashMap<String, bool> = HashMap::new();
    let mut settings = vec![(config.to_path_buf(), "settings.json")];
    if let Some(root) = projects.last() {
        settings.push((root.join(".claude"), "settings.json"));
        settings.push((root.join(".claude"), "settings.local.json"));
    }
    for (dir, name) in settings {
        if let Some(map) = config_json(&dir, name)["enabledPlugins"].as_object() {
            enabled.extend(
                map.iter()
                    .map(|(k, v)| (k.clone(), v != &Value::Bool(false))),
            );
        }
    }
    let installed = config_json(&config.join("plugins"), "installed_plugins.json");
    let mut plugins: Vec<_> = installed["plugins"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, _)| enabled.get(*key) == Some(&true))
        .collect();
    plugins.sort_by_key(|(k, _)| k.as_str());
    for (key, entries) in plugins {
        let entry = entries
            .as_array()
            .into_iter()
            .flatten()
            .find(|e| in_project(e, projects));
        if let Some(path) = entry.and_then(|e| e["installPath"].as_str()) {
            let name = key.split('@').next().unwrap_or_default();
            claude_plugin(scan, Path::new(path), name);
        }
    }
    // Skills synced from claude.ai: `skills/synced/<account>/<skill>`.
    if let Ok(root) = config.canonicalize() {
        let synced = root.join("skills/synced");
        for (_, account, is_dir) in scan.list(&root, &synced) {
            if is_dir {
                let naming = Naming {
                    prefix: "/anthropic-skills:",
                    source: "skill",
                };
                scan.skills(&root, &account, &naming, 0, false);
            }
        }
    }
}

// -------------------------------------------------------------------- Codex

/// The newest version folder of an installed plugin.
fn latest_version(scan: &mut Scan, root: &Path, plugin: &Path) -> Option<PathBuf> {
    let parts = |n: &str| -> Vec<u64> { n.split('.').filter_map(|p| p.parse().ok()).collect() };
    scan.list(root, plugin)
        .into_iter()
        .filter(|(_, _, is_dir)| *is_dir)
        .max_by_key(|(n, _, _)| (parts(n), n.clone()))
        .map(|(_, p, _)| p)
}

fn codex(scan: &mut Scan, config: &Path, home: Option<&Path>, projects: &[PathBuf]) {
    for p in projects {
        scan.skills_in(p, ".agents/skills", "$", "skill", 0, false);
    }
    // Two levels: the bundled ones sit in `skills/.system/<name>`.
    scan.skills_in(config, "skills", "$", "skill", 1, true);
    if let Some(h) = home {
        scan.skills_in(h, ".agents/skills", "$", "skill", 0, true);
    }
    let toml: toml::Table = config_text(config, "config.toml")
        .and_then(|t| toml::from_str(&t).ok())
        .unwrap_or_default();
    let cache = config.join("plugins/cache");
    if let (Some(plugins), Ok(root)) = (
        toml.get("plugins").and_then(|p| p.as_table()),
        cache.canonicalize(),
    ) {
        for (key, v) in plugins {
            if v.get("enabled").and_then(|e| e.as_bool()) == Some(false) {
                continue;
            }
            let Some((name, market)) = key.split_once('@') else {
                continue;
            };
            let dir = root.join(market).join(name);
            if let Some(version) = latest_version(scan, &root, &dir) {
                let prefix = format!("${name}:");
                let naming = Naming {
                    prefix: &prefix,
                    source: "plugin",
                };
                scan.skills(&root, &version.join("skills"), &naming, 0, false);
            }
        }
    }
    // Only the top level of `prompts` is read.
    if let Ok(root) = config.canonicalize() {
        let naming = Naming {
            prefix: "/prompts:",
            source: "user",
        };
        for (name, path, is_dir) in scan.list(&root, &root.join("prompts")) {
            if let Some(stem) = name.strip_suffix(".md").filter(|_| !is_dir) {
                scan.file(&root, &path, &naming, stem, false);
            }
        }
    }
}

// ---------------------------------------------------------------------- agy

/// Workspace customisation folders agy recognises.
const AGY_WORKSPACE: [&str; 4] = [".agents", ".agent", "_agents", "_agent"];

fn agy_plugins(scan: &mut Scan, base: &Path, rel: &str, disabled: &Value) {
    let Ok(root) = base.canonicalize() else {
        return;
    };
    for (folder, path, is_dir) in scan.list(&root, &root.join(rel)) {
        let off = &disabled[&folder];
        if !is_dir || off["enabled"] == Value::Bool(false) || off["disabled"] == Value::Bool(true) {
            continue;
        }
        let manifest = ["plugin.json", ".antigravity-plugin/plugin.json"]
            .iter()
            .find_map(|f| read_in(&root, &path.join(f), FILE_MAX))
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .unwrap_or_default();
        let name = manifest["name"].as_str().unwrap_or(&folder);
        let prefix = format!("/{name}:");
        let naming = Naming {
            prefix: &prefix,
            source: "plugin",
        };
        scan.skills(&root, &path.join("skills"), &naming, 0, false);
    }
}

/// `gemini`: `~/.gemini`, the parent of agy's data directory.
fn agy(scan: &mut Scan, data: &Path, home: Option<&Path>, projects: &[PathBuf]) {
    let Some(gemini) = data.parent() else {
        return;
    };
    scan.skills_in(data, "skills", "/", "skill", 0, true);
    scan.skills_in(gemini, "skills", "/", "skill", 0, true);
    for p in projects {
        for folder in AGY_WORKSPACE {
            scan.skills_in(p, &format!("{folder}/skills"), "/", "skill", 0, false);
        }
    }
    scan.skills_in(gemini, "config/skills", "/", "skill", 0, true);
    if let Some(h) = home {
        scan.skills_in(h, ".agents/skills", "/", "skill", 0, true);
    }
    let config = config_json(&gemini.join("config"), "config.json");
    for p in projects {
        for folder in AGY_WORKSPACE {
            agy_plugins(scan, p, &format!("{folder}/plugins"), &config["plugins"]);
        }
    }
    agy_plugins(scan, gemini, "config/plugins", &config["plugins"]);
    for p in projects {
        for folder in AGY_WORKSPACE {
            scan.commands_in(p, &format!("{folder}/workflows"), "/", "project");
        }
    }
    scan.commands_in(gemini, "config/global_workflows", "/", "user");
    scan.commands_in(gemini, "config/workflows", "/", "user");
}

// ------------------------------------------------------------------- public

/// The commands of `kind` for a pane with these account directories and this
/// working directory (`""` or a non-local one: no project commands), by name.
pub fn scan(kind: AgentKind, dirs: &AgentDirs, home: Option<&Path>, cwd: &str) -> Vec<ChatCommand> {
    let cwd = Path::new(cwd);
    let projects = if cwd.is_absolute() && crate::fspath::cwd_is_local(&cwd.to_string_lossy()) {
        project_dirs(cwd, home)
    } else {
        Vec::new()
    };
    let mut scan = Scan::default();
    // An unknown directory is no folder at all, never the current one.
    let config = Path::new(dirs.for_agent(kind));
    if config.is_absolute() {
        match kind {
            AgentKind::Claude => claude(&mut scan, config, &projects),
            AgentKind::Codex => codex(&mut scan, config, home, &projects),
            AgentKind::Agy => agy(&mut scan, config, home, &projects),
        }
    }
    scan.out.sort_by(|a, b| a.name.cmp(&b.name));
    scan.out
}

type Key = (AgentKind, String, String);

/// [`scan`], kept for a few seconds per (agent, its directory, cwd).
pub fn cached(kind: AgentKind, dirs: &AgentDirs, cwd: &str) -> Vec<ChatCommand> {
    static CACHE: Mutex<Vec<(Key, Instant, Vec<ChatCommand>)>> = Mutex::new(Vec::new());
    let key = (kind, dirs.for_agent(kind).to_string(), cwd.to_string());
    {
        let mut cache = CACHE.lock();
        cache.retain(|(_, at, _)| at.elapsed() < TTL);
        if let Some((_, _, v)) = cache.iter().find(|(k, _, _)| *k == key) {
            return v.clone();
        }
    }
    // No lock across the disk reads.
    let found = scan(kind, dirs, dirs::home_dir().as_deref(), cwd);
    CACHE.lock().push((key, Instant::now(), found.clone()));
    found
}

#[cfg(test)]
#[path = "agent_commands_tests.rs"]
mod tests;
