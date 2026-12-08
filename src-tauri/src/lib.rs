#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

mod app_menu;
mod bridge;
pub(crate) mod command_acl {
    include!("command_acl.rs");
}
mod commands;
mod module_commands;
pub(crate) mod ocr;
mod page_bridge;
mod state;
mod streaming;
mod sync_runtime;

use tauri::plugin::Builder as PluginBuilder;
use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, Runtime, Webview, WindowEvent};
use url::Url;

pub fn navigation_allowed(url: &Url) -> bool {
    navigation_allowed_for(url, cfg!(windows))
}

fn navigation_allowed_for(url: &Url, is_windows: bool) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "https" => is_windows && url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        "http" => {
            (is_windows && url.host_str() == Some("tauri.localhost") && url.port().is_none())
                || (cfg!(debug_assertions)
                    && url.host_str() == Some("localhost")
                    && url.port() == Some(1420))
        }
        _ => false,
    }
}

fn shutdown_app(app: &tauri::AppHandle) {
    let Some(app_state) = app.try_state::<state::AppState>() else {
        return;
    };
    app_state.sync.shutdown();
    let _ = app_state.bridge.fail_all_pending();
    app_state.cancel_all_turns();
    let _ = app_state.reaper.reap_all_tracked();
    tauri::async_runtime::block_on(async {
        streaming::shutdown_mcp_pool(&app_state).await;
        let _ = app_state.storage.flush_and_shutdown_all().await;
    });
}

fn guard_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    PluginBuilder::new("branchspace-guard")
        .on_navigation(|_webview, url| navigation_allowed(url))
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && matches!(payload.event(), PageLoadEvent::Started) {
                release_main_window(webview);
            }
        })
        .build()
}

fn release_main_window<R: Runtime>(webview: &Webview<R>) {
    let Some(app_state) = webview.try_state::<state::AppState>() else {
        return;
    };
    let _ = app_state.bridge.fail_all_pending();
    app_state.cancel_all_turns();
}

pub fn run() {
    branchspace_core::init_crypto();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(guard_plugin())
        .invoke_handler(tauri::generate_handler![
            module_commands::vellote_page_list,
            module_commands::vellote_page_get,
            module_commands::vellote_page_create,
            module_commands::vellote_page_mutate,
            module_commands::vellote_page_restore,
            module_commands::vellote_page_promote_note,
            module_commands::vellote_page_set_tasks,
            module_commands::vellote_page_patch_meta,
            module_commands::vellote_status_catalog_get,
            module_commands::vellote_status_catalog_apply,
            module_commands::vellote_relevance_index,
            module_commands::vellote_table_list,
            module_commands::vellote_table_get,
            module_commands::vellote_table_create,
            module_commands::vellote_table_add_column,
            module_commands::vellote_table_delete_row,
            module_commands::vellote_table_upsert_row,
            module_commands::vellote_table_kanban,
            module_commands::vellote_backlinks_compute,
            commands::app_ping,
            commands::get_app_paths,
            commands::board_list,
            commands::board_load,
            commands::board_create,
            commands::board_rename,
            commands::board_duplicate,
            commands::board_move,
            commands::board_delete,
            commands::board_save,
            commands::board_search,
            commands::board_history,
            commands::folder_list,
            commands::folder_create,
            commands::folder_rename,
            commands::folder_delete,
            commands::config_get,
            commands::config_update,
            commands::provider_upsert,
            commands::provider_delete,
            commands::provider_set_credential,
            commands::provider_clear_credential,
            commands::models_list,
            commands::models_refresh,
            commands::persona_upsert,
            commands::persona_delete,
            commands::skills_refresh,
            commands::cli_refresh,
            commands::cli_login,
            commands::mcp_upsert,
            commands::mcp_delete,
            commands::mcp_set_secret,
            commands::pick_files,
            commands::pick_directory,
            commands::import_node_files,
            commands::web_scrape,
            commands::media_post_resolve,
            commands::media_extract_stills,
            commands::open_external_url,
            commands::reveal_node_file,
            commands::open_node_file,
            commands::node_extract_with_reader,
            commands::save_text_export,
            commands::export_node_asset,
            commands::approvals_list_pending,
            commands::approvals_resolve,
            commands::turns_list_active,
            commands::chat_stream,
            commands::chat_cancel,
            commands::edit_text_ai,
            commands::generate_image,
            commands::generate_title,
            commands::transcribe_audio,
            commands::bridge_respond,
            commands::quick_window_show,
            commands::quick_window_hide,
            commands::quick_window_toggle,
            commands::quick_window_set_mode,
            commands::quick_save_note,
            commands::quick_open_board,
            commands::sync_get_config,
            commands::sync_update_config,
            commands::sync_set_token,
            commands::sync_clear_token,
            commands::sync_pick_folder,
            commands::sync_start_local_relay,
            commands::sync_stop_local_relay,
            commands::sync_test_connection,
            commands::sync_status,
            commands::sync_list_remote,
            commands::sync_board_enable,
            commands::sync_board_disable,
            commands::sync_board_push,
            commands::sync_board_pull,
            commands::sync_now,
            commands::share_prepare,
            commands::share_publish,
            commands::share_unpublish,
            commands::share_status,
            commands::share_export_html,
            commands::share_export_bundle,
            commands::share_export_json_canvas,
            commands::share_import_json_canvas,
            commands::share_remix_from_url,
            commands::share_remix_from_file,
        ])
        .setup(|app| {
            let app_state =
                tauri::async_runtime::block_on(state::AppState::bootstrap(app.handle().clone()))?;
            app_state.sync.restart_sse_watcher(
                app.handle().clone(),
                std::sync::Arc::clone(&app_state.storage),
                std::sync::Arc::clone(&app_state.secrets),
                std::sync::Arc::clone(&app_state.forwarder),
            );
            let approvals = std::sync::Arc::clone(&app_state.approvals);
            let shortcut = app_state
                .storage
                .load_config()
                .map(|config| config.global_shortcut)
                .unwrap_or_else(|_| "Alt+/".to_owned());
            app.manage(app_state);
            state::spawn_approval_listener(app.handle().clone(), approvals);
            if let Some(shortcut_target) = commands::startup_shortcut_target(&shortcut) {
                if let Err(err) = commands::install_shortcut(app.handle(), shortcut_target) {
                    eprintln!("branchspace global shortcut warning ({shortcut_target}): {err}");
                }
            }
            #[cfg(target_os = "macos")]
            if let Err(error) = app_menu::install(app.handle()) {
                eprintln!("failed to install BranchSpace app menu: {error}");
            }
            Ok(())
        })
        .on_menu_event(app_menu::handle_menu_event)
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if window.label() == "quick-window" {
                    api.prevent_close();
                    if let Err(error) = window.hide() {
                        eprintln!("failed to hide quick window: {error}");
                    }
                    if let Some(app_state) = window.try_state::<state::AppState>() {
                        app_state.update_quick(|quick| quick.visible = false);
                    }
                } else if cfg!(target_os = "macos") && window.label() == "main" {
                    api.prevent_close();
                    if let Err(error) = window.hide() {
                        eprintln!("failed to hide main window: {error}");
                    }
                }
            }
            WindowEvent::Destroyed if window.label() == "main" => {
                let Some(app_state) = window.try_state::<state::AppState>() else {
                    return;
                };
                let _ = app_state.bridge.fail_all_pending();
                app_state.cancel_all_turns();
            }
            WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. })
                if window.label() == "main" =>
            {
                let Some(app_state) = window.try_state::<state::AppState>() else {
                    return;
                };
                if let Ok(grants) = commands::issue_paths_from_drop(&app_state, paths.clone()) {
                    let _ = window.emit("files://dropped", grants);
                }
            }
            _ => {}
        });

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(error) => {
            eprintln!("failed to run BranchSpace: {error}");
            std::process::exit(1);
        }
    };
    app.run(|app_handle, event| {
        if matches!(
            event,
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
        ) {
            shutdown_app(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn navigation_guard_rejects_external_origins() {
        assert!(navigation_allowed(
            &Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(navigation_allowed_for(
            &Url::parse("http://tauri.localhost/index.html").unwrap(),
            true
        ));
        assert!(navigation_allowed_for(
            &Url::parse("https://tauri.localhost/index.html").unwrap(),
            true
        ));
        assert!(!navigation_allowed_for(
            &Url::parse("http://tauri.localhost:1337/index.html").unwrap(),
            true
        ));
        assert!(!navigation_allowed_for(
            &Url::parse("https://tauri.localhost:1337/index.html").unwrap(),
            true
        ));
        assert!(!navigation_allowed(
            &Url::parse("http://tauri.localhost.evil.com/").unwrap()
        ));
        assert!(!navigation_allowed_for(
            &Url::parse("http://tauri.localhost/index.html").unwrap(),
            false
        ));
        assert!(!navigation_allowed_for(
            &Url::parse("https://tauri.localhost/index.html").unwrap(),
            false
        ));
        #[cfg(debug_assertions)]
        assert!(navigation_allowed(
            &Url::parse("http://localhost:1420/").unwrap()
        ));
        #[cfg(not(debug_assertions))]
        assert!(!navigation_allowed(
            &Url::parse("http://localhost:1420/").unwrap()
        ));
        assert!(!navigation_allowed(
            &Url::parse("https://example.com").unwrap()
        ));
        assert!(!navigation_allowed(
            &Url::parse("http://localhost:3000/").unwrap()
        ));
        assert!(!navigation_allowed(
            &Url::parse("file:///tmp/index.html").unwrap()
        ));
        assert!(!navigation_allowed(
            &Url::parse("javascript:alert(1)").unwrap()
        ));
    }
}
