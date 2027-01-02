// Native GGUF downloader: Node streams to a private disk file, validates HTTP
// 206/Content-Range on resume, and hashes the ACTUAL on-disk bytes with an
// incremental SHA-256. No multi-GB ArrayBuffer/OPFS, no third-party packages.
// The only remote URLs are constructed from this fixed catalog; no URL, path or
// destination supplied by a caller can turn this endpoint into a proxy or SSRF.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';

export const MODELS = Object.freeze({
  'qwen35-4b': { repo: 'Qwen/Qwen3.5-4B-GGUF', file: 'Qwen3.5-4B-Instruct-Q4_K_M.gguf' },
  'llama32-3b': { repo: 'bartowski/meta-llama_Llama-3.2-3B-Instruct-GGUF', file: 'meta-llama_Llama-3.2-3B-Instruct-Q4_K_M.gguf' },
  phi4mini: { repo: 'microsoft/Phi-4-mini-instruct-GGUF', file: 'Phi-4-mini-instruct-Q4_K_M.gguf' },
  'gemma3-4b': { repo: 'bartowski/google_gemma-3-4b-it-GGUF', file: 'google_gemma-3-4b-it-Q4_K_M.gguf' },
  'qwen25-7b-q3': { repo: 'Qwen/Qwen2.5-7B-Instruct-GGUF', file: 'qwen2.5-7b-instruct-q3_k_m.gguf' },
  'deepseek-r1-distill': { repo: 'bartowski/deepseek-ai_DeepSeek-R1-Distill-Qwen-1.5B-GGUF', file: 'DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf' },
});
const MAX_BYTES = 10 * 1024 ** 3; // fail closed on a bogus/infinite response
const hex64 = /^[a-f0-9]{64}$/i;

export function validateRange(status, header, start, contentLength) {
  if (status === 206) {
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header || '');
    if (!m || Number(m[1]) !== start || +m[2] < start || +m[2] >= +m[3] || +m[3] > MAX_BYTES ||
      (contentLength !== null && contentLength !== +m[2] - start + 1)) {
      throw new Error('Invalid 206 / Content-Range; partial file kept unchanged');
    }
    return +m[3];
  }
  if (start !== 0) throw new Error(`Resume requires HTTP 206; got HTTP ${status}. Partial file kept unchanged`);
  if (status !== 200) throw new Error(`Hugging Face resolve HTTP ${status}`);
  if (contentLength === null || !Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > MAX_BYTES)
    throw new Error('Fresh download needs a valid Content-Length (max 10 GiB)');
  return contentLength;
}

const publicStatus = job => ({
  id: job.id, state: job.state, received: job.received, total: job.total,
  hashState: job.hashState || 'unverified', sha: job.sha || null,
  error: job.error || null, mode: job.mode || null,
});

export class ModelDownloads {
  constructor(dataDir, fetchImpl = fetch) {
    this.dir = path.join(dataDir, 'models');
    this.fetch = fetchImpl;
    this.jobs = new Map();
  }
  model(id) {
    if (typeof id !== 'string' || !Object.hasOwn(MODELS, id)) throw new Error('Model id is not in the Canopy catalog');
    return MODELS[id];
  }
  paths(id) {
    const model = this.model(id);
    // Every filename comes from MODELS; no user-supplied file paths are accepted.
    const file = path.join(this.dir, model.file);
    return { model, file, partial: `${file}.part` };
  }
  async status(id) {
    const { file, partial } = this.paths(id);
    const job = this.jobs.get(id);
    if (job) return publicStatus(job);
    const part = await fsp.stat(partial).catch(() => null);
    const full = await fsp.stat(file).catch(() => null);
    return { id, state: part ? 'paused' : full ? 'unverified' : 'idle', received: part?.size || full?.size || 0,
      total: full?.size || 0, hashState: 'unverified', sha: null, error: null, mode: null };
  }
  async expectedHash(model, token, signal) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    // All catalog files are in the repository root. Never trust an expected
    // hash from the WebView: fetch the HF LFS oid independently, over HTTPS.
    const url = `https://huggingface.co/api/models/${model.repo}/tree/main`;
    const response = await this.fetch(url, { headers, signal });
    if (!response.ok) throw new Error(`Hugging Face metadata HTTP ${response.status} — cannot verify a download`);
    const files = await response.json();
    const oid = Array.isArray(files) ? files.find(item => item.path === model.file)?.lfs?.oid : null;
    if (typeof oid !== 'string' || !hex64.test(oid)) throw new Error('Hugging Face metadata has no valid LFS SHA-256 for this GGUF; refusing unverified download');
    return oid.toLowerCase();
  }
  async hashFile(file, signal) {
    const sha = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024, signal })) sha.update(chunk);
    return sha.digest('hex');
  }
  async start(id, token = '') {
    const { partial, file } = this.paths(id);
    if (this.jobs.get(id)?.promise && ['downloading','hashing'].includes(this.jobs.get(id).state))
      throw new Error('A download or hash is already in progress for this model');
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const existing = await fsp.stat(file).catch(() => null);
    if (existing) return this.verify(id, token);
    const start = (await fsp.stat(partial).catch(() => null))?.size || 0;
    if (start >= MAX_BYTES) throw new Error('Invalid partial file size');
    const job = { id, state: 'downloading', received: start, total: 0, hashState: 'unverified',
      mode: start ? 'resumed' : 'fresh', error: null, controller: new AbortController(), promise: null };
    this.jobs.set(id, job);
    job.promise = this.transfer(job, token).catch(e => {
      if (job.controller.signal.aborted) { job.state = 'paused'; job.error = null; }
      else { job.state = 'error'; job.error = String(e?.message || e); }
    }).finally(() => { job.promise = null; });
    return publicStatus(job);
  }
  async transfer(job, token) {
    const { model, file, partial } = this.paths(job.id);
    const signal = job.controller.signal;
    const expected = await this.expectedHash(model, token, signal);
    const start = job.received;
    const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(start ? { Range: `bytes=${start}-` } : {}) };
    const response = await this.fetch(`https://huggingface.co/${model.repo}/resolve/main/${model.file}`, { headers, signal });
    const contentLength = response.headers.has('content-length') ? Number(response.headers.get('content-length')) : null;
    // Validate BEFORE opening the file, so an HTTP 200 on resume cannot corrupt it.
    job.total = validateRange(response.status, response.headers.get('content-range'), start, contentLength);
    if (!response.body) throw new Error('Hugging Face response has no streaming body');
    const output = fs.createWriteStream(partial, { flags: start ? 'a' : 'w', mode: 0o600 });
    try {
      for await (const data of response.body) {
        if (signal.aborted) throw signal.reason;
        if (job.received + data.length > job.total || job.received + data.length > MAX_BYTES) throw new Error('Download exceeded Content-Length; partial file not trusted');
        if (!output.write(data)) await once(output, 'drain');
        job.received += data.length;
      }
      output.end();
      await finished(output);
    } catch (e) {
      output.destroy();
      await finished(output).catch(() => {});
      throw e;
    }
    if (signal.aborted) throw signal.reason;
    if (job.received !== job.total) throw new Error(`Incomplete transfer (${job.received} of ${job.total} bytes)`);
    job.state = 'hashing'; job.hashState = 'hashing';
    const sha = await this.hashFile(partial, signal);
    job.sha = sha;
    if (sha !== expected) {
      job.hashState = 'mismatch';
      await fsp.unlink(partial).catch(() => {}); // never resume corrupt bytes
      throw new Error('SHA-256 mismatch against Hugging Face LFS oid; corrupt partial discarded');
    }
    await fsp.rename(partial, file); // only verified bytes get the .gguf name
    job.hashState = 'verified'; job.state = 'complete';
  }
  async verify(id, token = '') {
    const { file } = this.paths(id);
    if (this.jobs.get(id)?.promise) throw new Error('A download or hash is already in progress for this model');
    const size = (await fsp.stat(file).catch(() => null))?.size;
    if (!size) throw new Error('No completed GGUF file to verify');
    const job = { id, state: 'hashing', received: size, total: size, hashState: 'hashing',
      error: null, controller: new AbortController(), promise: null };
    this.jobs.set(id, job);
    job.promise = (async () => {
      const expected = await this.expectedHash(this.model(id), token, job.controller.signal);
      job.sha = await this.hashFile(file, job.controller.signal);
      job.hashState = job.sha === expected ? 'verified' : 'mismatch';
      if (job.hashState !== 'verified') throw new Error('SHA-256 mismatch: existing GGUF is untrusted');
      job.state = 'complete';
    })().catch(e => {
      job.state = job.controller.signal.aborted ? 'unverified' : 'error';
      job.error = job.controller.signal.aborted ? null : String(e?.message || e);
    }).finally(() => { job.promise = null; });
    return publicStatus(job);
  }
  async pause(id, cancel = false) {
    const { partial } = this.paths(id);
    const job = this.jobs.get(id);
    if (job?.promise) { job.controller.abort(); await job.promise; }
    if (cancel) await fsp.unlink(partial).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (job) { job.state = cancel ? 'cancelled' : 'paused'; job.received = cancel ? 0 : (await fsp.stat(partial).catch(() => null))?.size || 0; job.error = null; }
    return this.status(id);
  }
  async stopAll() {
    await Promise.allSettled([...this.jobs.values()].filter(j => j.promise).map(j => this.pause(j.id)));
  }
}
