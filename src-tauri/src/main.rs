#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, RunEvent};
use ymux_lib::agent_scan::start_agent_scan;
use ymux_lib::commands::{start_pty_event_pump, AppState};
use ymux_lib::config::ConfigStore;
use ymux_lib::pty::PtyManager;
use ymux_lib::sysmonitor::start_sysmonitor;
use ymux_lib::updater::start_update_checker;

/// Set once the final save below has run, so the second of
/// `ExitRequested` / `Exit` does nothing.
static FINAL_FLUSH_DONE: AtomicBool = AtomicBool::new(false);

/// Close the browser webviews, record every pane's cwd, stop the PTYs and
/// write the config -- once. It runs from `RunEvent::ExitRequested` (a confirmed
/// quit's `app.exit`; closing the window only hides it to the tray) and again
/// from `RunEvent::Exit`, because on macOS Quit from the Dock, logout and
/// shutdown go straight through tao's `applicationWillTerminate` to `Exit`
/// and never raise `ExitRequested` (nor does Windows' `WM_ENDSESSION`).
fn final_flush(app_handle: &AppHandle) {
    if FINAL_FLUSH_DONE.swap(true, Ordering::SeqCst) {
        return;
    }
    ymux_lib::tray::save_window_state(app_handle);
    // Close embedded browser child webviews (eb-* labels).
    // These are Webview instances, not WebviewWindows, so they
    // don't appear in webview_windows() and need separate cleanup.
    let registry = app_handle.state::<ymux_lib::embedded_browser::EmbeddedBrowserRegistry>();
    if let Ok(labels) = registry.labels.lock() {
        for label in labels.iter() {
            if let Some(wv) = app_handle.get_webview(label) {
                let _ = wv.close();
            }
        }
    }

    let state = app_handle.state::<AppState>();
    let cwds = state.pty.cwds_snapshot();
    state.config.update(|c| c.patch_cwds(&cwds));
    // The manager's MCP server first (its token and port go with it), then
    // every PTY: the manager agent is a child of its pane's shell.
    if let Some(rt) = app_handle.try_state::<ymux_lib::manager::runtime::ManagerRuntime>() {
        rt.stop();
    }
    state.pty.shutdown_all();
    if let Err(e) = state.config.flush() {
        tracing::warn!(error = %e, "final config flush failed");
    }
    ymux_lib::token_usage::shutdown_background();
}

/// Tauri's default macOS menu (`Menu::default`), minus the two items that end
/// ymux behind the frontend's back:
///
/// - **Quit (Cmd+Q)** is a predefined item that calls `terminate:` directly,
///   skipping the unsaved-editor prompt. It is replaced by a plain item
///   whose handler is `tray::request_quit` -- the same real quit as the
///   tray's Quit (prompt -> `answer_quit` -> `app.exit` -> `ExitRequested`
///   -> `final_flush`). The red close button only hides to the tray.
/// - **Close Window (Cmd+W)** would hide ymux's only window on every Cmd+W,
///   which terminal and editor users press by habit. It is left out (with
///   the File submenu that held it), so Cmd+W reaches the webview like any
///   other key.
///
/// Edit keeps the predefined items: WKWebView's copy/paste/undo key
/// equivalents only work through them. **Redo is left out on purpose**: its
/// key equivalent is Cmd+Shift+Z, and AppKit hands a key equivalent to the
/// menu before the webview sees a keydown, so the item swallowed ymux's
/// zoom shortcut (Cmd+Shift+Z). The editor's redo is Cmd+Y
/// (`src/editor/editorKeymap.ts`).
#[cfg(target_os = "macos")]
fn macos_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
    let pkg = app.package_info();
    let about = AboutMetadata {
        name: Some(pkg.name.clone()),
        version: Some(pkg.version.to_string()),
        copyright: app.config().bundle.copyright.clone(),
        authors: app.config().bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let quit = MenuItem::with_id(
        app,
        ymux_lib::tray::APP_MENU_QUIT,
        format!("Quit {}", pkg.name),
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                pkg.name.clone(),
                true,
                &[
                    &PredefinedMenuItem::about(app, None, Some(about))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::services(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::show_all(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?,
            &Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "View",
                true,
                &[&PredefinedMenuItem::fullscreen(app, None)?],
            )?,
            &Submenu::with_items(
                app,
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(app, None)?,
                    &PredefinedMenuItem::maximize(app, None)?,
                ],
            )?,
        ],
    )
}

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "ymux=info,ymux_lib=info,warn".into()),
        )
        .init();

    // Whether the layout below was really read from the user's config file,
    // rather than defaulted: only then may it prune agent-session records.
    // A corrupt config.toml is moved aside (`config.toml.broken-<ts>`) and a
    // default config takes its place at the real path, so the next save
    // repairs it; only an unusable config dir (or a file that cannot be read
    // or moved) sends saves to a throwaway path. See `load_or_recover`.
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (config, outcome) = ConfigStore::load_or_recover(
        &ymux_lib::config::config_path(),
        &std::env::temp_dir().join("ymux-fallback.toml"),
        now_unix,
    );
    match &outcome {
        ymux_lib::config::LoadOutcome::Recovered { broken, error } => tracing::error!(
            error = %error,
            moved_to = %broken.display(),
            "config.toml could not be parsed; it was moved aside and ymux starts with a default config"
        ),
        ymux_lib::config::LoadOutcome::Fallback { error } => tracing::error!(
            error = %error,
            path = %config.path().display(),
            "config.toml is unusable; ymux starts with a default config saved to a temporary path"
        ),
        _ => {}
    }
    let layout_from_disk = outcome.from_disk();

    // A defaulted config must never delete webhook secrets.
    ymux_lib::webhooks::runtime::set_prune_allowed(layout_from_disk);

    // Resumable agent sessions, loaded from disk once at startup. A missing
    // or corrupt file loads as an empty store (see `agent_sessions::load_from`)
    // — panes then just start normally. Records for panes the saved layout no
    // longer has are dropped here, once.
    let mut sessions =
        ymux_lib::agent_sessions::SessionTracker::from_store(ymux_lib::agent_sessions::load());
    if layout_from_disk {
        let panes: std::collections::HashSet<uuid::Uuid> = config
            .snapshot()
            .workspaces
            .iter()
            .flat_map(|w| w.panes())
            .map(|p| p.id)
            .collect();
        // Written in `setup`, not here: a relaunch that the single-instance
        // plugin turns away exits inside `build()` and must not overwrite
        // the running instance's file with this stale snapshot.
        sessions.retain_panes(&panes);
    }

    let state = AppState {
        config,
        pty: PtyManager::default(),
        auto_continue: Default::default(),
    };
    let eb_registry = ymux_lib::embedded_browser::EmbeddedBrowserRegistry::default();

    // `generate_handler!` requires the absolute path to each command so the
    // helper macros it expands into (`__cmd__<name>`) resolve through the
    // `ymux_lib::commands` module they were defined in. Importing the names
    // via `use` is not enough — macros are not re-exported by `use`.
    let builder = tauri::Builder::default();
    // Single instance, release builds only. A relaunch while ymux sits
    // hidden in the tray (Start menu, taskbar pin, `ymux` on PATH, macOS
    // `open -n`) shows this window instead, and the new process exits inside
    // `build()` — before any window, the tray or the hook receiver exists,
    // and without `final_flush`, so it never writes its stale config. It
    // must be the first plugin. ymux takes no CLI arguments, so argv/cwd are
    // ignored. Debug builds skip it: the plugin keys on the bundle
    // identifier (no override on Windows/macOS), which `tauri dev` shares
    // with the installed app, so a dev launch would just focus the release
    // instance and quit. Such a second ymux still stands down on the hook
    // port (`commands::start_hook_receiver`, CLAUDE.md rule 13).
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        ymux_lib::tray::show_main(app)
    }));
    let builder = builder
        .manage(state)
        .manage(eb_registry)
        .manage(ymux_lib::commands::PaneDataRoutes::default())
        .manage(ymux_lib::quit_gate::QuitGate::default())
        .manage(ymux_lib::manager::runtime::ManagerRuntime::default())
        .manage(ymux_lib::agent_chat::ChatPaths::default())
        .manage(ymux_lib::library_commands::LibraryState::default())
        .manage(ymux_lib::storage_commands::StorageState::default())
        .manage(ymux_lib::agents::SharedAgents::default())
        .manage(ymux_lib::agent_scan::SharedLabels::default())
        .manage(ymux_lib::agent_sessions::SharedSessions(
            parking_lot::Mutex::new(sessions),
        ))
        // EVERY command below must start with a guard — `fspath::guard_local`
        // (ymux's own document only), or `embedded_browser::guard_embedded_child`
        // for the two listed in `ipc_guard::EMBEDDED_CHILD_COMMANDS`. There is
        // no ACL behind them: without an `AppManifest` Tauri never checks app
        // commands, so any page ymux loads can call anything registered here.
        // `ipc_guard::tests::every_registered_command_starts_with_a_guard`
        // parses this list and each command's body; adding a line here and a
        // `#[tauri::command]` must change together. CLAUDE.md rule 16.
        .invoke_handler(tauri::generate_handler![
            ymux_lib::commands::get_token_usage,
            ymux_lib::commands::load_bootstrap,
            ymux_lib::commands::detect_shells_cmd,
            ymux_lib::commands::detect_agents,
            ymux_lib::commands::save_config,
            ymux_lib::commands::spawn_pane,
            ymux_lib::commands::write_pane,
            ymux_lib::commands::subscribe_pane_data,
            ymux_lib::commands::unsubscribe_pane_data,
            ymux_lib::commands::resize_pane,
            ymux_lib::commands::kill_pane,
            ymux_lib::activity::runtime::activity_read,
            ymux_lib::activity::runtime::activity_clear,
            ymux_lib::activity::runtime::activity_open_dir,
            ymux_lib::activity::runtime::agent_tracking_selftest,
            ymux_lib::webhooks::runtime::webhook_set_secret,
            ymux_lib::webhooks::runtime::webhook_secret_status,
            ymux_lib::webhooks::runtime::webhook_test,
            ymux_lib::webhooks::runtime::webhook_send_digest_test,
            ymux_lib::webhooks::runtime::webhook_preview,
            ymux_lib::webhooks::runtime::webhook_status,
            ymux_lib::webhooks::runtime::summarizer_list_models,
            ymux_lib::webhooks::runtime::summarizer_test,
            ymux_lib::webhooks::runtime::summarizer_set_api_key,
            ymux_lib::webhooks::runtime::summarizer_key_status,
            ymux_lib::remote::runtime::remote_status,
            ymux_lib::remote::runtime::remote_configure,
            ymux_lib::remote::runtime::remote_set_token,
            ymux_lib::remote::runtime::remote_pair_start,
            ymux_lib::remote::runtime::remote_pair_cancel,
            ymux_lib::remote::runtime::remote_pair_decide,
            ymux_lib::remote::runtime::remote_device_set_cap,
            ymux_lib::remote::runtime::remote_device_remove,
            ymux_lib::remote::runtime::remote_reply,
            ymux_lib::remote::runtime::remote_publish_panes,
            ymux_lib::commands::set_active_workspace,
            ymux_lib::commands::get_pane_cwd,
            ymux_lib::commands::open_url,
            ymux_lib::commands::feedback_prompt_check,
            ymux_lib::commands::feedback_prompt_done,
            ymux_lib::commands::is_store_build,
            ymux_lib::commands::open_store_review,
            ymux_lib::commands::resolve_paths,
            ymux_lib::links::canvas_last_answer,
            ymux_lib::storage_commands::storage_total,
            ymux_lib::storage_commands::storage_get,
            ymux_lib::storage_commands::storage_refresh,
            ymux_lib::storage_commands::storage_delete,
            ymux_lib::library_commands::library_list,
            ymux_lib::library_commands::library_put,
            ymux_lib::library_commands::library_accept,
            ymux_lib::library_commands::library_reject,
            ymux_lib::library_commands::library_remove,
            ymux_lib::library_commands::library_reorder,
            ymux_lib::sync::runtime::sync_status,
            ymux_lib::sync::runtime::sync_start,
            ymux_lib::sync::runtime::sync_join,
            ymux_lib::sync::runtime::sync_join_confirm,
            ymux_lib::sync::runtime::sync_join_cancel,
            ymux_lib::sync::runtime::sync_show_code,
            ymux_lib::sync::runtime::sync_stop,
            ymux_lib::sync::runtime::sync_replace,
            ymux_lib::sync::runtime::sync_settings_report,
            ymux_lib::sync::runtime::sync_settings_enable,
            ymux_lib::agent_chat::agent_chat,
            ymux_lib::agent_chat::agent_chat_detail,
            ymux_lib::agent_chat::agent_chat_image,
            ymux_lib::agent_chat::agent_chat_pick_files,
            ymux_lib::agent_chat::agent_chat_models,
            ymux_lib::agent_chat::agent_chat_subagents,
            ymux_lib::agent_chat_commands::agent_chat_commands,
            ymux_lib::agent_chat_commands::agent_chat_sessions,
            ymux_lib::manager::runtime::manager_start,
            ymux_lib::manager::runtime::manager_stop,
            ymux_lib::manager::runtime::manager_reply,
            ymux_lib::manager::runtime::manager_chat,
            ymux_lib::manager::runtime::manager_set_root,
            ymux_lib::manager::runtime::manager_pick_root,
            ymux_lib::manager::runtime::manager_get_root,
            ymux_lib::commands::open_path,
            ymux_lib::commands::notify,
            ymux_lib::commands::save_scrollback,
            ymux_lib::commands::scrollback_wanted,
            ymux_lib::commands::load_scrollback,
            ymux_lib::commands::delete_scrollback,
            ymux_lib::commands::save_editor_draft,
            ymux_lib::commands::load_editor_draft,
            ymux_lib::commands::delete_editor_draft,
            ymux_lib::commands::list_editor_drafts,
            ymux_lib::commands::get_agent_session,
            ymux_lib::commands::clear_agent_session,
            ymux_lib::commands::paste_clipboard_image,
            ymux_lib::clipboard_image::read_clipboard_text,
            // The filesystem / text-file / git surface for the files,
            // editor and git panes.
            ymux_lib::fsops::fs_list_dir,
            ymux_lib::fsops::fs_roots,
            ymux_lib::fsops::fs_home_dir,
            ymux_lib::fsops::fs_stat,
            ymux_lib::fsops::fs_paths_within,
            ymux_lib::fsops::fs_create_dir,
            ymux_lib::fsops::fs_create_file,
            ymux_lib::fsops::fs_rename,
            ymux_lib::fsops::fs_copy,
            ymux_lib::fsops::fs_move,
            ymux_lib::fsops::fs_delete,
            ymux_lib::fsops::fs_read_text,
            ymux_lib::fsops::fs_read_head,
            ymux_lib::fsops::fs_read_image,
            ymux_lib::fsops::html_preview_open,
            ymux_lib::fsops::fs_peek_dir,
            ymux_lib::fsops::fs_write_text,
            ymux_lib::fsops::fs_reveal,
            ymux_lib::fsops::fs_open_default,
            ymux_lib::commands::git_log,
            ymux_lib::commands::git_branches,
            ymux_lib::commands::git_checkout,
            ymux_lib::commands::git_checkout_track,
            ymux_lib::commands::git_work_status,
            ymux_lib::commands::git_repo_root,
            ymux_lib::commands::git_is_repo,
            ymux_lib::commands::git_worktree_add,
            ymux_lib::commands::git_worktree_add_from,
            ymux_lib::commands::git_lane_meta,
            ymux_lib::commands::git_resolve_commit,
            ymux_lib::commands::git_commits_ahead,
            ymux_lib::commands::git_branch_delete,
            ymux_lib::commands::git_worktree_remove,
            ymux_lib::commands::git_keep_lane,
            ymux_lib::commands::git_worktree_list,
            ymux_lib::commands::git_diff_files,
            ymux_lib::commands::git_diff_file,
            ymux_lib::commands::agent_panes_for_root,
            ymux_lib::embedded_browser::create_embedded_browser,
            ymux_lib::embedded_browser::destroy_embedded_browser,
            ymux_lib::embedded_browser::navigate_embedded_browser,
            ymux_lib::embedded_browser::set_embedded_browser_bounds,
            ymux_lib::embedded_browser::set_embedded_browser_visible,
            ymux_lib::embedded_browser::focus_main_webview,
            ymux_lib::embedded_browser::set_embedded_browser_zoom,
            ymux_lib::embedded_browser::forward_keystroke,
            ymux_lib::embedded_browser::child_webview_focused,
            ymux_lib::settings::load_syntax_theme,
            ymux_lib::settings::save_syntax_theme,
            ymux_lib::settings::open_config_path,
            ymux_lib::settings::prepare_account_dirs,
            ymux_lib::settings::remove_account_dirs,
            ymux_lib::commands::get_agents,
            ymux_lib::commands::get_pane_labels,
            ymux_lib::commands::set_agent_tracking,
            ymux_lib::commands::set_auto_continue,
            ymux_lib::tray::set_tray_labels,
            ymux_lib::tray::quit_guard_ready,
            ymux_lib::tray::ack_quit,
            ymux_lib::tray::answer_quit,
            ymux_lib::tray::quit_app,
            ymux_lib::tray::show_main_window,
        ])
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(ymux_lib::tray::WINDOW_STATE_FLAGS)
                .build(),
        )
        .plugin(ymux_lib::fspath::navigation_guard_plugin())
        // Close-to-tray: the main window's close button hides it; the real
        // quit goes through `tray::request_quit` (see `quit_gate`).
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                ymux_lib::tray::on_close_requested(window, api);
            }
        })
        // A main-page (re)load or renderer crash drops its quit listener:
        // disarm the handshake so a tray Quit never waits on a page that
        // will not answer.
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                ymux_lib::tray::main_page_loading(webview);
            }
        })
        // Menu events are global (the tray menu and the macOS app menu).
        .on_menu_event(|app, event| {
            ymux_lib::tray::handle_menu_event(app, event.id().as_ref());
        });
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos_menu);
    builder
        .setup(|app| {
            // The prune in `main()` above, now that this is the one instance.
            ymux_lib::commands::flush_sessions(
                &mut app
                    .state::<ymux_lib::agent_sessions::SharedSessions>()
                    .0
                    .lock(),
            );
            // Claude Code hook receiver. Its per-run token goes into every
            // PTY spawned from here on, so only a Claude running inside one
            // of this ymux's panes can report agent events (rule 13).
            let refresh_allowed = {
                use ymux_lib::agent_hooks::{startup_refresh_allowed, DEV_HOOKS_ENV};
                let opt_in = std::env::var(DEV_HOOKS_ENV).ok();
                startup_refresh_allowed(cfg!(debug_assertions), opt_in.as_deref())
            };
            // The activity worker and its tap, before the receiver takes the tap.
            ymux_lib::activity::runtime::start(app.handle());
            // Webhooks and LLM summaries subscribe to the activity hub.
            ymux_lib::webhooks::runtime::start(app.handle());
            let token = ymux_lib::hook_http::new_token();
            let hook_port = ymux_lib::commands::start_hook_receiver(
                app.handle(),
                token.clone(),
                refresh_allowed,
            );
            app.manage(ymux_lib::commands::AgentHookPort {
                port: hook_port,
                writes_allowed: refresh_allowed && hook_port.is_some(),
            });
            // The remote link (rule 19): never in a debug build without
            // `YMUX_DEV_REMOTE=1`, never in a stand-down instance (no hook
            // receiver). The state is managed either way so the commands work.
            ymux_lib::remote::runtime::start(app.handle(), hook_port.is_none());
            // Without a receiver the token is set *empty* rather than left
            // out: a ymux started from another ymux's pane would otherwise
            // hand its panes the parent's token, and their hooks would reach
            // the parent as 403s (hook errors). Empty is a quiet no-op there.
            let token = if hook_port.is_some() {
                token
            } else {
                String::new()
            };
            let state = app.state::<AppState>();
            state
                .pty
                .set_extra_env(vec![(ymux_lib::hook_http::TOKEN_ENV.to_string(), token)]);
            // Prune paste-image temp files left over from a previous
            // session — otherwise the last paste of a session would outlive
            // its retention window forever, since `save` only prunes on the
            // *next* paste. Best-effort: a prune failure must never block
            // startup.
            let retention_hours = state.config.snapshot().paste_image_retention_hours;
            let retention = std::time::Duration::from_secs(u64::from(retention_hours) * 3600);
            if let Err(e) = ymux_lib::paste_images::prune(retention) {
                tracing::warn!(error = %e, "failed to prune old paste images at startup");
            }
            // Files a phone sent live under their own folder and follow the
            // same retention; this runs whether or not the remote link is on.
            ymux_lib::remote::file_store::prune_now(retention);
            // While agent tracking is on, re-run the hook install on every
            // launch in every account's Claude dir: it points the hooks at a
            // port that had to change, and migrates the retired `y` command
            // entries of an upgraded user. Debug builds skip it (unless opted
            // in) so `tauri dev` doesn't repoint the real hooks at the dev
            // build's receiver.
            if refresh_allowed {
                ymux_lib::commands::reconcile_hooks_at_startup(app.handle());
            } else if state.config.snapshot().agent_tracking {
                tracing::info!(
                    "debug build: skipping Claude Code hook refresh so the installed \
                     hooks keep pointing at the release build; set {}=1 to refresh \
                     them to this build",
                    ymux_lib::agent_hooks::DEV_HOOKS_ENV
                );
            }
            start_pty_event_pump(app.handle().clone());
            // The Store updates a packaged build itself; the GitHub checker
            // would tell those users to download the MSI.
            if !ymux_lib::fspath::is_packaged() {
                start_update_checker(app.handle().clone());
            }
            ymux_lib::commands::start_shell_rescan(app.handle().clone());
            start_sysmonitor(app.handle().clone());
            start_agent_scan(app.handle().clone());
            // Keep the usage index current with no window open: Claude Code
            // deletes old transcripts, and one no refresh has seen is lost.
            // Debug builds stay out of a release build's index unless asked.
            {
                use ymux_lib::token_usage::{
                    background_allowed, start_background, BACKGROUND_DEV_ENV,
                };
                let opt_in = std::env::var(BACKGROUND_DEV_ENV).ok();
                if background_allowed(cfg!(debug_assertions), opt_in.as_deref()) {
                    let handle = app.handle().clone();
                    start_background(move || handle.state::<AppState>().config.snapshot().accounts);
                }
            }
            ymux_lib::storage_commands::start(app.handle().clone());
            ymux_lib::tray::build_tray(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| match event {
            RunEvent::ExitRequested { .. } | RunEvent::Exit => final_flush(app_handle),
            // A Dock icon click while the window is hidden to the tray.
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => ymux_lib::tray::show_main(app_handle),
            _ => {}
        });
}
