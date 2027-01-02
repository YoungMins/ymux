//! ymux library crate.
//!
//! All non-`main.rs` code lives here so that unit tests, `cargo check`, and
//! `cargo clippy` work even on hosts where the full Tauri runtime toolchain
//! (WebView2, bundler, etc.) is not available.

// Which conversation a pane's agent process is running (pure).
pub mod agent_binding;
pub mod agent_hooks;
// The "+" launcher's agent table and PATH/known-dir detection (pure).
pub mod accounts;
pub mod appdirs;
// Activity log: redaction, hook/Codex extraction, turn tracking, JSONL store (pure).
pub mod activity;
pub mod agent_commands;
pub mod agent_launch;
pub mod agent_models;
pub mod agent_resume_list;
pub mod agent_scan;
pub mod agent_scan_disk;
pub mod agent_sessions;
pub mod agents;
pub mod agy_presence;
pub mod config;
// Per-pane auto-continue: answers Claude Code's AskUserQuestion from the
// PreToolUse hook. Pure, so its choice logic is tested on Linux CI.
pub mod auto_continue;
// Loopback receiver for Claude Code's `type: "http"` hooks. Pure std and not
// desktop-gated, so the auth decision and a real listener run on Linux CI.
pub mod hook_http;
// Loopback static server behind the HTML preview (rule 20). Pure std and not
// desktop-gated, like `hook_http`, so it runs on Linux CI.
pub mod static_http;
// Local drafts of unsaved editor content (the editor pane's safety net).
pub mod drafts;
// Durable atomic file replacement (temp + fsync + rename) for state files (pure).
pub mod durable;
pub mod error;
// Resolving and opening filesystem paths the frontend lifted out of terminal
// output (the path linkifier). Not behind `desktop`: the validation, UNC
// policy and reveal-vs-open rules are the parts worth testing, and they run
// under `cargo test --no-default-features --lib -p ymux` on Linux CI.
pub mod feedback_prompt;
pub mod fspath;
pub mod fsx;
// Which pages may call which `#[tauri::command]`, and the test that every
// registered command starts with its guard (CLAUDE.md rule 16).
pub mod git;
pub mod ipc_guard;
// App-wide hotkeys and memos (`library.json`, pure).
pub mod library;
// Manager agent: paths and constants (pure).
pub mod manager;
pub mod paste_images;
pub mod pty;
// Close-to-tray / quit handshake state machine (pure; wired in `tray`).
pub mod quit_gate;
// Remote server link: protocol, keys, authorisation, pairing (pure); the
// socket thread and commands are desktop-only (`remote::runtime`).
pub mod remote;
pub mod scrollback;
// Webhook/LLM secret store: DPAPI on Windows, 0600 elsewhere (pure file I/O).
pub mod secrets;
// Attachment eligibility for webhooks: containment, deny globs, type sniff, caps.
pub mod attach;
pub mod shell;
pub mod storage;
#[cfg(feature = "desktop")]
pub mod storage_commands;
pub mod textfile;
pub mod token_usage;
// Activity summaries (rule/LLM request builders + parsers) and webhook
// delivery (payloads, signing, backoff, queue). Pure; no network here.
pub mod summarizer;
// Library sync between the owner's PCs (yMux-Server PROTOCOL.md section 9).
pub mod sync;
pub mod webhooks;

// Reading an image off the OS clipboard. Desktop-only because `arboard` pulls
// X11/Wayland system deps on Linux; the PNG encoding it needs is in the
// unconditional `paste_images` module so it stays testable there.
#[cfg(feature = "desktop")]
pub mod clipboard_image;

// `commands` exists only when the desktop feature is enabled, because it
// references the Tauri runtime types (`State`, `AppHandle`, `Emitter`, ...).
// Living inside the lib crate (rather than as a sibling module of `main.rs`)
// means the `crate::config` / `crate::pty` paths inside the file resolve
// correctly without having to reach across crate boundaries.
#[cfg(feature = "desktop")]
pub mod commands;

// Filesystem command surface for the files and editor panes. Desktop-only
// because every command takes a `Webview` + `ipc::Request` (the `guard_local`
// gate) and returns through the Tauri IPC. The decisions it makes live in
// the ungated `fsx`/`textfile`.
#[cfg(feature = "desktop")]
pub mod fsops;

// The chat view's `agent_chat*` commands (experimental).
#[cfg(feature = "desktop")]
pub mod agent_chat;
#[cfg(feature = "desktop")]
pub mod agent_chat_commands;

// Agent links: the canvas's `canvas_last_answer` command (rule 19).
#[cfg(feature = "desktop")]
pub mod links;

// The `library_*` commands.
#[cfg(feature = "desktop")]
pub mod library_commands;

// Update checker. Feature-gated the same way as `commands` because it emits
// Tauri events and pulls `reqwest` — both only relevant in the desktop build.
#[cfg(feature = "desktop")]
pub mod updater;

// Embedded browser child webview panes via Window::add_child (Tauri unstable).
#[cfg(feature = "desktop")]
pub mod embedded_browser;

// GPU counter arithmetic for `sysmonitor` (pure).
pub mod gpu_usage;

// System resource monitor (CPU, RAM, disk, network, GPU). Desktop-only
// because it emits Tauri events.
#[cfg(feature = "desktop")]
pub mod sysmonitor;

// Settings panel backend — ytheme load/save + open-with-default-app for
// the Config Files section. Desktop-only because the commands plug into
// the Tauri invoke handler.
#[cfg(feature = "desktop")]
pub mod settings;

// Tray icon, hide-to-tray and the real-quit handshake. Desktop-only: it
// builds the tray and registers `#[tauri::command]`s.
#[cfg(feature = "desktop")]
pub mod tray;

pub use error::{YmuxError, YmuxResult};
