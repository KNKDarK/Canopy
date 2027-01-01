'use strict';
// Canopy OS overlay host (Electron). NOT exercised on real Windows/Linux desktops yet —
// the pure logic it relies on (geometry.cjs) is parity-tested against src/lib/bubble.ts.
//
// Two windows share the SAME Vite bundle (../dist/index.html):
//   main    — the normal Canopy app (publishes bubble state, executes actions)
//   overlay — ?overlay=1 → only the pill on a transparent page:
//             alwaysOnTop · focusable:false · skipTaskbar · frameless/transparent,
//             Windows: WS_EX_TOPMOST|TOOLWINDOW|NOACTIVATE (+TRANSPARENT|LAYERED outside the pill).
const { app, BrowserWindow, globalShortcut, ipcMain, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const G = require('./geometry.cjs');

const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
const DIST = process.env.CANOPY_DIST || path.join(__dirname, '..', 'dist', 'index.html');
const MARGIN = 8;                                  // transparent ring around the pill (matches OverlayBubble window mode)
const EDGES = ['left', 'right', 'top', 'bottom'];
const session = IS_LINUX ? G.detectSession(process.env) : 'n/a';
if (IS_LINUX && process.env.CANOPY_FORCE_X11 === '1') app.commandLine.appendSwitch('ozone-platform', 'x11'); // Wayland workaround

let mainWin = null, overlay = null;
let lastSnap = null, lastRect = null, dragRect = null;
let cfg = { edge: 'right', offset: 0.5, display: null, pttAccelerator: 'Alt+Space' };
let fullscreenApp = null, exStyleHex = null, ignoring = null;
const hotkeys = {};
const diagnostics = IS_LINUX ? G.linuxDiagnostics(session).slice() : [];

const alive = (w) => w && !w.isDestroyed();
const send = (w, ch, v) => { if (alive(w)) w.webContents.send(ch, v); };
function broadcastInfo() { const i = { fullscreenApp, diagnostics, exStyle: exStyleHex || undefined, hotkeys }; send(mainWin, 'host:info', i); send(overlay, 'host:info', i); }
function diag(msg) { if (!diagnostics.includes(msg)) { diagnostics.push(msg); console.warn('[overlay-host]', msg); broadcastInfo(); } }

/* ── local config (edge/offset survive restarts even before the app publishes state) ── */
const cfgPath = () => path.join(app.getPath('userData'), 'overlay.json');
function loadCfg() { try { const j = JSON.parse(fs.readFileSync(cfgPath(), 'utf8')); if (EDGES.includes(j.edge)) cfg.edge = j.edge; if (Number.isFinite(j.offset)) cfg.offset = G.clamp(j.offset, 0, 1); if (j.display != null) cfg.display = j.display; if (typeof j.pttAccelerator === 'string' && j.pttAccelerator) cfg.pttAccelerator = j.pttAccelerator; } catch { /* first run */ } }
function saveCfg() { try { fs.writeFileSync(cfgPath(), JSON.stringify(cfg)); } catch (e) { diag('Could not persist overlay.json: ' + e.message); } }

/* ── Windows: exact extended window styles via user32 (optional koffi); Electron options are the fallback ── */
const native = { user32: null, qun: null };
function nativeInit() {
  if (!IS_WIN) return;
  try {
    const koffi = require('koffi');
    const u = koffi.load('user32.dll'); const s = koffi.load('shell32.dll');
    native.user32 = {
      get: u.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int nIndex)'),
      set: u.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t hWnd, int nIndex, intptr_t dwNewLong)'),
      pos: u.func('bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, unsigned int uFlags)'),
    };
    native.qun = s.func('int __stdcall SHQueryUserNotificationState(_Out_ int *pquns)');
  } catch (e) {
    diag('koffi not installed — using Electron options only (alwaysOnTop→TOPMOST, focusable:false→NOACTIVATE, type:toolbar→TOOLWINDOW). Exact WS_EX_TRANSPARENT toggling and fullscreen-game detection need: npm i koffi. (' + e.message + ')');
  }
}
const hwnd = (w) => { const b = w.getNativeWindowHandle(); return b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0)); };
const u32 = (v) => Number(BigInt.asUintN(32, BigInt(v)));
/** Sets TOPMOST|TOOLWINDOW|NOACTIVATE always, TRANSPARENT|LAYERED only while the cursor is outside the pill; reads the style back to verify. */
function applyExStyle(clickThrough) {
  if (!native.user32 || !alive(overlay)) return;
  try {
    const h = hwnd(overlay); const GWL_EXSTYLE = -20;
    const cur = u32(native.user32.get(h, GWL_EXSTYLE));
    const next = G.windowsExStyle({ clickThrough, base: cur });
    if (next !== cur) {
      native.user32.set(h, GWL_EXSTYLE, next);
      native.user32.pos(h, 0, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020); // NOSIZE|NOMOVE|NOZORDER|NOACTIVATE|FRAMECHANGED
    }
    const back = u32(native.user32.get(h, GWL_EXSTYLE));
    exStyleHex = '0x' + back.toString(16).toUpperCase().padStart(8, '0');
    const need = G.WS_EX.TOPMOST | G.WS_EX.TOOLWINDOW | G.WS_EX.NOACTIVATE;
    if ((back & need) !== need) diag('Windows did not keep WS_EX_TOPMOST|TOOLWINDOW|NOACTIVATE (read back ' + exStyleHex + ').');
    broadcastInfo();
  } catch (e) { diag('SetWindowLongPtrW failed: ' + e.message); }
}

/* ── placement ── */
function targetDisplay() { const all = screen.getAllDisplays(); return all.find((d) => d.id === cfg.display) || screen.getPrimaryDisplay(); }
function placeOverlay() {
  if (!alive(overlay) || !lastRect) return;
  const want = G.overlayBounds(cfg.edge, cfg.offset, targetDisplay().workArea, lastRect.w, lastRect.h, MARGIN);
  overlay.setBounds(want);
  setTimeout(() => { // Wayland compositors may silently ignore placement — say so explicitly
    if (!alive(overlay)) return; const got = overlay.getBounds();
    if (Math.abs(got.x - want.x) > 3 || Math.abs(got.y - want.y) > 3) diag('The window system ignored the requested overlay position (wanted ' + want.x + ',' + want.y + ' got ' + got.x + ',' + got.y + '). On Wayland start with CANOPY_FORCE_X11=1 (XWayland).');
  }, 200);
}
function updateVisibility() {
  if (!alive(overlay)) return;
  const wantShown = !!lastSnap && !lastSnap.hidden;
  if (wantShown && !overlay.isVisible()) { placeOverlay(); ignoring = null; overlay.showInactive(); }   // showInactive: never takes focus
  else if (!wantShown && overlay.isVisible()) overlay.hide();
}

/* ── click-through: the window starts fully click-through (fail-safe) and is interactive ONLY while the cursor is over the pill ── */
const canPoll = IS_WIN || (IS_LINUX && session === 'x11');
function pollCursor() {
  if (!canPoll || !alive(overlay) || !overlay.isVisible()) return;
  const b = overlay.getBounds(); const p = screen.getCursorScreenPoint();
  const through = G.shouldClickThrough(p.x - b.x, p.y - b.y, dragRect || lastRect);
  if (through !== ignoring) { ignoring = through; overlay.setIgnoreMouseEvents(through, { forward: true }); applyExStyle(through); }
}

/* ── fullscreen app / game detection ── */
const xprop = (args) => new Promise((res, rej) => execFile('xprop', args, { timeout: 1000 }, (e, out) => (e ? rej(e) : res(String(out)))));
async function detectFullscreen() {
  try {
    if (IS_WIN && native.qun) { const o = [0]; native.qun(o); return G.isFullscreenQuns(o[0]); }
    if (IS_LINUX && session === 'x11') {
      const m = /0x[0-9a-f]+/i.exec(await xprop(['-root', '_NET_ACTIVE_WINDOW']));
      if (!m || /^0x0+$/i.test(m[0])) return false;
      return /_NET_WM_STATE_FULLSCREEN/.test(await xprop(['-id', m[0], '_NET_WM_STATE']));
    }
  } catch (e) { diag('Fullscreen detection failed: ' + e.message); }
  return null; // unknown (Wayland / macOS / missing tools) — never guess
}

/* ── global hotkeys ── */
function setPttHotkey(acc) {
  if (!acc || acc === cfg.pttAccelerator) return hotkeys.ptt !== false;
  const prev = cfg.pttAccelerator;
  try { globalShortcut.unregister(prev); } catch { /* not registered */ }
  cfg.pttAccelerator = acc; saveCfg();
  registerHotkeys();
  return hotkeys.ptt === true;
}
function registerHotkeys() {
  const reg = (acc, key) => {
    let ok = false; try { ok = globalShortcut.register(acc, () => send(mainWin, 'host:hotkey', key)); } catch { /* fallthrough */ }
    hotkeys[key] = ok;
    diag('Global shortcut ' + acc + ' could not be registered' + (IS_WIN && acc === 'Alt+Space' ? ' (Windows reserves Alt+Space for the system menu)' : ' (taken by the OS or another app)') + '. Change Push-to-talk in Settings › Shortcuts, or use the in-app key while Canopy is focused.');
  };
  try { globalShortcut.unregister(cfg.pttAccelerator); globalShortcut.unregister('Control+Alt+Shift+X'); } catch { /* nothing registered yet */ }
  reg(cfg.pttAccelerator, 'ptt');
  reg('Control+Alt+Shift+X', 'kill');
}

/* ── windows ── */
function createWindows() {
  const webPreferences = { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false };
  mainWin = new BrowserWindow({ width: 1440, height: 900, backgroundColor: '#070d18', webPreferences });
  mainWin.loadFile(DIST);
  mainWin.on('closed', () => app.quit());

  overlay = new BrowserWindow({
    width: 60 + 2 * MARGIN, height: 140 + 2 * MARGIN, show: false,
    frame: false, transparent: true, resizable: false, hasShadow: false,
    alwaysOnTop: true,          // Windows: WS_EX_TOPMOST · X11: _NET_WM_STATE_ABOVE · Wayland: not supported (diagnostic above)
    focusable: false,           // Windows: WS_EX_NOACTIVATE (+ implies skipTaskbar) · Linux: stops interacting with the WM
    skipTaskbar: true,
    ...(IS_WIN ? { type: 'toolbar' } : {}), // Windows: WS_EX_TOOLWINDOW (no taskbar/Alt+Tab entry)
    webPreferences: { ...webPreferences, backgroundThrottling: false },
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.setIgnoreMouseEvents(true, { forward: true });      // fail-safe start: click-through
  overlay.loadFile(DIST, { query: { overlay: '1' } });
  overlay.webContents.on('did-finish-load', () => { applyExStyle(true); broadcastInfo(); });
}

/* ── IPC (validated: only the intended window may send each channel) ── */
const isFromMain = (e) => alive(mainWin) && e.sender === mainWin.webContents;
const isFromOverlay = (e) => alive(overlay) && e.sender === overlay.webContents;
const num = (v) => typeof v === 'number' && Number.isFinite(v);

ipcMain.handle('host:set-hotkey', (e, acc) => { if (!isFromMain(e) || typeof acc !== 'string' || !acc.trim()) return false; const ok = setPttHotkey(acc.trim()); broadcastInfo(); return ok; });
ipcMain.on('bubble:state', (e, snap) => {
  if (!isFromMain(e) || !snap || typeof snap !== 'object') return;
  lastSnap = snap;
  if (typeof snap.pttAccelerator === 'string' && snap.pttAccelerator && snap.pttAccelerator !== cfg.pttAccelerator) setPttHotkey(snap.pttAccelerator);
  if (EDGES.includes(snap.edge) && num(snap.offset) && (snap.edge !== cfg.edge || snap.offset !== cfg.offset)) { cfg.edge = snap.edge; cfg.offset = snap.offset; saveCfg(); placeOverlay(); }
  send(overlay, 'bubble:state', snap);
  updateVisibility();
});
ipcMain.on('bubble:action', (e, a) => { if (isFromOverlay(e) && ['approve', 'stop', 'kill', 'ptt', 'ack'].includes(a)) send(mainWin, 'bubble:action', a); });
ipcMain.on('bubble:rect', (e, r) => {
  if (!isFromOverlay(e) || !r || ![r.x, r.y, r.w, r.h].every(num)) return;
  if (r.w > 5000) { dragRect = r; return; }          // drag in progress → stay interactive everywhere
  lastRect = r; dragRect = null; placeOverlay();
});
ipcMain.on('bubble:dragend', (e, p) => {
  if (!isFromOverlay(e) || !p || !num(p.x) || !num(p.y)) return;
  dragRect = null;
  const d = screen.getDisplayNearestPoint({ x: Math.round(p.x), y: Math.round(p.y) }); const wa = d.workArea;
  const edge = G.nearestEdge(p.x - wa.x, p.y - wa.y, wa.width, wa.height);
  const len = lastRect ? (G.isSideEdge(edge) ? lastRect.h : lastRect.w) : 140;
  cfg = { ...cfg, edge, offset: G.offsetAlongEdge(edge, p.x - wa.x, p.y - wa.y, wa.width, wa.height, len), display: d.id };
  saveCfg(); send(mainWin, 'host:position', { edge: cfg.edge, offset: cfg.offset }); placeOverlay();
});

app.whenReady().then(() => {
  loadCfg(); nativeInit(); createWindows(); registerHotkeys();
  setInterval(pollCursor, 33);
  setInterval(async () => { const f = await detectFullscreen(); if (f !== fullscreenApp) { fullscreenApp = f; broadcastInfo(); } }, 1500);
  if (!canPoll) diag('Cursor hit-testing unavailable on this session — the overlay window stays pill-sized and interactive (no click-through ring).');
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
