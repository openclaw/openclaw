use crate::gateway::{GatewayAction, GatewaySnapshot};
use crate::gateway_operation_queue::GatewayOperationQueue;
use crate::keep_awake::{Error as KeepAwakeError, KeepAwake, Status as KeepAwakeStatus};
use crate::quickchat;
use crate::DesktopState;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::menu::{CheckMenuItem, MenuBuilder, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_global_shortcut::GlobalShortcutExt;

const OPEN_ID: &str = "open-dashboard";
const CONNECTION_SETTINGS_ID: &str = "connection-settings";
const CHROME_EXTENSION_ID: &str = "setup-chrome-extension";
const QUICKCHAT_ID: &str = "quickchat";
const CHECK_UPDATES_ID: &str = "check-for-updates";
const UPDATE_ACTION_ID: &str = "update-action";
const NO_UPDATE_ACTION_LABEL: &str = "No update action available";
const START_AT_LOGIN_ID: &str = "start-at-login";
const KEEP_AWAKE_ID: &str = "keep-computer-awake";
const QUICKCHAT_SHORTCUT_ID: &str = "quickchat-shortcut";
const START_ID: &str = "start-gateway";
const STOP_ID: &str = "stop-gateway";
const RESTART_ID: &str = "restart-gateway";
#[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
const ADOPT_RUNTIME_ID: &str = "adopt-bundled-runtime";
const QUIT_ID: &str = "quit";

pub struct TrayHandles {
    _tray: TrayIcon<tauri::Wry>,
    #[cfg(target_os = "linux")]
    visible: Mutex<bool>,
    status: MenuItem<tauri::Wry>,
    status_line: Arc<Mutex<StatusLine>>,
    update_action: MenuItem<tauri::Wry>,
    quickchat_shortcut: Option<CheckMenuItem<tauri::Wry>>,
    keep_awake: CheckMenuItem<tauri::Wry>,
    keep_awake_enabled: AtomicBool,
    start: MenuItem<tauri::Wry>,
    stop: MenuItem<tauri::Wry>,
    restart: MenuItem<tauri::Wry>,
    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
    runtime_action: MenuItem<tauri::Wry>,
}

struct StatusLine {
    gateway: String,
    pending_count: usize,
    installed: bool,
    running: bool,
    stopped: bool,
}

#[cfg(any(target_os = "linux", test))]
fn linux_global_shortcuts_supported(
    session_type: Option<&str>,
    wayland_display: Option<&str>,
    display: Option<&str>,
) -> bool {
    session_type.is_some_and(|value| value.eq_ignore_ascii_case("x11"))
        || (wayland_display.is_none() && display.is_some())
}

pub fn global_shortcuts_supported() -> bool {
    #[cfg(target_os = "linux")]
    {
        linux_global_shortcuts_supported(
            std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
            std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
            std::env::var("DISPLAY").ok().as_deref(),
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

impl StatusLine {
    fn text(&self) -> String {
        match self.pending_count {
            0 => format!("Gateway: {}", self.gateway),
            1 => format!("Gateway: {} · 1 approval pending", self.gateway),
            count => format!("Gateway: {} · {count} approvals pending", self.gateway),
        }
    }
}

impl TrayHandles {
    #[cfg(target_os = "linux")]
    pub(crate) fn set_visible(&self, visible: bool) {
        let mut current = self.visible.lock().expect("tray visibility mutex poisoned");
        if *current == visible {
            return;
        }
        match self._tray.set_visible(visible) {
            Ok(()) => *current = visible,
            Err(error) => eprintln!("Could not change desktop tray visibility: {error}"),
        }
    }

    pub fn update(&self, snapshot: &GatewaySnapshot) {
        let mut status_line = self.status_line.lock().expect("tray status mutex poisoned");
        status_line.gateway.clone_from(&snapshot.status);
        status_line.installed = snapshot.installed;
        status_line.running = snapshot.running;
        status_line.stopped = snapshot.phase == "stopped";
        if !snapshot.reachable {
            status_line.pending_count = 0;
        }
        drop(status_line);
        self.refresh_status(self._tray.app_handle());
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
        {
            let current = crate::bundled_runtime::expected_executable_path().ok();
            let enabled = !crate::test_profile::enabled()
                && snapshot.installed
                && current.is_some()
                && snapshot.runtime_path != current;
            let item = self.runtime_action.clone();
            let app = self._tray.app_handle().clone();
            let _ = self._tray.app_handle().run_on_main_thread(move || {
                if item.is_enabled().ok() != Some(enabled) {
                    let _ = item.set_enabled(enabled);
                    crate::gateway_windows::publish_profile_catalog(&app, "", None, None);
                }
            });
        }
    }

    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
    pub(crate) fn runtime_action_enabled(&self) -> bool {
        self.runtime_action.is_enabled().unwrap_or(false)
    }

    pub fn update_pending_count(&self, count: usize) {
        self.status_line
            .lock()
            .expect("tray status mutex poisoned")
            .pending_count = count;
        self.refresh_status(self._tray.app_handle());
    }

    fn refresh_status(&self, app: &AppHandle) {
        let state = Arc::clone(&self.status_line);
        let status = self.status.clone();
        let start = self.start.clone();
        let stop = self.stop.clone();
        let restart = self.restart.clone();
        let _ = app.run_on_main_thread(move || {
            let current = state.lock().expect("tray status mutex poisoned");
            let (text, installed, running, stopped) = (
                current.text(),
                current.installed,
                current.running,
                current.stopped,
            );
            drop(current);
            let _ = status.set_text(text);
            let _ = start.set_enabled(stopped);
            let _ = stop.set_enabled(installed && running);
            let _ = restart.set_enabled(installed);
        });
    }

    pub fn set_quickchat_shortcut_checked(&self, checked: bool) {
        if let Some(item) = self.quickchat_shortcut.as_ref() {
            set_quickchat_shortcut_checked(item, checked);
        }
    }

    pub fn refresh_update_action(&self, app: &AppHandle) {
        let item = self.update_action.clone();
        let current_app = app.clone();
        // Read at dispatch time: queued refreshes must not replay stale action snapshots.
        if let Err(error) = app.run_on_main_thread(move || {
            let (text, enabled) = match crate::updater::current_action(&current_app) {
                crate::updater::UpdateAction::Unavailable => (NO_UPDATE_ACTION_LABEL, false),
                crate::updater::UpdateAction::OpenDownloadPage => ("Open download page", true),
                crate::updater::UpdateAction::RestartToUpdate => ("Restart to update", true),
            };
            let _ = item.set_text(text);
            let _ = item.set_enabled(enabled);
        }) {
            eprintln!("Could not refresh update menu: {error}");
        }
    }
}

pub fn build(
    app: &App,
    state: DesktopState,
    global_shortcuts_supported: bool,
) -> tauri::Result<TrayHandles> {
    let disabled_item = |id, label| MenuItem::with_id(app, id, label, false, None::<&str>);
    let check_item = |id, label, enabled, checked| {
        CheckMenuItem::with_id(app, id, label, enabled, checked, None::<&str>)
    };
    let status = disabled_item("gateway-status", "Gateway: Checking…")?;
    let update_action = disabled_item(UPDATE_ACTION_ID, NO_UPDATE_ACTION_LABEL)?;
    let autostart_enabled = !crate::test_profile::enabled()
        && match app.autolaunch().is_enabled() {
            Ok(enabled) => enabled,
            Err(error) => {
                eprintln!("Could not read autostart state: {error}");
                false
            }
        };
    let start_at_login = check_item(
        START_AT_LOGIN_ID,
        "Start at Login",
        !crate::test_profile::enabled(),
        autostart_enabled,
    )?;
    let keep_awake = check_item(KEEP_AWAKE_ID, "Keep computer awake", false, false)?;
    let quickchat_shortcut_enabled =
        global_shortcuts_supported.then(|| quickchat::quickchat_shortcut_enabled(app));
    let quickchat_shortcut = quickchat_shortcut_enabled
        .map(|enabled| check_item(QUICKCHAT_SHORTCUT_ID, "Quick Chat shortcut", true, enabled))
        .transpose()?;
    let start = disabled_item(START_ID, "Start Gateway")?;
    let stop = disabled_item(STOP_ID, "Stop Gateway")?;
    let restart = disabled_item(RESTART_ID, "Restart Gateway")?;
    let runtime_label = format!(
        "Bundled runtime: {}",
        crate::bundled_runtime::flavor_label()
    );
    let profile_label =
        crate::test_profile::profile().map(|profile| format!("Isolated profile: {profile}"));
    let runtime_info = disabled_item("bundled-runtime-info", &runtime_label)?;
    let menu_builder = MenuBuilder::new(app)
        .item(&status)
        .item(&runtime_info)
        .item(&crate::gateway_windows::menu(app.handle())?)
        .separator()
        .text(QUICKCHAT_ID, "Quick Chat")
        .text(OPEN_ID, "Open OpenClaw")
        .text(CONNECTION_SETTINGS_ID, "Connection Settings")
        .text(CHROME_EXTENSION_ID, "Set Up Chrome Extension…")
        .text(CHECK_UPDATES_ID, "Check for Updates")
        .item(&update_action)
        .item(&start_at_login)
        .item(&keep_awake);
    let menu_builder = if let Some(label) = profile_label.as_deref() {
        menu_builder.item(&disabled_item("test-profile-info", label)?)
    } else {
        menu_builder
    };
    let menu_builder = if let Some(quickchat_shortcut) = quickchat_shortcut.as_ref() {
        menu_builder.item(quickchat_shortcut)
    } else {
        menu_builder
    };
    let menu_builder = menu_builder.separator().items(&[&start, &stop, &restart]);
    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
    let runtime_action = disabled_item(ADOPT_RUNTIME_ID, "Use bundled runtime…")?;
    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
    let menu_builder = menu_builder.item(&runtime_action);
    let menu = menu_builder
        .separator()
        .text(QUIT_ID, "Quit OpenClaw")
        .build()?;

    // macOS draws menu bar icons from the alpha channel alone (see
    // icon_as_template below), so it needs the knocked-out silhouette; the
    // rounded-tile 32x32.png is opaque edge to edge and renders as a solid blob.
    #[cfg(target_os = "macos")]
    let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-template.png"))?;
    #[cfg(not(target_os = "macos"))]
    let tray_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))?;
    let menu_quickchat_shortcut = quickchat_shortcut.clone();
    let tray_builder = TrayIconBuilder::with_id("openclaw-main")
        .icon(tray_icon)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| {
            handle_menu(
                app,
                &state,
                &start_at_login,
                menu_quickchat_shortcut.as_ref(),
                event.id().as_ref(),
            );
        })
        // Linux tray backends expose the Open action through the menu; Tauri also
        // emits this direct click event on platforms that support it.
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_window(tray.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    let tray_builder = tray_builder.icon_as_template(true);
    let tray = tray_builder.build(app)?;
    let quickchat_preference = quickchat::load_shortcut_preference(app);
    let quickchat_state = app.state::<quickchat::QuickChatState>();
    quickchat_state.set_active_shortcut(
        quickchat_preference.accelerator.clone(),
        quickchat_preference.shortcut,
        false,
    );
    if let (Some(true), Some(quickchat_shortcut)) =
        (quickchat_shortcut_enabled, quickchat_shortcut.as_ref())
    {
        if let Err(error) = app
            .global_shortcut()
            .register(quickchat_preference.shortcut)
        {
            eprintln!(
                "Could not register Quick Chat shortcut {}: {error}",
                quickchat_preference.accelerator
            );
            set_quickchat_shortcut_checked(quickchat_shortcut, false);
        } else {
            quickchat_state.set_shortcut_registered(true);
        }
    }

    Ok(TrayHandles {
        _tray: tray,
        #[cfg(target_os = "linux")]
        visible: Mutex::new(true),
        status,
        status_line: Arc::new(Mutex::new(StatusLine {
            gateway: "Checking…".to_string(),
            pending_count: 0,
            installed: false,
            running: false,
            stopped: false,
        })),
        update_action,
        quickchat_shortcut,
        keep_awake,
        keep_awake_enabled: AtomicBool::new(false),
        start,
        stop,
        restart,
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
        runtime_action,
    })
}

pub fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_window("main") {
        let _ = app.run_on_main_thread(move || {
            if window.state::<DesktopState>().is_quitting() {
                return;
            }
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        });
    }
}

pub fn open_dashboard(app: &AppHandle) {
    #[cfg(target_os = "linux")]
    {
        let current_app = app.clone();
        if let Err(error) = app.run_on_main_thread(move || {
            let state = current_app.state::<DesktopState>();
            if state.is_quitting() {
                return;
            }
            let presented = state.present_dashboard(&current_app, None);
            show_window(&current_app);
            if let Err(error) = presented {
                eprintln!("{error}");
                crate::notify::notify(&current_app, "OpenClaw", &error);
            }
        }) {
            eprintln!("Could not open the dashboard: {error}");
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        show_window(app);
        app.state::<GatewayOperationQueue>().submit_connect();
    }
}

fn handle_menu(
    app: &AppHandle,
    state: &DesktopState,
    start_at_login: &CheckMenuItem<tauri::Wry>,
    quickchat_shortcut: Option<&CheckMenuItem<tauri::Wry>>,
    id: &str,
) {
    match id {
        QUIT_ID => {
            state.quit(app);
        }
        QUICKCHAT_ID => quickchat::toggle_quickchat(app),
        OPEN_ID => open_dashboard(app),
        CONNECTION_SETTINGS_ID => {
            if let Err(error) = state.show_connection_settings(app) {
                eprintln!("Could not open Connection Settings: {error}");
            }
        }
        CHECK_UPDATES_ID => {
            show_window(app);
            crate::updater::spawn_check(app.clone());
        }
        CHROME_EXTENSION_ID => {
            state.inner.chrome_setup.request_from_user(app.clone());
        }
        UPDATE_ACTION_ID => crate::updater::perform_action(app),
        START_AT_LOGIN_ID => toggle_autostart(app, start_at_login),
        KEEP_AWAKE_ID => {
            if state.is_quitting() {
                return;
            }
            state.with_tray(|tray| {
                // Native check items toggle optimistically before dispatching.
                // Keep the visible check tied to the last confirmed OS request.
                let _ = tray
                    .keep_awake
                    .set_checked(tray.keep_awake_enabled.load(Ordering::SeqCst));
                let _ = tray.keep_awake.set_enabled(false);
            });
            if let Err(error) = app.state::<KeepAwake>().toggle() {
                state.with_tray(|tray| {
                    let _ = tray.keep_awake.set_enabled(true);
                });
                show_keep_awake_error(app, KeepAwakeError::Power(error));
            }
        }
        QUICKCHAT_SHORTCUT_ID => {
            if let Some(quickchat_shortcut) = quickchat_shortcut {
                toggle_quickchat_shortcut(app, quickchat_shortcut);
            }
        }
        START_ID | STOP_ID | RESTART_ID => {
            let action = match id {
                START_ID => GatewayAction::Start,
                STOP_ID => GatewayAction::Stop,
                _ => GatewayAction::Restart,
            };
            app.state::<GatewayOperationQueue>().submit_action(action);
        }
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
        ADOPT_RUNTIME_ID => confirm_runtime_action(app),
        _ => {}
    }
}

#[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
pub(crate) fn show_runtime_error(app: &AppHandle, error: &str) {
    let current_app = app.clone();
    let error = error.to_owned();
    let _ = app.run_on_main_thread(move || {
        if current_app.state::<DesktopState>().is_quitting() {
            return;
        }
        show_window(&current_app);
        current_app
            .dialog()
            .message(error)
            .title("Use bundled runtime")
            .kind(MessageDialogKind::Error)
            .show(|_| {});
    });
}

#[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
pub(crate) fn confirm_runtime_action(app: &AppHandle) {
    use tauri_plugin_dialog::MessageDialogButtons;
    let current_app = app.clone();
    std::thread::spawn(move || {
        let state = current_app.state::<DesktopState>();
        if state.is_quitting() {
            return;
        }
        let observed = (|| {
            if crate::remote_gateway::saved_settings()?.is_some() {
                return Err("Select the local Gateway before changing its runtime.".to_string());
            }
            let cli = state.resolve_cli().map_err(|error| error.to_string())?;
            let runtime = crate::bundled_runtime::seed(&current_app)?;
            let cli = crate::runtime_action::select_cli(&cli, &runtime)?;
            let observation = crate::runtime_action::inspect(&cli)?;
            Ok(crate::RuntimeAction { cli, observation })
        })();
        let action = match observed {
            Ok(action) => action,
            Err(error) => {
                show_runtime_error(&current_app, &error);
                return;
            }
        };
        let message = format!(
            "Current runtime: {}\n\nUse this app's bundled {} runtime for the Gateway? This reinstalls and restarts the service. Future app updates will ask you to choose this action again.",
            action.observation.current_runtime(),
            crate::bundled_runtime::flavor_label(),
        );
        let dialog_app = current_app.clone();
        let _ = current_app.run_on_main_thread(move || {
            let accepted_app = dialog_app.clone();
            dialog_app
                .dialog()
                .message(message)
                .title("Use bundled runtime")
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Use bundled runtime".into(),
                    "Cancel".into(),
                ))
                .show(move |accepted| {
                    if accepted && !accepted_app.state::<DesktopState>().is_quitting() {
                        accepted_app
                            .state::<GatewayOperationQueue>()
                            .submit_runtime(action);
                    }
                });
        });
    });
}

pub fn publish_keep_awake(app: &AppHandle, status: KeepAwakeStatus) {
    let current_app = app.clone();
    // Worker publication must not synchronously wait for the UI: quit joins
    // this worker after fencing new actions. Recheck that fence at delivery.
    if let Err(error) = app.run_on_main_thread(move || {
        let state = current_app.state::<DesktopState>();
        if state.is_quitting() {
            return;
        }
        state.with_tray(|tray| {
            tray.keep_awake_enabled
                .store(status.enabled, Ordering::SeqCst);
            let _ = tray.keep_awake.set_checked(status.enabled);
            let _ = tray
                .keep_awake
                .set_text(if status.enabled && !status.active {
                    "Keep computer awake (inactive)"
                } else {
                    "Keep computer awake"
                });
            let _ = tray.keep_awake.set_enabled(true);
        });
        if let Some(error) = status.error {
            show_keep_awake_error(&current_app, error);
        }
    }) {
        eprintln!("Could not update Keep computer awake: {error}");
    }
}

fn show_keep_awake_error(app: &AppHandle, error: KeepAwakeError) {
    eprintln!("{}: {}", error.title(), error.message());
    app.dialog()
        .message(error.message())
        .title(error.title())
        .kind(MessageDialogKind::Error)
        .show(|_| {});
}

fn toggle_quickchat_shortcut(app: &AppHandle, item: &CheckMenuItem<tauri::Wry>) {
    let state = app.state::<quickchat::QuickChatState>();
    let Some(shortcut) = state.shortcut() else {
        eprintln!("Could not read Quick Chat shortcut state");
        return;
    };
    let manager = app.global_shortcut();
    let enabled = manager.is_registered(shortcut);
    let next = !enabled;
    let result = if next {
        manager.register(shortcut)
    } else {
        manager.unregister(shortcut)
    };
    match result {
        Ok(()) => {
            let registered = manager.is_registered(shortcut);
            quickchat::persist_quickchat_shortcut_state(app, registered);
            state.set_shortcut_registered(registered);
            set_quickchat_shortcut_checked(item, registered);
        }
        Err(error) => {
            eprintln!("Could not update Quick Chat shortcut: {error}");
            set_quickchat_shortcut_checked(item, enabled);
        }
    }
}

fn set_quickchat_shortcut_checked(item: &CheckMenuItem<tauri::Wry>, checked: bool) {
    if let Err(error) = item.set_checked(checked) {
        eprintln!("Could not update Quick Chat shortcut menu state: {error}");
    }
}

fn toggle_autostart(app: &AppHandle, item: &CheckMenuItem<tauri::Wry>) {
    if crate::test_profile::enabled() {
        return;
    }
    let manager = app.autolaunch();
    let enabled = match manager.is_enabled() {
        Ok(enabled) => enabled,
        Err(error) => {
            eprintln!("Could not read autostart state: {error}");
            return;
        }
    };
    let next = !enabled;
    let result = if next {
        manager.enable()
    } else {
        manager.disable()
    };
    let checked = match result {
        Ok(()) => next,
        Err(error) => {
            eprintln!("Could not update autostart state: {error}");
            enabled
        }
    };
    let _ = item.set_checked(checked);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires an isolated native X11 display and session bus"]
    fn queued_window_reveal_respects_quit_at_delivery() {
        use tauri::RunEvent;

        let state = DesktopState::new(tauri::Url::parse("tauri://localhost/").unwrap());
        let app = tauri::Builder::default()
            .any_thread()
            .manage(state.clone())
            .build(tauri::generate_context!())
            .unwrap();
        let window = tauri::WindowBuilder::new(&app, "main")
            .visible(false)
            .build()
            .unwrap();
        let queue_reveal = |app: &AppHandle| {
            std::thread::scope(|scope| {
                scope.spawn(|| show_window(app));
            });
        };
        let code = app.run_return(move |app, event| match event {
            RunEvent::Ready => queue_reveal(app),
            RunEvent::MainEventsCleared if !state.is_quitting() => {
                assert!(window.is_visible().unwrap());
                window.hide().unwrap();
                queue_reveal(app);
                assert!(state.claim_quit());
            }
            RunEvent::MainEventsCleared => {
                assert!(!window.is_visible().unwrap());
                app.exit(0);
            }
            _ => {}
        });
        assert_eq!(code, 0);
    }

    #[test]
    fn linux_shortcut_support_follows_x11_session_facts() {
        assert!(linux_global_shortcuts_supported(
            Some("x11"),
            Some("wayland-0"),
            Some(":0"),
        ));
        assert!(linux_global_shortcuts_supported(None, None, Some(":0")));
        assert!(!linux_global_shortcuts_supported(
            Some("wayland"),
            Some("wayland-0"),
            Some(":0"),
        ));
        assert!(!linux_global_shortcuts_supported(
            None,
            Some("wayland-0"),
            Some(":0"),
        ));
        assert!(!linux_global_shortcuts_supported(None, None, None));
    }
}
