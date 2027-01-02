//! Owns the dependency-free Node 22 daemon sidecar for exactly this app session.
//! The secret is generated in Rust, passed in the child's environment, and kept
//! in memory. Only SQLite history/settings are stored in the app data directory.
use rand::{rngs::OsRng, RngCore};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const PORT: u16 = 8765;
const ADDR: &str = "127.0.0.1:8765";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonInfo {
    running: bool,
    port: u16,
    pub dry_run: bool,
    token_present: bool,
}

pub struct Daemon {
    token: String,
    // Separate from the WebView pairing token. Only Rust may turn dry-run OFF
    // or shut down its owned daemon; neither command can be forged via fetch.
    owner_token: String,
    instance_id: String,
    child: Mutex<Option<Child>>,
    dry_run: AtomicBool,
    shutting_down: AtomicBool,
}

fn random_hex(bytes: usize) -> String {
    let mut data = vec![0u8; bytes];
    OsRng.fill_bytes(&mut data);
    let mut output = String::with_capacity(bytes * 2);
    for b in data { output.push_str(&format!("{b:02x}")); }
    output
}

/// HTTP/1.1 to a fixed loopback port; never accepts a URL from the WebView.
/// The daemon writes Content-Length and Connection: close on every response.
fn http(method: &str, path: &str, token: Option<&str>, owner_token: Option<&str>, body: Option<&str>) -> Result<Value, String> {
    let addr: SocketAddr = ADDR.parse().expect("fixed loopback address");
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(400)).map_err(|e| e.to_string())?;
    // HF whoami can take up to 12 s; most local commands should return in 2 s.
    let wait = if path == "/api/hf/validate" { 15 } else if path == "/api/models/pause" || path == "/api/stop" { 8 } else { 2 };
    stream.set_read_timeout(Some(Duration::from_secs(wait))).map_err(|e| e.to_string())?;
    stream.set_write_timeout(Some(Duration::from_secs(2))).map_err(|e| e.to_string())?;
    let payload = body.unwrap_or("");
    let auth = token.map(|t| format!("Authorization: Bearer {t}\r\n")).unwrap_or_default();
    let owner = owner_token.map(|t| format!("X-Canopy-Owner: {t}\r\n")).unwrap_or_default();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {ADDR}\r\n{auth}{owner}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
    let mut response = Vec::new();
    stream.take(256 * 1024).read_to_end(&mut response).map_err(|e| e.to_string())?;
    let split = response.windows(4).position(|w| w == b"\r\n\r\n").ok_or("Bad daemon HTTP response")?;
    let headers = std::str::from_utf8(&response[..split]).map_err(|e| e.to_string())?;
    if !headers.starts_with("HTTP/1.1 200 ") {
        return Err(format!("Daemon HTTP error: {}", headers.lines().next().unwrap_or("unknown")));
    }
    serde_json::from_slice(&response[split + 4..]).map_err(|e| format!("Bad daemon JSON response: {e}"))
}

impl Daemon {
    pub fn start(app: &AppHandle) -> Result<Self, String> {
        // Refuse to talk to an unrelated daemon (possibly left running from a
        // previous/manual session) rather than sending our fresh secret to it.
        let addr: SocketAddr = ADDR.parse().expect("fixed loopback address");
        if TcpStream::connect_timeout(&addr, Duration::from_millis(150)).is_ok() {
            return Err(format!("Port {PORT} is already occupied. Close the other daemon before starting Canopy."));
        }

        let token = random_hex(32);
        let owner_token = random_hex(32);
        let instance_id = random_hex(16); // non-secret marker used to verify *our* child before auth
        let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
        fs::create_dir_all(&data).map_err(|e| e.to_string())?;
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&data, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        }

        let bin: PathBuf;
        let script: PathBuf;
        if cfg!(debug_assertions) {
            let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            bin = manifest.join("binaries").join(format!(
                "canopy-node-{}{}", env!("CANOPY_TARGET_TRIPLE"), if cfg!(windows) { ".exe" } else { "" }
            ));
            script = manifest.join("../daemon/index.mjs");
        } else {
            bin = std::env::current_exe().map_err(|e| e.to_string())?
                .with_file_name(if cfg!(windows) { "canopy-node.exe" } else { "canopy-node" });
            script = app.path().resolve("daemon/index.mjs", tauri::path::BaseDirectory::Resource)
                .map_err(|e| e.to_string())?;
        }
        if !bin.is_file() || !script.is_file() {
            return Err(format!("Bundled daemon is missing: check Node sidecar and daemon resources ({}, {})", bin.display(), script.display()));
        }
        let mut command = Command::new(bin);
        command.arg(script).arg("serve")
            .env("CANOPY_DESKTOP", "1")
            .env("CANOPY_TOKEN", &token)
            .env("CANOPY_OWNER_TOKEN", &owner_token)
            .env("CANOPY_SESSION_ID", &instance_id)
            .env("CANOPY_DATA_DIR", data)
            .env("CANOPY_DRY_RUN", "1")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(windows)] {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(|e| format!("Could not start bundled daemon: {e}"))?;

        let ready_at = Instant::now() + Duration::from_secs(8);
        let ready = loop {
            if let Ok(Some(status)) = child.try_wait() {
                break Err(format!("Bundled daemon exited before pairing (status: {status}). Is port {PORT} free?"));
            }
            if let Ok(v) = http("GET", "/api/status", None, None, None) {
                if v["instanceId"].as_str() == Some(instance_id.as_str()) {
                    match http("GET", "/api/status", Some(&token), None, None) {
                        Ok(yes) if yes["paired"] == true && yes["dryRun"] == true => break Ok(()),
                        Ok(_) => break Err("Daemon did not confirm the in-memory token and dry-run safety default".into()),
                        Err(e) => break Err(format!("Daemon pairing handshake failed: {e}")),
                    }
                } else if v["name"] == "canopy-daemon" {
                    break Err("Another Canopy daemon grabbed port 8765 before this session started".into());
                }
            }
            if Instant::now() >= ready_at { break Err("Bundled daemon did not become ready on 127.0.0.1:8765".into()); }
            thread::sleep(Duration::from_millis(100));
        };
        if let Err(e) = ready {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
        Ok(Self {
            token, owner_token,
            instance_id,
            child: Mutex::new(Some(child)),
            dry_run: AtomicBool::new(true),
            shutting_down: AtomicBool::new(false),
        })
    }

    pub fn token(&self) -> Result<String, String> {
        let status = self.request("GET", "/api/status", None)?;
        if status["paired"] != true { return Err("Bundled daemon pairing is no longer valid".into()); }
        Ok(self.token.clone())
    }

    /// Verify the live session marker before sending our secret to loopback.
    pub fn request(&self, method: &str, path: &str, body: Option<&str>) -> Result<Value, String> {
        if self.shutting_down.load(Ordering::SeqCst) { return Err("Daemon is shutting down".into()); }
        let v = http("GET", "/api/status", None, None, None)?;
        if v["instanceId"].as_str() != Some(self.instance_id.as_str()) { return Err("Daemon session changed. Refusing to send the pairing token".into()); }
        http(method, path, Some(&self.token), None, body)
    }

    fn request_owner(&self, method: &str, path: &str, body: Option<&str>) -> Result<Value, String> {
        if self.shutting_down.load(Ordering::SeqCst) { return Err("Daemon is shutting down".into()); }
        let v = http("GET", "/api/status", None, None, None)?;
        if v["instanceId"].as_str() != Some(self.instance_id.as_str()) { return Err("Daemon session changed. Refusing to send the owner token".into()); }
        http(method, path, Some(&self.token), Some(&self.owner_token), body)
    }

    pub fn info(&self) -> DaemonInfo {
        let live = self.child.lock().map(|mut c| match c.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => false,
        }).unwrap_or(false);
        let dry_run = self.request("GET", "/api/status", None).ok()
            .and_then(|s| s["dryRun"].as_bool())
            .unwrap_or_else(|| self.dry_run.load(Ordering::SeqCst));
        self.dry_run.store(dry_run, Ordering::SeqCst);
        DaemonInfo { running: live, port: PORT, dry_run, token_present: live }
    }

    pub fn set_dry_run(&self, enabled: bool) -> Result<bool, String> {
        let body = json!({ "dryRun": enabled }).to_string();
        let status = self.request_owner("POST", "/api/settings", Some(&body))?;
        let actual = status["dryRun"].as_bool().ok_or("Daemon did not confirm dry-run state")?;
        self.dry_run.store(actual, Ordering::SeqCst);
        Ok(actual)
    }

    pub fn toggle_dry_run(&self) -> Result<bool, String> {
        let current = self.info().dry_run;
        self.set_dry_run(!current)
    }

    pub fn stop(&self) -> Result<(), String> {
        let status = self.request("POST", "/api/stop", Some("{}"))?;
        if status["ok"] == true { Ok(()) } else { Err("Daemon did not acknowledge stop".into()) }
    }

    pub fn shutdown(&self) {
        if self.shutting_down.swap(true, Ordering::SeqCst) { return; }
        // The daemon stops active input children, aborts queued work and closes
        // SQLite before exiting. If it is hung, force-kill its own process.
        if let Ok(v) = http("GET", "/api/status", None, None, None) {
            if v["instanceId"].as_str() == Some(self.instance_id.as_str()) {
                let _ = http("POST", "/api/shutdown", Some(&self.token), Some(&self.owner_token), Some("{}"));
            }
        }
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                for _ in 0..15 {
                    if matches!(child.try_wait(), Ok(Some(_))) { return; }
                    thread::sleep(Duration::from_millis(80));
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

impl Drop for Daemon {
    fn drop(&mut self) { self.shutdown(); }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fresh_token_is_high_entropy_and_never_a_url() {
        let a = random_hex(32);
        let b = random_hex(32);
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
