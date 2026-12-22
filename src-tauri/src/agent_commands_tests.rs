use std::fs;

use super::*;

struct Tree(tempfile::TempDir);

impl Tree {
    fn new() -> Self {
        Self(tempfile::tempdir().unwrap())
    }

    fn path(&self, rel: &str) -> PathBuf {
        rel.split('/')
            .filter(|p| !p.is_empty())
            .fold(self.0.path().to_path_buf(), |d, p| d.join(p))
    }

    fn write(&self, rel: &str, text: &str) {
        let p = self.path(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    fn dirs(&self) -> AgentDirs {
        let s = |rel: &str| self.path(rel).display().to_string();
        AgentDirs {
            claude: s("home/.claude"),
            codex: s("home/.codex"),
            agy: s("home/.gemini/antigravity-cli"),
            claude_env: None,
        }
    }

    fn scan(&self, kind: AgentKind, cwd: &str) -> Vec<ChatCommand> {
        let cwd = self.path(cwd).display().to_string();
        scan(kind, &self.dirs(), Some(&self.path("home")), &cwd)
    }
}

fn md(front: &str) -> String {
    format!("---\n{front}\n---\nbody\n")
}

fn names(c: &[ChatCommand]) -> Vec<&str> {
    c.iter().map(|c| c.name.as_str()).collect()
}

fn get<'a>(c: &'a [ChatCommand], name: &str) -> &'a ChatCommand {
    c.iter().find(|c| c.name == name).expect(name)
}

#[test]
fn front_matter_values() {
    let f = front_matter(
        "\u{feff}---\r\n\
name: plain name # comment\r\n\
description: >-\r\n  folded over\r\n\r\n  two lines\r\n\
quoted: \"a \\\"b\\\": c\r\n  d\"\r\n\
single: 'it''s'\r\n\
argument-hint: [file] [mode]\r\n\
long: starts here\r\n  and goes on\r\n\
below:\r\n  indented text\r\n\
metadata:\r\n  version: 1\r\n\
tools:\r\n  - a\r\n\
open: \"no end\r\n\
---\r\nafter: body\r\n",
    );
    let get = |k: &str| f.get(k).map(String::as_str);
    assert_eq!(get("name"), Some("plain name"));
    assert_eq!(get("description"), Some("folded over two lines"));
    assert_eq!(get("quoted"), Some("a \"b\": c d"));
    assert_eq!(get("single"), Some("it's"));
    assert_eq!(get("argument-hint"), Some("[file] [mode]"));
    assert_eq!(get("long"), Some("starts here and goes on"));
    assert_eq!(get("below"), Some("indented text"));
    assert_eq!((get("metadata"), get("tools")), (Some(""), Some("")));
    assert_eq!(get("open"), Some("\"no end"));
    assert_eq!(get("after"), None);
    assert!(front_matter("name: x\n").is_empty());
}

#[test]
fn claude_commands_skills_and_precedence() {
    let t = Tree::new();
    t.write(
        "home/.claude/commands/deploy.md",
        &md("description: user deploy"),
    );
    t.write("home/.claude/commands/front/end/x.md", "no front matter");
    t.write("home/.claude/commands/a/b/c/d/too-deep.md", "x");
    t.write("home/.claude/commands/bad name.md", "x");
    t.write("home/.claude/commands/notes.txt", "x");
    t.write("home/.claude/commands/both.md", &md("description: command"));
    t.write(
        "home/.claude/skills/both/SKILL.md",
        &md("description: skill"),
    );
    t.write(
        "home/.claude/skills/twice/SKILL.md",
        &md("description: personal"),
    );
    t.write("home/.claude/skills/dir/SKILL.md", &md("name: renamed"));
    t.write(
        "home/.claude/skills/hidden/SKILL.md",
        &md("user-invocable: false"),
    );
    t.write("home/.claude/commands/hidden.md", "x");
    t.write(
        "home/.claude/skills/synced/acc/pdf/SKILL.md",
        &md("name: pdf"),
    );
    fs::create_dir_all(t.path("repo/.git")).unwrap();
    t.write(
        "repo/.claude/commands/deploy.md",
        &md("description: project deploy\nargument-hint: <env>"),
    );
    t.write(
        "repo/.claude/skills/twice/SKILL.md",
        &md("description: project"),
    );
    t.write("repo/sub/.claude/commands/near.md", "x");
    t.write(".claude/commands/outside-the-repo.md", "x");
    let c = t.scan(AgentKind::Claude, "repo/sub");
    assert_eq!(
        names(&c),
        [
            "/anthropic-skills:pdf",
            "/both",
            "/deploy",
            "/front:end:x",
            "/near",
            "/renamed",
            "/twice",
        ]
    );
    let deploy = get(&c, "/deploy");
    assert_eq!(
        (
            deploy.description.as_str(),
            deploy.args.as_str(),
            deploy.source
        ),
        ("project deploy", "<env>", "project")
    );
    assert_eq!(get(&c, "/both").description, "skill");
    assert_eq!(get(&c, "/twice").description, "personal");
    assert_eq!(get(&c, "/front:end:x").source, "user");
}

#[test]
fn claude_plugins_must_be_installed_and_enabled() {
    let t = Tree::new();
    let install = |rel: &str| t.path(rel).display().to_string().replace('\\', "/");
    fs::create_dir_all(t.path("repo/.git")).unwrap();
    t.write(
        "home/.claude/plugins/installed_plugins.json",
        &format!(
            r#"{{"version":2,"plugins":{{
            "one@m":[{{"scope":"user","installPath":"{}"}}],
            "off@m":[{{"scope":"user","installPath":"{}"}}],
            "other@m":[{{"scope":"project","projectPath":"/elsewhere","installPath":"{}"}}]}}}}"#,
            install("p/one"),
            install("p/one"),
            install("p/one"),
        ),
    );
    t.write(
        "home/.claude/settings.json",
        r#"{"enabledPlugins":{"one@m":true,"off@m":true,"other@m":true}}"#,
    );
    t.write(
        "repo/.claude/settings.local.json",
        r#"{"enabledPlugins":{"off@m":false}}"#,
    );
    t.write(
        "p/one/.claude-plugin/plugin.json",
        r#"{"name":"uno","commands":["./cmd/","./extra.md","../../escape.md"],"skills":["./more/s2"]}"#,
    );
    t.write("p/one/cmd/go.md", &md("description: go"));
    t.write("p/one/commands/replaced.md", "x");
    t.write("p/one/extra.md", "x");
    t.write("escape.md", "x");
    t.write("p/one/skills/s1/SKILL.md", &md("description: one"));
    t.write("p/one/more/s2/SKILL.md", &md("description: two"));
    let c = t.scan(AgentKind::Claude, "repo");
    assert_eq!(names(&c), ["/uno:extra", "/uno:go", "/uno:s1", "/uno:s2"]);
    assert!(c.iter().all(|c| c.source == "plugin"));
}

#[test]
fn codex_skills_prompts_and_plugins() {
    let t = Tree::new();
    fs::create_dir_all(t.path("repo/.git")).unwrap();
    t.write(
        "repo/.agents/skills/mine/SKILL.md",
        &md("description: project"),
    );
    t.write("home/.codex/skills/mine/SKILL.md", &md("description: user"));
    t.write("home/.codex/skills/.system/sys/SKILL.md", &md("name: sys"));
    t.write("home/.agents/skills/agents-one/SKILL.md", "x");
    t.write(
        "home/.codex/prompts/draft.md",
        &md("argument-hint: FILES=<p>"),
    );
    t.write("home/.codex/prompts/sub/deep.md", "x");
    t.write(
        "home/.codex/config.toml",
        "[plugins.\"pl@m\"]\nenabled = true\n[plugins.\"no@m\"]\nenabled = false\n",
    );
    t.write(
        "home/.codex/plugins/cache/m/pl/1.9.0/skills/old/SKILL.md",
        "x",
    );
    t.write(
        "home/.codex/plugins/cache/m/pl/1.10.0/skills/new/SKILL.md",
        "x",
    );
    t.write(
        "home/.codex/plugins/cache/m/no/1.0.0/skills/x/SKILL.md",
        "x",
    );
    let c = t.scan(AgentKind::Codex, "repo");
    assert_eq!(
        names(&c),
        ["$agents-one", "$mine", "$pl:new", "$sys", "/prompts:draft"]
    );
    assert_eq!(get(&c, "$mine").description, "project");
    assert_eq!(get(&c, "/prompts:draft").args, "FILES=<p>");
}

#[test]
fn agy_skills_plugins_and_workflows() {
    let t = Tree::new();
    fs::create_dir_all(t.path("repo/.git")).unwrap();
    t.write(
        "repo/.agents/skills/ws/SKILL.md",
        &md("description: workspace"),
    );
    t.write("repo/.agents/workflows/ws.md", &md("description: workflow"));
    t.write("repo/.agents/workflows/flow.md", "x");
    t.write("home/.gemini/config/skills/global/SKILL.md", "x");
    t.write(
        "home/.gemini/antigravity-cli/skills/cli/SKILL.md",
        &md("disable-slash-command: true"),
    );
    t.write("home/.gemini/config/global_workflows/g.md", "x");
    t.write(
        "home/.gemini/config/plugins/fig/plugin.json",
        r#"{"name":"figma"}"#,
    );
    t.write("home/.gemini/config/plugins/fig/skills/use/SKILL.md", "x");
    t.write("home/.gemini/config/plugins/off/skills/no/SKILL.md", "x");
    t.write(
        "home/.gemini/config/config.json",
        r#"{"plugins":{"off":{"enabled":false}}}"#,
    );
    let c = t.scan(AgentKind::Agy, "repo");
    assert_eq!(names(&c), ["/figma:use", "/flow", "/g", "/global", "/ws"]);
    assert_eq!(get(&c, "/ws").description, "workspace");
}

#[test]
fn bounds_links_and_places_that_are_no_project() {
    let t = Tree::new();
    for i in 0..510 {
        t.write(&format!("home/.claude/commands/c{i:03}.md"), "x");
    }
    assert_eq!(t.scan(AgentKind::Claude, "").len(), MAX_COMMANDS);

    let t = Tree::new();
    let long = format!("description: \"a\\u\u{202e}{}\"", "d".repeat(300));
    t.write("home/.claude/commands/long.md", &md(&long));
    t.write(
        "home/.claude/commands/huge.md",
        &format!("---\nx: {}\ndescription: late\n---\n", "x".repeat(70_000)),
    );
    // A link that leads out of the commands folder.
    t.write("elsewhere/stolen.md", "x");
    let target = t.path("elsewhere");
    let link = t.path("home/.claude/commands/link");
    #[cfg(windows)]
    let linked = std::process::Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .args([&link, &target])
        .output()
        .is_ok_and(|o| o.status.success());
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&target, &link).is_ok();
    assert!(linked);
    // Without a repository only the folder itself counts.
    t.write("plain/.claude/commands/up.md", "x");
    t.write("plain/in/.claude/commands/here.md", "x");
    let c = t.scan(AgentKind::Claude, "plain/in");
    assert_eq!(names(&c), ["/here", "/huge", "/long"]);
    assert_eq!(get(&c, "/huge").description, "");
    assert_eq!(
        get(&c, "/long").description.chars().count(),
        DESCRIPTION_CHARS
    );
    assert!(!get(&c, "/long").description.contains('\u{202e}'));
    // The home folder is no project, and unknown dirs read nothing.
    assert_eq!(
        names(&t.scan(AgentKind::Claude, "home")),
        ["/huge", "/long"]
    );
    let empty = AgentDirs {
        claude: String::new(),
        ..t.dirs()
    };
    assert!(scan(AgentKind::Claude, &empty, None, "relative").is_empty());
}

/// A junction (Windows) or symlink at `link` to the folder `target`.
fn link_dir(link: &Path, target: &Path) {
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    #[cfg(windows)]
    let linked = std::process::Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .args([link, target])
        .output()
        .is_ok_and(|o| o.status.success());
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(target, link).is_ok();
    assert!(linked);
}

#[test]
fn a_linked_skill_counts_in_the_users_own_folders_only() {
    let t = Tree::new();
    t.write(
        "elsewhere/linked/SKILL.md",
        &md("description: from elsewhere"),
    );
    t.write("repo/.git/HEAD", "x");
    let target = t.path("elsewhere/linked");
    link_dir(&t.path("home/.claude/skills/mine"), &target);
    link_dir(&t.path("home/.codex/skills/mine"), &target);
    link_dir(&t.path("home/.gemini/antigravity-cli/skills/mine"), &target);
    link_dir(&t.path("repo/.claude/skills/theirs"), &target);
    link_dir(&t.path("repo/.agents/skills/theirs"), &target);
    let c = t.scan(AgentKind::Claude, "repo");
    assert_eq!(names(&c), ["/mine"]);
    assert_eq!(get(&c, "/mine").description, "from elsewhere");
    assert_eq!(names(&t.scan(AgentKind::Codex, "repo")), ["$mine"]);
    assert_eq!(names(&t.scan(AgentKind::Agy, "repo")), ["/mine"]);
}

#[test]
fn a_plugin_manifest_path_stays_below_the_plugin() {
    for bad in ["../x", "/abs", "a/../../x"] {
        assert!(!plain_relative(&bad), "{bad}");
    }
    #[cfg(windows)]
    for bad in [r"..\x", r"\\host\share\s", r"C:\x", "C:x"] {
        assert!(!plain_relative(&bad), "{bad}");
    }
    for ok in ["./skills", "a/b.md"] {
        assert!(plain_relative(&ok), "{ok}");
    }
}

#[cfg(windows)]
#[test]
fn the_home_folder_is_no_project_however_it_is_spelled() {
    let t = Tree::new();
    let repo = t.path("home");
    let spelled = PathBuf::from(repo.to_string_lossy().to_uppercase());
    assert!(project_dirs(&repo, Some(&spelled)).is_empty());
}

#[test]
fn names_are_strictly_shaped() {
    for ok in ["/a", "$b:c.d_e-f", "/prompts:x"] {
        assert!(valid_name(ok), "{ok}");
    }
    let long = format!("/{}", "a".repeat(101));
    for bad in ["a", "/", "/-a", "/a b", "/a;b", "//a", "/é", &long] {
        assert!(!valid_name(bad), "{bad}");
    }
}

/// What this PC has: `YMUX_LIVE_COMMANDS=<cwd>`.
#[test]
#[ignore = "reads the real account folders"]
fn live_commands() {
    let cwd = std::env::var("YMUX_LIVE_COMMANDS").unwrap();
    let home = dirs::home_dir();
    let dirs = crate::accounts::home_dirs(home.as_deref());
    for kind in [AgentKind::Claude, AgentKind::Codex, AgentKind::Agy] {
        let start = Instant::now();
        let c = scan(kind, &dirs, home.as_deref(), &cwd);
        let count = |s: &str| c.iter().filter(|c| c.source == s).count();
        println!(
            "{:?}: {} in {:?} (skill {}, plugin {}, user {}, project {}; {} without description)",
            kind,
            c.len(),
            start.elapsed(),
            count("skill"),
            count("plugin"),
            count("user"),
            count("project"),
            c.iter().filter(|c| c.description.is_empty()).count()
        );
        let sample: Vec<_> = c.iter().step_by(c.len() / 8 + 1).map(|c| &c.name).collect();
        println!("  {sample:?}");
    }
}
