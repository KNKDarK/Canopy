#!/usr/bin/env node
// CI smoke test for the INSTALLED Debian app, not a separately launched daemon.
// A visible main window means Tauri setup completed; setup only completes after
// its host-to-sidecar authenticated pairing and dry-run-ON handshake succeeded.
// Requires a disposable Xvfb + D-Bus session and xdotool on the CI runner.
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';

const bin = process.argv[2];
if (!bin) throw new Error('Usage: node scripts/smoke-native-linux.mjs /usr/bin/canopy');
const url = 'http://127.0.0.1:8765/api/status';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function status() {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(550) });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}
if (await status()) throw new Error('Port 8765 was already occupied before the native launch');

const child = spawn(bin, [], { detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GDK_BACKEND: 'x11', LIBGL_ALWAYS_SOFTWARE: '1', WEBKIT_DISABLE_COMPOSITING_MODE: '1' } });
let output = '';
for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
  output = (output + chunk.toString('utf8')).slice(-10_000);
});
let spawnError;
child.on('error', error => { spawnError = error; });
let paired = false;
let visible = false;
try {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Installed Canopy exited early (${child.exitCode ?? child.signalCode})`);
    const info = await status();
    if (info?.name === 'canopy-daemon' && /^[a-f0-9]{32}$/.test(info.instanceId) &&
        info.dryRun === true && info.paired === false) paired = true;
    try {
      const windowIds = execFileSync('xdotool', ['search', '--onlyvisible', '--name', '^Canopy$'], { timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      visible = !!windowIds;
    } catch { /* GTK/WebKit window not mapped yet */ }
    if (paired && visible) break;
    await wait(250);
  }
  if (!paired || !visible) throw new Error(`Native smoke timed out: bundled daemon healthy=${paired}, main WebView visible=${visible}`);
  console.log('Installed Debian app opened its WebView and automatically started its paired, dry-run-ON Node/SQLite daemon.');
} catch (error) {
  const text = String(error?.message || error) + '\n' + output;
  console.error(`::error title=Installed Canopy launch smoke failed::${text.slice(-6000).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
  process.exitCode = 1;
} finally {
  // The test has no credentials for the owner-only graceful Quit endpoint. Kill
  // the test process GROUP so the child sidecar cannot outlive the CI smoke.
  if (child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
    if (child.exitCode === null) await Promise.race([once(child, 'exit'), wait(3000)]);
  }
  for (let n = 0; n < 20 && await status(); n++) await wait(250);
  if (await status()) {
    console.error('::error title=Native smoke cleanup::Bundled daemon still listens after terminating the disposable test process group');
    process.exitCode = 1;
  }
}
