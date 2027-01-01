// Canopy overlay bubble — pure logic shared by (a) the in-app docked edge pill and
// (b) the optional OS overlay host (overlay-host/). Everything here is deterministic
// and covered by the live self-tests in tests.ts.

export type BubbleState = 'idle' | 'listening' | 'planning' | 'awaiting_approval' | 'halted';
export type HaltKind = 'error' | 'stopped';
export type RiskLevel = 'low' | 'medium' | 'high';
export type Edge = 'left' | 'right' | 'top' | 'bottom';
export type BubbleAction = 'approve' | 'stop' | 'kill' | 'ptt' | 'ack';

/* ───────────────────────── 5-state machine ───────────────────────── */
// idle → listening → planning → awaiting_approval → halted(error | stopped)
export interface BubbleMachine {
  state: BubbleState;
  haltKind: HaltKind | null;
  message: string;
  summary: string;
  reasons: string[];
  risk: RiskLevel | null;
  killed: boolean;
  since: number;
}
export const INITIAL_MACHINE: BubbleMachine = { state: 'idle', haltKind: null, message: '', summary: '', reasons: [], risk: null, killed: false, since: 0 };

export type BubbleEvent =
  | { type: 'PTT_ON' }
  | { type: 'PTT_OFF'; staged?: boolean }
  | { type: 'SUBMIT'; label?: string }
  | { type: 'EXEC'; label?: string }
  | { type: 'NEEDS_APPROVAL'; summary: string; reasons: string[] }
  | { type: 'APPROVE' }
  | { type: 'DONE'; message?: string }
  | { type: 'STOP'; reason?: string }
  | { type: 'KILL'; released?: string[] }
  | { type: 'FAIL'; message: string }
  | { type: 'ACK' };

const HIGH_RISK = ['File deletion', 'Shell command', 'Password / credential field', 'Financial action', 'System power action'];
const MEDIUM_RISK = ['Clipboard write', 'System settings change', 'Multi-step LLM plan'];
export function riskLevel(reasons: string[]): RiskLevel {
  if (reasons.some(r => HIGH_RISK.includes(r))) return 'high';
  if (reasons.some(r => MEDIUM_RISK.includes(r))) return 'medium';
  return 'low';
}

function go(m: BubbleMachine, patch: Partial<BubbleMachine>, now: number): BubbleMachine {
  return { ...m, ...patch, since: now };
}

export function bubbleReducer(m: BubbleMachine, e: BubbleEvent, now: number = Date.now()): BubbleMachine {
  switch (e.type) {
    case 'PTT_ON':
      // Only from rest states. Never interrupts planning or a pending approval.
      return m.state === 'idle' || m.state === 'halted'
        ? go(m, { state: 'listening', haltKind: null, message: 'Listening…', summary: '', reasons: [], risk: null, killed: false }, now) : m;
    case 'PTT_OFF':
      return m.state === 'listening' ? go(m, { state: 'idle', message: e.staged ? 'Transcript staged in dock' : '' }, now) : m;
    case 'SUBMIT':
      return m.state === 'planning' ? m
        : go(m, { state: 'planning', haltKind: null, message: e.label || 'Planning…', summary: '', reasons: [], risk: null, killed: false }, now);
    case 'EXEC':
      // Approved or auto-routed execution. Allowed from idle/listening/awaiting_approval/halted — never from planning.
      return m.state === 'planning' ? m
        : go(m, { state: 'planning', haltKind: null, message: e.label || 'Executing…', summary: '', reasons: [], risk: null, killed: false }, now);
    case 'NEEDS_APPROVAL':
      // Fail-closed: approval can only be requested by something that is actively planning.
      return m.state === 'planning'
        ? go(m, { state: 'awaiting_approval', summary: e.summary, reasons: e.reasons, risk: riskLevel(e.reasons), message: 'Approval required' }, now) : m;
    case 'APPROVE':
      return m.state === 'awaiting_approval' ? go(m, { state: 'planning', message: 'Approved — executing…' }, now) : m;
    case 'DONE':
      return m.state === 'planning' ? go(m, { state: 'idle', message: e.message || 'Done', summary: '', reasons: [], risk: null }, now) : m;
    case 'STOP':
      // Cancel / stop ALWAYS leaves active states immediately (never stuck in Planning): back to Idle with a message.
      return m.state === 'idle' || m.state === 'halted' ? m
        : go(m, { state: 'idle', haltKind: null, message: e.reason || 'Stopped', summary: '', reasons: [], risk: null, killed: false }, now);
    case 'KILL':
      // Emergency: acts from EVERY state, including idle and halted. Returns to Idle at once; the kill banner shows until the app dismisses it.
      return go(m, { state: 'idle', haltKind: null, killed: true, message: `Kill-switch — released ${e.released && e.released.length ? e.released.join(', ') : 'no stuck keys'}`, summary: '', reasons: [], risk: null }, now);
    case 'FAIL':
      return m.state === 'listening' || m.state === 'planning' || m.state === 'awaiting_approval'
        ? go(m, { state: 'halted', haltKind: 'error', message: e.message, killed: false }, now) : m;
    case 'ACK':
      return m.state === 'halted' || m.killed ? go(m, { state: 'idle', haltKind: null, message: '', killed: false }, now) : m;
    default:
      return m;
  }
}
export function stateLabel(m: Pick<BubbleMachine, 'state' | 'haltKind'>): string {
  switch (m.state) {
    case 'idle':
      return 'Idle';
    case 'listening': return 'Listening';
    case 'planning': return 'Planning';
    case 'awaiting_approval': return 'Approval needed';
    case 'halted': return m.haltKind === 'error' ? 'Error' : 'Stopped';
  }
}

/* ───────────────────────── peak-hold meter ───────────────────────── */
export interface MeterFrame { bins: number[]; holds: number[]; peak: number; peakHold: number }
export function emptyMeter(binCount: number): MeterFrame { return { bins: new Array(binCount).fill(0), holds: new Array(binCount).fill(0), peak: 0, peakHold: 0 }; }
/** One UI frame: per-bin MAX |amplitude| (0..1) from unsigned-byte time-domain samples, plus decaying peak-hold per bin. */
export function computeMeterFrame(samples: ArrayLike<number>, binCount: number, prev: MeterFrame | null, decay = 0.93, center = 128): MeterFrame {
  const bins = new Array<number>(binCount).fill(0);
  const n = samples.length;
  for (let i = 0; i < n; i++) {
    const a = Math.min(1, Math.abs(samples[i] - center) / center);
    const b = Math.min(binCount - 1, Math.floor((i / n) * binCount));
    if (a > bins[b]) bins[b] = a;
  }
  const holds = bins.map((v, i) => Math.max(v, (prev ? prev.holds[i] ?? 0 : 0) * decay));
  const peak = bins.reduce((a, b) => Math.max(a, b), 0);
  const peakHold = Math.max(peak, (prev ? prev.peakHold : 0) * 0.985);
  return { bins, holds, peak, peakHold };
}

/* ───────────────────────── config + persistence ───────────────────────── */
export interface BubbleConfig {
  enabled: boolean; edge: Edge; offset: number;       // offset 0..1 along the edge
  autoDockSec: number; autoHideFullscreen: boolean; warmPrefix: boolean;
}
export const DEFAULT_BUBBLE_CONFIG: BubbleConfig = { enabled: true, edge: 'right', offset: 0.5, autoDockSec: 15, autoHideFullscreen: true, warmPrefix: true };
/** Push-to-talk hotkey when the user has not changed it. The app reads its Settings value; the overlay host gets it through bubble:state. */
export function setHostPttKey(_key: string) { /* reserved: the host reads pttKey from the published snapshot */ }
export const BUBBLE_STORAGE_KEY = 'canopy-bubble-v1';
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export function sanitizeBubbleConfig(raw: any): BubbleConfig {
  const d = DEFAULT_BUBBLE_CONFIG; const r = raw && typeof raw === 'object' ? raw : {};
  const edge: Edge = (['left', 'right', 'top', 'bottom'] as Edge[]).includes(r.edge) ? r.edge : d.edge;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : d.enabled,
    edge,
    offset: typeof r.offset === 'number' && isFinite(r.offset) ? clamp(r.offset, 0, 1) : d.offset,
    autoDockSec: typeof r.autoDockSec === 'number' && isFinite(r.autoDockSec) ? clamp(Math.round(r.autoDockSec), 0, 600) : d.autoDockSec,
    autoHideFullscreen: typeof r.autoHideFullscreen === 'boolean' ? r.autoHideFullscreen : d.autoHideFullscreen,
    warmPrefix: typeof r.warmPrefix === 'boolean' ? r.warmPrefix : d.warmPrefix,
  };
}
type StorageLike = { getItem(k: string): string | null; setItem(k: string, v: string): void };
export function loadBubbleConfig(storage?: StorageLike): BubbleConfig {
  try { const s = storage ?? localStorage; const raw = s.getItem(BUBBLE_STORAGE_KEY); if (raw) return sanitizeBubbleConfig(JSON.parse(raw)); } catch { /* fall through */ }
  return { ...DEFAULT_BUBBLE_CONFIG };
}
export function saveBubbleConfig(cfg: BubbleConfig, storage?: StorageLike): void {
  try { (storage ?? localStorage).setItem(BUBBLE_STORAGE_KEY, JSON.stringify(sanitizeBubbleConfig(cfg))); } catch { /* quota/private mode: position just won't persist */ }
}

/* ───────────────────────── geometry / edge snapping ───────────────────────── */
export const RAIL = 44;        // thickness of the reserved edge rail while collapsed
export const DOCKED_PEEK = 12; // visible sliver when auto-docked
export const isSideEdge = (e: Edge) => e === 'left' || e === 'right';
export interface Footprint { thickness: number; length: number; expanded: boolean; vertical: boolean }
export function bubbleFootprint(edge: Edge, state: BubbleState, docked = false): Footprint {
  const vertical = isSideEdge(edge);
  const expanded = state === 'awaiting_approval' || state === 'halted';
  if (expanded) return vertical ? { thickness: 296, length: 214, expanded, vertical } : { thickness: 188, length: 440, expanded, vertical };
  const len = state === 'listening' ? (vertical ? 236 : 268) : state === 'planning' ? (vertical ? 156 : 184) : (vertical ? 132 : 156);
  return { thickness: docked ? DOCKED_PEEK : RAIL, length: len, expanded, vertical };
}
export function nearestEdge(x: number, y: number, w: number, h: number): Edge {
  const d: [Edge, number][] = [['left', x], ['right', w - x], ['top', y], ['bottom', h - y]];
  return d.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
}
/** Pointer position → persisted 0..1 offset along the chosen edge (pill centred on the pointer). */
export function offsetAlongEdge(edge: Edge, x: number, y: number, w: number, h: number, length: number): number {
  const side = isSideEdge(edge); const span = (side ? h : w) - length;
  if (span <= 0) return 0.5;
  return clamp(((side ? y : x) - length / 2) / span, 0, 1);
}
/** Top-left of the pill inside an area of size (areaW × areaH). */
export function pillOrigin(edge: Edge, offset: number, areaW: number, areaH: number, fp: Footprint): { x: number; y: number } {
  const side = isSideEdge(edge);
  const along = clamp(offset, 0, 1) * Math.max(0, (side ? areaH : areaW) - fp.length);
  if (edge === 'left') return { x: 0, y: along };
  if (edge === 'right') return { x: Math.max(0, areaW - fp.thickness), y: along };
  if (edge === 'top') return { x: along, y: 0 };
  return { x: along, y: Math.max(0, areaH - fp.thickness) };
}

/* ───────────────────────── auto-dock / fullscreen auto-hide ───────────────────────── */
export function shouldAutoDock(a: { state: BubbleState; lastActivityAt: number; now: number; autoDockSec: number; hovering: boolean; docked: boolean }): boolean {
  return !a.docked && a.state === 'idle' && !a.hovering && a.autoDockSec > 0 && a.now - a.lastActivityAt >= a.autoDockSec * 1000;
}
export function shouldHideForFullscreen(a: { autoHide: boolean; ownFullscreen: boolean; hostFullscreenApp: boolean | null }): boolean {
  return a.autoHide && (a.ownFullscreen || a.hostFullscreenApp === true);
}
/** SHQueryUserNotificationState → is a fullscreen app / game / presentation in the foreground? (QUNS_BUSY=2, D3D_FULL_SCREEN=3, PRESENTATION_MODE=4) */
export function isFullscreenQuns(q: number): boolean { return q === 2 || q === 3 || q === 4; }

/* ───────────────────────── OS window flags ───────────────────────── */
export const WS_EX = { TOPMOST: 0x00000008, TRANSPARENT: 0x00000020, TOOLWINDOW: 0x00000080, LAYERED: 0x00080000, NOACTIVATE: 0x08000000 } as const;
/** Extended style for the Windows overlay: TOPMOST|TOOLWINDOW|NOACTIVATE always; TRANSPARENT (needs LAYERED) only while the cursor is outside the pill. */
export function windowsExStyle(opts: { clickThrough: boolean; base?: number }): number {
  let s = (opts.base ?? 0) | WS_EX.TOPMOST | WS_EX.TOOLWINDOW | WS_EX.NOACTIVATE;
  if (opts.clickThrough) s |= WS_EX.TRANSPARENT | WS_EX.LAYERED; else s &= ~WS_EX.TRANSPARENT;
  return s >>> 0;
}
export function describeExStyle(style: number): string[] {
  return (Object.keys(WS_EX) as (keyof typeof WS_EX)[]).filter(k => (style & WS_EX[k]) !== 0).map(k => `WS_EX_${k}`);
}
export interface Rect { x: number; y: number; w: number; h: number }
export function pointInRect(px: number, py: number, r: Rect, pad = 0): boolean {
  return px >= r.x - pad && px <= r.x + r.w + pad && py >= r.y - pad && py <= r.y + r.h + pad;
}
/** Hit-box policy: click-through everywhere EXCEPT inside the pill (or expanded card). No rect known ⇒ pass clicks through (never block the desktop). */
export function shouldClickThrough(px: number, py: number, pill: Rect | null, pad = 2): boolean {
  return !pill || !pointInRect(px, py, pill, pad);
}

export type SessionType = 'x11' | 'wayland' | 'unknown';
export function detectSession(env: { XDG_SESSION_TYPE?: string; WAYLAND_DISPLAY?: string; DISPLAY?: string }): SessionType {
  const t = (env.XDG_SESSION_TYPE || '').toLowerCase();
  if (t === 'wayland' || (!t && env.WAYLAND_DISPLAY)) return 'wayland';
  if (t === 'x11' || (!t && env.DISPLAY)) return 'x11';
  return 'unknown';
}
export interface LinuxOverlayPlan {
  session: SessionType;
  windowOptions: { alwaysOnTop: boolean; focusable: boolean; skipTaskbar: boolean; frame: boolean; transparent: boolean; hasShadow: boolean; resizable: boolean };
  placementReliable: boolean; fullscreenDetection: 'xprop' | 'unavailable'; diagnostics: string[];
}
/** Linux: alwaysOnTop + focusable:false + skipTaskbar, with EXPLICIT diagnostics when Wayland blocks placement. */
export function linuxOverlayPlan(env: { XDG_SESSION_TYPE?: string; WAYLAND_DISPLAY?: string; DISPLAY?: string }): LinuxOverlayPlan {
  const session = detectSession(env);
  const diagnostics: string[] = [];
  if (session === 'wayland') {
    diagnostics.push('Wayland session: Electron documents alwaysOnTop as unsupported and window positioning/moving without user input as blocked — the compositor may place this overlay as a normal window.');
    diagnostics.push('Workaround: launch the host under XWayland with --ozone-platform=x11 so edge placement + always-on-top work.');
    diagnostics.push('Fullscreen-app auto-hide is unavailable on Wayland (no global _NET_WM_STATE access); the in-app pill still hides for its own fullscreen only.');
  } else if (session === 'x11') {
    diagnostics.push('X11 session: alwaysOnTop + focusable:false are honored by EWMH window managers (focusable:false also keeps the window on all workspaces). Fullscreen detection uses xprop — install x11-utils.');
  } else {
    diagnostics.push('Session type unknown (no XDG_SESSION_TYPE / WAYLAND_DISPLAY / DISPLAY) — assuming placement may be unreliable.');
  }
  return {
    session,
    windowOptions: { alwaysOnTop: true, focusable: false, skipTaskbar: true, frame: false, transparent: true, hasShadow: false, resizable: false },
    placementReliable: session === 'x11', fullscreenDetection: session === 'x11' ? 'xprop' : 'unavailable', diagnostics,
  };
}

/** JSON the overlay host reads (exported from Settings › Overlay Bubble). */
export function overlayHostConfig(cfg: BubbleConfig) {
  return {
    version: 1, edge: cfg.edge, offset: cfg.offset, autoDockSec: cfg.autoDockSec, autoHideFullscreen: cfg.autoHideFullscreen,
    hotkeys: { ptt: 'Alt+Space', kill: 'Ctrl+Alt+Shift+X' },
    windows: { exStyleIdle: '0x' + windowsExStyle({ clickThrough: true }).toString(16), exStyleOverPill: '0x' + windowsExStyle({ clickThrough: false }).toString(16), flags: describeExStyle(windowsExStyle({ clickThrough: true })) },
    linux: linuxOverlayPlan({ XDG_SESSION_TYPE: 'x11' }).windowOptions,
  };
}

/* ───────────────────────── host bridge (optional) ───────────────────────── */
export interface BubbleSnapshot {
  state: BubbleState; haltKind: HaltKind | null; message: string; summary: string; risk: RiskLevel | null; reasons: string[]; killed: boolean;
  edge: Edge; offset: number; autoDockSec: number; meter?: MeterFrame; warm?: string;
  /** Push-to-talk hotkey from Settings (shown in tooltips; the host shortcut follows it too). */
  pttKey?: string;
  /** Host hides the overlay window when true (bubble disabled in Settings, or Canopy's own page is fullscreen). */
  hidden?: boolean;
}
/** Stable key of everything except the 30 Hz meter — lets the overlay window skip React renders while only the waveform changes. */
export function snapshotKey(s: BubbleSnapshot): string {
  return [s.state, s.haltKind, s.message, s.summary, s.risk, s.reasons.join('|'), s.killed, s.edge, s.offset, s.autoDockSec, s.warm ?? '', s.pttKey ?? '', s.hidden ? '1' : '0'].join('\u0001');
}
export interface CanopyHostBridge {
  platform: string; sessionType?: string; role: 'main' | 'overlay';
  publishState(s: BubbleSnapshot): void;
  onState(cb: (s: BubbleSnapshot) => void): () => void;
  sendAction(a: BubbleAction): void;
  onAction(cb: (a: BubbleAction) => void): () => void;
  onHotkey(cb: (k: 'ptt' | 'kill') => void): () => void;
  onHostInfo(cb: (i: { fullscreenApp: boolean | null; diagnostics: string[]; exStyle?: string; hotkeys?: Record<string, boolean> }) => void): () => void;
  reportPillRect(r: Rect & { edge: Edge; docked: boolean }): void;
  dragEnd(screenX: number, screenY: number): void;
  /** Host snapped + persisted a new edge/offset after a drag, or the user edited the hotkey in Settings. */
  onPosition(cb: (p: { edge: Edge; offset: number; pttKey?: string }) => void): () => void;
  /** Register the user's push-to-talk hotkey (Electron accelerator, e.g. "Alt+Space"). Returns whether the OS accepted it. */
  setHotkey?(ptt: string): Promise<boolean> | boolean;
}
/** App-side (Accelerator) → DOM-form combo ("Alt+Space", "Ctrl+Shift+Space"), the same text the in-app key handler matches. */
export function acceleratorToCombo(acc: string): string {
  return acc.split('+').map(p => { const k = p.trim(); const m: Record<string,string> = { CommandOrControl: 'Ctrl', CmdOrCtrl: 'Ctrl', Control: 'Ctrl', Command: 'Meta', Super: 'Meta', ' ': 'Space' }; const low = k.toLowerCase();
    return low === 'space' ? 'Space' : low === 'escape' ? 'Escape' : low === 'enter' ? 'Enter' : k.length === 1 ? k.toUpperCase() : (m[k] || k); }).join('+');
}
export function comboToAccelerator(combo: string): string {
  return combo.split('+').map(p => { const k = p.trim(); const low = k.toLowerCase(); return low === 'ctrl' ? 'Control' : low === 'meta' ? 'Super' : low === 'space' ? 'Space' : low === 'esc' ? 'Escape' : k.length === 1 ? k.toUpperCase() : k; }).join('+');
}
/** Match a keydown event against a combo string like "Alt+Space" or "Ctrl+Alt+Shift+X". */
export function matchCombo(combo: string, e: { key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }): boolean {
  const parts = combo.split('+').map(p => p.trim().toLowerCase()).filter(Boolean);
  if (!parts.length) return false;
  const key = parts[parts.length - 1];
  const want = { ctrl: parts.includes('ctrl') || parts.includes('control'), alt: parts.includes('alt'), shift: parts.includes('shift'), meta: parts.includes('meta') || parts.includes('win') };
  const k = e.key === ' ' ? 'space' : e.key.toLowerCase();
  return k === key && e.ctrlKey === want.ctrl && e.altKey === want.alt && e.shiftKey === want.shift && e.metaKey === want.meta;
}
declare global { interface Window { canopyHost?: CanopyHostBridge } }
export function getHost(): CanopyHostBridge | undefined { return typeof window !== 'undefined' ? window.canopyHost : undefined; }
