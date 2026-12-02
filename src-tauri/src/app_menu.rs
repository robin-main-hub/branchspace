use tauri::menu::MenuEvent;
#[cfg(target_os = "macos")]
use tauri::menu::MenuItemKind;
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const OPEN_SETTINGS_EVENT: &str = "branchspace://open-settings";

pub const MENU_OPEN_SETTINGS: &str = "menu.open-settings";
pub const MENU_OPEN_API_KEYS: &str = "menu.open-api-keys";
pub const MENU_OPEN_OAUTH_CLI: &str = "menu.open-oauth-cli";
pub const MENU_OPEN_CUSTOM_API: &str = "menu.open-custom-api";

pub fn tab_for_menu_id(id: &str) -> Option<&'static str> {
    match id {
        MENU_OPEN_SETTINGS => Some("system"),
        MENU_OPEN_API_KEYS => Some("apiProviders"),
        MENU_OPEN_OAUTH_CLI => Some("subscription"),
        MENU_OPEN_CUSTOM_API => Some("custom"),
        _ => None,
    }
}

pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, event: MenuEvent) {
    let Some(tab) = tab_for_menu_id(event.id().as_ref()) else {
        return;
    };

    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }

    let _ = app.emit_to("main", OPEN_SETTINGS_EVENT, tab);
}

#[cfg(target_os = "macos")]
pub fn install<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};

    let menu = Menu::default(app)?;
    let Some(app_submenu) = menu.items()?.into_iter().find_map(|item| match item {
        MenuItemKind::Submenu(submenu) => Some(submenu),
        _ => None,
    }) else {
        return Ok(());
    };

    let settings = MenuItem::with_id(
        app,
        MENU_OPEN_SETTINGS,
        "설정...",
        true,
        Some("CmdOrCtrl+,"),
    )?;
    let api_keys = MenuItem::with_id(
        app,
        MENU_OPEN_API_KEYS,
        "API 키 설정 (BYOK)...",
        true,
        Some("CmdOrCtrl+Shift+,"),
    )?;
    let oauth_cli = MenuItem::with_id(
        app,
        MENU_OPEN_OAUTH_CLI,
        "구독 CLI · OAuth 연결...",
        true,
        None::<&str>,
    )?;
    let custom_api = MenuItem::with_id(
        app,
        MENU_OPEN_CUSTOM_API,
        "커스텀 API 엔드포인트...",
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;

    app_submenu.insert_items(
        &[&separator, &settings, &api_keys, &oauth_cli, &custom_api],
        1,
    )?;
    let _ = menu.set_as_app_menu()?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn install<R: Runtime>(_app: &AppHandle<R>) -> tauri::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_ids_map_to_settings_tabs() {
        assert_eq!(tab_for_menu_id(MENU_OPEN_SETTINGS), Some("system"));
        assert_eq!(tab_for_menu_id(MENU_OPEN_API_KEYS), Some("apiProviders"));
        assert_eq!(tab_for_menu_id(MENU_OPEN_OAUTH_CLI), Some("subscription"));
        assert_eq!(tab_for_menu_id(MENU_OPEN_CUSTOM_API), Some("custom"));
    }

    #[test]
    fn unknown_menu_ids_are_ignored() {
        assert_eq!(tab_for_menu_id("menu.unknown"), None);
        assert_eq!(tab_for_menu_id(""), None);
        assert_eq!(tab_for_menu_id("open-settings"), None);
    }
}
