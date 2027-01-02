#!/usr/bin/env node
// Canopy desktop daemon — loopback helper (no npm dependencies; bundled Node >= 22).
// Tauri passes a fresh token via CANOPY_TOKEN: it is held in memory only, never written to disk.
// Manual browser/developer mode still supports `node daemon/index.mjs pair` and token.json.
// Every /api and /proxy route except /api/status needs an Authorization bearer token.
'use strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as EXEC from './executors.mjs';
import { ModelDownloads } from './downloads.mjs';
import { DatabaseSync } from 'node:sqlite';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.CANOPY_DATA_DIR || path.join(DIR, 'data');
const PORT = Number(process.env.CANOPY_PORT || 8765);
const HOST = '127.0.0.1';
const CMD = process.argv[2] || 'serve';
const IS_WIN = process.platform === 'win32';
const DESKTOP = process.env.CANOPY_DESKTOP === '1';
const INSTANCE_ID = DESKTOP ? process.env.CANOPY_SESSION_ID : null;
// A second, host-only token is never returned to the WebView. It protects
// dry-run OFF and shutdown even if a renderer has the ordinary pairing token.
const OWNER_TOKEN = DESKTOP ? process.env.CANOPY_OWNER_TOKEN : null;
if (DESKTOP && (!process.env.CANOPY_TOKEN || !OWNER_TOKEN || !INSTANCE_ID || CMD !== 'serve')) throw new Error('Desktop mode requires in-memory pairing, owner and session tokens');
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
/* On SIGTERM/INT, the shutdown handler below aborts downloads, closes SQLite and exits. */

fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const tokenFile = path.join(DATA, 'token.json');
const dbFile = path.join(DATA, 'canopy.sqlite');
const readToken = () => { try { return JSON.parse(fs.readFileSync(tokenFile, 'utf8')).token; } catch { return null; } };
// The desktop branch must NEVER consult or create token.json; the sidecar
// receives a fresh per-launch secret over its environment from the Rust host.
let token = process.env.CANOPY_TOKEN || (DESKTOP ? null : readToken());
if (!token) {
  if (DESKTOP) throw new Error('Desktop pairing token was not provided');
  token = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  if (!IS_WIN) fs.chmodSync(tokenFile, 0o600);
}

if (CMD === 'pair') { console.log(token); process.exit(0); }

const db = new DatabaseSync(dbFile);
const downloads = new ModelDownloads(DATA);
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS history(id TEXT PRIMARY KEY, ts INTEGER, cmd TEXT, status TEXT, detail TEXT, reasons TEXT);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);`);
const getKV = (k) => { try { return JSON.parse(db.prepare('SELECT v FROM kv WHERE k=?').get(k)?.v ?? 'null'); } catch { return null; } };
const setKV = (k, v) => db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));

// Only the bundled Tauri WebView and local dev UI may read loopback replies.
// No wildcard/null origin: other websites do not get a CORS-readable daemon.
const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173', 'http://127.0.0.1:5173',
  'http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost',
]);
const CORS = {
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Canopy-Client',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  Vary: 'Origin',
};
function equalSecret(got, want) {
  if (typeof got !== 'string' || typeof want !== 'string') return false;
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const authorized = (req) => {
  const h = String(req.headers.authorization || '');
  return h.startsWith('Bearer ') && equalSecret(h.slice(7), token);
};
const ownerAuthorized = (req) => !DESKTOP || equalSecret(req.headers['x-canopy-owner'], OWNER_TOKEN);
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
// Track PowerShell/cmdkey input children as well as the explicit runChild path.
// CREATE_NO_WINDOW is set by the Rust launcher and windowsHide by every child.
function trackedExecFile(exe, args, options, callback) {
  const child = execFile(exe, args, { ...options, windowsHide: true }, (...result) => {
    activeChildren.delete(child);
    callback(...result);
  });
  activeChildren.add(child);
  return child;
}
function winSendKeys(seq) {
  // seq is built ONLY from an allow-list (modifiers + letters/digits + named keys) — never raw user text.
  return new Promise((resolve, reject) => {
    const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${JSON.stringify(seq)})`;
    trackedExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 4000 }, (e) => e ? reject(e) : resolve());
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


/* Pure validators + allow-lists come from ./executors.mjs (one copy, unit-tested by daemon/executors.test.mjs). */
const { validateClick, validateTypeText, sendKeysEscape } = EXEC;
const MAX_TYPE_LEN = EXEC.MAX_TYPE_LEN;
const userApps = getKV('apps') || {};              // user-configured allow-list entries { name: 'full/path/to/exe' }
function resolveAppName(name) { return EXEC.resolveApp(actionTarget(name), process.platform, { userApps }); }
const actionTarget = (t) => String(t ?? '').trim();
function linuxBackend() {
  const env = process.env; const has = (t) => (env.PATH || '').split(':').some((d) => fs.existsSync(path.join(d, t)));
  return EXEC.linuxBackend(env, has);
}

/* ───────────── real OS executors (wired to the same classifier/approval/dry-run as hotkeys) ───────────── */
const MAX_QUEUE = 8;
function winVirtualScreen() {
  return new Promise((resolve) => {
    const ps = "Add-Type -AssemblyName System.Windows.Forms; $v=[System.Windows.Forms.SystemInformation]::VirtualScreen; Write-Output (\"{0},{1},{2},{3}\" -f $v.Left,$v.Top,$v.Width,$v.Height)";
    trackedExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 4000, windowsHide: true }, (e, out) => {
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
    trackedExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 6000, windowsHide: true }, (e) => e ? reject(e) : resolve());
  });
}
function runChild(exe, args, label) {
  return new Promise((resolve, reject) => {
    const c = spawn(exe, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChildren.add(c); let err = '';
    c.stderr.on('data', (d) => { err += d; });
    const done = () => { activeChildren.delete(c); const i = queue.indexOf(c); if (i !== -1) queue.splice(i, 1); };
    c.on('error', (e) => { done(); reject(e); });
    c.on('exit', (code) => { done(); if (c.__stopReason) reject(new Error('stopped: ' + c.__stopReason)); else if (code === 0) resolve(); else reject(new Error(label + ' exited ' + code + (err ? ' — ' + err.trim().split('\n').pop() : ''))); });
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
    try { const r = spawn(plan.exe, [], { shell: false, detached: true, stdio: 'ignore', windowsHide: false }); r.unref(); return { ok: true, status: 'executed', detail: `Opened ${plan.exe} (direct spawn, no shell)` }; }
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
      return trackedExecFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 8000, windowsHide: true, env }, (e) => e ? reject(e) : resolve(''));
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
  const cors = origin && ALLOWED_ORIGINS.has(origin) ? { ...CORS, 'Access-Control-Allow-Origin': origin } : CORS;
  const reply = (status, body) => { const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(buf.length), 'Cache-Control': 'no-store', Connection: 'close', ...cors }); res.end(buf); };
  if (req.method === 'OPTIONS') return reply(origin && !ALLOWED_ORIGINS.has(origin) ? 403 : 204);
  try {
    if (url.pathname === '/api/status') {
      const hasAuth = !!req.headers.authorization;
      return reply(200, { name: 'canopy-daemon', version: '0.1.0', instanceId: INSTANCE_ID,
        dryRun, paired: hasAuth && authorized(req), platform: process.platform, realInput: IS_WIN || process.platform === 'linux' });
    }
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/proxy/')) return reply(404, { error: 'not found' });
    if (!authorized(req)) return reply(401, { error: 'Pairing token required' });

    if (url.pathname.startsWith('/proxy/')) {
      // Fixed loopback targets only (no open proxy): /proxy/ollama/..., /proxy/lmstudio/..., /proxy/llama/... → the configured local backend.
      const m = /^\/proxy\/(ollama|lmstudio|llama)(\/.*)?$/.exec(url.pathname);
      const bases = { ollama: 'http://127.0.0.1:11434', lmstudio: 'http://127.0.0.1:1234', llama: 'http://127.0.0.1:8080' };
      if (!m) return reply(404, { error: 'proxy target not allowed' });
      const target = (process.env['CANOPY_' + m[1].toUpperCase()] || bases[m[1]]) + (m[2] || '/') + url.search;
      const init = { method: req.method, headers: { 'Content-Type': 'application/json' } };
      if (req.method === 'POST') init.body = await new Promise((res, rej) => { let n = 0; const parts = []; req.on('data', (c) => { n += c.length; if (n > 4 * 1024 * 1024) { rej(new Error('Body too large')); req.destroy(); return; } parts.push(c); }); req.on('end', () => res(Buffer.concat(parts))); req.on('error', rej); });
      try {
        const r = await fetch(target, init);
        res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store', ...cors });
        if (r.body) await pipeline(Readable.fromWeb(r.body), res);
        else res.end();
      } catch (e) { if (!res.headersSent) return reply(502, { error: 'Local backend unreachable: ' + e.message }); res.destroy(); }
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
      // In desktop mode the renderer can request safety ON, but only the Rust
      // host (which checks the OS-global kill-switch) can authorize OFF.
      if (b.dryRun === false && !ownerAuthorized(req)) return reply(403, { error: 'Only the native host can disable dry-run' });
      if (typeof b.retentionDays === 'number' && Number.isInteger(b.retentionDays) && b.retentionDays >= 0 && b.retentionDays <= 3650) setKV('retentionDays', b.retentionDays);
      if (Array.isArray(b.rules)) setKV('rules', b.rules.map((x) => String(x)));
      if (b.apps && typeof b.apps === 'object') { const clean = {}; for (const [k, v] of Object.entries(b.apps)) { const key = String(k).toLowerCase().replace(/[^a-z0-9_-]/g, ''); if (key && typeof v === 'string' && v.length && path.isAbsolute(v)) clean[key] = v; } setKV('apps', clean); }
      if (b.dryRun === false) dryRun = false;
      if (b.dryRun === true) { dryRun = true; stopInFlight++; pending.clear(); killActive('dry-run'); }
      return reply(200, { ok: true, dryRun });
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      stopInFlight++; pending.clear(); killActive('stop'); await downloads.stopAll();
      return reply(200, { ok: true, stop: stopInFlight, killed: true, queue: 0 });
    }
    if (req.method === 'POST' && url.pathname === '/api/shutdown') {
      if (!ownerAuthorized(req)) return reply(403, { error: 'Only the native host can shut down the desktop daemon' });
      // After flushing the reply, stop children/downloads and close SQLite.
      res.once('finish', () => { void shutdown(); });
      return reply(200, { ok: true });
    }
    if (url.pathname === '/api/models/status' && req.method === 'GET') {
      return reply(200, await downloads.status(url.searchParams.get('id')));
    }
    if (url.pathname === '/api/models/download' && req.method === 'POST') {
      const b = await readBody(req); const hf = String(b.token || '');
      if (hf && !/^hf_[A-Za-z0-9]{20,}$/.test(hf)) return reply(400, { error: 'Invalid Hugging Face token' });
      return reply(200, await downloads.start(b.id, hf));
    }
    if (url.pathname === '/api/models/verify' && req.method === 'POST') {
      const b = await readBody(req); const hf = String(b.token || '');
      if (hf && !/^hf_[A-Za-z0-9]{20,}$/.test(hf)) return reply(400, { error: 'Invalid Hugging Face token' });
      return reply(200, await downloads.verify(b.id, hf));
    }
    if (url.pathname === '/api/models/pause' && req.method === 'POST') {
      const b = await readBody(req);
      return reply(200, await downloads.pause(b.id, b.cancel === true));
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
      // Never accept a caller-supplied action that bypasses the command gate.
      return reply(403, { error: 'Direct action execution is disabled; use /api/run for staged deterministic commands' });
    }
    /* HF whoami for Tauri: validate over HTTPS here (no WebView CORS), then Rust stores in keyring. */
    if (req.method === 'POST' && url.pathname === '/api/hf/validate') {
      const b = await readBody(req); const tok = String(b.token || '').trim();
      if (!/^hf_[A-Za-z0-9]{20,}$/.test(tok)) return reply(400, { error: 'Not a Hugging Face token' });
      const response = await fetch('https://huggingface.co/api/whoami-v2', { headers: { Authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(12000) });
      if (!response.ok) return reply(403, { error: `Hugging Face rejected the token (HTTP ${response.status})` });
      const j = await response.json();
      return reply(200, { name: String(j.name || j.fullname || 'user').slice(0, 120), email: String(j.email || '').slice(0, 160) });
    }
    /* Browser/developer mode only: legacy Windows keychain support. Desktop uses Rust keyring instead. */
    if (req.method === 'POST' && url.pathname === '/api/hf/connect') {
      if (DESKTOP) return reply(403, { error: 'Use the native OS keychain; the desktop daemon cannot store HF tokens' });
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
      if (DESKTOP) return reply(403, { error: 'Use the native OS keychain; the desktop daemon cannot delete HF tokens' });
      setKV('hf', { connected: false });
      try { await keychainCmd('delete'); } catch { /* nothing stored */ }
      return reply(200, { connected: false });
    }
    return reply(404, { error: 'not found' });
  } catch (e) {
    return reply(400, { error: String(e?.message || e) });
  }
});
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopInFlight++;
  pending.clear();
  killActive('shutdown');
  await downloads.stopAll();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  db.close();
  process.exit(0);
}
for (const signal of ['SIGTERM','SIGINT']) {
  process.once(signal, () => { void shutdown().catch(() => process.exit(1)); });
}
process.on('exit', () => killActive('exit'));
server.listen(PORT, HOST, () => {
  console.log(`[canopy-daemon] http://${HOST}:${PORT} · dry-run ${dryRun ? 'ON' : 'OFF'} · history ${dbFile}`);
  if (!DESKTOP) console.log('[canopy-daemon] pairing token: node daemon/index.mjs pair');
});
