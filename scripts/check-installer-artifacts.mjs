#!/usr/bin/env node
// Check each requested installer really exists, then save file-level checksums.
// Only final installers (not Tauri's much larger AppDir/staging directories) are
// uploaded as workflow artifacts. The list uses paths relative to bundle/.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bundle = process.argv[2] || fileURLToPath(new URL('../src-tauri/target/release/bundle/', import.meta.url));
const platform = process.argv[3] || process.platform;
const types = platform === 'win32' ? [['nsis', '.exe'], ['msi', '.msi']] :
  platform === 'linux' ? [['deb', '.deb'], ['appimage', '.AppImage']] : null;
if (!types) throw new Error(`Unsupported installer platform ${platform}`);

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest('hex');
}
try {
  const sums = [];
  for (const [dir, suffix] of types) {
    const files = (await readdir(join(bundle, dir))).filter(f => f.endsWith(suffix)).sort();
    if (files.length !== 1) throw new Error(`Expected exactly one ${suffix} installer in ${dir}/; got ${files.length}`);
    const file = join(bundle, dir, files[0]);
    const info = await stat(file);
    if (!info.isFile() || info.size < 1_000_000) throw new Error(`${dir}/${files[0]} is not a complete installer`);
    const hash = await sha256(file);
    sums.push(`${hash}  ${dir}/${files[0]}`);
    console.log(`${dir}/${files[0]}: ${(info.size / 1024 / 1024).toFixed(1)} MiB · SHA-256 ${hash}`);
  }
  await writeFile(join(bundle, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
} catch (error) {
  console.error(`::error title=Installer files missing or invalid::${String(error?.message || error).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
  process.exitCode = 1;
}
