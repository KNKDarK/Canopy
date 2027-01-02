// Real local-backend probes. Browser fetch to localhost; CORS/mixed-content may
// block in some setups — we report the honest error, never fabricate a backend.
export interface BackendProbe { id:'daemon'|'ollama'|'lmstudio'|'llama'|string; name:string; endpoint:string; status:'connected'|'unreachable'|'error'; latencyMs:number|null; detail:string; models?:string[]; }
export interface DaemonStatus { connected:boolean; version?:string; note?:string; paired?:boolean; hf?:{connected:boolean;user?:string}; }
const stripSlash = (s:string) => s.replace(/\/+$/,'');
/** Headers for every request to the Canopy desktop daemon: loopback token (if paired) + same-origin marker. */
export function daemonHeaders(token?:string, extra:Record<string,string>={}):Record<string,string>{
  return {...extra, 'X-Canopy-Client':'canopy-web', ...(token?.trim()?{Authorization:`Bearer ${token.trim()}`}:{})};
}
async function probeJson(url:string, ms=1200, headers:Record<string,string>={}): Promise<{ok:boolean;status:number;json:any;ms:number;err:string}>{
  const t0=performance.now(); const ctl=new AbortController(); const to=setTimeout(()=>ctl.abort(),ms);
  try{
    const r=await fetch(url,{signal:ctl.signal, headers:{Accept:'application/json',...headers}});
    clearTimeout(to);
    let json:any=null; try{ json=await r.json(); }catch{}
    return {ok:r.ok,status:r.status,json,ms:Math.round(performance.now()-t0),err:''};
  }catch(e:any){
    clearTimeout(to);
    return {ok:false,status:0,json:null,ms:Math.round(performance.now()-t0),err: e?.name==='AbortError'?'timeout':(e?.message||'fetch failed')};
  }
}
/** Partial-content validation for resumable downloads: a 200 answer to a Range request is rejected, and a 206 must carry the exact Content-Range we asked for. */
export function validateResumeResponse(status:number, contentRange:string|null, startBytes:number): {ok:boolean; error?:string} {
  if (startBytes <= 0) return status === 200 || status === 206 ? {ok:true} : {ok:false,error:`HTTP ${status}`};
  if (status === 200) return {ok:false,error:'Server returned 200 OK instead of 206 Partial Content — resume refused (it would overwrite the partial file).'};
  if (status !== 206) return {ok:false,error:`HTTP ${status} instead of 206`};
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((contentRange||'').trim());
  if (!m) return {ok:false,error:`Missing or invalid Content-Range "${contentRange||''}" on a 206 answer`};
  if (Number(m[1]) !== startBytes) return {ok:false,error:`Content-Range starts at byte ${m[1]}, expected ${startBytes}`};
  return {ok:true};
}

export async function probeBackends(customEndpoints:{ollama:string;lmstudio:string;llama:string;daemon?:string;token?:string}): Promise<BackendProbe[]>{
  const d = stripSlash(customEndpoints.daemon || 'http://127.0.0.1:8765');
  const [o,l,c,m]=await Promise.all([
    probeJson(`${stripSlash(customEndpoints.ollama)}/api/tags`),
    probeJson(`${stripSlash(customEndpoints.lmstudio)}/v1/models`),
    probeJson(`${stripSlash(customEndpoints.llama)}/health`),
    probeJson(`${d}/api/status`, 900, daemonHeaders(customEndpoints.token)),
  ]);
  const ollamaModels = o.json?.models?.map((x:any)=>x.name) as string[]|undefined;
  const lmModels = l.json?.data?.map((x:any)=>x.id) as string[]|undefined;
  // llama-server /health {status:"ok"} is served by llama.cpp itself (public, no token needed). Anything else on that port is NOT a llama-server.
  const llamaOk = c.ok && typeof c.json?.status==='string' && /ok/i.test(c.json.status);
  const daemonOk = m.ok && m.json?.name === 'canopy-daemon';
  return [
    {id:'daemon',name:'Canopy daemon',endpoint:d,status:daemonOk?'connected':'unreachable',latencyMs:daemonOk?m.ms:null,
      detail:daemonOk?`v${m.json.version||'?'} — SQLite history + guarded OS input${m.json.dryRun!==false?' · dry-run ON':''}${m.json.paired?' · token ok':' · token REQUIRED (401)'}`:`${m.err||'HTTP '+m.status} — desktop: check port 8765 and restart Canopy`},
    {id:'ollama',name:'Ollama',endpoint:customEndpoints.ollama,status:o.ok?'connected':'unreachable',latencyMs:o.ok?o.ms:null,detail:o.ok?`${ollamaModels?.length??0} model(s) served`:`${o.err||'HTTP '+o.status} — start: ollama serve`,models:ollamaModels},
    {id:'lmstudio',name:'LM Studio',endpoint:customEndpoints.lmstudio,status:l.ok?'connected':'unreachable',latencyMs:l.ok?l.ms:null,detail:l.ok?`${lmModels?.length??0} model(s) loaded`:`${l.err||'HTTP '+l.status} — enable server on :1234`,models:lmModels},
    {id:'llama',name:'llama-server (llama.cpp)',endpoint:customEndpoints.llama,status:llamaOk?'connected':'unreachable',latencyMs:llamaOk?c.ms:null,detail:llamaOk?`status: ${c.json?.status} (-ngl GPU offload)`:`${c.err||'HTTP '+c.status} — launch llama-server -m model.gguf -ngl 99 --port 8080`,models:undefined},
  ];
}

/* ───────────── in-flight registry: the kill-switch can abort every live request ───────────── */
const live=new Set<AbortController>();
/** Aborts every in-flight inference / warm-up request. Closing the HTTP connection makes llama-server and Ollama stop generating. */
export function abortAllInference():number{ const n=live.size; live.forEach(c=>{ try{ c.abort(); }catch{} }); live.clear(); return n; }
export function inflightInference():number{ return live.size; }

export interface InferenceResult {
  ok:boolean; text:string; genTokS:number|null; ttftMs:number|null; totalMs:number; tokens:number|null; detail:string;
  ppTokS?:number|null; ppMs?:number|null; promptN?:number|null; cacheN?:number|null; aborted?:boolean;
}
export interface InferenceOpts {
  temperature?:number; systemPrompt?:string; maxTokens?:number; timeoutMs?:number; stream?:boolean;
  model?:string;           // exact backend model id (overrides `model` arg when given)
  slot?:number;            // llama-server id_slot pin (keeps this process's KV prefix in one slot)
  keepAlive?:string;       // Ollama keep_alive (model stays resident = warm)
  imageDataUrl?:string;    // jpeg/png data URL of the captured frame (multimodal models only)
  headers?:Record<string,string>; // e.g. daemon loopback token
  fetchImpl?:(input:string, init?:RequestInit)=>Promise<Response>; // injectable transport (tests)
}

/** llama-server: system prompt goes in the real `system` field; the user text alone goes in `prompt` (no flattening). */
export function buildLlamaBody(prompt:string, opts?:InferenceOpts){
  const sys=opts?.systemPrompt?.trim();
  return {
    prompt, stream: opts?.stream!==false, n_predict: opts?.maxTokens||256, temperature: opts?.temperature ?? 0.2,
    cache_prompt:true, ...(sys?{system:sys}:{}), ...(opts?.slot!=null?{id_slot:opts.slot}:{}),
    ...(opts?.imageDataUrl?{image_data:[opts.imageDataUrl.split(',')[1]||opts.imageDataUrl]}:{}),
  };
}
const sysPart=(sys?:string)=>{ const s=sys?.trim(); return s?`${s}\n\n`:''; };
/** Warm-up: evaluate ONLY the static system prompt (1 token) so the slot's KV already holds it when the real request arrives.
 *  The real request begins with the same `system`, then its own `prompt`; diffs are computed against the system chunk. */
export function buildLlamaWarmBody(systemPrompt:string, slot=0){
  return { prompt:'', system:systemPrompt.trim(), n_predict:1, temperature:0, stream:false, cache_prompt:true, id_slot:slot };
}

/** Build the request for a backend. Exported for tests (payload shape is checked without a network). */
export function buildRequest(endpoint:string, kind:'ollama'|'lmstudio'|'llama', model:string, prompt:string, opts?:InferenceOpts): {url:string; body:any}{
  const temp=opts?.temperature ?? 0.2; const stream=opts?.stream!==false; const sys=opts?.systemPrompt?.trim(); const base=stripSlash(endpoint);
  if(kind==='ollama'){
    return {url:`${base}/api/generate`, body:{model, prompt, ...(sys?{system:sys}:{}), stream, keep_alive:opts?.keepAlive??'30m', options:{temperature:temp, ...(opts?.maxTokens?{num_predict:opts.maxTokens}:{})}, ...(opts?.imageDataUrl?{images:[opts.imageDataUrl.split(',')[1]||opts.imageDataUrl]}:{})}};
  }
  if(kind==='lmstudio'){
    const content=opts?.imageDataUrl?[{type:'text',text:prompt},{type:'image_url',image_url:{url:opts.imageDataUrl}}]:prompt;
    return {url:`${base}/v1/chat/completions`, body:{model, messages:[...(sys?[{role:'system',content:sys}]:[]),{role:'user',content}], stream, temperature:temp, ...(opts?.maxTokens?{max_tokens:opts.maxTokens}:{})}};
  }
  return {url:`${base}/completion`, body:{...buildLlamaBody(prompt,{...opts,stream,temperature:temp}), ...(model?{model}:{})}};
}

function parseLine(line:string, acc:{content:string; timings:any|null; ollamaFinal:any|null; chatUsage:any|null}, kind:string):boolean{
  let s=line.trim(); if(!s) return false;
  if(s.startsWith('data:')) s=s.slice(5).trim();
  if(!s||s==='[DONE]') return false;
  let o:any; try{ o=JSON.parse(s); }catch{ return false; }
  let piece='';
  if(kind==='ollama'){ piece=typeof o.response==='string'?o.response:(typeof o.message?.content==='string'?o.message.content:''); if(o.done) acc.ollamaFinal=o; }
  else if(kind==='lmstudio'){ const ch=o.choices?.[0]; piece=ch?.delta?.content ?? ch?.message?.content ?? ch?.text ?? ''; if(o.usage) acc.chatUsage=o.usage; }
  else { piece=typeof o.content==='string'?o.content:(typeof o.choices?.[0]?.text==='string'?o.choices[0].text:''); if(o.timings) acc.timings=o.timings; }
  if(piece){ acc.content+=piece; return true; }
  return false;
}

export async function runInference(endpoint:string, kind:'ollama'|'lmstudio'|'llama', model:string, prompt:string, opts?:InferenceOpts): Promise<InferenceResult>{
  const t0=performance.now(); let firstTokenAt:number|null=null; let pieces=0; let timedOut=false;
  const ctl=new AbortController(); live.add(ctl);
  const timeoutMs=opts?.timeoutMs ?? 60000;
  const to=setTimeout(()=>{ timedOut=true; ctl.abort(); },timeoutMs);
  const fail=(detail:string,aborted=false):InferenceResult=>({ok:false,text:'',genTokS:null,ttftMs:null,totalMs:Math.round(performance.now()-t0),tokens:null,detail,aborted});
  try{
    const {url, body}=buildRequest(endpoint,kind,opts?.model||model,prompt,opts);
    const doFetch=opts?.fetchImpl ?? ((u:string,i?:RequestInit)=>fetch(u,i));
    const r=await doFetch(url,{method:'POST',signal:ctl.signal,headers:{'Content-Type':'application/json',...(opts?.headers||{})},body:JSON.stringify(body)});
    if(!r.ok) return fail(`HTTP ${r.status} from ${kind}`);
    if(!r.body) return fail('No response body (CORS?)');
    const reader=r.body.getReader(); const dec=new TextDecoder();
    const acc={content:'',timings:null as any,ollamaFinal:null as any,chatUsage:null as any}; let buf='';
    while(true){
      const {done,value}=await reader.read(); if(done) break;
      buf+=dec.decode(value,{stream:true});
      let nl:number;
      while((nl=buf.indexOf('\n'))>=0){
        const line=buf.slice(0,nl); buf=buf.slice(nl+1);
        if(parseLine(line,acc,kind)){ pieces++; if(firstTokenAt===null) firstTokenAt=performance.now(); }
      }
    }
    if(buf.trim()&&parseLine(buf,acc,kind)){ pieces++; if(firstTokenAt===null) firstTokenAt=performance.now(); }
    const totalMs=performance.now()-t0;
    // Prefer the SERVER's own timings (real prompt-processing / generation / KV-cache numbers); fall back to measured chunk rate.
    let genTokS:number|null=null, ppTokS:number|null=null, ppMs:number|null=null, promptN:number|null=null, cacheN:number|null=null, tokens:number|null=pieces||null, src='client-measured chunk rate';
    const t=acc.timings, of=acc.ollamaFinal, cu=acc.chatUsage;
    if(t){ genTokS=typeof t.predicted_per_second==='number'?Math.round(t.predicted_per_second*10)/10:null; promptN=t.prompt_n??null; cacheN=t.cache_n??null; ppMs=typeof t.prompt_ms==='number'?Math.round(t.prompt_ms):null; ppTokS=(promptN!=null&&promptN>=16&&typeof t.prompt_per_second==='number')?Math.round(t.prompt_per_second):null; tokens=t.predicted_n??tokens; src='llama-server timings'; }
    else if(of&&of.eval_count){ genTokS=of.eval_duration?Math.round((of.eval_count/(of.eval_duration/1e9))*10)/10:null; promptN=of.prompt_eval_count??null; if(of.prompt_eval_count&&of.prompt_eval_duration){ ppMs=Math.round(of.prompt_eval_duration/1e6); ppTokS=of.prompt_eval_count>=16?Math.round(of.prompt_eval_count/(of.prompt_eval_duration/1e9)):null; } tokens=of.eval_count; src='Ollama eval timings'; }
    else if(cu){ tokens=cu.completion_tokens??tokens; promptN=cu.prompt_tokens??null; if(cu.completion_tokens&&cu.completion_tokens>0&&totalMs>0) genTokS=Math.round((cu.completion_tokens/(totalMs/1000))*10)/10; src='LM Studio usage'; }
    if(genTokS==null&&pieces>0){ const genMs=firstTokenAt?Math.max(1,totalMs-(firstTokenAt-t0)):totalMs; genTokS=Math.round((pieces/(genMs/1000))*10)/10; }
    return {ok:true,text:acc.content,genTokS,ttftMs:firstTokenAt?Math.round(firstTokenAt-t0):null,totalMs:Math.round(totalMs),tokens,detail:`${tokens??0} tok · ${src}${cacheN!=null?` · KV reuse ${cacheN} cached / ${promptN??'?'} evaluated`:''}`,ppTokS,ppMs,promptN,cacheN};
  }catch(e:any){
    if(e?.name==='AbortError') return fail(timedOut?`Timed out after ${Math.round(timeoutMs/1000)}s`:'Aborted (stop / kill-switch)',!timedOut);
    return fail(`Fetch failed: ${e?.message||e} — backend unreachable or CORS blocked`);
  }finally{ clearTimeout(to); live.delete(ctl); }
}

export interface WarmResult { ok:boolean; promptN:number|null; cacheN:number|null; promptMs:number|null; ms:number; detail:string; }
/** Pre-fill the planner's static system prompt on llama-server (slot 0, cache_prompt) so the first real request skips it. */
export async function warmLlamaPrefix(endpoint:string, systemPrompt:string, slot=0, timeoutMs=25000, model='', headers?:Record<string,string>): Promise<WarmResult>{
  const t0=performance.now(); const ctl=new AbortController(); live.add(ctl); const to=setTimeout(()=>ctl.abort(),timeoutMs);
  const out=(ok:boolean,detail:string,t?:any):WarmResult=>({ok,detail,ms:Math.round(performance.now()-t0),promptN:t?.prompt_n??null,cacheN:t?.cache_n??null,promptMs:typeof t?.prompt_ms==='number'?Math.round(t.prompt_ms):null});
  try{
    if(!systemPrompt.trim()) return out(false,'Empty system prompt — nothing to warm');
    const body={...buildLlamaWarmBody(systemPrompt,slot), ...(model?{model}:{})};
    const r=await fetch(`${stripSlash(endpoint)}/completion`,{method:'POST',signal:ctl.signal,headers:{'Content-Type':'application/json',...(headers||{})},body:JSON.stringify(body)});
    if(!r.ok) return out(false,`HTTP ${r.status} from llama-server /completion`);
    const j:any=await r.json().catch(()=>null); const t=j?.timings;
    if(!t) return out(true,'Warm request accepted (server returned no timings)');
    return out(true,`prefix ${t.cache_n>0?'already warm':'prefilled'}: ${t.prompt_n} evaluated + ${t.cache_n} cached in ${Math.round(t.prompt_ms)} ms (slot ${slot})`,t);
  }catch(e:any){ return out(false,e?.name==='AbortError'?'Warm-up aborted':`Warm-up failed: ${e?.message||e}`); }
  finally{ clearTimeout(to); live.delete(ctl); }
}
export { sysPart };
