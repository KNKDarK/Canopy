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
import { execFile } from 'node:child_process';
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
  const press = cmd.match(/^press\s+(.+)$/); const scroll = cmd.match(/scroll\s+(up|down)(?:\s+(\d+))?/);
  if (press) return { needsLLM: false, actions: [{ kind: 'hotkey', keys: press[1].split(/\+|\s+/).map((x) => x.trim()).filter(Boolean) }] };
  if (scroll) return { needsLLM: false, actions: [{ kind: 'scroll', text: '0' }] };
  if (/screenshot|capture screen/.test(cmd)) return { needsLLM: false, actions: [{ kind: 'screenshot' }] };
  if (cmd) return { needsLLM: true, actions: [] }; return { needsLLM: false, actions: [] }; }
let stopInFlight = 0;
const stopEpoch = () => stopInFlight;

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
      return reply(200, { name: 'canopy-daemon', version: '0.1.0', dryRun, paired: authorized(req), platform: process.platform, realInput: IS_WIN });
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
      if (typeof b.dryRun === 'boolean' && b.dryRun === false) { dryRun = false; }   // turning dry-run OFF needs an explicit request; ON is always allowed
      if (b.dryRun === true) dryRun = true;
      return reply(200, { ok: true, dryRun });
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      stopInFlight++; return reply(200, { ok: true, stop: stopInFlight });
    }
    if (req.method === 'POST' && url.pathname === '/api/run') {
      const b = await readBody(req);
      const cmd = String(b.cmd || '').trim();
      const danger = checkDangerous(cmd);
      const hard = hardGate(danger.reasons);
      const saved = getKV('rules'); const ruleList = Array.isArray(b.rules) ? b.rules : Array.isArray(saved) ? saved : String(process.env.CANOPY_RULES || '').split('\n');
      const rules = ruleList.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
      if (!pending.has(cmd) && dryRun && process.env.CANOPY_GATE !== '1' && !String(process.env.CANOPY_GATE || '') ) { /* dry-run: un-gated preview passes; dangerous still need approval below */ }
      const lower = cmd.toLowerCase();
      const needsApproval = danger.dangerous && (hard || !rules.some((r) => lower.includes(r)));
      if (needsApproval && b.approved !== true) { pending.add(cmd); return reply(200, { ok: false, detail: 'staged', status: 'pending', reasons: danger.reasons }); }
      if (b.approved === true && !pending.has(cmd)) return reply(200, { ok: false, detail: 'Nothing pending for this command — approval ignored', status: 'blocked' });
      pending.delete(cmd);
      const epoch = stopEpoch();
      const route = routeCommand(cmd);
      if (route.needsLLM || !route.actions.length) return reply(200, { ok: false, detail: 'Daemon only runs deterministic commands; multi-step tasks are planned in the app', status: 'blocked' });
      const a = route.actions[0];
      if (a.kind !== 'hotkey') return reply(200, { ok: danger.dangerous, detail: dryRun ? `Dry-run (daemon): would ${a.kind} ${a.target || (a.keys || []).join('+') || a.text || ''}` : `Daemon cannot send ${a.kind} — only allow-listed hotkeys are supported`, status: danger.dangerous && dryRun ? 'dry-run' : (!dryRun && a.kind !== 'hotkey' ? 'blocked' : 'dry-run') });
      if (dryRun) return reply(200, { ok: true, detail: `Dry-run (daemon): would press ${(a.keys || []).join('+')}`, status: 'dry-run' });
      if (!IS_WIN) return reply(200, { ok: false, detail: `Real OS input is not implemented for ${process.platform} in this minimal daemon`, status: 'blocked' });
      await new Promise((r) => setTimeout(r, 250));
      if (epoch !== stopEpoch()) return reply(200, { ok: false, detail: 'stopped before send', status: 'blocked' });
      let seq; try { seq = buildWinHotkey(a.keys); } catch (e) { return reply(200, { ok: false, detail: e.message, status: 'blocked' }); }
      try { await winSendKeys(seq); return reply(200, { ok: true, detail: `Sent ${a.keys.join('+')} (Windows SendKeys)`, status: 'executed' }); }
      catch (e) { return reply(200, { ok: false, detail: 'SendKeys failed: ' + e.message, status: 'blocked' }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/exec') {
      const b = await readBody(req);
      const action = b.action || {};
      const epoch = stopEpoch();
      if (dryRun) return reply(200, { ok: true, dryRun: true, detail: 'dry-run: nothing sent to the OS' });
      if (action.kind !== 'hotkey' || !Array.isArray(action.keys)) return reply(400, { ok: false, detail: 'Only allow-listed hotkeys are supported by the minimal daemon (open_app / click / type_text need the app host)' });
      if (!IS_WIN) return reply(501, { ok: false, detail: `Real OS input is not implemented for ${process.platform} in this minimal daemon` });
      await new Promise((r) => setTimeout(r, 250));        // let the user's key presses release
      if (epoch !== stopEpoch()) return reply(200, { ok: false, stopped: true, detail: 'stopped before send' });
      let seq; try { seq = buildWinHotkey(action.keys); } catch (e) { return reply(400, { ok: false, detail: e.message }); }
      try { await winSendKeys(seq); return reply(200, { ok: true, detail: `sent ${action.keys.join('+')} (Windows SendKeys)` }); }
      catch (e) { return reply(500, { ok: false, detail: 'SendKeys failed: ' + e.message }); }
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
