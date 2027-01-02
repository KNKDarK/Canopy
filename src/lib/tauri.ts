// Canopy Tauri v2 host bridge. When running as the installed desktop app,
// this installs `window.canopyHost` for the optional second overlay WebView.
// App.tsx / OverlayWindowApp.tsx keep using the same small bridge contract. In a plain browser (vite dev /
// vite preview) it is a no-op: `isTauri()` is false and nothing is installed.
//
// Rust side (src-tauri/src/lib.rs) owns: daemon spawn + per-session token,
// system tray, global shortcuts, autostart, overlay window placement and
// click-through, fullscreen detection, and the OS keychain. The frontend only
// talks to it through Tauri `invoke` commands and `listen` events — raw tokens
// are never printed to disk or put in a URL.

import type { BubbleAction, BubbleSnapshot, CanopyHostBridge, Rect, Edge } from "./bubble";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __TAURI__?: unknown;
    canopyHost?: CanopyHostBridge;
  }
}

/** True when running inside the Tauri WebView (v2 internals or v1 shim). */
export function isTauri(): boolean {
  return typeof window !== "undefined" && (!!window.__TAURI_INTERNALS__ || !!window.__TAURI__);
}

export function isOverlayWindow(): boolean {
  return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("overlay") === "1";
}

// ── lazy Tauri API (dynamic import so the browser build never touches Tauri) ──
type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type ListenFn = (event: string, handler: (e: { payload: unknown }) => void) => Promise<() => void>;

let invokeFn: InvokeFn | null = null;
let listenFn: ListenFn | null = null;
let apiReady: Promise<boolean> | null = null;

async function ensureApi(): Promise<boolean> {
  if (apiReady) return apiReady;
  apiReady = (async () => {
    if (!isTauri()) return false;
    try {
      const core = await import("@tauri-apps/api/core");
      const event = await import("@tauri-apps/api/event");
      invokeFn = core.invoke as InvokeFn;
      listenFn = event.listen as ListenFn;
      return true;
    } catch {
      return false;
    }
  })();
  return apiReady;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const ok = await ensureApi();
  if (!ok || !invokeFn) throw new Error("Tauri API unavailable (not running inside the Canopy desktop app)");
  return invokeFn(cmd, args) as Promise<T>;
}

// ── daemon pairing (auto-pair: fresh per-session token, memory only) ──
export interface DaemonInfo {
  running: boolean;
  port: number;
  dryRun: boolean;
  tokenPresent: boolean;
}

/** Fetch the fresh per-session daemon token Rust generated at launch. Never persisted. */
export async function getDaemonToken(): Promise<string> {
  return invoke<string>("get_daemon_token");
}

export async function getDaemonInfo(): Promise<DaemonInfo> {
  return invoke<DaemonInfo>("get_daemon_info");
}

/** Flip the daemon's --dry-run switch (Rust forwards to POST /api/settings). */
export async function setDaemonDryRun(dryRun: boolean): Promise<boolean> {
  return invoke<boolean>("set_daemon_dry_run", { dryRun });
}

/** Ask Rust to POST /api/stop to the daemon (kill-switch path). */
export async function daemonStop(): Promise<boolean> {
  return invoke<boolean>("daemon_stop");
}

// ── autostart (Start on boot) ──
export async function getAutostartEnabled(): Promise<boolean> {
  return invoke<boolean>("is_autostart_enabled");
}

export async function setAutostartEnabled(enabled: boolean): Promise<boolean> {
  return invoke<boolean>("set_autostart", { enabled });
}

// ── HF token in the native OS keychain (Rust `keyring`) ──
export interface NativeHfIdentity {
  name: string;
  email: string;
  masked: string;
  validated: boolean;
}
/** Validate via the paired daemon (whoami-v2) and save ONLY in the OS keychain. */
export async function hfStoreToken(token: string): Promise<NativeHfIdentity> {
  return invoke<NativeHfIdentity>("hf_store_token", { token });
}
export async function hfStatus(): Promise<NativeHfIdentity | null> {
  return invoke<NativeHfIdentity | null>("hf_status");
}
export async function hfDeleteToken(): Promise<boolean> {
  return invoke<boolean>("hf_delete_token");
}

export interface NativeModelStatus {
  id: string;
  state: "idle" | "downloading" | "hashing" | "complete" | "paused" | "cancelled" | "unverified" | "error";
  received: number;
  total: number;
  hashState: "hashing" | "verified" | "mismatch" | "unverified";
  sha: string | null;
  error: string | null;
  mode: "resumed" | "fresh" | null;
}
/** Rust fetches a keychain token and sends only a catalog model ID to the streaming daemon. */
export const nativeModelDownload = (id: string) => invoke<NativeModelStatus>("model_download", { id });
export const nativeModelStatus = (id: string) => invoke<NativeModelStatus>("model_status", { id });
export const nativeModelVerify = (id: string) => invoke<NativeModelStatus>("model_verify", { id });
export const nativeModelPause = (id: string, cancel = false) => invoke<NativeModelStatus>("model_pause", { id, cancel });

/** Rust emits this when the tray changes DRY-RUN (the frontend syncs its own safety strip). */
export async function onNativeDryRun(cb: (dryRun: boolean) => void): Promise<() => void> {
  if (!(await ensureApi()) || !listenFn) return () => {};
  return listenFn("daemon:dry-run", (e) => { if (typeof e.payload === "boolean") cb(e.payload); });
}

// ── window controls (tray / close-to-tray) ──
export async function showMainWindow(): Promise<void> {
  await invoke("show_main_window");
}

export async function hideMainWindow(): Promise<void> {
  await invoke("hide_main_window");
}
export async function setCloseToTray(enabled: boolean): Promise<void> {
  await invoke("set_close_to_tray", { enabled });
}

export async function quitApp(): Promise<void> {
  await invoke("quit_app");
}

// ── host bridge installation ──
function installBridge(): void {
  if (typeof window === "undefined") return;
  if (window.canopyHost) return; // already installed
  if (!isTauri()) return;

  const role: "main" | "overlay" = isOverlayWindow() ? "overlay" : "main";

  const bridge: CanopyHostBridge = {
    platform: navigator.platform || "unknown",
    role,
    publishState: (s: BubbleSnapshot) => {
      // Main window → Rust → overlay window. Fire-and-forget (30 Hz meter path).
      void invoke("publish_bubble_state", { snapshot: s }).catch(() => {});
    },
    onState: (cb: (s: BubbleSnapshot) => void) => {
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void (async () => {
        if (!(await ensureApi()) || !listenFn) return;
        const off = await listenFn("bubble:state", (e) => cb(e.payload as BubbleSnapshot));
        if (cancelled) { off(); return; }
        unlisten = off;
        // First publication might predate the overlay WebView's subscription.
        const last = await invoke<BubbleSnapshot | null>("get_bubble_state").catch(() => null);
        if (!cancelled && last) cb(last);
      })();
      return () => {
        cancelled = true;
        unlisten?.();
      };
    },
    sendAction: (a: BubbleAction) => {
      void invoke("send_bubble_action", { action: a }).catch(() => {});
    },
    onAction: (cb: (a: BubbleAction) => void) => {
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void (async () => {
        if (!(await ensureApi()) || !listenFn) return;
        const off = await listenFn("bubble:action", (e) => cb(e.payload as BubbleAction));
        if (cancelled) off();
        else unlisten = off;
      })();
      return () => {
        cancelled = true;
        unlisten?.();
      };
    },
    onHotkey: (cb: (k: "ptt" | "kill") => void) => {
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void (async () => {
        if (!(await ensureApi()) || !listenFn) return;
        const off = await listenFn("canopy:hotkey", (e) => cb(e.payload as "ptt" | "kill"));
        if (cancelled) off();
        else unlisten = off;
      })();
      return () => {
        cancelled = true;
        unlisten?.();
      };
    },
    onHostInfo: (cb: (i: { fullscreenApp: boolean | null; diagnostics: string[]; exStyle?: string; hotkeys?: Record<string, boolean>; overlayAvailable?: boolean }) => void) => {
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void (async () => {
        if (!(await ensureApi()) || !listenFn) return;
        const off = await listenFn("host:info", (e) => cb(e.payload as never));
        if (cancelled) { off(); return; }
        unlisten = off;
        const info = await invoke<{ fullscreenApp: boolean | null; diagnostics: string[]; exStyle?: string; hotkeys?: Record<string, boolean>; overlayAvailable?: boolean }>("get_host_info").catch(() => null);
        if (!cancelled && info) cb(info);
      })();
      return () => {
        cancelled = true;
        unlisten?.();
      };
    },
    reportPillRect: (r: Rect & { edge: Edge; docked: boolean }) => {
      void invoke("report_pill_rect", { rect: r }).catch(() => {});
    },
    dragEnd: (x: number, y: number) => {
      void invoke("overlay_drag_end", { x, y }).catch(() => {});
    },
    onPosition: (cb: (p: { edge: Edge; offset: number; pttKey?: string }) => void) => {
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void (async () => {
        if (!(await ensureApi()) || !listenFn) return;
        const off = await listenFn("host:position", (e) => cb(e.payload as never));
        if (cancelled) off();
        else unlisten = off;
      })();
      return () => {
        cancelled = true;
        unlisten?.();
      };
    },
    setHotkey: (acc: string) => invoke<boolean>("set_ptt_shortcut", { shortcut: acc }),
  };

  window.canopyHost = bridge;
}

/** Install the Tauri bridge if running inside the desktop app. Safe to call in a browser. */
export function initTauriBridge(): void {
  installBridge();
}

// Auto-install on import so `import "./lib/tauri"` is enough (main.tsx imports it first).
initTauriBridge();
