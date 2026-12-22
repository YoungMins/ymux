//! Picture files a conversation names (`fileimg`, rule 19).

use super::fileimg::{self, Files};
use super::*;
use tempfile::TempDir;

const SID: &str = "0a1b2c3d-0000-4000-8000-000000000001";

fn png(extra: usize) -> Vec<u8> {
    let mut v = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    v.extend(std::iter::repeat(7u8).take(extra));
    v
}

struct Env {
    cwd: TempDir,
    /// A folder that is NOT a root.
    other: TempDir,
    /// Stand-ins for the temp and pasted-images roots (empty, unrelated).
    temp: TempDir,
    paste: TempDir,
}

impl Env {
    fn new() -> Env {
        Env {
            cwd: TempDir::new().unwrap(),
            other: TempDir::new().unwrap(),
            temp: TempDir::new().unwrap(),
            paste: TempDir::new().unwrap(),
        }
    }
    fn cwd(&self) -> String {
        self.cwd.path().to_string_lossy().into_owned()
    }
    fn files(&self) -> Files {
        Files::with_roots(&self.cwd(), self.temp.path(), self.paste.path())
    }
}

fn text_item(text: &str) -> Item {
    Item {
        role: "assistant",
        text: text.to_string(),
        ts_ms: 0,
        idx: 0,
        images: Vec::new(),
        link: Link::None,
        named: Vec::new(),
        extra: None,
        plan: String::new(),
        todos: Vec::new(),
    }
}

fn listed(files: &Files, text: &str) -> Vec<Img> {
    let mut items = vec![text_item(text)];
    attach_files(&mut items, files);
    items.remove(0).images
}

fn put(dir: &Path, rel: &str, bytes: &[u8]) -> PathBuf {
    let p = dir.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, bytes).unwrap();
    p
}

#[test]
fn a_path_inside_the_cwd_is_listed_with_its_signature_type() {
    let e = Env::new();
    let p = put(e.cwd.path(), "shots/home.png", &png(100));
    let got = listed(&e.files(), &format!("Saved to {}", p.to_string_lossy()));
    assert_eq!(got.len(), 1);
    assert_eq!((got[0].kind, got[0].size), ("image/png", 108));
}

#[test]
fn paths_outside_every_root_stay_plain_text() {
    let e = Env::new();
    let p = put(e.other.path(), "x.png", &png(10));
    assert!(listed(&e.files(), &format!("see {}", p.to_string_lossy())).is_empty());
    // `..` out of the cwd is canonicalised first.
    let up = format!(
        "{}/../{}/x.png",
        e.cwd(),
        e.other.path().file_name().unwrap().to_string_lossy()
    );
    assert!(listed(&e.files(), &up).is_empty());
}

#[test]
fn the_temp_and_pasted_roots_are_allowed() {
    let e = Env::new();
    let a = put(e.temp.path(), "t.png", &png(10));
    let b = put(e.paste.path(), "p.png", &png(10));
    let text = format!("{} and {}", a.to_string_lossy(), b.to_string_lossy());
    assert_eq!(listed(&e.files(), &text).len(), 2);
}

#[test]
fn a_relative_path_means_the_live_cwd() {
    let e = Env::new();
    put(e.cwd.path(), "out/plot.png", &png(10));
    assert_eq!(listed(&e.files(), "wrote ./out/plot.png.").len(), 1);
    assert_eq!(listed(&e.files(), "wrote out/plot.png").len(), 1);
    // Another cwd resolves it elsewhere (nothing there).
    let f = Files::with_roots(
        &e.other.path().to_string_lossy(),
        e.temp.path(),
        e.paste.path(),
    );
    assert!(listed(&f, "wrote ./out/plot.png").is_empty());
    // No cwd: a relative path is nothing.
    let f = Files::with_roots("", e.temp.path(), e.paste.path());
    assert!(listed(&f, "wrote ./out/plot.png").is_empty());
}

#[cfg(unix)]
#[test]
fn a_link_pointing_outside_a_root_is_refused() {
    let e = Env::new();
    let real = put(e.other.path(), "secret.png", &png(10));
    std::os::unix::fs::symlink(&real, e.cwd.path().join("link.png")).unwrap();
    assert!(listed(&e.files(), "see link.png").is_empty());
    std::os::unix::fs::symlink(e.other.path(), e.cwd.path().join("dir")).unwrap();
    assert!(listed(&e.files(), "see dir/secret.png").is_empty());
}

#[test]
fn a_file_that_is_not_a_picture_or_is_too_big_is_not_listed() {
    let e = Env::new();
    put(e.cwd.path(), "fake.png", b"just text, not a picture");
    assert!(listed(&e.files(), "fake.png").is_empty());
    put(e.cwd.path(), "empty.png", b"");
    assert!(listed(&e.files(), "empty.png").is_empty());
    put(
        e.cwd.path(),
        "big.png",
        &png(pics::IMAGE_MAX as usize - 8 + 1),
    );
    assert!(listed(&e.files(), "big.png").is_empty());
    put(e.cwd.path(), "max.png", &png(pics::IMAGE_MAX as usize - 8));
    assert_eq!(listed(&e.files(), "max.png").len(), 1);
    // A folder with a picture's name.
    std::fs::create_dir_all(e.cwd.path().join("d.png")).unwrap();
    assert!(listed(&e.files(), "d.png").is_empty());
}

#[test]
fn the_probe_budget_bounds_the_files_a_request_touches() {
    let e = Env::new();
    let text: String = (0..fileimg::LINE_MAX)
        .map(|i| format!("missing{i}.png "))
        .collect();
    let f = e.files();
    let mut items = vec![text_item(&text)];
    attach_files(&mut items, &f);
    assert!(items[0].images.is_empty());
    // The same names again cost nothing more, and a new one is past the budget.
    put(e.cwd.path(), "late.png", &png(10));
    assert!(listed(&f, "late.png").is_empty());
    assert_eq!(listed(&e.files(), "late.png").len(), 1);
}

#[test]
fn mentions_find_paths_in_running_text() {
    let m = fileimg::mentions_in(
        "Saved to C:\\proj\\shots\\home.png. Also ![c](./out/a.JPG), \"C:\\my shots\\b c.png\" \
         http://x.test/y.png ~/h.png 'q r.webp' notes.txt",
    );
    assert_eq!(
        m,
        [
            "C:\\proj\\shots\\home.png",
            "./out/a.JPG",
            "C:\\my shots\\b c.png",
            "q r.webp"
        ]
    );
    // Distinct paths, in order; at most LINE_MAX.
    let c = fileimg::collect(["a.png b.png", "a.png c.gif"].into_iter());
    assert_eq!(
        c,
        [
            (0, "a.png".into()),
            (0, "b.png".into()),
            (1, "c.gif".into())
        ]
    );
}

// ------------------------------------------------------------- end to end

fn agy_session(root: &Path, text: &str) -> PathBuf {
    let line = json!({"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE",
        "status":"DONE","created_at":"2026-12-09T10:00:00Z","content":text})
    .to_string();
    let p = crate::agent_scan_disk::agy_transcript_path(root, SID);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, format!("{line}\n")).unwrap();
    p
}

fn opened(root: &Path, p: &Path) -> Opened {
    let b = Binding {
        agent: AgentKind::Agy,
        session_id: SID,
        record_cwd: "",
        source: IdSource::Hook,
    };
    open(&b, root, p, "/w").unwrap()
}

fn list(root: &Path, p: &Path, files: Option<Files>) -> Value {
    let rd = Rd {
        agent: AgentKind::Agy,
        images: true,
        big: true,
        redact: true,
        rich: false,
        sub: false,
    };
    read_opened_with(rd, SID, opened(root, p), "", None, &mut 0, files).unwrap()
}

fn fetch(
    root: &Path,
    p: &Path,
    files: &Files,
    conv: &str,
    id: &str,
    cache: &mut PicCache,
) -> Value {
    image_opened_in(
        files,
        AgentKind::Agy,
        SID,
        opened(root, p),
        "pane",
        conv,
        id,
        0,
        true,
        cache,
        &mut 0,
    )
    .unwrap()
}

#[test]
fn listing_and_serving_a_named_file_revet_every_time() {
    let e = Env::new();
    let root = TempDir::new().unwrap();
    let shot = put(e.cwd.path(), "home.png", &png(1000));
    let t = agy_session(root.path(), &format!("Saved to {}", shot.to_string_lossy()));

    // Sharing off (no `Files`): nothing is listed.
    let off = list(root.path(), &t, None);
    assert!(off["items"][0].get("images").is_none());

    let v = list(root.path(), &t, Some(e.files()));
    let conv = v["conv"].as_str().unwrap().to_string();
    let img = &v["items"][0]["images"][0];
    let id = img["id"].as_str().unwrap().to_string();
    assert!(id.ends_with(".1000"), "{id}");
    assert_eq!(
        (img["type"].as_str(), img["size"].as_u64()),
        (Some("image/png"), Some(1008))
    );

    // Ids are the same on every listing and never meet embedded ones.
    assert_eq!(list(root.path(), &t, Some(e.files()))["items"], v["items"]);
    assert!(pics::parse_id(&id).is_none());
    assert!(fileimg::parse_id("5.100").is_none() && fileimg::parse_id(&id).is_some());

    let mut cache = PicCache::default();
    let r = fetch(root.path(), &t, &e.files(), &conv, &id, &mut cache);
    assert_eq!(
        (r["type"].as_str(), r["size"].as_u64(), r["parts"].as_u64()),
        (Some("image/png"), Some(1008), Some(1))
    );
    // A wrong conv, or an embedded id on an agy pane, is gone.
    assert_eq!(
        fetch(root.path(), &t, &e.files(), "zz", &id, &mut cache),
        gone()
    );
    let off_id = id.replace(".1000", ".100");
    assert_eq!(
        fetch(root.path(), &t, &e.files(), &conv, &off_id, &mut cache),
        gone()
    );
    // An id past the line's paths is gone.
    let past = id.replace(".1000", ".1001");
    assert_eq!(
        fetch(root.path(), &t, &e.files(), &conv, &past, &mut cache),
        gone()
    );

    // Replaced by a different file: the cache is not served stale.
    std::fs::write(&shot, png(3000)).unwrap();
    let r = fetch(root.path(), &t, &e.files(), &conv, &id, &mut cache);
    assert_eq!(r["size"].as_u64(), Some(3008));

    // Moved outside every root between listing and fetch: gone, and dropped.
    let moved = e.other.path().join("home.png");
    std::fs::rename(&shot, &moved).unwrap();
    assert_eq!(
        fetch(root.path(), &t, &e.files(), &conv, &id, &mut cache),
        gone()
    );
    assert!(cache.is_empty());
    // Deleted: gone.
    std::fs::remove_file(&moved).unwrap();
    assert_eq!(
        fetch(root.path(), &t, &e.files(), &conv, &id, &mut cache),
        gone()
    );
}

// ------------------------------------------------- no disk for the wrong paths

#[test]
fn network_device_and_stream_spellings_are_refused_from_the_text_alone() {
    for raw in [
        r"\\server\share\a.png",
        r"\\wsl$\Ubuntu\home\a.png",
        r"\\wsl.localhost\Ubuntu\a.png",
        r"\\localhost\c$\a.png",
        r"\\127.0.0.1\c$\a.png",
        r"\\.\C:\a.png",
        r"\\?\UNC\server\share\a.png",
        "bad\u{1}name.png",
    ] {
        assert!(
            fileimg::lexical_candidate(raw, Some("/w")).is_none(),
            "{raw}"
        );
    }
    // A local path is still a candidate, folded; a relative one needs a cwd.
    let c = fileimg::lexical_candidate("./a/../b.png", Some("/w/x")).unwrap();
    assert!(c.ends_with("b.png") && !c.to_string_lossy().contains(".."));
    assert!(fileimg::lexical_candidate("b.png", None).is_none());
    #[cfg(windows)]
    {
        assert!(fileimg::lexical_candidate(r"C:\w\a.png:stream.png", None).is_none());
        assert!(fileimg::lexical_candidate(r"C:\w\a.png::$DATA", None).is_none());
        assert!(fileimg::lexical_candidate(r"C:\w\a.png", None).is_some());
    }
}

#[test]
fn a_path_no_root_could_hold_is_not_probed() {
    let e = Env::new();
    let f = e.files();
    // Outside every root, UNC and device spellings: no probe is spent.
    for i in 0..(fileimg::PROBES_MAX + 5) {
        assert!(f.describe(&format!(r"\\server\share\{i}.png")).is_none());
        assert!(f
            .describe(&format!("/definitely/elsewhere/{i}.png"))
            .is_none());
    }
    put(e.cwd.path(), "ok.png", &png(10));
    assert!(f.describe("ok.png").is_some());
}

#[test]
fn a_broad_cwd_is_no_root_but_its_subfolders_are() {
    let e = Env::new();
    let (temp, paste) = (e.temp.path(), e.paste.path());
    let stray = put(e.other.path(), "x.png", &png(10));
    let text = format!("see {}", stray.to_string_lossy());
    // A filesystem root as cwd.
    let fs_root = std::env::temp_dir()
        .ancestors()
        .last()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let f = Files::with_policy(&fs_root, temp, paste, None, &[]);
    assert!(listed(&f, &text).is_empty());
    // The home folder itself, and a folder above it.
    let parent = e.other.path().parent().unwrap().to_path_buf();
    let broad = e.other.path().to_string_lossy().into_owned();
    for home in [e.other.path().to_path_buf(), e.other.path().join("sub")] {
        let f = Files::with_policy(&broad, temp, paste, Some(&home), &[]);
        assert!(listed(&f, &text).is_empty(), "{home:?}");
    }
    // A subfolder of home is fine.
    let f = Files::with_policy(&broad, temp, paste, Some(&parent), &[]);
    assert_eq!(listed(&f, &text).len(), 1);
    // Downloads/Desktop/Documents themselves are not, their subfolders are.
    let f = Files::with_policy(&broad, temp, paste, None, &[e.other.path().to_path_buf()]);
    assert!(listed(&f, &text).is_empty());
    put(e.other.path(), "sub/y.png", &png(10));
    let f = Files::with_policy(
        &e.other.path().join("sub").to_string_lossy(),
        temp,
        paste,
        None,
        &[e.other.path().to_path_buf()],
    );
    assert_eq!(listed(&f, "y.png").len(), 1);
    // The temp and pasted roots survive a refused cwd.
    let t = put(temp, "t.png", &png(10));
    let f = Files::with_policy(&fs_root, temp, paste, None, &[]);
    assert_eq!(listed(&f, &t.to_string_lossy()).len(), 1);
}

#[test]
fn a_hard_linked_file_is_refused() {
    let e = Env::new();
    let a = put(e.cwd.path(), "a.png", &png(10));
    assert_eq!(listed(&e.files(), "a.png").len(), 1);
    if std::fs::hard_link(&a, e.cwd.path().join("b.png")).is_ok() {
        assert!(listed(&e.files(), "a.png").is_empty());
        assert!(listed(&e.files(), "b.png").is_empty());
    }
}

#[cfg(windows)]
#[test]
fn a_junction_or_symlink_out_of_a_root_is_refused() {
    let e = Env::new();
    put(e.other.path(), "secret.png", &png(10));
    let jdir = e.cwd.path().join("jdir");
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&jdir)
        .arg(e.other.path())
        .output()
        .is_ok_and(|o| o.status.success());
    if made {
        assert!(listed(&e.files(), "jdir/secret.png").is_empty());
    } else {
        eprintln!("junction not created: skipped");
    }
    let leaf = e.cwd.path().join("leaf.png");
    if std::os::windows::fs::symlink_file(e.other.path().join("secret.png"), &leaf).is_ok() {
        assert!(listed(&e.files(), "leaf.png").is_empty());
    } else {
        eprintln!("file symlink needs privilege: skipped");
    }
    let dir_link = e.cwd.path().join("sdir");
    if std::os::windows::fs::symlink_dir(e.other.path(), &dir_link).is_ok() {
        assert!(listed(&e.files(), "sdir/secret.png").is_empty());
    }
}

// ------------------------------------------- a Read of a named file: one picture

mod read_dupes {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;

    fn user(text: &str) -> String {
        json!({"type":"user","timestamp":"2026-12-09T10:00:00Z","message":{"content":text}})
            .to_string()
    }
    fn read_call(id: &str, path: &str) -> String {
        json!({"type":"assistant","timestamp":"2026-12-09T10:00:01Z","message":{"content":[
            {"type":"tool_use","id":id,"name":"Read","input":{"file_path":path}}]}})
        .to_string()
    }
    fn result(id: &str, bytes: &[u8]) -> String {
        let b = STANDARD.encode(bytes);
        json!({"type":"user","timestamp":"2026-12-09T10:00:02Z","message":{"content":[
            {"type":"tool_result","tool_use_id":id,"content":[
                {"type":"image","source":{"type":"base64","media_type":"image/png","data":b}}]}]}})
        .to_string()
    }

    /// All items of the file, read forwards and backwards (same answer).
    fn items(e: &Env, lines: &[String]) -> Vec<(u64, Item)> {
        let p = e.other.path().join("s.jsonl");
        std::fs::write(&p, format!("{}\n", lines.join("\n"))).unwrap();
        let len = std::fs::metadata(&p).unwrap().len();
        let rd = Rd {
            agent: AgentKind::Claude,
            images: true,
            big: true,
            redact: true,
            rich: false,
            sub: false,
        };
        let src = || {
            let mut s = Src::new(File::open(&p).unwrap(), len);
            s.files = Some(e.files());
            s
        };
        let flat = |pg: Page| {
            pg.lines
                .into_iter()
                .flat_map(|(o, v)| v.into_iter().map(move |i| (o, i)))
                .collect::<Vec<_>>()
        };
        let a = flat(src().page_fwd(rd, 0, len, false).unwrap());
        let b = flat(src().page_back(rd, len, false).unwrap());
        assert_eq!(a, b);
        a
    }

    fn pics_of(v: &[(u64, Item)]) -> usize {
        v.iter().map(|(_, i)| i.images.len()).sum()
    }

    #[test]
    fn the_result_of_a_read_of_a_named_file_is_not_listed_again() {
        let e = Env::new();
        let p = put(e.cwd.path(), "x.png", &png(100));
        let named = p.to_string_lossy().into_owned();
        // Another spelling of the same file.
        let mut spelled = format!("{}/./sub/../x.png", e.cwd());
        if cfg!(windows) {
            spelled = spelled.to_uppercase();
        }
        let lines = [
            user(&format!("look at {named}")),
            read_call("t1", &spelled),
            result("t1", &png(100)),
        ];
        let v = items(&e, &lines);
        assert_eq!(pics_of(&v), 1, "{v:?}");
        // The user's item keeps its file picture, the Read's tool line stays,
        // the picture-only result item is gone; the ids did not move.
        assert_eq!(v.len(), 2);
        assert_eq!(
            (v[0].1.role, v[0].1.idx, v[0].1.images.len()),
            ("user", 0, 1)
        );
        assert_eq!((v[1].1.role, v[1].1.images.len()), ("tool", 0));
    }

    #[test]
    fn a_read_of_another_picture_or_an_unmatched_result_is_still_listed() {
        let e = Env::new();
        let p = put(e.cwd.path(), "x.png", &png(100));
        let other = put(e.cwd.path(), "y.png", &png(50));
        let (named, other) = (
            p.to_string_lossy().into_owned(),
            other.to_string_lossy().into_owned(),
        );
        // A Read of a different file.
        let v = items(
            &e,
            &[
                user(&format!("look at {named}")),
                read_call("t1", &other),
                result("t1", &png(50)),
            ],
        );
        assert_eq!(pics_of(&v), 2, "{v:?}");
        // A result whose id no Read answers.
        let v = items(
            &e,
            &[
                user(&format!("look at {named}")),
                read_call("t1", &named),
                result("zz", &png(100)),
            ],
        );
        assert_eq!(pics_of(&v), 2, "{v:?}");
        // The user message is not in the window (not named before): both stay.
        let v = items(&e, &[read_call("t1", &named), result("t1", &png(100))]);
        assert_eq!(pics_of(&v), 1, "{v:?}");
        // A named file that is not listable (missing) hides nothing.
        let gone = e.cwd.path().join("gone.png").to_string_lossy().into_owned();
        let v = items(
            &e,
            &[
                user(&format!("look at {gone}")),
                read_call("t1", &gone),
                result("t1", &png(100)),
            ],
        );
        assert_eq!(pics_of(&v), 1, "{v:?}");
    }
}
