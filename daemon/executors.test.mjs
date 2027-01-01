// Unit tests for daemon/executors.mjs — pure helpers only, no OS input is sent.
// Run: node --test daemon/executors.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import * as E from './executors.mjs';

const winProbe = (has) => ({ existsSync: (p) => has.some((h) => p.replace(/\\/g, '/').toLowerCase().endsWith(h.toLowerCase())) });

test('open_app refuses shell strings and non-allow-listed names', () => {
  assert.equal(E.resolveApp('notepad & calc', 'win32').ok, false);
  assert.equal(E.resolveApp('notepad; calc', 'win32').ok, false);
  assert.equal(E.resolveApp('', 'win32').ok, false);
  assert.equal(E.resolveApp('evilapp', 'win32').ok, false);
  assert.equal(E.resolveApp('evilapp', 'linux').ok, false);
});

test('open_app resolves allow-listed Windows apps', () => {
  const r = E.resolveApp('notepad', 'win32', { fs: winProbe([]), pathEnv: '' });
  assert.equal(r.ok, true);
  assert.equal(r.viaDll, true);
  assert.equal(r.exe, 'notepad.exe');
  assert.equal(E.resolveApp('calc', 'win32', { fs: winProbe(['calc.exe']), pathEnv: 'C:/Windows/System32' }).viaDll, false);
});

test('open_app resolves allow-listed Linux apps', () => {
  const r = E.resolveApp('notepad', 'linux', { fs: winProbe([]), pathEnv: '' });
  assert.equal(r.ok, true);
  assert.equal(r.notFound, true);
  assert.equal(r.exe, 'gedit');
  const f = E.resolveApp('firefox', 'linux', { fs: winProbe(['/usr/bin/firefox']), pathEnv: '/usr/bin' });
  assert.equal(f.exe, 'firefox');
  assert.equal(f.notFound, undefined);
});

test('open_app resolves user-configured entries', () => {
  const r = E.resolveApp('myapp', 'win32', { userApps: { myapp: 'C:/Tools/myapp.exe' } });
  assert.equal(r.ok, true);
  assert.equal(r.exe, 'C:/Tools/myapp.exe');
  assert.equal(r.source, 'user-config');
});

test('open_app refuses darwin', () => {
  const r = E.resolveApp('notepad', 'darwin');
  assert.equal(r.ok, false);
  assert.match(r.detail, /not implemented/);
});

test('click validates bounds, NaN and button', () => {
  const b = { left: 0, top: 0, width: 1920, height: 1080 };
  assert.equal(E.validateClick(200, 200, 'left', b).ok, true);
  assert.equal(E.validateClick(-5, 10, 'left', b).ok, false);
  assert.equal(E.validateClick(1920, 10, 'left', b).ok, false);
  assert.equal(E.validateClick(NaN, 10, 'left', b).ok, false);
  assert.equal(E.validateClick(1.5, 10, 'left', b).ok, false);
  assert.equal(E.validateClick(10, 10, 'side', b).ok, false);
  assert.equal(E.validateClick(10, 10, 'right', b).ok, true);
});

test('click accepts negative coordinates when the virtual screen starts left of zero', () => {
  const b = { left: -1280, top: 0, width: 3200, height: 1080 };
  assert.equal(E.validateClick(-100, 50, 'left', b).ok, true);
  assert.equal(E.validateClick(-2000, 50, 'left', b).ok, false);
});

test('type enforces the 500-char limit and flags shell-like text', () => {
  assert.equal(E.validateTypeText('').ok, false);
  assert.equal(E.validateTypeText('x'.repeat(500)).ok, true);
  assert.equal(E.validateTypeText('x'.repeat(501)).ok, false);
  assert.equal(E.validateTypeText('hello canopy').shellLike, false);
  assert.equal(E.validateTypeText('rm -rf /').shellLike, true);
  assert.equal(E.validateTypeText('a & b').shellLike, true);
});

test('SendKeys escape handles special characters', () => {
  assert.equal(E.sendKeysEscape('+^%~()[]'), '{+}{^}{%}{~}{(}{)}{[}{]}');
  assert.equal(E.sendKeysEscape('a+b^c%d~e(f)g[h]i'), 'a{+}b{^}c{%}d{~}e{(}f{)}g{[}h{]}i');
  assert.equal(E.sendKeysEscape('{'), '{}');
  assert.equal(E.sendKeysEscape('}'), '}');
  assert.equal(E.sendKeysEscape('line1\nline2'), 'line1{ENTER}line2');
  assert.equal(E.sendKeysEscape('a\tb'), 'a{TAB}b');
});

test('Linux backend reports missing xdotool and ydotool loudly', () => {
  const x = E.linuxBackend({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }, () => false);
  assert.equal(x.ok, false);
  assert.match(x.detail, /xdotool/);
  const w = E.linuxBackend({ XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' }, () => false);
  assert.equal(w.ok, false);
  assert.match(w.detail, /ydotool/);
  assert.equal(E.linuxBackend({}, () => true).ok, false);
});

test('Linux backend picks xdotool on X11 and ydotool on Wayland', () => {
  assert.deepEqual(E.linuxBackend({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }, () => true), { ok: true, tool: 'xdotool' });
  assert.deepEqual(E.linuxBackend({ XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' }, () => true), { ok: true, tool: 'ydotool' });
});

test('planCommand labels are pure and dry-run safe', () => {
  assert.equal(E.planCommand('open_app', { target: 'notepad' }, 'win32', { fs: winProbe([]), pathEnv: '' }).label, 'ShellExecute(notepad.exe)');
  assert.equal(E.planCommand('click', { x: 200, y: 200, button: 'left' }, 'win32').label, 'powershell SendInput left click at (200,200)');
  assert.equal(E.planCommand('double_click', { x: 200, y: 200, button: 'left' }, 'win32').label, 'powershell SendInput double left click at (200,200)');
  assert.equal(E.planCommand('type_text', { text: 'hello canopy' }, 'win32').label, 'powershell SendKeys Unicode (12 chars)');
  assert.equal(E.planCommand('click', { x: 10, y: 10, button: 'left' }, 'linux', { env: { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }, hasTool: () => true }).label, 'xdotool mousemove 10 10 click');
  assert.equal(E.planCommand('type_text', { text: 'hi' }, 'linux', { env: { XDG_SESSION_TYPE: 'wayland' }, hasTool: () => true }).label, 'ydotool type (2 chars)');
  assert.equal(E.planCommand('click', { x: -1, y: 0, button: 'left' }, 'win32').ok, false);
  assert.equal(E.planCommand('nope', {}, 'win32').ok, false);
});

test('pure dry-run plan never spawns anything', () => {
  const p = E.planCommand('type_text', { text: 'hello canopy' }, 'win32');
  assert.equal(p.ok, true);
  assert.equal(p.text, undefined);
  assert.equal(E.MAX_TYPE_LEN, 500);
});
