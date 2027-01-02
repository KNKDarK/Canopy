#!/usr/bin/env node
// Prepare a private, pinned Node.js runtime as a Tauri external binary. The user
// never needs to install Node or start daemon/index.mjs: the installer contains
// this runtime and the two dependency-free daemon modules as Tauri resources.
// Usage: node scripts/prepare-sidecar.mjs [--target x86_64-pc-windows-msvc]
// The generated binary lives under src-tauri/binaries/ (gitignored).
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VERSION = '22.22.3'; // node:sqlite ships with Node >= 22; pin a tested version.
// Published npm tarball digests are pinned in source, not trusted dynamically.
const PINNED_INTEGRITY = {
  'node-linux-x64': 'sha512-L57AfRf8K3F0na3lGYXYrBGO/pafgDrswNE8hjuMCyqYcxXrm0UepJBaCLP8PyjfnDoJGyIIf1oU0UTASOEpZg==',
  'node-win-x64': 'sha512-Ld8tHv/A+A+t6WU7yINvd32xQ/5uU8aOWK8qjzaKSSDWQxCVqegCOXjszs5JU/DnJZObDcuMkOE99SwRQbRX0g==',
};
const PINNED_BINARY_SHA256 = {
  'node-linux-x64': 'e6ec2c188d83d813f81f2de8aea084d74dce603ac1abedd0a30ad941b10087b2',
  'node-win-x64': '780f44f2c53c108bae261ada21a525b4bfe733c020ac85e41bfe94479090ac9b',
};
const fileSha256 = async file => {
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
};
const args = process.argv.slice(2);
if (args.length && (args[0] !== '--target' || args.length !== 2)) throw new Error('Usage: prepare-sidecar.mjs [--target TARGET_TRIPLE]');
const target = args[1] || process.env.TAURI_ENV_TARGET_TRIPLE || process.env.CARGO_BUILD_TARGET ||
  (process.platform === 'win32' && process.arch === 'x64' ? 'x86_64-pc-windows-msvc' :
    process.platform === 'linux' && process.arch === 'x64' ? 'x86_64-unknown-linux-gnu' : '');
const pkg = target === 'x86_64-pc-windows-msvc' || target === 'x86_64-pc-windows-gnu' ? 'node-win-x64' :
  target === 'x86_64-unknown-linux-gnu' ? 'node-linux-x64' : '';
if (!pkg) throw new Error(`No bundled Node ${VERSION} for target ${target || '(unknown)'}; build on x64 Windows/Linux or provide a supported --target`);
const ext = pkg === 'node-win-x64' ? '.exe' : '';
const base = `canopy-node-${target}${ext}`;
const dir = join(ROOT, 'src-tauri', 'binaries');
const dest = join(dir, base);
const stamp = dest + '.integrity';
const tarballUrl = `https://registry.npmjs.org/${pkg}/-/${pkg}-${VERSION}.tgz`;
const integrity = PINNED_INTEGRITY[pkg];
try {
  const [savedIntegrity,savedHash] = (await readFile(stamp,'utf8')).trim().split('\n');
  if (savedIntegrity === integrity) {
    const actualHash = await fileSha256(dest);
    const expectedHash = PINNED_BINARY_SHA256[pkg];
    if (actualHash === expectedHash && (!savedHash || savedHash===expectedHash)) {
      // Upgrade an older local stamp after checking the pinned binary digest.
      if (!savedHash) await writeFile(stamp, `${integrity}\n${actualHash}\n`);
      console.log(`Sidecar ready: ${base} (${pkg}@${VERSION}, SHA-256 verified locally)`);
      process.exit(0);
    }
  }
} catch { /* first build, missing file or mismatched digest */ }
const metadata = await fetch(`https://registry.npmjs.org/${pkg}/${VERSION}`).then(r => {
  if (!r.ok) throw new Error(`npm registry metadata HTTP ${r.status}`);
  return r.json();
});
if (metadata.name !== pkg || metadata.version !== VERSION || metadata.dist?.integrity !== integrity)
  throw new Error(`Registry metadata did not match the pinned SHA-512 for ${pkg}@${VERSION}`);
console.log(`Fetching ${pkg}@${VERSION} from npm (private Node runtime for ${target})…`);
const response = await fetch(tarballUrl);
if (!response.ok) throw new Error(`npm registry tarball HTTP ${response.status}`);
const tgz = Buffer.from(await response.arrayBuffer());
const actual = createHash('sha512').update(tgz).digest('base64');
if (`sha512-${actual}` !== integrity) throw new Error('npm tarball SHA-512 integrity mismatch; refusing to package it');

// npm's tarballs contain a regular file at package/bin/node[.exe]. Do not run
// postinstall scripts, unpack any other entries, or trust paths from tar headers.
const tar = gunzipSync(tgz);
const wanted = `package/bin/node${ext}`;
let binary;
for (let pos = 0; pos + 512 <= tar.length;) {
  const hdr = tar.subarray(pos, pos + 512);
  if (hdr.every(b => b === 0)) break;
  const path = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
  const size = parseInt(hdr.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim(), 8);
  if (!Number.isSafeInteger(size) || size < 0 || pos + 512 + size > tar.length) throw new Error('Malformed npm tar entry');
  if (path === wanted && (hdr[156] === 48 || hdr[156] === 0)) binary = tar.subarray(pos + 512, pos + 512 + size);
  pos += 512 + Math.ceil(size / 512) * 512;
}
if (!binary || binary.length < 1_000_000) throw new Error(`npm tarball did not include ${wanted}`);
await mkdir(dir, { recursive: true });
await writeFile(dest, binary, { mode: 0o755 });
if (process.platform !== 'win32') await chmod(dest, 0o755);
const binaryHash=createHash('sha256').update(binary).digest('hex');
if (binaryHash!==PINNED_BINARY_SHA256[pkg]) throw new Error(`Pinned ${pkg} binary SHA-256 mismatch`);
await writeFile(stamp, `${integrity}\n${binaryHash}\n`, { mode: 0o644 });
console.log(`Sidecar ready: ${base} (${Math.round(binary.length / 1e6)} MB; tarball SHA-512 + binary SHA-256 verified).`);
