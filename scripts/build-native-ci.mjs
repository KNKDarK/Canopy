#!/usr/bin/env node
// Surface the *actual* native build failure in GitHub check annotations. The
// Actions log archive is hosted on a separate domain and isn't always readable
// from a restricted development environment; a bare "exit code 1" annotation
// hides the compiler/packager error that needs fixing.
import { spawn } from 'node:child_process';

const bundles = process.argv[2];
if (!['deb,appimage', 'nsis,msi'].includes(bundles)) {
  console.error('Usage: node scripts/build-native-ci.mjs deb,appimage|nsis,msi');
  process.exit(2);
}
const tail = [];
const errors = [];
const escape = text => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
function record(line) {
  const clean = line.replace(/\x1b\[[\d;]*m/g, '').trim();
  if (!clean) return;
  tail.push(clean);
  if (tail.length > 65) tail.shift();
  if (/^(?:error(?:\[E\d+\])?:|Error:|npm error |failed to |Caused by:)/i.test(clean)) {
    errors.push(clean);
    if (errors.length > 25) errors.shift();
  }
}
function pipe(stream, destination) {
  let pending = '';
  stream.on('data', chunk => {
    destination.write(chunk);
    pending += chunk.toString('utf8');
    const lines = pending.split(/\r?\n/);
    pending = lines.pop();
    lines.forEach(record);
  });
  stream.on('end', () => { if (pending) record(pending); });
}
const child = spawn('npm', ['run', 'build:tauri', '--', '--bundles', bundles], {
  shell: process.platform === 'win32',
  stdio: ['inherit', 'pipe', 'pipe'],
});
pipe(child.stdout, process.stdout);
pipe(child.stderr, process.stderr);
child.on('error', err => {
  console.error(`::error title=Cannot start native build::${escape(err.message)}`);
  process.exitCode = 1;
});
child.on('close', code => {
  if (code === 0) return;
  const details = [...new Set([...errors.slice(-15), ...tail.slice(-24)])].join('\n').slice(-5800);
  console.error(`::error title=Native build (${bundles}) failed::${escape(details || `Build exited with status ${code}`)}`);
  process.exitCode = code || 1;
});
