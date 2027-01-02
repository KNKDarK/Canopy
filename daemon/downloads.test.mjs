import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { ModelDownloads, MODELS, validateRange } from './downloads.mjs';

const id = 'qwen35-4b';
const model = MODELS[id];
const file = Buffer.from('real GGUF sample bytes: no fake digest');
const sha = crypto.createHash('sha256').update(file).digest('hex');
const wait = async (dl, id) => {
  for (let i = 0; i < 100; i++) {
    const state = await dl.status(id);
    if (!['hashing','downloading'].includes(state.state)) return state;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('download test timed out');
};
const fixture = async fn => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'canopy-downloads-'));
  try { return await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
};
const hub = (data, { range = true, oid = sha } = {}) => async (url, opts = {}) => {
  if (url.endsWith('/tree/main')) return new Response(JSON.stringify([{ path: model.file, lfs: { oid } }]), { headers: { 'content-type': 'application/json' } });
  assert.equal(url, `https://huggingface.co/${model.repo}/resolve/main/${model.file}`);
  const match = /^bytes=(\d+)-$/.exec(opts.headers?.Range || '');
  const offset = match && range ? +match[1] : 0;
  return new Response(data.subarray(offset), { status: offset ? 206 : 200, headers: {
    'Content-Length': String(data.length - offset),
    ...(offset ? { 'Content-Range': `bytes ${offset}-${data.length-1}/${data.length}` } : {}),
  } });
};

test('validates 206 start, total and length before append; rejects 200 resume', () => {
  assert.equal(validateRange(206, 'bytes 4-9/10', 4, 6), 10);
  assert.throws(() => validateRange(200, null, 4, 6), /requires HTTP 206/);
  assert.throws(() => validateRange(206, 'bytes 0-9/10', 4, 6), /Invalid 206/);
  assert.throws(() => validateRange(206, 'bytes 4-9/10', 4, 5), /Invalid 206/);
});
test('streams directly to disk; verifies SHA-256 of real bytes before publishing GGUF', () => fixture(async dir => {
  const dl = new ModelDownloads(dir, hub(file));
  assert.equal((await dl.start(id)).state, 'downloading');
  const result = await wait(dl, id);
  assert.equal(result.state, 'complete'); assert.equal(result.hashState, 'verified'); assert.equal(result.sha, sha);
  assert.deepEqual(await fs.readFile(path.join(dir, 'models', model.file)), file);
  assert.equal((await fs.stat(path.join(dir, 'models', model.file + '.part')).catch(() => null)), null);
}));
test('resumes with Range=N- and HTTP 206; rehashes full partial + tail', () => fixture(async dir => {
  const dl = new ModelDownloads(dir, hub(file));
  await fs.mkdir(path.join(dir, 'models'));
  await fs.writeFile(path.join(dir, 'models', model.file + '.part'), file.subarray(0, 9));
  const result = await dl.start(id);
  assert.equal(result.received, 9);
  assert.equal((await wait(dl, id)).hashState, 'verified');
  assert.deepEqual(await fs.readFile(path.join(dir, 'models', model.file)), file);
}));
test('200 on resume leaves the partial untouched, never activates it', () => fixture(async dir => {
  const dl = new ModelDownloads(dir, hub(file, { range: false }));
  await fs.mkdir(path.join(dir, 'models'));
  await fs.writeFile(path.join(dir, 'models', model.file + '.part'), file.subarray(0, 5));
  assert.equal((await waitAfterStart(dl)).state, 'error');
  assert.deepEqual(await fs.readFile(path.join(dir, 'models', model.file + '.part')), file.subarray(0, 5));
  async function waitAfterStart(x) { await x.start(id); return wait(x, id); }
}));
test('mismatched SHA never publishes a GGUF, discards corrupt partial', () => fixture(async dir => {
  const dl = new ModelDownloads(dir, hub(file, { oid: 'a'.repeat(64) }));
  await dl.start(id);
  const result = await wait(dl, id);
  assert.equal(result.hashState, 'mismatch'); assert.equal(result.state, 'error');
  assert.equal(await fs.stat(path.join(dir, 'models', model.file)).catch(() => null), null);
  assert.equal(await fs.stat(path.join(dir, 'models', model.file + '.part')).catch(() => null), null);
}));
test('rejects unknown model IDs and never accepts a caller-supplied URL/path', () => fixture(async dir => {
  const dl = new ModelDownloads(dir, async () => { throw new Error('network must not run'); });
  await assert.rejects(dl.start('../private'), /not in the Canopy catalog/);
  await assert.rejects(dl.start('https://evil.example/file.gguf'), /not in the Canopy catalog/);
}));
