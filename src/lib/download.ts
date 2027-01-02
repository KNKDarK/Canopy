// Browser/developer-mode resumable downloader. The native desktop app instead
// uses daemon/downloads.mjs, streaming directly to disk and hashing there.
// Never report success if storage is unavailable, a response is truncated, or
// the HF LFS hash cannot be verified.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { validateResumeResponse } from './backends';

const MAX_BYTES = 10 * 1024 ** 3;
const SHA256_HEX = /^[a-f0-9]{64}$/i;

export async function fetchExpectedSha256(model:{repo:string;file:string;sha256:string}, fetchImpl?:typeof fetch): Promise<{sha:string|null; source:string}> {
  if (model.sha256?.trim()) return SHA256_HEX.test(model.sha256.trim())
    ? {sha:model.sha256.trim().toLowerCase(), source:'catalog'} : {sha:null, source:'invalid catalog hash'};
  if (!fetchImpl) return {sha:null, source:'none'};
  try {
    const dir = model.file.split('/').slice(0,-1).join('/');
    const r = await fetchImpl(`https://huggingface.co/api/models/${model.repo}/tree/main${dir?'/'+dir:''}`, {headers:{Accept:'application/json'}});
    if (!r.ok) return {sha:null, source:`HF API HTTP ${r.status}`};
    const list:any = await r.json();
    const oid = Array.isArray(list) ? list.find((x:any)=>x.path===model.file)?.lfs?.oid : null;
    return typeof oid==='string'&&SHA256_HEX.test(oid) ? {sha:oid.toLowerCase(), source:'HF LFS oid'} : {sha:null, source:'HF API has no valid LFS SHA-256 for this file'};
  } catch { return {sha:null, source:'HF API unreachable'}; }
}

/** Incremental SHA-256 of the ACTUAL bytes; blobs can be multi-GB OPFS files. */
export async function sha256Source(source:{bytes?:Uint8Array; chunks?:Blob[]}): Promise<string> {
  const hash=sha256.create();
  if (source.chunks) {
    for (const blob of source.chunks) {
      const reader=blob.stream().getReader();
      try {
        while (true) {
          const {done,value}=await reader.read();
          if (done) break;
          hash.update(value);
        }
      } finally { reader.releaseLock(); }
    }
  } else hash.update(source.bytes||new Uint8Array(0));
  return bytesToHex(hash.digest());
}

export interface DownloadSink {
  append(startOffset:number, chunk:Uint8Array): Promise<void>;
  reset(): Promise<void>;
}

/** OPFS sink: each chunk is written to the origin-private file, not WebView RAM. Browser-only. */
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
    const dir = await root.getDirectoryHandle('canopy-models', {create:false});
    const fh = await (dir as any).getFileHandle(fileName, {create:false});
    return (await fh.getFile()) as Blob;
  } catch { return null; }
}

export interface DownloadOpts {
  url:string; startBytes:number; expectedTotal:number; signal:AbortSignal; headers?:Record<string,string>;
  onProgress?:(received:number, total:number)=>void;
  sink?:DownloadSink | null;     // OPFS sink → disk; without it ONLY small complete files may buffer
  memCap?:number;                // max 120 MB in memory when no sink exists
  fetchImpl?:typeof fetch;
}
export type DownloadResult =
  | {ok:true; status:number; mode:'fresh'|'resumed'; total:number; received:number; bytes?:Uint8Array; sinkUsed:boolean}
  | {ok:false; kind:'status'; status:number}
  | {ok:false; kind:'resume'|'storage'|'integrity'; error:string}
  | {ok:false; kind:'aborted'};

export async function streamDownload(o:DownloadOpts): Promise<DownloadResult> {
  const sink=o.sink||null;
  if (!sink && o.startBytes>0) return {ok:false,kind:'storage',error:'Resume requires persistent OPFS storage; no partial bytes can be trusted in memory'};
  const cap=o.memCap ?? 120*1024*1024;
  if (!Number.isSafeInteger(o.startBytes) || o.startBytes<0 || !Number.isSafeInteger(cap) || cap<1)
    return {ok:false,kind:'integrity',error:'Invalid offset or memory cap'};
  const headers:Record<string,string>={...(o.headers||{})};
  if (o.startBytes>0) headers.Range=`bytes=${o.startBytes}-`;
  const r=await (o.fetchImpl||fetch)(o.url,{headers,signal:o.signal});
  if (r.status===401||r.status===403) return {ok:false,kind:'status',status:r.status};
  const check=validateResumeResponse(r.status,r.headers.get('content-range'),o.startBytes);
  if (!check.ok) return {ok:false,kind:'resume',error:check.error||'Invalid resume response'};
  const range=/^bytes (\d+)-(\d+)\/(\d+)$/i.exec(r.headers.get('content-range')||'');
  const lengthRaw=r.headers.get('content-length');
  const length=lengthRaw===null?null:Number(lengthRaw);
  const total=range?Number(range[3]):(length??NaN);
  if ((r.status===206 && (!range || +range[1]!==o.startBytes || +range[2]<o.startBytes || +range[2]>=total || (length!==null && length!==+range[2]-o.startBytes+1))) ||
      (r.status===200 && o.startBytes!==0) || !Number.isSafeInteger(total) || total<=o.startBytes || total>MAX_BYTES ||
      (length!==null && (!Number.isSafeInteger(length) || length<=0))) {
    return {ok:false,kind:'integrity',error:'Invalid Content-Length or Content-Range; no bytes appended'};
  }
  if (!sink && total>cap) return {ok:false,kind:'storage',error:'OPFS is unavailable and this download exceeds the 120 MB in-memory safety limit. Use the desktop app.'};
  const reader=r.body?.getReader();
  if (!reader) return {ok:false,kind:'integrity',error:'Response has no streaming body'};
  if (sink && o.startBytes===0) await sink.reset();
  let received=o.startBytes, buffered=0;
  const chunks:Uint8Array[]=[];
  try {
    while (true) {
      const {done,value}=await reader.read(); if (done) break;
      if (!value) continue;
      if (received+value.length>total || (!sink && buffered+value.length>cap)) {
        await reader.cancel().catch(()=>{});
        return {ok:false,kind:'integrity',error:'Response exceeded its declared size or the memory limit; partial file is untrusted'};
      }
      if (sink) await sink.append(received,value);
      else { chunks.push(value); buffered+=value.length; }
      received+=value.length;
      o.onProgress?.(received,total);
    }
  } catch (e:any) {
    if (e?.name==='AbortError') return {ok:false,kind:'aborted'};
    throw e;
  } finally { reader.releaseLock(); }
  if (received!==total) return {ok:false,kind:'integrity',error:`Incomplete transfer: ${received} of ${total} bytes`};
  const mode=o.startBytes>0?'resumed':'fresh';
  if (sink) return {ok:true,status:r.status,mode,total,received,sinkUsed:true};
  const all=new Uint8Array(buffered); let off=0;
  for (const c of chunks) { all.set(c,off); off+=c.length; }
  return {ok:true,status:r.status,mode,total,received,bytes:all,sinkUsed:false};
}
