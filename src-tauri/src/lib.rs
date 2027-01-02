//! Canopy's native host: one small OS WebView, owned Node/SQLite daemon,
//! system tray, global safety shortcut, OS keychain, optional click-through
//! overlay, and no browser/Electron/server to launch manually.
mod daemon;
mod overlay;

use daemon::{Daemon, DaemonInfo};
use overlay::{Overlay, PillRect};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::{atomic::{AtomicBool, Ordering}, Mutex};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WebviewWindow, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutEvent, ShortcutState};

const KILL: &str = "Control+Alt+Shift+X";
const KEYRING_SERVICE: &str = "dev.knkdark.canopy.huggingface";

struct NativeState {
    close_to_tray: AtomicBool,
    kill_registered: AtomicBool,
    ptt_registered: AtomicBool,
    ptt_shortcut: Mutex<String>,
    diagnostics: Mutex<Vec<String>>,
}
impl NativeState {
    fn new() -> Self { Self { close_to_tray: AtomicBool::new(true), kill_registered: AtomicBool::new(false),
        ptt_registered: AtomicBool::new(false), ptt_shortcut: Mutex::new("Alt+Space".into()),
        diagnostics: Mutex::new(Vec::new()) } }
    fn diagnostic(&self, message: impl Into<String>) {
        if let Ok(mut d) = self.diagnostics.lock() {
            let text = message.into();
            if !d.contains(&text) { d.push(text); }
        }
    }
}

fn main_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" { Ok(()) } else { Err("Only the main Canopy WebView can call this command".into()) }
}
fn overlay_only(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "overlay" { Ok(()) } else { Err("Only the overlay WebView can call this command".into()) }
}

#[tauri::command]
fn get_daemon_token(window: WebviewWindow, daemon: State<'_, Daemon>) -> Result<String, String> {
    main_only(&window)?;
    daemon.token()
}
#[tauri::command]
fn get_daemon_info(window: WebviewWindow, daemon: State<'_, Daemon>) -> Result<DaemonInfo, String> {
    main_only(&window)?;
    Ok(daemon.info())
}
#[tauri::command]
fn set_daemon_dry_run(window: WebviewWindow, app: AppHandle, dry_run: bool) -> Result<bool, String> {
    main_only(&window)?;
    if !dry_run && !app.state::<NativeState>().kill_registered.load(Ordering::SeqCst) {
        return Err("Cannot disable daemon dry-run without an OS-global kill-switch".into());
    }
    let actual = app.state::<Daemon>().set_dry_run(dry_run)?;
    let _ = app.emit_to("main", "daemon:dry-run", actual);
    Ok(actual)
}
#[tauri::command]
fn daemon_stop(window: WebviewWindow, daemon: State<'_, Daemon>) -> Result<bool, String> {
    main_only(&window)?;
    daemon.stop().map(|_| true)
}

#[tauri::command]
fn is_autostart_enabled(window: WebviewWindow, app: AppHandle) -> Result<bool, String> {
    main_only(&window)?;
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}
#[tauri::command]
fn set_autostart(window: WebviewWindow, app: AppHandle, enabled: bool) -> Result<bool, String> {
    main_only(&window)?;
    let start = app.autolaunch();
    if enabled { start.enable() } else { start.disable() }.map_err(|e| e.to_string())?;
    start.is_enabled().map_err(|e| e.to_string())
}
#[tauri::command]
fn set_close_to_tray(window: WebviewWindow, state: State<'_, NativeState>, enabled: bool) -> Result<(), String> {
    main_only(&window)?;
    state.close_to_tray.store(enabled, Ordering::SeqCst);
    Ok(())
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, "default").map_err(|e| format!("OS keychain unavailable: {e}"))
}
fn saved_hf_token() -> Result<Option<String>, String> {
    match entry()?.get_password() {
        Ok(token) => Ok(Some(token)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("Could not read OS keychain: {e}")),
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HfIdentity { name: String, email: String, masked: String, validated: bool }
#[tauri::command]
fn hf_store_token(window: WebviewWindow, app: AppHandle, token: String) -> Result<HfIdentity, String> {
    main_only(&window)?;
    if token.len() > 256 || token.len() < 23 || !token.starts_with("hf_") || !token[3..].bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Not a Hugging Face read token".into());
    }
    // Validate against whoami-v2 in the paired daemon (avoids WebView CORS),
    // then persist ONLY in the OS keychain. Never store in SQLite/localStorage.
    let result = app.state::<Daemon>().request("POST", "/api/hf/validate", Some(&json!({"token":token}).to_string()))?;
    let user = HfIdentity {
        name: result["name"].as_str().unwrap_or("user").into(),
        email: result["email"].as_str().unwrap_or("").into(),
        masked: format!("hf_••••{}", &token[token.len() - 4..]),
        validated: true,
    };
    entry()?.set_password(&token).map_err(|e| format!("Could not save to OS keychain (nothing persisted): {e}"))?;
    Ok(user)
}
#[tauri::command]
fn hf_status(window: WebviewWindow, app: AppHandle) -> Result<Option<HfIdentity>, String> {
    main_only(&window)?;
    let Some(token) = saved_hf_token()? else { return Ok(None); };
    if token.len() < 23 || token.len() > 256 || !token.starts_with("hf_") || !token[3..].bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Saved OS credential is not a valid HF token; remove it from the keychain".into());
    }
    let result = app.state::<Daemon>().request("POST", "/api/hf/validate", Some(&json!({"token":token}).to_string()));
    let validated = result.is_ok();
    let (name, email) = match result {
        Ok(info) => (info["name"].as_str().unwrap_or("user").to_owned(), info["email"].as_str().unwrap_or("").to_owned()),
        Err(_) => ("Saved in OS keychain (unverified this session)".to_owned(), String::new()),
    };
    Ok(Some(HfIdentity { name, email, masked: format!("hf_••••{}", &token[token.len() - 4..]), validated }))
}
#[tauri::command]
fn hf_delete_token(window: WebviewWindow) -> Result<bool, String> {
    main_only(&window)?;
    match entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(true),
        Err(e) => Err(format!("Could not delete OS keychain credential: {e}")),
    }
}

// Model ID is never used as a filesystem path/URL here; the daemon also
// validates it against the six catalog entries before constructing an HF URL.
fn valid_model_id(id: &str) -> Result<(), String> {
    if id.len() <= 40 && !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        Ok(())
    } else { Err("Invalid model id".into()) }
}
fn model_auth_request(app: &AppHandle, action: &str, id: &str) -> Result<Value, String> {
    valid_model_id(id)?;
    // Public models work even on a desktop without a Secret Service session;
    // gated models then fail with HTTP 403 rather than writing plaintext.
    let token = saved_hf_token().unwrap_or(None);
    let body = json!({"id":id,"token":token});
    app.state::<Daemon>().request("POST", action, Some(&body.to_string()))
}
#[tauri::command]
fn model_download(window: WebviewWindow, app: AppHandle, id: String) -> Result<Value, String> {
    main_only(&window)?;
    model_auth_request(&app, "/api/models/download", &id)
}
#[tauri::command]
fn model_verify(window: WebviewWindow, app: AppHandle, id: String) -> Result<Value, String> {
    main_only(&window)?;
    model_auth_request(&app, "/api/models/verify", &id)
}
#[tauri::command]
fn model_status(window: WebviewWindow, app: AppHandle, id: String) -> Result<Value, String> {
    main_only(&window)?;
    valid_model_id(&id)?;
    app.state::<Daemon>().request("GET", &format!("/api/models/status?id={id}"), None)
}
#[tauri::command]
fn model_pause(window: WebviewWindow, app: AppHandle, id: String, cancel: bool) -> Result<Value, String> {
    main_only(&window)?;
    valid_model_id(&id)?;
    app.state::<Daemon>().request("POST", "/api/models/pause", Some(&json!({"id":id,"cancel":cancel}).to_string()))
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}
fn shutdown(app: &AppHandle) {
    if let Some(o) = app.try_state::<Overlay>() { o.stop(); }
    if let Some(daemon) = app.try_state::<Daemon>() { daemon.shutdown(); }
}
#[tauri::command]
fn show_main_window(window: WebviewWindow, app: AppHandle) -> Result<(), String> { main_only(&window)?; show_main(&app); Ok(()) }
#[tauri::command]
fn hide_main_window(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    main_only(&window)?;
    if let Some(w) = app.get_webview_window("main") { w.hide().map_err(|e| e.to_string())?; }
    Ok(())
}
#[tauri::command]
fn quit_app(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    main_only(&window)?;
    shutdown(&app);
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn publish_bubble_state(window: WebviewWindow, app: AppHandle, snapshot: Value) -> Result<(), String> {
    main_only(&window)?;
    overlay::publish(&app, &app.state::<Overlay>(), snapshot)
}
#[tauri::command]
fn get_bubble_state(window: WebviewWindow, state: State<'_, Overlay>) -> Result<Option<Value>, String> {
    overlay_only(&window)?;
    Ok(state.snapshot())
}
#[tauri::command]
fn send_bubble_action(window: WebviewWindow, app: AppHandle, action: String) -> Result<(), String> {
    overlay_only(&window)?;
    if !matches!(action.as_str(), "approve" | "stop" | "kill" | "ptt" | "ack") { return Err("Unknown bubble action".into()); }
    app.emit_to("main", "bubble:action", action).map_err(|e| e.to_string())
}
#[tauri::command]
fn report_pill_rect(window: WebviewWindow, app: AppHandle, rect: PillRect) -> Result<(), String> {
    overlay_only(&window)?;
    overlay::report_rect(&app, &app.state::<Overlay>(), rect)
}
#[tauri::command]
fn overlay_drag_end(window: WebviewWindow, app: AppHandle, x: f64, y: f64) -> Result<(), String> {
    overlay_only(&window)?;
    if !x.is_finite() || !y.is_finite() { return Err("Invalid drag end point".into()); }
    overlay::drag_end(&app, &app.state::<Overlay>())
}

fn valid_shortcut(shortcut: &str) -> bool {
    let parts = shortcut.split('+').collect::<Vec<_>>();
    if shortcut.len() > 64 || parts.len() < 2 || parts.len() > 5 || shortcut == KILL { return false; }
    if !parts[..parts.len() - 1].iter().any(|p| matches!(*p, "Control" | "Alt" | "Shift" | "Super")) { return false; }
    if !parts[..parts.len() - 1].iter().all(|p| matches!(*p, "Control" | "Alt" | "Shift" | "Super")) { return false; }
    let last = parts[parts.len() - 1];
    last == "Space" || last == "Enter" || last == "Escape" ||
        (last.len() == 1 && last.bytes().all(|b| b.is_ascii_alphanumeric())) ||
        (last.starts_with('F') && last[1..].parse::<u8>().is_ok_and(|n| (1..=12).contains(&n)))
}
fn ptt_handler(app: &AppHandle, _shortcut: &Shortcut, event: ShortcutEvent) {
    if event.state == ShortcutState::Pressed { let _ = app.emit_to("main", "canopy:hotkey", "ptt"); }
}
fn kill_switch(app: &AppHandle) {
    // WebView can be hidden or busy; Rust stops the daemon independently.
    let _ = app.emit_to("main", "canopy:hotkey", "kill");
    let app = app.clone();
    std::thread::spawn(move || { if let Some(daemon) = app.try_state::<Daemon>() { let _ = daemon.stop(); } });
}
fn register_ptt(app: &AppHandle, shortcut: &str) -> bool {
    app.global_shortcut().on_shortcut(shortcut, ptt_handler).is_ok()
}
#[tauri::command]
fn set_ptt_shortcut(window: WebviewWindow, app: AppHandle, shortcut: String) -> Result<bool, String> {
    main_only(&window)?;
    let shortcut = shortcut.trim();
    if !valid_shortcut(shortcut) { return Err("Push-to-talk needs a supported modified key (and cannot shadow the kill-switch)".into()); }
    let state = app.state::<NativeState>();
    let mut previous = state.ptt_shortcut.lock().map_err(|e| e.to_string())?;
    if *previous == shortcut && state.ptt_registered.load(Ordering::SeqCst) { return Ok(true); }
    let old_registered = state.ptt_registered.load(Ordering::SeqCst);
    if old_registered { let _ = app.global_shortcut().unregister(previous.as_str()); }
    let ok = register_ptt(&app, shortcut);
    let restored = if ok { *previous = shortcut.to_owned(); false }
        else if old_registered { register_ptt(&app, &previous) } else { false };
    state.ptt_registered.store(ok || restored, Ordering::SeqCst);
    if !ok { state.diagnostic(format!("Global push-to-talk shortcut {shortcut} is reserved or already taken; use the in-app key or choose another combo.")); }
    drop(previous);
    broadcast_host_info(&app);
    Ok(ok)
}

fn host_info(app: &AppHandle) -> Value {
    let overlay = app.state::<Overlay>();
    let state = app.state::<NativeState>();
    let mut diagnostics = state.diagnostics.lock().map(|v| v.clone()).unwrap_or_default();
    diagnostics.extend(overlay.diagnostics());
    json!({
        "fullscreenApp": overlay.fullscreen(), "diagnostics": diagnostics,
        "exStyle": overlay.ex_style(), "overlayAvailable": overlay.available(),
        "hotkeys": { "kill": state.kill_registered.load(Ordering::SeqCst),
                     "ptt": state.ptt_registered.load(Ordering::SeqCst) }
    })
}
pub(crate) fn broadcast_host_info(app: &AppHandle) {
    let _ = app.emit_to("main", "host:info", host_info(app));
}
#[tauri::command]
fn get_host_info(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    if window.label() != "main" && window.label() != "overlay" { return Err("Unknown WebView".into()); }
    Ok(host_info(&app))
}

fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Canopy", true, None::<&str>)?;
    let dry = MenuItem::with_id(app, "dry-run", "Toggle DRY-RUN", true, None::<&str>)?;
    let kill = MenuItem::with_id(app, "kill", "Kill Switch (Ctrl+Alt+Shift+X)", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &dry, &kill, &quit])?;
    let mut builder = TrayIconBuilder::new().menu(&menu).show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "dry-run" => {
                let state = app.state::<NativeState>();
                let daemon = app.state::<Daemon>();
                if !daemon.info().dry_run || state.kill_registered.load(Ordering::SeqCst) {
                    if let Ok(actual) = daemon.toggle_dry_run() { let _ = app.emit_to("main", "daemon:dry-run", actual); }
                } else { state.diagnostic("Cannot turn off dry-run: OS-global kill-switch could not register"); broadcast_host_info(app); }
            }
            "kill" => kill_switch(app),
            "quit" => { shutdown(app); app.exit(0); }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(event, TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } | TrayIconEvent::DoubleClick { button: MouseButton::Left, .. }) {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() { builder = builder.icon(icon.clone()); }
    builder.build(app)?;
    Ok(())
}
fn setup_hotkeys(app: &AppHandle) {
    let state = app.state::<NativeState>();
    let kill_ok = app.global_shortcut().on_shortcut(KILL, |app, _, event| {
        if event.state == ShortcutState::Pressed { kill_switch(app); }
    }).is_ok();
    state.kill_registered.store(kill_ok, Ordering::SeqCst);
    if !kill_ok { state.diagnostic("CRITICAL: OS-global kill-switch could not register; daemon dry-run stays ON. Close the conflicting app and restart Canopy."); }
    let ptt_ok = register_ptt(app, "Alt+Space");
    state.ptt_registered.store(ptt_ok, Ordering::SeqCst);
    if !ptt_ok { state.diagnostic("Alt+Space is reserved or already taken on this OS. Set another push-to-talk combo in Settings › Shortcuts."); }
    broadcast_host_info(app);
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| show_main(app)))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::Builder::new().app_name("Canopy").build())
        .invoke_handler(tauri::generate_handler![
            get_daemon_token, get_daemon_info, set_daemon_dry_run, daemon_stop,
            is_autostart_enabled, set_autostart, set_close_to_tray,
            hf_store_token, hf_status, hf_delete_token,
            model_download, model_verify, model_status, model_pause,
            show_main_window, hide_main_window, quit_app,
            publish_bubble_state, get_bubble_state, send_bubble_action,
            report_pill_rect, overlay_drag_end, set_ptt_shortcut, get_host_info
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let daemon = Daemon::start(&handle).map_err(std::io::Error::other)?;
            app.manage(daemon);
            app.manage(NativeState::new());
            app.manage(Overlay::new());
            setup_tray(app)?;
            setup_hotkeys(&handle);
            overlay::start_poller(handle);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    if window.app_handle().state::<NativeState>().close_to_tray.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        shutdown(window.app_handle());
                        window.app_handle().exit(0);
                    }
                } else if window.label() == "overlay" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("Could not build Canopy native app")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event { shutdown(app); }
        });
}
