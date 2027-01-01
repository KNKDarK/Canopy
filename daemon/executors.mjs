// ───────────── real OS executors (open_app / click / type_text / hotkey) — zero npm deps, fail-closed ─────────────
// Pure helpers (resolve / validate / plan) are exported so they can be unit-tested without touching a real desktop.
// Anything not on the allow-lists is refused. Anything gated needs approval BEFORE it reaches here.
import fs from 'node:fs';
import { join } from 'node:path';

export const MAX_TYPE_LEN = 500;

const WIN_ALLOW = {
  notepad: ['notepad.exe'], calc: ['calc.exe'], calculator: ['calc.exe'], explorer: ['explorer.exe'], files: ['explorer.exe'],
  terminal: ['wt.exe', 'cmd.exe'], cmd: ['cmd.exe'], powershell: ['powershell.exe'],
  edge: ['msedge.exe'], chrome: ['chrome.exe'], firefox: ['firefox.exe'], browser: ['msedge.exe', 'chrome.exe', 'firefox.exe'],
  paint: ['mspaint.exe'], mspaint: ['mspaint.exe'], settings: ['ms-settings:'], taskmgr: ['taskmgr.exe'], magnifier: ['magnify.exe'],
  snippingtool: ['snippingtool.exe'], voiceaccess: ['voiceaccess.exe'], osk: ['osk.exe'], control: ['control.exe'], regedit: ['regedit.exe'],
};
const WIN_KNOWN = {
  notepad: ['C:/Windows/System32/notepad.exe', 'C:/Windows/notepad.exe'],
  calc: ['C:/Windows/System32/calc.exe'], explorer: ['C:/Windows/explorer.exe'], cmd: ['C:/Windows/System32/cmd.exe'],
  powershell: ['C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'], taskmgr: ['C:/Windows/System32/taskmgr.exe'],
  mspaint: ['C:/Windows/System32/mspaint.exe'], osk: ['C:/Windows/System32/osk.exe'], magnify: ['C:/Windows/System32/magnify.exe'],
  snippingtool: ['C:/Windows/System32/snippingtool.exe'], voiceaccess: ['C:/Windows/System32/voiceaccess.exe'], control: ['C:/Windows/System32/control.exe'], regedit: ['C:/Windows/System32/regedit.exe'],
  msedge: ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'],
  chrome: ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'],
  firefox: ['C:/Program Files/Mozilla Firefox/firefox.exe', 'C:/Program Files (x86)/Mozilla Firefox/firefox.exe'],
};
const LINUX_ALLOW = {
  notepad: ['gedit', 'mousepad', 'kate', 'leafpad'], texteditor: ['gedit', 'mousepad', 'kate', 'leafpad'], editor: ['gedit', 'mousepad', 'kate', 'leafpad'],
  calc: ['gnome-calculator', 'kcalc', 'galculator', 'mate-calc'], calculator: ['gnome-calculator', 'kcalc', 'galculator', 'mate-calc'],
  explorer: ['nautilus', 'thunar', 'dolphin', 'nemo', 'pcmanfm', 'xdg-open'], files: ['nautilus', 'thunar', 'dolphin', 'nemo', 'pcmanfm', 'xdg-open'],
  terminal: ['xterm', 'gnome-terminal', 'konsole', 'xfce4-terminal', 'x-terminal-emulator', 'kgx', 'alacritty', 'kitty'],
  browser: ['xdg-open'], firefox: ['firefox', 'firefox-esr'], chrome: ['google-chrome', 'chromium', 'chromium-browser'],
  settings: ['gnome-control-center', 'systemsettings5', 'xfce4-settings-manager'], paint: ['gimp', 'krita'], kate: ['kate'], gedit: ['gedit'],
};

/** Resolve a requested app to an allow-listed executable. Returns {ok:true, exe, viaDll} or {ok:false, detail}. */
export function resolveApp(target, platform, opts = {}) {
  const name = String(target ?? '').replace(/^"|"$/g, '').trim();
  const raw = name.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '').trim();
  if (!raw) return { ok: false, detail: 'open_app needs an app name' };
  if (/[;&|$<>`\r\n]/.test(name) || /\s/.test(name)) return { ok: false, detail: `open_app: "${name}" is not a plain app name — refused (allow-list only)` };
  if (opts.userApps && Object.prototype.hasOwnProperty.call(opts.userApps, raw)) {
    const p = String(opts.userApps[raw] || ''); if (p) return { ok: true, exe: p, viaDll: false, source: 'user-config' };
  }
  const fsx = opts.fs || fs;
  if (platform === 'win32') {
    const cands = raw === 'powershell' ? ['powershell.exe', 'pwsh.exe'] : (WIN_ALLOW[raw] || null);
    if (!cands) return { ok: false, detail: `open_app: "${raw}" is not on the allow-list. Allowed: ${Object.keys(WIN_ALLOW).join(', ')}` };
    const pathDirs = String(opts.pathEnv ?? process.env.PATH ?? '').split(';').map((x) => x.trim()).filter(Boolean);
    for (const c of cands) {
      if (pathDirs.some((d) => fsx.existsSync(join(d, c)))) return { ok: true, exe: c, viaDll: false, source: 'PATH' };
      for (const k of WIN_KNOWN[c] || []) if (fsx.existsSync(k)) return { ok: true, exe: k, viaDll: false, source: 'known' };
    }
    const viaDll = cands.find((c) => c.startsWith('ms-')) || cands[0];
    return { ok: true, exe: viaDll, viaDll: true, source: 'ShellExecute (Store app)' };
  }
  if (platform === 'linux') {
    const cands = LINUX_ALLOW[raw];
    if (!cands) return { ok: false, detail: `open_app: "${raw}" is not on the allow-list. Allowed: ${Object.keys(LINUX_ALLOW).join(', ')}` };
    const pathDirs = String(opts.pathEnv ?? process.env.PATH ?? '').split(':').map((x) => x.trim()).filter(Boolean);
    for (const c of cands) if (pathDirs.some((d) => fsx.existsSync(join(d, c)))) return { ok: true, exe: c, viaDll: false, source: 'PATH' };
    return { ok: true, exe: cands[0], viaDll: false, source: 'PATH', notFound: true };
  }
  return { ok: false, detail: `Real OS input is not implemented on ${platform} in this daemon` };
}

/** Validate click coordinates + button against a virtual screen bounding box. */
export function validateClick(x, y, button, bounds) {
  const b = button ?? 'left';
  if (!['left', 'right', 'middle'].includes(b)) return { ok: false, detail: 'click button must be left, right or middle' };
  if (bounds && (x < 0 && (bounds.left ?? 0) >= 0)) return { ok: false, detail: `click (${x},${y}) is outside the virtual screen` };
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, detail: 'click needs finite integer x and y' };
  if (!Number.isInteger(x) || !Number.isInteger(y)) return { ok: false, detail: 'click x and y must be integers' };
  const bb = bounds || { left: 0, top: 0, width: 1920, height: 1080 }; // default used only when no device bounds are available
  if (!(bb.width > 0) || !(bb.height > 0)) return { ok: false, detail: 'click: virtual screen bounds are invalid' };
  const minX = bb.left ?? 0, minY = bb.top ?? 0, maxX = minX + (bb.width ?? 0), maxY = minY + (bb.height ?? 0);
  if (x < minX || y < minY || x >= maxX || y >= maxY) return { ok: false, detail: `click (${x},${y}) is outside the virtual screen (${minX},${minY} → ${maxX},${maxY})` };
  return { ok: true, x, y, button: b };
}

/** Type-text validation: length guard + shell payload detection. */
const SHELL_META = /[;&|$<>`\\]|\$\(|&&|\|\||\brm\s+-rf\b|\bdel\s+\/[sq]|\bformat\s+[a-z]:|\bpowershell\b|\bcmd(\.exe)?\b|\bcurl\b|\bwget\b|\bbase64\b/i;
export const shellPayload = (t) => SHELL_META.test(String(t ?? ''));
export function validateTypeText(text) {
  const t = String(text ?? '');
  if (!t.length) return { ok: false, detail: 'type needs text' };
  if (t.length > MAX_TYPE_LEN) return { ok: false, detail: `type text is ${t.length} chars — max is ${MAX_TYPE_LEN}` };
  if (/\p{Cs}/u.test(t)) return { ok: false, detail: 'type text has lone surrogates (invalid Unicode)' };
  return { ok: true, text: t, shellLike: SHELL_META.test(t) };
}

/** Escape a plain string for Windows Forms SendKeys: special chars go inside braces, braces themselves are doubled. */
export function sendKeysEscape(text) {
  return Array.from(String(text)).map((ch) => {
    if (ch === '{') return '{}';
    if (ch === '}') return '}';
    if ('+^%~()[]'.includes(ch)) return '{' + '}' .replace('}', ch + '}');
    if (ch === '\n') return '{ENTER}';
    if (ch === '\r') return '';
    if (ch === '\t') return '{TAB}';
    return ch;
  }).join('');
}

/** Linux input backend: xdotool on X11, ydotool on Wayland. Clear diagnostics when the tool is missing. */
export function linuxBackend(env = process.env, hasTool = () => false) {
  const session = String(env.XDG_SESSION_TYPE || '').toLowerCase();
  const wayland = !!env.WAYLAND_DISPLAY || session === 'wayland';
  const x11 = session === 'x11' || (!!env.DISPLAY && !wayland);
  if (wayland && !x11) {
    if (hasTool('ydotool')) return { ok: true, tool: 'ydotool' };
    return { ok: false, detail: 'Wayland session: ydotool is required for real input (not found on PATH). Install it and enable its ydotool service, or log in to an X11 session.' };
  }
  if (x11) {
    if (hasTool('xdotool')) return { ok: true, tool: 'xdotool' };
    return { ok: false, detail: 'X11 session: xdotool is required for real input (not found on PATH). Install it (e.g. sudo apt install xdotool).' };
  }
  return { ok: false, detail: 'No X11 or Wayland session detected (XDG_SESSION_TYPE is empty) — cannot send real input.' };
}

/** The exact OS command line an executor would run (for dry-run logging). */
export function planCommand(kind, action, platform, opts = {}) {
  if (kind === 'open_app') {
    const r = resolveApp(action.target, platform, opts);
    if (!r.ok) return r;
    if (platform === 'win32') return r.viaDll ? { ok: true, label: `ShellExecute(${r.exe})`, exe: r.exe, viaDll: true } : { ok: true, label: r.exe, exe: r.exe, args: [], viaDll: false };
    return { ok: true, label: r.exe, exe: r.exe, args: [], viaDll: false };
  }
  if (kind === 'click' || kind === 'double_click') {
    const v = validateClick(action.x, action.y, action.button, opts.bounds);
    if (!v.ok) return v;
    const twice = kind === 'double_click' ? 'double ' : '';
    if (platform === 'win32') return { ok: true, label: `powershell SendInput ${twice}${v.button} click at (${v.x},${v.y})` };
    const b = linuxBackend(opts.env || process.env, opts.hasTool || (() => false));
    if (!b.ok) return b;
    return { ok: true, label: (b.tool === 'ydotool' ? `ydotool mousemove ${v.x} ${v.y} · ydotool click` : `xdotool mousemove ${v.x} ${v.y} click`), tool: b.tool };
  }
  if (kind === 'type_text') {
    const v = validateTypeText(action.text);
    if (!v.ok) return v;
    if (platform === 'win32') return { ok: true, label: `powershell SendKeys Unicode (${v.text.length} chars)` };
    const b = linuxBackend(opts.env || process.env, opts.hasTool || (() => false));
    if (!b.ok) return b;
    return { ok: true, label: (b.tool === 'ydotool' ? `ydotool type (${v.text.length} chars)` : `xdotool type --clearmodifiers (${v.text.length} chars)`), tool: b.tool };
  }
  return { ok: false, detail: `unknown action kind ${kind}` };
}
