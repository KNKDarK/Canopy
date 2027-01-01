// Resumable download engine — pure helpers (no DOM) so they can be unit-tested.
// A resumed download validates the 206 answer + Content-Range BEFORE any byte is appended,
// and the SHA-256 check hashes the REAL bytes of the file against the expected LFS hash.
import { validateResumeResponse } from './backends';
import { sha256Hex } from './core';

export async function fetchExpectedSha256(model:{repo:string;file:string;sha256:string}, fetchImpl?:typeof fetch): Promise<{sha:string|null; source:string}> {
  if (model.sha256 && model.sha256.trim()) return {sha:model.sha256.trim().toLowerCase(), source:'catalog'};
  if (!fetchImpl) return {sha:null, source:'none'};
  try {
    const dir = model.file.split('/').slice(0,-1).join('/');
    const r = await fetchImpl(`https://huggingface.co/api/models/${model.repo}/tree/main${dir?'/'+dir:''}`, {headers:{Accept:'application/json'}});
    if (!r.ok) return {sha:null, source:`HF API HTTP ${r.status}`};
    const list:any = await r.json();
    const hit = Array.isArray(list) ? list.find((x:any)=>x.path===model.file && x.lfs?.oid) : null;
    return hit ? {sha:String(hit.lfs.oid).toLowerCase(), source:'HF LFS oid'} : {sha:null, source:'HF API has no LFS oid for this file'};
  } catch (e:any) { return {sha:null, source:'HF API unreachable'}; }
}

/** Hash the REAL content: either the buffered bytes, or the chunks read back from disk (OPFS). */
export async function sha256Source(source:{bytes?:Uint8Array; chunks?:Blob[]}): Promise<string> {
  if (source.chunks && source.chunks.length) {
    const all = new Uint8Array(await new Blob(source.chunks).arrayBuffer());
    return sha256Hex(all.buffer as ArrayBuffer);
  }
  const b = source.bytes || new Uint8Array(0);
  return sha256Hex(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
}

export interface DownloadSink {
  append(startOffset:number, chunk:Uint8Array): Promise<void>;
  reset(): Promise<void>;
}

/** OPFS (origin-private file system) sink: bytes go to disk, so multi-GB files never sit in RAM. Browser-only. */
export async function opfsSink(fileName:string): Promise<DownloadSink | null> {
  try {
    const nav:any = navigator; if (!nav.storage?.getDirectory) return null;
    const root = await nav.storage.getDirectory();
    const dir = await root.getDirectoryHandle('canopy-models', {create:true});
    const fh = await (dir as any).getFileHandle(fileName, {create:true});
    return {
      async append(offset:number, chunk:Uint8Array){ const w = await fh.createWritable({keepExistingData:true}); await w.write({type:'write', position:offset, data:chunk}); await w.close(); },
      async reset(){ const w = await fh.createWritable(); await w.truncate(0); await w.close(); },
    };
  } catch { return null; }
}
export async function readOpfsFile(fileName:string): Promise<Blob | null> {
  try {
    const nav:any = navigator; const root = await nav.storage.getDirectory();
    const dir = await root.getDirectoryHandle('canopy-models', {create:true});
    const fh = await (dir as any).getFileHandle(fileName, {create:false});
    return (await fh.getFile()) as Blob;
  } catch { return null; }
}

export interface DownloadOpts {
  url:string; startBytes:number; expectedTotal:number; signal:AbortSignal; headers?:Record<string,string>;
  onProgress?:(received:number, total:number)=>void;
  sink?:DownloadSink | null;      // OPFS sink → stream to disk; otherwise bytes are buffered in RAM (cap applies)
  memCap?:number;                 // default 120 MB buffered when no sink exists
  fetchImpl?:typeof fetch;
}
export type DownloadResult =
  | {ok:true; status:number; mode:'fresh'|'resumed'|'restarted'; total:number; received:number; bytes?:Uint8Array; sinkUsed:boolean}
  | {ok:false; kind:'status'; status:number}
  | {ok:false; kind:'resume'; error:string}
  | {ok:false; kind:'aborted'};

export async function streamDownload(o:DownloadOpts): Promise<DownloadResult> {
  const doFetch = o.fetchImpl || fetch;
  const headers:Record<string,string> = {...(o.headers||{})};
  if (o.startBytes>0) headers['Range']=`bytes=${o.startBytes}-`;
  const r = await doFetch(o.url,{headers, signal:o.signal});
  if (r.status===401||r.status===403) return {ok:false, kind:'status', status:r.status};
  const check = validateResumeResponse(r.status, r.headers.get('content-range'), o.startBytes);
  if (!check.ok) return {ok:false, kind:'resume', error:check.error||'bad resume answer'};
  const cr = /^bytes\s+\d+-(\d+)\/(\d+|\*)$/i.exec(r.headers.get('content-range')||'');
  const total = cr ? Number(cr[2]) : (Number(r.headers.get('content-length')) || o.expectedTotal);
  const reader = r.body?.getReader(); if (!reader) return {ok:false, kind:'status', status:r.status};
  const cap = o.memCap ?? 120*1024*1024;
  let received = o.startBytes; const chunks:Uint8Array[] = []; let buffered = 0; let sinkUsed = false;
  const sink = o.sink || null;
  // Fresh download with a sink: clear any old partial file first.
  if (sink && o.startBytes===0) await sink.reset();
  try {
    while (true) {
      const {done, value} = await reader.read(); if (done) break;
      if (!value) continue;
      if (sink) { await sink.append(received, value); sinkUsed = true; }
      else if (buffered < cap) { chunks.push(value); buffered += value.length; }
      received += value.length;
      o.onProgress?.(received, total);
    }
  } catch (e:any) {
    if (e?.name==='AbortError') return {ok:false, kind:'aborted'};
    throw e;
  }
  const mode: 'resumed'|'restarted'|'fresh' = r.status===206?'resumed':o.startBytes>0?'restarted':'fresh';
  if (sinkUsed) return {ok:true, status:r.status, mode, total, received, sinkUsed:true};
  const all = new Uint8Array(buffered); let off = 0; for (const c of chunks) { all.set(c, off); off += c.length; }
  return {ok:true, status:r.status, mode, total, received, bytes:all, sinkUsed:false};
}
