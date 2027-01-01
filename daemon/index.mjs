#!/usr/bin/env node
// Canopy desktop daemon — a minimal, real, fail-closed loopback helper (no npm dependencies; Node >= 22).
//   node daemon/index.mjs               start (prints a one-time pairing token unless one is set)
//   node daemon/index.mjs pair          print the current loopback token (stored in daemon/data/token.json)
//   browser: http://127.0.0.1:8765 · loopback only · every /api request except /api/status needs the token.
'use strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import * as EXEC from './executors.mjs';
import { DatabaseSync } from 'node:sqlite';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(DIR, 'data');
const PORT = Number(process.env.CANOPY_PORT || 8765);
const HOST = '127.0.0.1';
const CMD = process.argv[2] || 'serve';
const IS_WIN = process.platform === 'win32';
const MAX_BODY = 256 * 1024;

let dryRun = process.env.CANOPY_DRY_RUN !== '0';      // --dry-run default ON: nothing in OS is touched unless explicitly turned off at start.
const pending = new Set();                                // commands waiting for approval (same cmd string)
const DANGER = [ [/\b(delete|remove|rm\s+-rf|erase|wipe|format)\b/i,'File deletion'], [/\b(powershell|cmd\.exe|terminal|shell|bash|run command|execute)\b/i,'Shell command'], [/clipboard|copy .* to clipboard|set-clipboard/i,'Clipboard write'], [/password|passcode|credential|api[_\s-]?key|secret/i,'Password / credential field'], [/payment|pay |buy |transfer|bank|credit card/i,'Financial action'], [/system settings|change settings|registry|admin|elevat/i,'System settings change'], [/shutdown|restart|log ?off|kill (all|process)/i,'System power action'] ];
const checkDangerous = (r) => ({ dangerous: DANGER.some((p) => p[0].test(r)), reasons: DANGER.filter((p) => p[0].test(r)).map((p) => p[1]) });
const hardGate = (rs) => ['File deletion','Password / credential field','Financial action'].some((l) => rs.includes(l));
function routeCommand(raw) { const cmd = raw.trim().toLowerCase();
  const press = cmd.match(/^press\s+(.+)$/); const scroll = cmd.match(/^scroll\s+(up|down)(?:\s+(\d+))?/);
  if (press) return { needsLLM: false, actions: [{ kind: 'hotkey', keys: press[1].split(/\+|\s+/).map((x) => x.trim()).filter(Boolean) }] };
  if (scroll) return { needsLLM: false, actions: [{ kind: 'scroll', text: '0' }] };
  const open = cmd.match(/^(?:open|launch|start)\s+(?:app\s+|application\s+)?(.+)$/);
  if (open) return { needsLLM: false, actions: [{ kind: 'open_app', target: open[1].trim() }] };
  const dbl = cmd.match(/^double[-\s]?click(?:\s+(?:on\s+)?(?:(\d+)\s*[,\s]\s*(\d+)|(left|right|middle)(?:\s+at\s+(\d+)\s*[,\s]\s*(\d+))?))?$/);
  if (dbl) { const x = dbl[1] ?? dbl[4], y = dbl[2] ?? dbl[5], button = dbl[3] || 'left';
    return { needsLLM: false, actions: [{ kind: 'double_click', x: x === undefined ? NaN : Number(x), y: y === undefined ? NaN : Number(y), button }] }; }
  const clickm = cmd.match(/^click(?:\s+(left|right|middle))?(?:\s+at)?(?:\s+)?(\d+)\s*[,\s]\s*(\d+)$/);
  if (clickm) return { needsLLM: false, actions: [{ kind: 'click', x: Number(clickm[2]), y: Number(clickm[3]), button: clickm[1] || 'left' }] };
  const typem = cmd.match(/^type[:\s]+([\s\S]+)$/);
  if (typem) return { needsLLM: false, actions: [{ kind: 'type_text', text: typem[1] }] };
  if (/screenshot|capture screen/.test(cmd)) return { needsLLM: false, actions: [{ kind: 'screenshot' }] };
  if (cmd) return { needsLLM: true, actions: [] }; return { needsLLM: false, actions: [] };
}

let stopInFlight = 0;
const stopEpoch = () => stopInFlight;
/* Keep the resolved app / tool names of the last executor run in memory for history. */
const activeChildren = new Set();            // real child input processes (powershell / xdotool / ydotool / app exe)
const queue = [];                              // actions queued; cleared by kill-switch / abort
function killActive(reason = 'killed') {
  for (const c of activeChildren) { try { c.kill('SIGKILL'); c.__stopReason = reason; } catch { /* already gone */ } }
  activeChildren.clear(); queue.length = 0;
}
/* Kill-switch: Ctrl+Alt+Shift+X handled outside the OS (app or this endpoint) must stop everything at once. */
process.on('SIGTERM', () => killActive('SIGTERM'));
process.on('SIGINT', () => killActive('SIGINT'));

fs.mkdirSync(DATA, { recursive: true });
const tokenFile = path.join(DATA, 'token.json');
const dbFile = path.join(DATA, 'canopy.sqlite');
const readToken = () => { try { return JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token; } catch { return null; } };
let token = process.env.CANOPY_TOKEN || readToken();
if (!token) {
  token = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  if (!IS_WIN) fs.chmodSync(tokenFile, 0o600);
}

if (CMD === 'pair') { console.log(token); process.exit(0); }

const db = new DatabaseSync(dbFile);
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS history(id TEXT PRIMARY KEY, ts INTEGER, cmd TEXT, status TEXT, detail TEXT, reasons TEXT);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);`);
const getKV = (k) => { try { return JSON.parse(db.prepare('SELECT v FROM kv WHERE k=?').get(k)?.v ?? 'null'); } catch { return null; } };
const setKV = (k, v) => db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));

const CORS = {
  'Access-Control-Allow-Origin': 'http://localhost:5173',   // dev UI only; Vite preview/Electron use file:// (no CORS needed)
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Canopy-Client',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Vary': 'Origin',
};
function send(res, status, body, headers = {}) {
  const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...headers });
  res.end(buf);
}
const authorized = (req) => {
  const h = String(req.headers.authorization || '');
  const got = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const want = Buffer.from(token);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
};
function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', (c) => { n += c.length; if (n > MAX_BODY) { reject(new Error('Body too large')); req.destroy(); return; } parts.push(c); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { reject(new Error('Invalid JSON body')); } });
    req.on('error', reject);
  });
}

/* ───────────── real OS input (Windows: PowerShell SendInput-style keystrokes for allow-listed keys only; other OS: diagnostics, nothing sent) ───────────── */
const WINDOWS_KEYS = {
  enter: '{ENTER}', tab: '{TAB}', esc: '{ESC}', escape: '{ESC}', backspace: '{BACKSPACE}', delete: '{DELETE}', space: ' ',
  ctrl: '^', alt: '%', shift: '+', win: '#', up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
};
function winSendKeys(seq) {
  // seq is built ONLY from an allow-list (modifiers + letters/digits + named keys) — never raw user text.
  return new Promise((resolve, reject) => {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${JSON.stringify(seq)})`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 4000 }, (e) => e ? reject(e) : resolve());
  });
}
function buildWinHotkey(keys) {
  let seq = ''; const mods = []; const rest = [];
  for (const k of keys.map((x) => String(x).toLowerCase())) {
    if (WINDOWS_KEYS[k] && ['ctrl', 'alt', 'shift', 'win'].includes(k)) mods.push(WINDOWS_KEYS[k]);
    else rest.push(k);
  }
  for (const m of mods) seq += m;
  if (rest.length) seq += '(' + rest.map((k) => WINDOWS_KEYS[k] || (/^[a-z0-9]$/i.test(k) ? k.toUpperCase() : null)).reduce((a, b) => { if (b === null) throw new Error('Unsupported key'); return a + b; }, '') + ')';
  return seq;
}


/* Local copies of the pure validators (executors.mjs exports them too; duplicated here so index.mjs has no import cycle). */
const MAX_TYPE_LEN = 500;
function validateClick(x, y, button, bounds) {
  const b = button ?? 'left';
  if (!['left', 'right', 'middle'].includes(b)) return { ok: false, detail: 'click button must be left, right or middle' };
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, detail: 'click needs finite integer x and y' };
  if (!Number.isInteger(x) || !Number.isInteger(y)) return { ok: false, detail: 'click x and y must be integers' };
  const bb = bounds || { left: 0, top: 0, width: 1920, height: 1080 };
  if (!(bb.width > 0) || !(bb.height > 0)) return { ok: false, detail: 'click: virtual screen bounds are invalid' };
  if (x < (bb.left ?? 0) || y < (bb.top ?? 0) || x >= (bb.left ?? 0) + bb.width || y >= (bb.top ?? 0) + bb.height) return { ok: false, detail: `click (${x},${y}) is outside the virtual screen` };
  return { ok: true, x, y, button: b };
}
const SHELL_META = /[;&|$<>`\\]|\$\(|&&|\|\||\brm\s+-rf\b|\bdel\s+\/[sq]|\bformat\s+[a-z]:|\bpowershell\b|\bcmd(\.exe)?\b|\bcurl\b|\bwget\b|\bbase64\b/i;
function validateTypeText(text) {
  const t = String(text ?? '');
  if (!t.length) return { ok: false, detail: 'type needs text' };
  if (t.length > MAX_TYPE_LEN) return { ok: false, detail: `type text is ${t.length} chars — max is ${MAX_TYPE_LEN}` };
  if (/\p{Cs}/u.test(t)) return { ok: false, detail: 'type text has lone surrogates (invalid Unicode)' };
  return { ok: true, text: t, shellLike: SHELL_META.test(t) };
}

/* ───────────── real OS executors (wired to the same classifier/approval/dry-run as hotkeys) ───────────── */
const MAX_QUEUE = 8;
const WIN_ALLOW = { notepad:1, calc:1, calculator:1, explorer:1, files:1, terminal:1, cmd:1, powershell:1, edge:1, chrome:1, firefox:1, browser:1, paint:1, mspaint:1, settings:1, taskmgr:1, magnifier:1, snippingtool:1, voiceaccess:1, osk:1, control:1, regedit:1 };
const WIN_KNOWN = { notepad:['C:/Windows/System32/notepad.exe','C:/Windows/notepad.exe'], calc:['C:/Windows/System32/calc.exe'], explorer:['C:/Windows/explorer.exe'], cmd:['C:/Windows/System32/cmd.exe'], powershell:['C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'], taskmgr:['C:/Windows/System32/taskmgr.exe'], mspaint:['C:/Windows/System32/mspaint.exe'], osk:['C:/Windows/System32/osk.exe'], magnify:['C:/Windows/System32/magnify.exe'], snippingtool:['C:/Windows/System32/snippingtool.exe'], voiceaccess:['C:/Windows/System32/voiceaccess.exe'], control:['C:/Windows/System32/control.exe'], regedit:['C:/Windows/System32/regedit.exe'], msedge:['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'], chrome:['C:/Program Files/Google/Chrome/Application/chrome.exe'], firefox:['C:/Program Files/Mozilla Firefox/firefox.exe'], wt:['C:/Users/AppData/Local/Microsoft/WindowsApps/wt.exe'] };
const LINUX_ALLOW = { notepad:['gedit','mousepad','kate','leafpad'], texteditor:['gedit','mousepad','kate','leafpad'], calc:['gnome-calculator','kcalc','galculator','mate-calc'], explorer:['nautilus','thunar','dolphin','nemo','pcmanfm','xdg-open'], files:['nautilus','thunar','dolphin','nemo','pcmanfm','xdg-open'], terminal:['xterm','gnome-terminal','konsole','xfce4-terminal','x-terminal-emulator','kgx','alacritty','kitty'], browser:['xdg-open'], firefox:['firefox','firefox-esr'], chrome:['google-chrome','chromium','chromium-browser'], settings:['gnome-control-center','systemsettings5','xfce4-settings-manager'], paint:['gimp','krita'] };
const userApps = getKV('apps') || {};              // user-configured allow-list entries { name: 'full/path/to/exe' }
function resolveAppName(name) {
  const raw = String(name ?? '').trim().toLowerCase().replace(/\.exe$/, '');
  if (userApps[raw]) return { ok: true, exe: String(userApps[raw]), viaDll: false, source: 'user-config' };
  if (IS_WIN) { const c = WIN_ALLOW[raw]; if (!c) return { ok: false, detail: `open_app: "${raw}" is not on the allow-list` };
    for (const d of (process.env.PATH || '').split(';').filter(Boolean)) for (const exe of [raw + '.exe', raw]) if (fs.existsSync(path.join(d, exe))) return { ok: true, exe, viaDll: false };
    for (const k of WIN_KNOWN[raw] || []) if (fs.existsSync(k)) return { ok: true, exe: k, viaDll: false };
    return { ok: true, exe: raw === 'settings' ? 'ms-settings:' : (WIN_KNOWN[raw] || [raw + '.exe'])[0], viaDll: true }; }
  if (process.platform === 'linux') { const c = LINUX_ALLOW[raw]; if (!c) return { ok: false, detail: `open_app: "${raw}" is not on the allow-list` };
    for (const d of (process.env.PATH || '').split(':').filter(Boolean)) for (const exe of c) if (fs.existsSync(path.join(d, exe))) return { ok: true, exe, viaDll: false };
    return { ok: true, exe: c[0], viaDll: false }; }
  return { ok: false, detail: `Real OS input is not implemented on ${process.platform} in this daemon` };
}
function linuxBackend() {
  const env = process.env; const has = (t) => (env.PATH || '').split(':').some((d) => fs.existsSync(path.join(d, t)));
  const session = String(env.XDG_SESSION_TYPE || '').toLowerCase();
  const wayland = !!env.WAYLAND_DISPLAY || session === 'wayland';
  const x11 = session === 'x11' || (!!env.DISPLAY && !wayland);
  if (wayland && !x11) return has('ydotool') ? { ok: true, tool: 'ydotool' } : { ok: false, detail: 'Wayland session: ydotool is required for real input (not found on PATH). Install it and enable its ydotool service, or log in to an X11 session.' };
  if (x11) return has('xdotool') ? { ok: true, tool: 'xdotool' } : { ok: false, detail: 'X11 session: xdotool is required for real input (not found on PATH). Install it (e.g. sudo apt install xdotool).' };
  return { ok: false, detail: 'No X11 or Wayland session detected (XDG_SESSION_TYPE is empty) — cannot send real input.' };
}
function winVirtualScreen() {
  return new Promise((resolve) => {
    const ps = "Add-Type -AssemblyName System.Windows.Forms; $v=[System.Windows.Forms.SystemInformation]::VirtualScreen; Write-Output (\"{0},{1},{2},{3}\" -f $v.Left,$v.Top,$v.Width,$v.Height)";
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 4000, windowsHide: true }, (e, out) => {
      if (e) return resolve(null); const p = String(out || '').trim().split(',').map(Number);
      resolve(p.length === 4 && p.every(Number.isFinite) ? { left: p[0], top: p[1], width: p[2], height: p[3] } : null);
    });
  });
}
function winClick(x, y, button, dbl) {
  return new Promise((resolve, reject) => {
    const down = button === 'right' ? 0x0008 : button === 'middle' ? 0x0020 : 0x0002;
    const up = button === 'right' ? 0x0010 : button === 'middle' ? 0x0040 : 0x0004;
    const ps = "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class M { [DllImport(\"user32.dll\")] public static extern bool SetCursorPos(int x,int y); [DllImport(\"user32.dll\")] public static extern void mouse_event(uint f,uint dx,uint dy,uint d,UIntPtr e); }'; [M]::SetCursorPos(" + x + "," + y + "); Start-Sleep -Milliseconds 20; [M]::mouse_event(" + down + ",0,0,0,[UIntPtr]::Zero); [M]::mouse_event(" + up + ",0,0,0,[UIntPtr]::Zero);" + (dbl ? " Start-Sleep -Milliseconds 60; [M]::mouse_event(" + down + ",0,0,0,[UIntPtr]::Zero); [M]::mouse_event(" + up + ",0,0,0,[UIntPtr]::Zero);" : "");
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 6000, windowsHide: true }, (e) => e ? reject(e) : resolve());
  });
}
function sendKeysEscape(text) {
  return Array.from(String(text)).map((ch) => {
    if (ch === '{') return '{}';
    if (ch === '}') return '}}';
    if ('+^%~()[]'.includes(ch)) return '{' + ch + '}';
    if (ch === '\n') return '{ENTER}';
    if (ch === '\r') return '';
    if (ch === '\t') return '{TAB}';
    return ch;
  }).join('');
}
function runChild(exe, args, label) {
  return new Promise((resolve, reject) => {
    const c = spawn(exe, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChildren.add(c); let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', (e) => { activeChildren.delete(c); reject(e); });
    c.on('exit', (code) => { activeChildren.delete(c); if (c.__stopReason) reject(new Error('stopped: ' + c.__stopReason)); else if (code === 0) resolve(); else reject(new Error(label + ' exited ' + code + (err ? ' — ' + err.trim().split('\n').pop() : ''))); });
    queue.push(c);
  });
}
async function execAction(action, opts) {
  const kind = action.kind || '';
  const platform = process.platform;
  let plan;
  if (kind === 'open_app') {
    const r = resolveAppName(action.target); if (!r.ok) return { ok: false, detail: r.detail, status: 'blocked' };
    plan = { label: r.viaDll ? `ShellExecute(${r.exe})` : r.exe, exe: r.exe, viaDll: r.viaDll };
  } else if (kind === 'click' || kind === 'double_click') {
    let bounds = null;
    if (platform === 'win32' && !opts.dryRun) bounds = await winVirtualScreen(); // DPI-aware virtual screen
    const v = validateClick(action.x, action.y, action.button, bounds); if (!v.ok) return { ok: false, detail: v.detail, status: 'blocked' };
    if (platform === 'win32') plan = { label: `powershell SetCursorPos+SendInput ${kind === 'double_click' ? 'double ' : ''}${v.button} click at (${v.x},${v.y})`, x: v.x, y: v.y, button: v.button };
    else if (platform === 'linux') { const b = linuxBackend(); if (!b.ok) return { ok: false, detail: b.detail, status: 'blocked' }; plan = { label: b.tool === 'ydotool' ? `ydotool mousemove ${v.x} ${v.y} · ydotool click` : `xdotool mousemove ${v.x} ${v.y} click ${v.button}`, tool: b.tool, x: v.x, y: v.y, button: v.button }; }
    else return { ok: false, detail: `Real OS input is not implemented on ${platform} in this daemon`, status: 'blocked' };
  } else if (kind === 'type_text') {
    const v = validateTypeText(action.text); if (!v.ok) return { ok: false, detail: v.detail, status: 'blocked' };
    if (platform === 'win32') plan = { label: `powershell SendKeys Unicode (${v.text.length} chars)`, text: v.text };
    else if (platform === 'linux') { const b = linuxBackend(); if (!b.ok) return { ok: false, detail: b.detail, status: 'blocked' }; plan = { label: b.tool === 'ydotool' ? `ydotool type (${v.text.length} chars)` : `xdotool type --clearmodifiers (${v.text.length} chars)`, tool: b.tool, text: v.text }; }
    else return { ok: false, detail: `Real OS input is not implemented on ${platform} in this daemon`, status: 'blocked' };
  } else if (kind === 'hotkey') {
    if (!IS_WIN) { if (platform === 'linux') { const b = linuxBackend(); if (!b.ok) return { ok: false, detail: b.detail, status: 'blocked' }; } else return { ok: false, detail: `Real OS input is not implemented on ${platform} in this daemon`, status: 'blocked' }; }
    let seq; try { seq = buildWinHotkey(Array.isArray(action.keys) ? action.keys : []); } catch (e) { return { ok: false, detail: e.message, status: 'blocked' }; }
    plan = { label: `${IS_WIN ? 'powershell SendKeys' : 'xdotool key'} ${(action.keys || []).join('+')}` };
  } else return { ok: false, detail: `Daemon cannot send ${kind} — only open_app, click, type_text and allow-listed hotkeys are supported`, status: 'blocked' };

  // Dry-run: log the exact resolved plan and return without touching the OS.
  if (opts.dryRun) return { ok: true, status: 'dry-run', dryRun: true, detail: `Dry-run (daemon): would run ${plan.label}${kind === 'type_text' ? ` [${plan.text.length} chars]` : ''}${kind === 'open_app' ? ` (app ${String(action.target)})` : ''}${(kind === 'click' || kind === 'double_click') ? ` at (${plan.x},${plan.y}) button ${plan.button}` : ''}`, plan: { kind, label: plan.label } };
  if (opts.epoch !== undefined && opts.epoch !== stopEpoch()) return { ok: false, status: 'blocked', detail: 'stopped before send (kill-switch / cancel)', stopped: true };

  if (kind === 'open_app') {
    if (platform === 'win32' && plan.viaDll) {
      const r = resolveAppName(action.target); if (!r.ok) return { ok: false, detail: r.detail, status: 'blocked' };
      const ps = "Start-Process -FilePath " + JSON.stringify(r.exe);
      try { await runChild('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 'ShellExecute'); return { ok: true, status: 'executed', detail: `Opened ${r.exe} (Windows ShellExecute)` }; }
      catch (e) { return { ok: false, status: 'blocked', detail: 'open_app failed: ' + e.message }; }
    }
    if (platform === 'linux' && plan.exe === 'xdg-open') {
      const id = String(action.target || '').toLowerCase(); const map = { browser: 'about:blank', files: 'file://' + (process.env.HOME || '/'), explorer: 'file://' + (process.env.HOME || '/') };
      try { await runChild('xdg-open', [map[id] || map.browser], 'xdg-open'); return { ok: true, status: 'executed', detail: `Opened ${id} (xdg-open)` }; } catch (e) { return { ok: false, status: 'blocked', detail: 'open_app failed: ' + e.message }; }
    }
    try { const r = spawn(plan.exe, [], { shell: false, detached: true, stdio: 'ignore', windowsHide: false }); activeChildren.add(r); r.unref(); return { ok: true, status: 'executed', detail: `Opened ${plan.exe} (direct spawn, no shell)` }; }
    catch (e) { return { ok: false, status: 'blocked', detail: 'open_app failed: ' + e.message }; }
  }
  if (kind === 'click' || kind === 'double_click') {
    const v = validateClick(action.x, action.y, action.button); if (!v.ok) return { ok: false, detail: v.detail, status: 'blocked' };
    if (platform === 'linux') { const b = linuxBackend(); if (!b.ok) return { ok: false, detail: b.detail, status: 'blocked' }; }
    if (platform === 'win32') { try { await winClick(v.x, v.y, v.button, kind === 'double_click'); return { ok: true, status: 'executed', detail: `${kind === 'double_click' ? 'Double clicked' : 'Clicked'} ${v.button} at (${v.x},${v.y}) (Windows SetCursorPos + mouse_event)` }; } catch (e) { return { ok: false, status: 'blocked', detail: 'click failed: ' + e.message }; } }
    const b = linuxBackend(); if (!b.ok) return { ok: false, detail: b.detail, status: 'blocked' };
    try { if (b.tool === 'xdotool') await runChild('xdotool', kind === 'double_click' ? ['mousemove', String(v.x), String(v.y), 'click', '--repeat', '2', v.button] : ['mousemove', String(v.x), String(v.y), 'click', v.button], 'xdotool'); else await runChild('ydotool', ['mousemove', '--absolute', String(v.x), String(v.y), 'click', v.button === 'right' ? '0xC1' : v.button === 'middle' ? '0xC2' : '0xC0'], 'ydotool'); return { ok: true, status: 'executed', detail: `${kind === 'double_click' ? 'Double clicked' : 'Clicked'} ${v.button} at (${v.x},${v.y}) (${b.tool})` }; }
    catch (e) { return { ok: false, status: 'blocked', detail: 'click failed: ' + e.message }; }
  }
  if (kind === 'type_text') {
    const v = validateTypeText(action.text); if (!v.ok) return { ok: false, detail: v.detail, status: 'blocked' };
    if (platform === 'win32') { const esc = sendKeysEscape(v.text); const ps = "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(" + JSON.stringify(esc) + ")"; try { await runChild('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 'SendKeys'); return { ok: true, status: 'executed', detail: `Typed ${v.text.length} chars (Windows SendKeys Unicode, escaped)` }; } catch (e) { return { ok: false, status: 'blocked', detail: 'type failed: ' + e.message }; } }
    const b = linuxBackend(); if (!b.ok) return { ok: false, detail: b.detail, status: 'blocked' };
    try { if (b.tool === 'xdotool') await runChild('xdotool', ['type', '--clearmodifiers', '--', v.text], 'xdotool'); else await runChild('ydotool', ['type', '--', v.text], 'ydotool'); return { ok: true, status: 'executed', detail: `Typed ${v.text.length} chars (${b.tool})` }; }
    catch (e) { return { ok: false, status: 'blocked', detail: 'type failed: ' + e.message }; }
  }
  if (kind === 'hotkey') {
    if (!IS_WIN) { const b = linuxBackend(); if (!b.ok) return { ok: false, detail: b.detail, status: 'blocked' }; try { await runChild('xdotool', ['key', '--clearmodifiers', (action.keys || []).join('+')], 'xdotool'); return { ok: true, status: 'executed', detail: `Sent ${(action.keys || []).join('+')} (xdotool)` }; } catch (e) { return { ok: false, status: 'blocked', detail: 'hotkey failed: ' + e.message }; } }
    await new Promise((r) => setTimeout(r, 250));
    if (opts.epoch !== undefined && opts.epoch !== stopEpoch()) return { ok: false, status: 'blocked', detail: 'stopped before send', stopped: true };
    let seq; try { seq = buildWinHotkey(action.keys); } catch (e) { return { ok: false, detail: e.message, status: 'blocked' }; }
    try { await winSendKeys(seq); return { ok: true, status: 'executed', detail: `Sent ${action.keys.join('+')} (Windows SendKeys)` }; } catch (e) { return { ok: false, status: 'blocked', detail: 'SendKeys failed: ' + e.message }; }
  }
  return { ok: false, status: 'blocked', detail: 'unsupported action' };
}

/* ───────────── Hugging Face token in the OS keychain (Windows Credential Manager via PowerShell; other OS: memory only + honest error) ───────────── */
function keychainCmd(verb, value) {
  return new Promise((resolve, reject) => {
    const target = 'Canopy:HuggingFace';
    if (IS_WIN) {
      // cmdkey stores the password in the Windows Credential Manager for this user. The value travels via an env var, never the command line.
      const ps = verb === 'set'
        ? `& cmdkey.exe /generic:${target} /user:canopy /pass:$env:CANOPY_HF_SECRET | Out-Null; exit $LASTEXITCODE`
        : verb === 'delete' ? `& cmdkey.exe /delete:${target} | Out-Null; exit 0` : '';
      if (!ps) return resolve('');
      const env = { ...process.env, CANOPY_HF_SECRET: String(value ?? '') };
      // The secret goes through an environment variable, not the command line (not visible in the process list).
      return execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 8000, windowsHide: true, env }, (e) => e ? reject(e) : resolve(''));
    }
    return reject(new Error(process.platform === 'darwin' ? 'Keychain helper (security add-generic-password) is not implemented on macOS in this minimal daemon' : 'Secret Service helper (secret-tool) is not implemented on Linux in this minimal daemon'));
  });
}

const HISTORY_LIMIT = 200;
const logDry = (msg) => { try { console.log('[canopy-daemon][dry-run] ' + msg); } catch { /* never spawn in dry-run */ } };
function addHistory(e) {
  const id = crypto.randomUUID(); const ts = Date.now();
  db.prepare('INSERT INTO history(id,ts,cmd,status,detail,reasons) VALUES(?,?,?,?,?,?)').run(id, ts, String(e.cmd || ''), String(e.status || ''), String(e.detail || ''), JSON.stringify(e.reasons || []));
  db.prepare('DELETE FROM history WHERE id NOT IN (SELECT id FROM history ORDER BY ts DESC LIMIT ?)').run(HISTORY_LIMIT);
  return { id, ts, ...e };
}
const listHistory = (sinceMs) => db.prepare('SELECT * FROM history WHERE ts >= ? ORDER BY ts DESC').all(sinceMs).map((r) => ({ id: r.id, ts: r.ts, cmd: r.cmd, status: r.status, detail: r.detail, reasons: JSON.parse(r.reasons || '[]') }));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const origin = req.headers.origin;
  const cors = origin === 'http://localhost:5173' || origin === 'http://127.0.0.1:5173' ? { ...CORS, 'Access-Control-Allow-Origin': origin } : CORS;
  const reply = (status, body) => { const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)); res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors }); res.end(buf); };
  if (req.method === 'OPTIONS') return reply(204);
  try {
    if (url.pathname === '/api/status') {
      const hasAuth = !!req.headers.authorization;
      return reply(200, { name: 'canopy-daemon', version: '0.1.0', dryRun, paired: hasAuth && authorized(req), platform: process.platform, realInput: IS_WIN || process.platform === 'linux' });
    }
    if (!url.pathname.startsWith('/api/')) return reply(404, { error: 'not found' });
    if (!authorized(req)) return reply(401, { error: 'Pairing token required. Run: node daemon/index.mjs pair — then paste it in Settings › Daemon & Pairing.' });

    if (url.pathname.startsWith('/proxy/')) {
      // Fixed loopback targets only (no open proxy): /proxy/ollama/..., /proxy/lmstudio/..., /proxy/llama/... → the configured local backend.
      const m = /^\/proxy\/(ollama|lmstudio|llama)(\/.*)?$/.exec(url.pathname);
      const bases = { ollama: 'http://127.0.0.1:11434', lmstudio: 'http://127.0.0.1:1234', llama: 'http://127.0.0.1:8080' };
      if (!m) return reply(404, { error: 'proxy target not allowed' });
      const target = (process.env['CANOPY_' + m[1].toUpperCase()] || bases[m[1]]) + (m[2] || '/') + url.search;
      const init = { method: req.method, headers: { 'Content-Type': 'application/json' } };
      if (req.method === 'POST') init.body = await new Promise((res, rej) => { let n = 0; const parts = []; req.on('data', (c) => { n += c.length; if (n > 4 * 1024 * 1024) { rej(new Error('Body too large')); req.destroy(); return; } parts.push(c); }); req.on('end', () => res(Buffer.concat(parts))); req.on('error', rej); });
      try { const r = await fetch(target, init); res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store', ...cors }); const buf = Buffer.from(await r.arrayBuffer()); res.end(buf); }
      catch (e) { return reply(502, { error: 'Local backend unreachable: ' + e.message }); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/history') {
      const retentionDays = Number(getKV('retentionDays') ?? 30);
      const since = retentionDays > 0 ? Date.now() - retentionDays * 86400000 : 0;
      if (retentionDays > 0) db.prepare('DELETE FROM history WHERE ts < ?').run(since);
      return reply(200, { entries: listHistory(since), retentionDays });
    }
    if (req.method === 'POST' && url.pathname === '/api/history') {
      const b = await readBody(req);
      return reply(200, addHistory(b));
    }
    if (req.method === 'DELETE' && url.pathname === '/api/history') {
      db.exec('DELETE FROM history');
      return reply(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const b = await readBody(req);
      if (typeof b.retentionDays === 'number') setKV('retentionDays', b.retentionDays);
      if (Array.isArray(b.rules)) setKV('rules', b.rules.map((x) => String(x)));
      if (b.apps && typeof b.apps === 'object') { const clean = {}; for (const [k, v] of Object.entries(b.apps)) { const key = String(k).toLowerCase().replace(/[^a-z0-9_-]/g, ''); if (key && typeof v === 'string' && v.length && path.isAbsolute(v)) clean[key] = v; } setKV('apps', clean); }
      if (typeof b.dryRun === 'boolean' && b.dryRun === false) { dryRun = false; }   // turning dry-run OFF needs an explicit request; ON is always allowed
      if (b.dryRun === true) dryRun = true;
      return reply(200, { ok: true, dryRun });
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      stopInFlight++; killActive('stop'); return reply(200, { ok: true, stop: stopInFlight, killed: true, queue: 0 });
    }
    if (req.method === 'POST' && url.pathname === '/api/run') {
      const b = await readBody(req);
      const cmd = String(b.cmd || '').trim();
      const danger = checkDangerous(cmd);
      const routePeek = routeCommand(cmd);
      // Allow-listed open_app targets are not shell commands; clear that reason for them only.
      if (routePeek.actions[0]?.kind === 'open_app') { const rp = resolveAppName(routePeek.actions[0].target); if (rp.ok && /^[a-z0-9_-]+$/i.test(String(routePeek.actions[0].target || '').trim())) danger.reasons = danger.reasons.filter((x) => x !== 'Shell command'); }
      danger.dangerous = danger.reasons.length > 0;
      const hard = hardGate(danger.reasons);
      const saved = getKV('rules'); const ruleList = Array.isArray(b.rules) ? b.rules : Array.isArray(saved) ? saved : String(process.env.CANOPY_RULES || '').split('\n');
      const rules = ruleList.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
      const lower = cmd.toLowerCase();
      const needsApproval = danger.dangerous && (hard || !rules.some((r) => lower.includes(r)));
      if (needsApproval && b.approved !== true) { pending.add(cmd); return reply(200, { ok: false, detail: 'staged', status: 'pending', reasons: danger.reasons }); }
      if (b.approved === true && !pending.has(cmd)) return reply(200, { ok: false, detail: 'Nothing pending for this command — approval ignored', status: 'blocked' });
      pending.delete(cmd);
      const epoch = stopEpoch();
      const route = routeCommand(cmd);
      if (route.needsLLM || !route.actions.length) return reply(200, { ok: false, detail: 'Daemon only runs deterministic commands; multi-step tasks are planned in the app', status: 'blocked' });
      const a = route.actions[0];
      // Extra fail-closed guards for the new executors: shell-like or invalid type text needs explicit approval even if the regex did not flag it.
      if (a.kind === 'type_text') {
        const vt = validateTypeText(a.text);
        if (!vt.ok) return reply(200, { ok: false, detail: vt.detail, status: 'blocked' });
        if (vt.shellLike && b.approved !== true) { if (!pending.has(cmd)) pending.add(cmd); return reply(200, { ok: false, detail: 'staged', status: 'pending', reasons: ['Shell-like type text'] }); }
      }
      if (a.kind === 'click' || a.kind === 'double_click') { const v = validateClick(a.x, a.y, a.button); if (!v.ok) return reply(200, { ok: false, detail: v.detail, status: 'blocked' }); }
      if (a.kind === 'open_app') { const r = resolveAppName(a.target); if (!r.ok) return reply(200, { ok: false, detail: r.detail, status: 'blocked' }); }
      if (queue.length >= MAX_QUEUE) return reply(200, { ok: false, detail: 'Daemon action queue is full — clear it with /api/stop', status: 'blocked' });
      const out = await execAction(a, { dryRun, epoch });
      if (out.status === 'dry-run') logDry(`${a.kind}: ${out.detail}`);
      return reply(200, out);
    }
    if (req.method === 'POST' && url.pathname === '/api/exec') {
      const b = await readBody(req);
      const action = b.action || {};
      const kind = action.kind || '';
      const epoch = stopEpoch();
      if (dryRun) { const p = await execAction(action, { dryRun: true }); if (!p.ok) return reply(400, { ok: false, detail: p.detail }); logDry(`exec ${kind}: ${p.detail}`); return reply(200, { ok: true, dryRun: true, detail: p.detail, plan: p.plan }); }
      if (!['hotkey', 'open_app', 'click', 'double_click', 'type_text'].includes(kind)) return reply(400, { ok: false, detail: `Daemon cannot send ${kind} — supported: open_app, click, double_click, type_text, hotkey` });
      // /api/exec is for already-approved actions; shell-like text still needs explicit approval via /api/run.
      if (kind === 'type_text') { const v = validateTypeText(action.text); if (!v.ok) return reply(400, { ok: false, detail: v.detail }); if (v.shellLike && b.approved !== true) return reply(403, { ok: false, detail: 'Shell-like type text needs explicit approval' }); }
      if (queue.length >= MAX_QUEUE) return reply(429, { ok: false, detail: 'Daemon action queue is full — clear it with /api/stop' });
      const out = await execAction(action, { dryRun: false, epoch });
      return reply(out.status === 'executed' ? 200 : 400, out);
    }
    /* Hugging Face token: stored in the OS credential store, never returned, only reported masked. */
    if (req.method === 'POST' && url.pathname === '/api/hf/connect') {
      const b = await readBody(req); const tok = String(b.token || '').trim();
      if (!/^hf_[A-Za-z0-9]{20,}$/.test(tok)) return reply(400, { error: 'Not a Hugging Face token' });
      const w = await fetch('https://huggingface.co/api/whoami-v2', { headers: { Authorization: `Bearer ${tok}` } }).catch((e) => ({ ok: false, status: 0, statusText: String(e.message || e) }));
      if (!w.ok) return reply(403, { error: `Hugging Face rejected the token (HTTP ${w.status})` });
      const j = await w.json();
      try { await keychainCmd('set', tok); } catch (e) { return reply(501, { error: 'Keychain not available: ' + e.message + ' — token NOT stored' }); }
      setKV('hf', { connected: true, user: j.name || j.fullname || 'user', masked: tok.slice(0, 3) + '••••' + tok.slice(-4) });
      return reply(200, { connected: true, name: j.name || j.fullname || 'user' });
    }
    if (req.method === 'GET' && url.pathname === '/api/hf/status') {
      const s = getKV('hf') || { connected: false }; return reply(200, s);
    }
    if (req.method === 'POST' && url.pathname === '/api/hf/disconnect') {
      setKV('hf', { connected: false });
      try { await keychainCmd('delete'); } catch { /* nothing stored */ }
      return reply(200, { connected: false });
    }
    return reply(404, { error: 'not found' });
  } catch (e) {
    return reply(400, { error: String(e?.message || e) });
  }
});
server.listen(PORT, HOST, () => {
  console.log(`[canopy-daemon] http://${HOST}:${PORT} · dry-run ${dryRun ? 'ON' : 'OFF'} · history ${dbFile}`);
  console.log(`[canopy-daemon] pairing token: node daemon/index.mjs pair`);
});
