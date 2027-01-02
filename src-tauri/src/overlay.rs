//! Optional second WebView: transparent, non-focus-stealing and always-on-top.
//! Not created until the user enables the bubble. On Windows/X11, a 33 ms
//! cursor poll keeps the transparent margin click-through; unknown hit box means
//! click-through (fail safe). Wayland falls back to the reserved in-app rail.
use serde::Deserialize;
use serde_json::Value;
use std::{
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
    thread,
    time::Duration,
};
use tauri::{
    Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

const MARGIN: f64 = 8.0;

#[derive(Clone, Deserialize)]
pub struct PillRect {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    edge: String,
    docked: bool,
}

impl PillRect {
    fn valid(&self) -> bool {
        [self.x, self.y, self.w, self.h].iter().all(|n| n.is_finite()) &&
        self.w > 0.0 && self.h > 0.0 && self.w <= 600.0 && self.h <= 600.0 &&
        matches!(self.edge.as_str(), "left" | "right" | "top" | "bottom")
    }
}

pub struct Overlay {
    snapshot: Mutex<Option<Value>>,
    pill: Mutex<Option<PillRect>>,
    monitor: Mutex<Option<(i32, i32)>>,
    dragging: AtomicBool,
    through: AtomicBool,
    available: AtomicBool,
    alive: AtomicBool,
    fullscreen: Mutex<Option<bool>>,
    ex_style: Mutex<Option<String>>,
    diagnostics: Mutex<Vec<String>>,
}

impl Overlay {
    pub fn new() -> Self {
        let session = std::env::var("XDG_SESSION_TYPE").unwrap_or_default();
        let wayland = cfg!(target_os = "linux") &&
            (session.eq_ignore_ascii_case("wayland") ||
             (session.is_empty() && std::env::var_os("WAYLAND_DISPLAY").is_some()));
        Self {
            snapshot: Mutex::new(None), pill: Mutex::new(None), monitor: Mutex::new(None),
            dragging: AtomicBool::new(false), through: AtomicBool::new(true),
            available: AtomicBool::new(!wayland), alive: AtomicBool::new(true),
            fullscreen: Mutex::new(None), ex_style: Mutex::new(None),
            diagnostics: Mutex::new(if wayland { vec![
                "Wayland compositor: programmatic placement, always-on-top and cursor hit testing are unreliable. The native overlay is disabled; the reserved in-app rail remains available. Use an X11 session for a desktop overlay.".into(),
            ] } else { Vec::new() }),
        }
    }
    pub fn available(&self) -> bool { self.available.load(Ordering::SeqCst) }
    pub fn diagnostics(&self) -> Vec<String> { self.diagnostics.lock().map(|d| d.clone()).unwrap_or_default() }
    pub fn fullscreen(&self) -> Option<bool> { self.fullscreen.lock().ok().and_then(|v| *v) }
    pub fn ex_style(&self) -> Option<String> { self.ex_style.lock().ok().and_then(|v| v.clone()) }
    pub fn stop(&self) { self.alive.store(false, Ordering::SeqCst); }
    pub fn snapshot(&self) -> Option<Value> { self.snapshot.lock().ok().and_then(|v| v.clone()) }
    fn diagnostic(&self, app: &tauri::AppHandle, msg: &str) {
        if let Ok(mut d) = self.diagnostics.lock() {
            if !d.iter().any(|s| s == msg) { d.push(msg.to_owned()); }
        }
        crate::broadcast_host_info(app);
    }
}

fn edge_of(s: &Value) -> &str { s["edge"].as_str().filter(|v| matches!(*v, "left"|"right"|"top"|"bottom")).unwrap_or("right") }
fn offset_of(s: &Value) -> f64 { s["offset"].as_f64().filter(|v| v.is_finite()).unwrap_or(0.5).clamp(0.0, 1.0) }
fn default_pill(s: &Value) -> PillRect {
    let edge = edge_of(s);
    let vertical = matches!(edge, "left" | "right");
    let expanded = matches!(s["state"].as_str(), Some("awaiting_approval" | "halted"));
    let (w, h) = if expanded { if vertical { (296.0, 214.0) } else { (440.0, 188.0) } }
        else if vertical { (44.0, if s["state"] == "listening" { 236.0 } else if s["state"] == "planning" { 156.0 } else { 132.0 }) }
        else { (if s["state"] == "listening" { 268.0 } else if s["state"] == "planning" { 184.0 } else { 156.0 }, 44.0) };
    PillRect { x: MARGIN, y: MARGIN, w, h, edge: edge.into(), docked: false }
}

fn ensure_window(app: &tauri::AppHandle) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window("overlay") { return Ok(window); }
    let window = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("index.html?overlay=1".into()))
        .title("Canopy bubble")
        .inner_size(60.0, 164.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focusable(false)
        .visible(false)
        .build().map_err(|e| e.to_string())?;
    // On an unknown hit box, all mouse clicks must pass through. If this fails,
    // don't show a transparent window that might cover other applications.
    if let Err(e) = window.set_ignore_cursor_events(true) {
        let _ = window.close();
        return Err(format!("Window manager cannot provide click-through: {e}"));
    }
    #[cfg(windows)] apply_windows_ex_style(&window, true);
    Ok(window)
}

fn place(app: &tauri::AppHandle, state: &Overlay, window: &WebviewWindow) -> Result<(), String> {
    let snap = state.snapshot().ok_or("No bubble state to place")?;
    let edge = edge_of(&snap);
    let offset = offset_of(&snap);
    let r = state.pill.lock().map_err(|e| e.to_string())?.clone().unwrap_or_else(|| default_pill(&snap));
    let screens = window.available_monitors().map_err(|e| e.to_string())?;
    let chosen = state.monitor.lock().ok().and_then(|m| *m);
    let monitor = screens.iter().find(|m| chosen == Some((m.work_area().position.x, m.work_area().position.y)))
        .cloned().or_else(|| app.get_webview_window("main").and_then(|w| w.current_monitor().ok().flatten()))
        .or_else(|| window.primary_monitor().ok().flatten())
        .ok_or("No monitor available for the native overlay")?;
    let wa = monitor.work_area(); // physical usable work area (excludes taskbar; can have negative origin)
    let scale = monitor.scale_factor();
    let area_w = wa.size.width as f64 / scale;
    let area_h = wa.size.height as f64 / scale;
    let side = matches!(edge, "left" | "right");
    let (thickness, length) = if side { (r.w, r.h) } else { (r.h, r.w) };
    let along = offset * ((if side { area_h } else { area_w }) - length).max(0.0);
    let (x, y) = match edge {
        "left" => (0.0, along),
        "right" => ((area_w - thickness).max(0.0), along),
        "top" => (along, 0.0),
        _ => (along, (area_h - thickness).max(0.0)),
    };
    let size = PhysicalSize::new(((r.w + 2.0 * MARGIN) * scale).round() as u32,
                                 ((r.h + 2.0 * MARGIN) * scale).round() as u32);
    let position = PhysicalPosition::new(wa.position.x + ((x - MARGIN) * scale).round() as i32,
                                         wa.position.y + ((y - MARGIN) * scale).round() as i32);
    window.set_size(size).map_err(|e| e.to_string())?;
    window.set_position(position).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn publish(app: &tauri::AppHandle, state: &Overlay, snapshot: Value) -> Result<(), String> {
    if serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?.len() > 16_384 { return Err("Bubble snapshot too large".into()); }
    let prev = state.snapshot.lock().map_err(|e| e.to_string())?.replace(snapshot.clone());
    if !state.available() { return Ok(()); }
    let hidden = snapshot["hidden"] == true || state.fullscreen() == Some(true);
    if hidden {
        if let Some(w) = app.get_webview_window("overlay") { let _ = w.hide(); }
        return Ok(());
    }
    let window = match ensure_window(app) {
        Ok(w) => w,
        Err(e) => { state.available.store(false, Ordering::SeqCst); state.diagnostic(app, &e); return Err(e); }
    };
    let changed = prev.as_ref().is_none_or(|p| ["state", "edge", "offset", "hidden"].iter().any(|key| p[key] != snapshot[key]));
    if changed { place(app, state, &window)?; }
    if !window.is_visible().unwrap_or(false) { window.show().map_err(|e| e.to_string())?; }
    let _ = app.emit_to("overlay", "bubble:state", snapshot);
    Ok(())
}

pub fn report_rect(app: &tauri::AppHandle, state: &Overlay, rect: PillRect) -> Result<(), String> {
    if rect.w > 5000.0 && rect.x < -1000.0 { // drag-capture sentinel from OverlayBubble.tsx
        state.dragging.store(true, Ordering::SeqCst);
        return Ok(());
    }
    if !rect.valid() { return Err("Invalid bubble hit box".into()); }
    *state.pill.lock().map_err(|e| e.to_string())? = Some(rect);
    state.dragging.store(false, Ordering::SeqCst);
    if let Some(w) = app.get_webview_window("overlay") { place(app, state, &w)?; }
    Ok(())
}

pub fn drag_end(app: &tauri::AppHandle, state: &Overlay) -> Result<(), String> {
    let window = app.get_webview_window("overlay").ok_or("No native overlay")?;
    let point = window.cursor_position().map_err(|e| e.to_string())?;
    let screens = window.available_monitors().map_err(|e| e.to_string())?;
    let monitor = screens.iter().find(|m| {
        let w = m.work_area(); let (x, y) = (point.x, point.y);
        x >= w.position.x as f64 && x < w.position.x as f64 + w.size.width as f64 &&
        y >= w.position.y as f64 && y < w.position.y as f64 + w.size.height as f64
    }).or_else(|| screens.first()).ok_or("No monitor available")?;
    let wa = monitor.work_area();
    let scale = monitor.scale_factor();
    let x = (point.x - wa.position.x as f64) / scale;
    let y = (point.y - wa.position.y as f64) / scale;
    let width = wa.size.width as f64 / scale;
    let height = wa.size.height as f64 / scale;
    let distances = [("left", x), ("right", width - x), ("top", y), ("bottom", height - y)];
    let edge = distances.into_iter().min_by(|a, b| a.1.total_cmp(&b.1)).ok_or("No edge")?.0;
    let pill = state.pill.lock().map_err(|e| e.to_string())?.clone();
    let length = pill.map(|r| if matches!(edge, "left"|"right") { r.h } else { r.w }).unwrap_or(132.0);
    let span = (if matches!(edge, "left"|"right") { height } else { width }) - length;
    let offset = if span <= 0.0 { 0.5 } else { ((if matches!(edge, "left"|"right") { y } else { x }) - length / 2.0) / span };
    let offset = offset.clamp(0.0, 1.0);
    *state.monitor.lock().map_err(|e| e.to_string())? = Some((wa.position.x, wa.position.y));
    state.dragging.store(false, Ordering::SeqCst);
    let _ = app.emit_to("main", "host:position", serde_json::json!({"edge":edge,"offset":offset}));
    Ok(()) // App updates persisted BubbleConfig and republishes the new snapshot
}

#[cfg(windows)]
fn apply_windows_ex_style(window: &WebviewWindow, click_through: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOMOVE, SWP_NOSIZE, SWP_NOACTIVATE};
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            let hwnd = hwnd.0 as _;
            let old = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            // Same bits as src/lib/bubble.ts: TOPMOST | TOOLWINDOW | NOACTIVATE;
            // TRANSPARENT (+ LAYERED) only while outside the pill hit box.
            let base = old | 0x0800_0088 | 0x0008_0000;
            let next = if click_through { base | 0x20 } else { base & !0x20 };
            if next != old {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
                SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
            }
        }
    }
}

#[cfg(windows)]
fn actual_ex_style(window: &WebviewWindow) -> Option<String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, GWL_EXSTYLE};
    let hwnd = window.hwnd().ok()?;
    Some(format!("0x{:08X}", unsafe { GetWindowLongPtrW(hwnd.0 as _, GWL_EXSTYLE) } as u32))
}
#[cfg(not(windows))]
fn actual_ex_style(_window: &WebviewWindow) -> Option<String> { None }

#[cfg(windows)]
fn foreground_fullscreen() -> Option<bool> {
    // QUNS_BUSY=2, RUNNING_D3D_FULL_SCREEN=3, PRESENTATION_MODE=4.
    #[link(name = "shell32")]
    unsafe extern "system" { fn SHQueryUserNotificationState(pquns: *mut i32) -> i32; }
    let mut state = 0;
    (unsafe { SHQueryUserNotificationState(&mut state) } == 0).then_some(matches!(state, 2 | 3 | 4))
}
#[cfg(not(windows))]
fn foreground_fullscreen() -> Option<bool> { None }

pub fn start_poller(app: tauri::AppHandle) {
    thread::spawn(move || {
        let state = app.state::<Overlay>();
        let mut ticks = 0;
        while state.alive.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(33));
            ticks += 1;
            if ticks >= 45 { // ~1.5 s: poll Windows fullscreen apps even when the overlay is hidden
                ticks = 0;
                let fullscreen = foreground_fullscreen();
                let changed = if let Ok(mut prev) = state.fullscreen.lock() {
                    if *prev != fullscreen { *prev = fullscreen; true } else { false }
                } else { false };
                if changed {
                    if fullscreen == Some(true) {
                        if let Some(w) = app.get_webview_window("overlay") { let _ = w.hide(); }
                    }
                    crate::broadcast_host_info(&app);
                }
            }
            let Some(window) = app.get_webview_window("overlay") else { continue };
            if !window.is_visible().unwrap_or(false) { continue; }
            let (Ok(pos), Ok(cursor), Ok(scale)) = (window.outer_position(), window.cursor_position(), window.scale_factor()) else { continue };
            let rect = state.pill.lock().ok().and_then(|r| r.clone());
            let local_x = (cursor.x - pos.x as f64) / scale;
            let local_y = (cursor.y - pos.y as f64) / scale;
            let through = if state.dragging.load(Ordering::SeqCst) { false } else {
                rect.is_none_or(|r| local_x < r.x - 2.0 || local_x > r.x + r.w + 2.0 ||
                    local_y < r.y - 2.0 || local_y > r.y + r.h + 2.0)
            };
            if state.through.swap(through, Ordering::SeqCst) != through {
                if let Err(e) = window.set_ignore_cursor_events(through) {
                    let _ = window.hide();
                    state.available.store(false, Ordering::SeqCst);
                    state.diagnostic(&app, &format!("Click-through failed; hiding native overlay: {e}"));
                    continue;
                }
                #[cfg(windows)] apply_windows_ex_style(&window, through);
                let actual = actual_ex_style(&window);
                let changed = if let Ok(mut previous) = state.ex_style.lock() {
                    if *previous != actual { *previous = actual; true } else { false }
                } else { false };
                if changed { crate::broadcast_host_info(&app); }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn footprint_matches_five_state_bubble_defaults() {
        let idle = default_pill(&serde_json::json!({"edge":"right","state":"idle"}));
        assert_eq!((idle.w, idle.h), (44.0, 132.0));
        let approve = default_pill(&serde_json::json!({"edge":"top","state":"awaiting_approval"}));
        assert_eq!((approve.w, approve.h), (440.0, 188.0));
    }
}
