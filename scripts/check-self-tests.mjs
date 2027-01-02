#!/usr/bin/env node
// Run the same 28 pure in-app self-tests without a browser, using Vite's esbuild
// dependency to load TypeScript. Keeps the suite independently verifiable in CI.
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'canopy-tests-'));
try {
  const file = join(dir, 'tests.mjs');
  await build({ entryPoints: ['src/lib/tests.ts'], bundle: true, platform: 'node', format: 'esm', outfile: file, logLevel: 'silent' });
  const { runSelfTests } = await import(pathToFileURL(file).href);
  const results = await runSelfTests();
  for (const t of results) console.log(`${t.pass ? '✓' : '✗'} ${t.name}${t.pass ? '' : ` — ${t.detail}`}`);
  console.log(`${results.filter(t => t.pass).length}/${results.length} self-tests passed`);
  if (results.length !== 28 || results.some(t => !t.pass)) process.exitCode = 1;
} finally { await rm(dir, { recursive: true, force: true }); }
