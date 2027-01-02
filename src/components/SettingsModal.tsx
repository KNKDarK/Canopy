import {useState} from 'react';
import {X, User, SlidersHorizontal, Keyboard, MonitorCog, Link2, Code2, Mic, Brain, ScanEye, Route, FileText, ShieldCheck, Cpu, Download, Pause, Play, Square, BadgeCheck, AlertTriangle, CheckCircle2, KeyRound, Trash2} from 'lucide-react';
import {CATALOG, hfResolveUrl, compatForVram, type GgufModel} from '../lib/catalog';
import {maskToken} from '../lib/core';
import {PROCESS_META, metaOf, providerLabel, renderTemplate, unknownTemplateVars, templateVarsUsed, assignmentSummary, cloneDefaults, DEFAULT_PROCESSES, type ProcessId, type ProcessAiConfig, type AiProvider} from '../lib/processAi';
import {RotateCcw, Wand2, GitBranch, Thermometer, PictureInPicture2} from 'lucide-react';
import {windowsExStyle, describeExStyle, linuxOverlayPlan, overlayHostConfig, WS_EX, stateLabel, type BubbleConfig, type BubbleState, type Edge} from '../lib/bubble';

export interface CanopySettings {
  profileName:string; profileEmail:string; org:string;
  confirmTranscript:boolean; uiSounds:boolean; startOnBoot:boolean; closeToTray:boolean;
  pttKey:string; killKey:string;
  dryRunDefault:boolean; autoApproveRules:string; confirmMultiStep:boolean;
  daemonToken:string; ollama:string; lmstudio:string; llama:string; daemon:string; daemonDryRun:boolean; daemonAutoPair:boolean;
  rawLogs:boolean; showJsonSchema:boolean; verboseProbe:boolean;
  sttEngine:'whisper'|'browser'; whisperModel:string; sttLanguage:string; ptConfirmed:boolean;
  activeModelId:string; vramBudgetGB:number; ngl:string;
  visionFps:number; visionMaxPx:number; overlayFullRes:boolean; adaptiveFps:boolean;
  fastPath:boolean; fastPathMs:number; llmOnlyMultiStep:boolean;
  docsEnabled:boolean; docChunk:number; docOcr:boolean;
  retentionDays:number; hfKeychain:boolean; telemetryOptIn:boolean;
  // Per-process AI assignments — each process can use its OWN provider/model/prompt
  processes: Record<ProcessId, ProcessAiConfig>;
  visionMode:'describe'|'targets'|'ocr'|'both';
  routerThreshold:number;        // min confidence for router AI verdict to be trusted
  docsMode:'summarize'|'extract'|'qa'|'facts';
  docEmbeddingModel:string;
}
export const DEFAULT_SETTINGS: CanopySettings = {
  profileName:'KNKDarK', profileEmail:'local@canopy', org:'Canopy Local',
  confirmTranscript:true, uiSounds:false, startOnBoot:false, closeToTray:true,
  pttKey:'Alt+Space', killKey:'Ctrl+Alt+Shift+X',
  dryRunDefault:true, autoApproveRules:'', confirmMultiStep:true,
  daemonToken:'', ollama:'http://127.0.0.1:11434', lmstudio:'http://127.0.0.1:1234', llama:'http://127.0.0.1:8080', daemon:'http://127.0.0.1:8765', daemonDryRun:true, daemonAutoPair:false,
  rawLogs:false, showJsonSchema:true, verboseProbe:false,
  sttEngine:'browser', whisperModel:'whisper.cpp tiny.en (75 MB)', sttLanguage:'en-US', ptConfirmed:true,
  activeModelId:'qwen35-4b', vramBudgetGB:4, ngl:'auto (-ngl 99 → CPU fallback)',
  visionFps:2, visionMaxPx:640, overlayFullRes:true, adaptiveFps:true,
  fastPath:true, fastPathMs:50, llmOnlyMultiStep:true,
  docsEnabled:true, docChunk:1200, docOcr:false,
  retentionDays:30, hfKeychain:true, telemetryOptIn:false,
  processes: cloneDefaults(), visionMode:'both', routerThreshold:0.6, docsMode:'summarize', docEmbeddingModel:'nomic-embed-text (daemon)',
};

const GROUPS:{group:string; items:{id:string;label:string;icon:any;hint?:string}[]}[]=[
  {group:'Account', items:[
    {id:'profile',label:'Profile',icon:User},{id:'preferences',label:'Preferences',icon:SlidersHorizontal},{id:'shortcuts',label:'Shortcuts',icon:Keyboard,hint:'PTT + Kill-Switch'},
  ]},
  {group:'Desktop Agent', items:[
    {id:'general',label:'General',icon:MonitorCog,hint:'--dry-run default'},{id:'daemon',label:'Daemon & Pairing',icon:Link2},{id:'overlay',label:'Overlay Bubble',icon:PictureInPicture2},{id:'developer',label:'Developer',icon:Code2,hint:'Raw logs / JSON'},
  ]},
  {group:'AI Models', items:[
    {id:'procmatrix',label:'Process Routing',icon:GitBranch,hint:'5 AIs'},{id:'stt',label:'Speech to Text',icon:Mic,hint:'own AI'},{id:'llm',label:'Language Model',icon:Brain,hint:'HF GGUF ≤4 GB'},{id:'vision',label:'Vision & Screen Guide',icon:ScanEye,hint:'own AI · 1–3 FPS'},{id:'router',label:'AI Router & Processing',icon:Route,hint:'own AI'},    {id:'docs',label:'Document Processing',icon:FileText,hint:'Coming with daemon'},
  ]},
  {group:'System', items:[
    {id:'privacy',label:'Privacy & Data',icon:ShieldCheck},{id:'system',label:'System',icon:Cpu,hint:'Hardware probe'},
  ]},
];

function Toggle({on,set,label,desc,disabled=false}:{on:boolean;set:(v:boolean)=>void;label:string;desc?:string;disabled?:boolean}){
  return <div className="flex items-start justify-between gap-4 py-2.5 border-b border-slate-800/70 last:border-0">
    <div><div className="text-sm text-slate-200">{label}</div>{desc&&<div className="text-xs text-slate-500 mt-0.5 leading-relaxed">{desc}</div>}</div>
    <button disabled={disabled} role="switch" aria-checked={on} aria-label={label} onClick={()=>set(!on)} className={`shrink-0 w-10 h-[22px] rounded-full transition-colors relative disabled:opacity-50 disabled:cursor-wait ${on?'bg-emerald-500':'bg-slate-700'}`}><span className={`absolute top-[3px] w-4 h-4 bg-white rounded-full transition-all ${on?'left-[21px]':'left-[3px]'}`}/></button>
  </div>;
}
function Field({label,hint,children}:{label:string;hint?:string;children:any}){
  return <label className="block py-2.5 border-b border-slate-800/70 last:border-0"><span className="text-sm text-slate-200 block">{label}</span>{hint&&<span className="text-xs text-slate-500 block mt-0.5">{hint}</span>}<span className="block mt-2">{children}</span></label>;
}
const inp="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-100 outline-none focus:border-emerald-500/60";
const sel=inp;

/** Full per-process AI control: provider, model, endpoint, sampling, fallback, and BOTH prompts. */
function ProcessAiPanel({proc,s,set,backendProbe,onTestProcess}:{proc:ProcessId; s:CanopySettings; set:(patch:Partial<CanopySettings>)=>void; backendProbe:any[]; onTestProcess?:(proc:ProcessId,cfg:ProcessAiConfig)=>Promise<string>}){
  const meta=metaOf(proc); const cfg=s.processes?.[proc]||DEFAULT_PROCESSES[proc];
  const [testOut,setTestOut]=useState(''); const [testing,setTesting]=useState(false); const [showPreview,setShowPreview]=useState(false);
  const setCfg=(patch:Partial<ProcessAiConfig>)=>set({processes:{...s.processes,[proc]:{...cfg,...patch}}});
  const catalogName=CATALOG.find(m=>m.id===cfg.modelId)?.name||cfg.modelId;
  const discovered=[...new Set((backendProbe||[]).flatMap((b:any)=>b.models||[]))] as string[];
  const epHint = cfg.endpointOverride || (cfg.provider==='ollama'?s.ollama:cfg.provider==='lmstudio'?s.lmstudio:cfg.provider==='llama'?s.llama:cfg.provider==='inherit'?'Follows main Language Model backend':'—');
  const unknown=[...unknownTemplateVars(cfg.systemPrompt,meta.variables),...unknownTemplateVars(cfg.userTemplate,meta.variables)];
  const warnings:string[]=[];
  if(unknown.length) warnings.push(`Unknown template variables: ${[...new Set(unknown)].map(v=>'{{'+v+'}}').join(', ')} — they render empty.`);
  if(!cfg.systemPrompt.trim()) warnings.push('System prompt is empty.');
  if(!cfg.userTemplate.trim()) warnings.push('User prompt template is empty.');
  if(meta.jsonCritical && cfg.temperature>0.4) warnings.push(`Temperature ${cfg.temperature} is high for JSON output — router/planner/vision AIs work best at 0–0.3.`);
  if(meta.multimodal && cfg.modelId!=='gemma3-4b' && cfg.provider!=='inherit' && !cfg.customModel) warnings.push('Vision works best with a multimodal model (catalog: Gemma 3 4B IT). Text-only models will only receive the prompt + frame metadata.');
  const runTest=async()=>{
    setTesting(true); setTestOut('');
    try{ const out=onTestProcess?await onTestProcess(proc,cfg):`[prompt preview]\nSYSTEM: ${renderTemplate(cfg.systemPrompt,meta.sampleVars)}\n\nUSER: ${renderTemplate(cfg.userTemplate,meta.sampleVars)}`; setTestOut(out); }
    catch(e:any){ setTestOut(`Test failed: ${e?.message||e}`); }
    setTesting(false);
  };
  return <div className="mt-4 border border-cyan-800/50 bg-cyan-950/10 rounded-2xl p-4">
    <div className="flex items-center gap-2">
      <Wand2 size={16} className="text-cyan-300"/>
      <div className="flex-1 min-w-0"><div className="text-sm font-semibold text-white">{meta.label}</div><div className="text-[11px] text-cyan-200/70 mono truncate">{assignmentSummary(proc,cfg,catalogName,epHint)}</div></div>
      <span className={`text-[9px] font-bold rounded px-1.5 py-0.5 ${cfg.provider==='inherit'?'bg-slate-700 text-slate-300':'bg-cyan-700/40 text-cyan-200'}`}>{cfg.provider==='inherit'?'INHERITS MAIN':'DEDICATED AI'}</span>
    </div>
    <p className="text-[11px] text-slate-400 leading-relaxed mt-2">{meta.description}</p>
    <Toggle on={cfg.enabled} set={v=>setCfg({enabled:v})} label={`Enable ${meta.short} AI`} desc="Off = this process skips its AI entirely (deterministic/local only, fail-closed)."/>
    <Field label="AI provider / backend" hint={`Effective endpoint: ${epHint}`}>
      <select className={sel} value={cfg.provider} onChange={e=>setCfg({provider:e.target.value as AiProvider})}>
        <option value="inherit">Use main Language Model (inherit)</option>
        <option value="ollama">Ollama — own endpoint + model</option>
        <option value="lmstudio">LM Studio — own endpoint + model</option>
        <option value="llama">llama-server (llama.cpp) — own endpoint + model</option>
        <option value="browser">Browser built-in (no LLM — template preview)</option>
        <option value="whisper">Local Whisper / browser STT (no LLM)</option>
        <option value="none">Disabled — no AI for this process</option>
      </select>
    </Field>
    <div className="grid grid-cols-2 gap-3">
      <Field label={`${meta.short} model (HF catalog)`}>
        <select className={sel} value={catalogName&&CATALOG.some(m=>m.id===cfg.modelId)?cfg.modelId:''} onChange={e=>{ const v=e.target.value; if(v.startsWith('be:')) setCfg({customModel:v.slice(3),modelId:'custom'}); else if(CATALOG.some(m=>m.id===v)) setCfg({modelId:v,customModel:''}); }}>
          <option value="" disabled>Catalog model…</option>
          {CATALOG.map(m=><option key={m.id} value={m.id}>{m.name} · {m.quant} · {m.sizeGB}GB{m.gated?' · gated':''}</option>)}
          {discovered.length>0&&<optgroup label="Served by a connected backend now">
            {discovered.map((n:string)=><option key={n} value={`be:${n}`}>{n}</option>)}
          </optgroup>}
        </select>
      </Field>
      <Field label="Backend model name (overrides catalog)" hint="Exact id your Ollama/LM Studio/llama-server serves, e.g. llama3.2, qwen2.5:7b, gemma3:4b">
        <input className={inp} value={cfg.customModel} onChange={e=>setCfg({customModel:e.target.value, modelId:e.target.value?'custom':cfg.modelId})} placeholder="custom model id (blank = catalog/main)"/>
      </Field>
    </div>
    {discovered.length>0&&<div className="flex flex-wrap gap-1.5 -mt-1 mb-1">{discovered.map((n:string)=><button key={n} onClick={()=>setCfg({customModel:n,modelId:'custom'})} className={`text-[10px] mono rounded-full px-2 py-1 border ${cfg.customModel===n?'bg-cyan-600/30 border-cyan-500 text-cyan-100':'bg-slate-800 border-slate-700 text-slate-400 hover:bg-slate-700'}`}>{n}</button>)}</div>}
    <Field label="Endpoint override" hint="Blank = global endpoint from Daemon & Pairing for the chosen provider.">
      <input className={inp} value={cfg.endpointOverride} onChange={e=>setCfg({endpointOverride:e.target.value})} placeholder={epHint==='—'?'':epHint}/>
    </Field>
    <div className="grid grid-cols-3 gap-3">
      <Field label={`Temperature ${cfg.temperature}`}><input type="range" min={0} max={1} step={0.05} value={cfg.temperature} onChange={e=>setCfg({temperature:+e.target.value})} className="w-full"/><input type="number" min={0} max={1} step={0.05} value={cfg.temperature} onChange={e=>setCfg({temperature:Math.max(0,Math.min(1,+e.target.value||0))})} className={inp}/></Field>
      <Field label="Max output tokens"><input type="number" min={32} max={8192} step={32} value={cfg.maxTokens} onChange={e=>setCfg({maxTokens:Math.max(32,+e.target.value||32)})} className={inp}/></Field>
      <Field label="Timeout (seconds)"><input type="number" min={3} max={300} value={cfg.timeoutSec} onChange={e=>setCfg({timeoutSec:Math.max(3,+e.target.value||3)})} className={inp}/></Field>
    </div>
    <div className="grid grid-cols-2 gap-x-4">
      <Toggle on={cfg.streaming} set={v=>setCfg({streaming:v})} label="Stream output" desc="Token-by-token where the backend supports it (TTFT/Gen telemetry)."/>
      <Field label="Fallback if this AI fails"><span className="flex items-center gap-1.5"><GitBranch size={13} className="text-slate-500 shrink-0"/><select className={sel} value={cfg.fallbackProvider} onChange={e=>setCfg({fallbackProvider:e.target.value as AiProvider})}><option value="none">None — fail closed</option><option value="inherit">Main Language Model</option><option value="ollama">Ollama</option><option value="lmstudio">LM Studio</option><option value="llama">llama-server</option></select></span></Field>
    </div>
    <Field label="System prompt — this process only" hint="Sent as the system role/message to THIS process's AI. Independent of every other process.">
      <textarea className={inp+' mono text-[12px] leading-relaxed'} rows={4} value={cfg.systemPrompt} onChange={e=>setCfg({systemPrompt:e.target.value})}/>
    </Field>
    <Field label="User prompt template — this process only" hint="Variables are substituted at run time. Click a variable to insert it.">
      <textarea className={inp+' mono text-[12px] leading-relaxed'} rows={4} value={cfg.userTemplate} onChange={e=>setCfg({userTemplate:e.target.value})}/>
      <span className="flex flex-wrap gap-1.5 mt-2">
        {meta.variables.map(v=><button key={v} onClick={()=>setCfg({userTemplate:cfg.userTemplate+`{{${v}}}`})} className="text-[10px] mono bg-slate-800 hover:bg-cyan-900 border border-slate-700 rounded-full px-2 py-1 text-cyan-200">{`{{${v}}}`}</button>)}
        <span className="text-[10px] text-slate-600 self-center">used: {templateVarsUsed(cfg.userTemplate).join(', ')||'—'}</span>
      </span>
    </Field>
    {warnings.map(w=><div key={w} className="text-[11px] text-amber-300 bg-amber-950/30 border border-amber-800/50 rounded-lg px-3 py-2 mt-2">{w}</div>)}
    <div className="flex flex-wrap gap-2 mt-3">
      <button disabled={testing||!cfg.enabled} onClick={runTest} className="text-xs bg-cyan-700 hover:bg-cyan-600 disabled:opacity-40 text-white px-3 py-1.5 rounded-lg flex items-center gap-1.5"><Play size={13}/>{testing?`Testing ${meta.short} AI…`:`Test ${meta.short} AI with its prompt`}</button>
      <button onClick={()=>setShowPreview(v=>!v)} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg">Preview rendered prompt</button>
      <button onClick={()=>setCfg({systemPrompt:DEFAULT_PROCESSES[proc].systemPrompt,userTemplate:DEFAULT_PROCESSES[proc].userTemplate})} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg flex items-center gap-1.5"><RotateCcw size={13}/> Restore default prompt</button>
    </div>
    {showPreview&&<pre className="mt-2 bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[11px] mono text-slate-300 whitespace-pre-wrap max-h-44 overflow-auto">{`SYSTEM:\n${renderTemplate(cfg.systemPrompt,meta.sampleVars)}\n\nUSER:\n${renderTemplate(cfg.userTemplate,meta.sampleVars)}`}</pre>}
    {testOut&&<pre className="mt-2 bg-slate-950 border border-cyan-900/60 rounded-lg p-2.5 text-[11px] mono text-cyan-100/90 whitespace-pre-wrap max-h-52 overflow-auto">{testOut}</pre>}
    <div className="flex items-center gap-1.5 text-[10px] text-slate-600 mt-2"><Thermometer size={11}/> Sampling is per-process: changing this temperature never affects other processes.</div>
  </div>;
}

function HashBadge({st,msg}:{st:'hashing'|'verified'|'mismatch'|'unverified';msg?:string}){ const c=st==='verified'?'bg-emerald-900/40 text-emerald-300 border-emerald-700/50':st==='mismatch'?'bg-red-900/50 text-red-200 border-red-700/60':st==='hashing'?'bg-cyan-900/40 text-cyan-200 border-cyan-700/50':'bg-slate-800 text-slate-400 border-slate-700'; const t=st==='verified'?'Verified':st==='mismatch'?'Mismatch':st==='hashing'?'Hashing…':'Unverified'; return <span title={msg} className={`text-[10px] font-semibold rounded px-1.5 py-0.5 border ${c}`}>SHA-256 {t}</span>; }
const BUBBLE_STATES:{id:BubbleState;label:string;desc:string}[]=[
  {id:'idle',label:'idle',desc:'minimal edge pill (kill banner shows briefly after a kill)'},
  {id:'listening',label:'listening',desc:'peak-hold mic waveform'},
  {id:'planning',label:'planning',desc:'router / planner running'},
  {id:'awaiting_approval',label:'awaiting_approval',desc:'expands: summary + risk + Approve / Stop'},
  {id:'halted',label:'error / stopped',desc:'message + Dismiss (auto-clears in 12 s)'},
];
function OverlayPane({b,setBubble,bubbleState,hostConnected,hostInfo,warmInfo,onWarmNow,onReset,os,llamaConnected,native}:{b:BubbleConfig;setBubble:(x:Partial<BubbleConfig>)=>void;bubbleState:BubbleState;hostConnected:boolean;hostInfo:any;warmInfo:string;onWarmNow:()=>void;onReset:()=>void;os?:string;llamaConnected:boolean;native?:boolean}){
  const exOver=windowsExStyle({clickThrough:false}); const exOut=windowsExStyle({clickThrough:true});
  const x11=linuxOverlayPlan({XDG_SESSION_TYPE:'x11'}); const wl=linuxOverlayPlan({XDG_SESSION_TYPE:'wayland'});
  const hex=(n:number)=>'0x'+n.toString(16).padStart(8,'0').toUpperCase();
  const rows:[string,number,string][]=[
    ['WS_EX_TOPMOST',WS_EX.TOPMOST,'stays above normal windows'],
    ['WS_EX_TOOLWINDOW',WS_EX.TOOLWINDOW,'no taskbar button / Alt+Tab entry'],
    ['WS_EX_NOACTIVATE',WS_EX.NOACTIVATE,'clicking it never takes focus from the foreground app'],
    ['WS_EX_LAYERED',WS_EX.LAYERED,'per-pixel transparency (required for click-through)'],
    ['WS_EX_TRANSPARENT',WS_EX.TRANSPARENT,'mouse passes through — set ONLY while the cursor is outside the pill hit-box'],
  ];
  const download=()=>{ const blob=new Blob([JSON.stringify(overlayHostConfig(b),null,2)],{type:'application/json'}); const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download='canopy-overlay.json'; a.click(); };
  return <div>
    <h3 className="text-base font-semibold text-white">Overlay Bubble</h3>
    <p className="text-xs text-slate-500 mt-1 leading-relaxed">{native?'Off by default. Turning it on creates a second transparent, always-on-top Tauri window only when needed; the Windows/X11 margin is click-through outside the pill. Wayland falls back to an in-app reserved rail.':'In browser/developer mode the bubble uses a reserved edge rail that pushes content aside instead of covering the Practice Canvas.'}</p>
    <Toggle on={b.enabled} set={v=>setBubble({enabled:v})} label="Show overlay bubble" desc="Off = no rail, no window. Push-to-talk and the kill-switch keep working from the keyboard and the dock."/>
    <div className="text-[11px] text-slate-500 bg-slate-900 border border-slate-800 rounded-lg p-2.5 mb-1">State readout only — the bubble is a status display, not a simulation control.</div>
    <Field label="Docked edge" hint="Drag the bubble's grip to any edge — it snaps and the position is saved locally.">
      <span className="flex gap-1.5">{(['left','right','top','bottom'] as Edge[]).map(e=><button key={e} onClick={()=>setBubble({edge:e})} className={`flex-1 text-xs capitalize py-1.5 rounded-lg border ${b.edge===e?'bg-emerald-600 border-emerald-500 text-white':'bg-slate-800 border-slate-700 hover:bg-slate-700'}`}>{e}</button>)}</span>
    </Field>
    <Field label={`Position along edge — ${Math.round(b.offset*100)}%`}>
      <span className="flex items-center gap-3"><input type="range" min={0} max={1} step={0.01} value={b.offset} onChange={e=>setBubble({offset:+e.target.value})} className="flex-1"/><button onClick={onReset} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1.5 rounded-lg flex items-center gap-1"><RotateCcw size={12}/> Reset</button></span>
    </Field>
    <Field label="Auto-dock after idle (seconds)" hint="Collapses to a thin edge sliver after this long with no activity (default 15; 0 = never). Hover, listening, planning and approvals wake it."><input type="number" min={0} max={600} className={inp} value={b.autoDockSec} onChange={e=>setBubble({autoDockSec:+e.target.value})}/></Field>
    <Toggle on={b.autoHideFullscreen} set={v=>setBubble({autoHideFullscreen:v})} label="Auto-hide during fullscreen apps / games" desc="The native Windows host checks SHQueryUserNotificationState; on Linux, fullscreen detection is limited to Canopy's own page. A pending approval remains pending while the bubble is hidden."/>
    <Toggle on={b.warmPrefix} set={v=>setBubble({warmPrefix:v})} label="Warm KV / prompt prefix on llama-server" desc="Pre-fills the planner's static system prompt (slot 0, cache_prompt) when llama-server pairs and when push-to-talk is pressed, so the first plan skips it. Real reuse is reported from the server's own timings.cache_n."/>
    <div className="mt-1 mb-2 text-[11px] bg-slate-900 border border-slate-800 rounded-lg p-2.5 flex items-center gap-2 flex-wrap">
      <span className={warmInfo?'text-amber-300':'text-slate-500'}>{warmInfo||(llamaConnected?'Not warmed yet.':'No llama-server paired — Ollama/LM Studio manage their own cache (Ollama keep_alive is set to 30m).')}</span>
      <button disabled={!llamaConnected||!b.warmPrefix} onClick={onWarmNow} className="ml-auto text-[11px] bg-slate-800 hover:bg-slate-700 disabled:opacity-40 border border-slate-700 px-2 py-1 rounded-lg">Warm now</button>
    </div>
    <div className="text-[11px] text-slate-500 mono bg-slate-950 border border-slate-800 rounded-lg p-2.5 mb-3">llama-server -m model.gguf -ngl 99 --port 8080 <span className="text-cyan-300">--cache-reuse 256</span>   # prompt-prefix reuse: keep the system prompt FIRST and static</div>

    <div className="text-sm text-slate-200 mt-2">State machine (readout)</div>
    <div className="mt-2 grid grid-cols-5 gap-1.5">{BUBBLE_STATES.map(s=>{const act=s.id===bubbleState; return <div key={s.id} className={`rounded-lg border px-2 py-2 text-center ${act?'border-emerald-500 bg-emerald-900/25':'border-slate-800 bg-slate-900'}`}><div className={`text-[11px] font-semibold ${act?'text-emerald-200':'text-slate-300'}`}>{s.label}</div><div className="text-[9px] text-slate-500 mt-1 leading-tight">{s.desc}</div></div>;})}</div>
    <div className="text-[11px] text-slate-500 mt-1.5">Now: <b className="text-slate-300">{stateLabel({state:bubbleState,haltKind:null})}</b>. Approve / Stop buttons never take keyboard focus. Kill (<span className="mono">Ctrl+Alt+Shift+X</span>) works from every state.</div>

    <div className={`mt-4 rounded-xl border p-3 text-xs ${hostConnected?'border-emerald-700/50 bg-emerald-950/20':'border-slate-800 bg-slate-900'}`}>
      <div className="flex items-center gap-2"><span className={`w-2 h-2 rounded-full ${hostConnected?'bg-emerald-400':'bg-slate-600'}`}/><b className="text-slate-100">Native overlay: {hostConnected?(hostInfo?.overlayAvailable===false?'in-app rail fallback':'ready (opt-in)'):'browser rail only'}</b>{os&&<span className="ml-auto text-slate-500">detected OS: {os}</span>}</div>
      {hostConnected?<div className="mt-1.5 space-y-1 text-slate-400">
        <div>Applied ex-style: <span className="mono text-emerald-300">{hostInfo?.exStyle||'n/a on this OS'}</span></div>
        {(hostInfo?.diagnostics||[]).map((d:string)=><div key={d} className="text-amber-300">⚠ {d}</div>)}
        <div>Fullscreen app: <b className="text-slate-200">{hostInfo?.fullscreenApp==null?'unknown':hostInfo.fullscreenApp?'yes — bubble hidden':'no'}</b></div>
      </div>:<p className="mt-1.5 text-slate-500 leading-relaxed">Browser/developer mode uses the in-app rail. Install the Tauri desktop app for an optional OS overlay window.</p>}
    </div>

    <div className="text-sm text-slate-200 mt-4">Windows window flags</div>
    <div className="mt-2 rounded-xl border border-slate-800 overflow-hidden">
      {rows.map(([n,v,d],i)=><div key={n} className={`flex items-center gap-2 px-3 py-1.5 text-[11px] ${i%2?'bg-slate-900/50':'bg-slate-900'}`}><span className="mono text-cyan-300 w-[150px] shrink-0">{n}</span><span className="mono text-slate-500 w-[84px] shrink-0">{hex(v)}</span><span className="text-slate-400">{d}</span></div>)}
      <div className="px-3 py-2 text-[11px] bg-slate-950 border-t border-slate-800 text-slate-400">Over the pill: <span className="mono text-emerald-300">{hex(exOver)}</span> ({describeExStyle(exOver).map(x=>x.replace('WS_EX_','')).join(' | ')}) · Outside the pill: <span className="mono text-emerald-300">{hex(exOut)}</span> (+TRANSPARENT | LAYERED)</div>
    </div>
    <div className="text-sm text-slate-200 mt-4">Linux window flags</div>
    <div className="mt-2 rounded-xl border border-slate-800 bg-slate-900 p-3 text-[11px] space-y-1.5">
      <div className="mono text-slate-300">{'{ alwaysOnTop: true, focusable: false, skipTaskbar: true, frame: false, transparent: true }'}</div>
      <div className="text-emerald-300">X11 — placement reliable: {String(x11.placementReliable)}. {x11.diagnostics[0]}</div>
      {wl.diagnostics.map(d=><div key={d} className="text-amber-300">Wayland — {d}</div>)}
    </div>
    <button onClick={download} className="mt-4 text-xs bg-cyan-700 hover:bg-cyan-600 text-white px-3 py-1.5 rounded-lg">Download overlay geometry reference (JSON)</button>
  </div>;
}

interface Props{
  open:boolean; onClose:()=>void; s:CanopySettings; set:(patch:Partial<CanopySettings>)=>void;
  bubble:BubbleConfig; setBubble:(x:Partial<BubbleConfig>)=>void; bubbleState:BubbleState; hostConnected:boolean; hostInfo:any; warmInfo:string; onWarmNow:()=>void; onResetBubble:()=>void;
  hfTokenInput:string; setHfTokenInput:(v:string)=>void; hfUser:any; hfBusy:boolean;
  onHfConnect:()=>void; onHfDisconnect:()=>void;
  downloads:Record<string,{pct:number;state:string;received:number;sha?:string;error?:string;resume?:'resumed'|'restarted'|'fresh';hashState?:'hashing'|'verified'|'mismatch'|'unverified';hashMsg?:string}>;
  onDownload:(m:GgufModel)=>void; onPauseDownload:(id:string)=>void; onResumeDownload:(m:GgufModel)=>void; onCancelDownload:(id:string)=>void; onVerifySha:(m:GgufModel)=>void;
  hw:any; bench:any; onReprobe:()=>void; tests:any[]; onRunTests:()=>void; backendProbe:any[];
  daemonPaired:boolean; onPairDaemon:()=>void; daemonStatus?:{connected:boolean; version?:string; paired?:boolean; realInput?:boolean}; onDaemonSettings?:(patch:{dryRun?:boolean; retentionDays?:number; rules?:string[]})=>void;
  onTestProcess?:(proc:ProcessId,cfg:ProcessAiConfig)=>Promise<string>;
  onClearHistory?:()=>void; daemonTokenMem?:boolean; initialTab?:string; onTab?:(tab:string)=>void;
  linkedPath?:string;
  /** Tauri desktop app: native autostart + auto-paired daemon. Absent/false in the browser build. */
  native?:boolean; autostartEnabled?:boolean; autostartBusy?:boolean; onSetAutostart?:(v:boolean)=>void; onSetDryRun?:(v:boolean)=>void;
}

export default function SettingsModal(p:Props){
  const [tabState,setTabState]=useState(p.initialTab||'procmatrix');
  const tab=p.open?(p.initialTab||tabState):tabState;
  const setTab=(t:string)=>{ setTabState(t); p.onTab?.(t); };
  if(!p.open) return null;
  const s=p.s;
  const activeModel=CATALOG.find(m=>m.id===s.activeModelId)||CATALOG[0];

  const renderBody=()=>{
    switch(tab){
      case 'profile': return <div>
        <h3 className="text-base font-semibold text-white">Profile</h3><p className="text-xs text-slate-500 mt-1">Local identity only — Canopy has no cloud account. This name labels history entries.</p>
        <Field label="Display name"><input className={inp} value={s.profileName} onChange={e=>p.set({profileName:e.target.value})}/></Field>
        <Field label="Local identifier" hint="Never sent to Hugging Face or anywhere else"><input className={inp} value={s.profileEmail} onChange={e=>p.set({profileEmail:e.target.value})}/></Field>
        <Field label="Workspace / organisation"><input className={inp} value={s.org} onChange={e=>p.set({org:e.target.value})}/></Field>
        <div className="mt-4 flex items-center gap-3 bg-slate-900 border border-slate-800 rounded-xl p-3"><div className="w-10 h-10 rounded-full bg-gradient-to-br from-emerald-400 to-cyan-600 flex items-center justify-center font-bold text-white">{s.profileName.slice(0,2).toUpperCase()}</div><div><div className="text-sm font-medium">{s.profileName}</div><div className="text-xs text-slate-500">{p.daemonPaired?'Backend connected':'Backend not connected'} · {p.daemonStatus?.connected&&p.daemonStatus.paired?'Daemon paired':'Daemon not paired'} · HF: {p.hfUser?maskToken(p.hfUser.name||'')||'connected':'not connected'}</div></div></div>
      </div>;
      case 'preferences': return <div>
        <h3 className="text-base font-semibold text-white">Preferences</h3>
        <Toggle on={s.confirmTranscript} set={v=>p.set({confirmTranscript:v})} label="Confirm transcript before sending" desc="Push-to-talk transcript appears in the dock input for editing before dispatch."/>
        <Toggle on={s.ptConfirmed} set={v=>p.set({ptConfirmed:v})} label="Push-to-talk transcript confirmation" desc="Required for voice commands. Off = voice text is staged, never auto-executed."/>
        <Toggle on={s.uiSounds} set={v=>p.set({uiSounds:v})} label="UI sounds" desc="Short WebAudio tick on approve and kill. Off by default."/>
        {p.native?<>
          <Toggle on={!!p.autostartEnabled} disabled={!!p.autostartBusy} set={v=>p.onSetAutostart?.(v)} label="Start Canopy on boot" desc="Registers a native autostart entry (Windows Run key / Linux .desktop autostart). The daemon starts automatically with Canopy, never as a separate boot service."/>
          <Toggle on={s.closeToTray} set={v=>p.set({closeToTray:v})} label="Close to system tray" desc="On: the window's close button hides it, leaving the daemon and global kill-switch active. Off: close quits and cleanly stops the daemon. Tray › Quit always quits."/>
        </>:
        <div className="flex items-start justify-between gap-4 py-2.5 border-b border-slate-800/70">
          <div><div className="text-sm text-slate-200">Start daemon on boot</div><div className="text-xs text-slate-500 mt-0.5 leading-relaxed">Not supported: a web page cannot register a boot entry. Install the Canopy desktop app (Tauri) for native autostart, or start the daemon yourself (<span className="mono">node daemon/index.mjs</span>).</div></div>
          <button disabled className="shrink-0 text-[10px] font-semibold px-2 py-1 rounded-md border border-slate-700 text-slate-500 cursor-not-allowed" title="Requires the Canopy desktop app (Tauri) — not available in a browser">Requires Desktop App</button>
        </div>}
      </div>;
      case 'shortcuts': return <div>
        <h3 className="text-base font-semibold text-white">Shortcuts</h3><p className="text-xs text-slate-500 mt-1">{p.native?'Tauri registers the kill-switch and your push-to-talk key as OS-global shortcuts even when Canopy is unfocused or minimized. Windows reserves Alt+Space for the system menu; choose another combo if registration fails.':'In browser/developer mode shortcuts work only while the page is focused. Install Canopy for OS-global shortcuts.'}</p>
        <Field label="Push-to-talk" hint="Press the combo you want (while Settings › Shortcuts is open). The native host registers it globally; Windows may reserve Alt+Space."><div className="flex gap-2"><input className={inp} value={s.pttKey} readOnly onKeyDown={e=>{ const k=e.key===' '?'Space':e.key.length===1?e.key.toUpperCase():e.key; if(e.key==='Tab') return; e.preventDefault(); const c2=[e.ctrlKey?'Ctrl':null,e.altKey?'Alt':null,e.shiftKey?'Shift':null,e.metaKey?'Meta':null,k].filter(Boolean).join('+'); p.set({pttKey:c2}); }}/><button type="button" onClick={()=>p.set({pttKey:'Alt+Space'})} className="text-xs bg-slate-800 border border-slate-700 hover:bg-slate-700 rounded-lg px-2.5 shrink-0">Reset</button></div></Field>
        <Field label="Emergency kill-switch" hint="Cancels queue, releases stuck modifiers, kills in-flight inference. Cannot be unbound."><input className={inp} value={s.killKey} readOnly/></Field>
        {p.hostInfo?.hotkeys&&<div className="mt-2 text-[11px] text-slate-500">OS shortcuts: push-to-talk <b className={p.hostInfo.hotkeys.ptt?'text-emerald-300':'text-amber-300'}>{p.hostInfo.hotkeys.ptt?'registered':'NOT registered'}</b> · kill-switch <b className={p.hostInfo.hotkeys.kill?'text-emerald-300':'text-amber-300'}>{p.hostInfo.hotkeys.kill?'registered':'NOT registered'}</b></div>}
        <div className="mt-3 space-y-2 text-sm">
          {[[s.pttKey||'Alt+Space','Push-to-talk toggle'],['Ctrl+Alt+Shift+X','Kill-switch'],['Esc','Stop current action / close modal'],['Ctrl+Enter','Approve pending command from dock']].map(([k,v])=>(
            <div key={k} className="flex justify-between bg-slate-900 border border-slate-800 rounded-lg px-3 py-2"><kbd className="mono text-xs bg-slate-800 border border-slate-700 rounded px-2 py-1">{k}</kbd><span className="text-slate-400 text-xs">{v}</span></div>))}
        </div>
      </div>;
      case 'general': return <div>
        <h3 className="text-base font-semibold text-white">General — Desktop Agent</h3><p className="text-xs text-slate-500 mt-1">Fail-closed defaults. Dangerous actions always need explicit approval (see Router tests).</p>
        <Toggle on={s.dryRunDefault} set={v=>p.native?p.onSetDryRun?.(v):p.set({dryRunDefault:v})} label="--dry-run by default" desc="ON at every desktop launch. Actions are rehearsed / logged as WOULD-EXECUTE until you explicitly turn this off; the daemon confirms the same state."/>
        <Toggle on={s.confirmMultiStep} set={v=>p.set({confirmMultiStep:v})} label="Ask for approval before multi-step LLM tasks" desc="Runs the router and waits for Approve before the planner runs. The plan itself is rehearsed on the Practice Canvas; native execution needs the daemon."/>
        <Field label="Auto-approve rules" hint="One keyword per line (a rule must match a command that already passed the danger check, which needs the word itself — e.g. 'powershell' for a PowerShell command). Matches skip a soft gate — deletion, passwords & financial actions can never be auto-approved."><textarea className={inp} rows={3} value={s.autoApproveRules} onChange={e=>{p.set({autoApproveRules:e.target.value}); p.onDaemonSettings?.({rules:e.target.value.split('\n')});}} placeholder={'powershell\ndownload template'}/></Field>
      </div>;
      case 'daemon': return <div>
        <h3 className="text-base font-semibold text-white">Daemon & Pairing</h3>
        {p.native?<div className="mt-2 text-xs text-slate-400 leading-relaxed bg-slate-900 border border-slate-800 p-3 rounded-xl">Canopy automatically launches its bundled, dependency-free Node/SQLite daemon on <span className="mono">127.0.0.1:8765</span>. Rust generates a fresh per-session token in memory and pairs this WebView automatically; no browser tab, Node install, pasted token or manual command is required. {p.daemonStatus?.paired?<b className="text-emerald-300">Daemon paired.</b>:<b className="text-amber-300">Not paired — verify port 8765 is free and restart Canopy.</b>}</div>:<>
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">Browser/developer mode: run the loopback daemon separately and paste its pairing token. The standalone desktop app does this automatically.</p>
          <Toggle on={s.daemonAutoPair} set={v=>p.set({daemonAutoPair:v})} label="Probe local backends on launch" desc="Ollama / LM Studio / llama-server are optional; deterministic routing works without a model. A paired daemon can proxy local model requests when browser CORS blocks them."/>
          <Field label="Canopy daemon endpoint" hint="Loopback only. The pairing token is an Authorization: Bearer header."><input className={inp} value={s.daemon||'http://127.0.0.1:8765'} onChange={e=>p.set({daemon:e.target.value})}/></Field>
          <Field label="Daemon pairing token" hint="Run `node daemon/index.mjs pair` in browser/developer mode only. Kept in this tab's memory (never localStorage or SQLite)."><input type="password" className={inp} value={s.daemonToken} onChange={e=>p.set({daemonToken:e.target.value})} placeholder="Paste developer-mode token"/></Field>
        </>}
        <Toggle on={s.daemonDryRun} set={v=>{ if(p.native) p.onSetDryRun?.(v); else {p.set({daemonDryRun:v}); p.onDaemonSettings?.({dryRun:v});} }} label="Daemon --dry-run (no OS input)" desc="Desktop: ON every launch; can turn OFF only with a registered global kill-switch. Actions still require allow-list validation and hard-gate approvals."/>
        <Field label="Ollama endpoint"><input className={inp} value={s.ollama} onChange={e=>p.set({ollama:e.target.value})}/></Field>
        <Field label="LM Studio endpoint"><input className={inp} value={s.lmstudio} onChange={e=>p.set({lmstudio:e.target.value})}/></Field>
        <Field label="llama-server endpoint" hint="Launch: llama-server -m model.gguf -ngl 99 --port 8080"><input className={inp} value={s.llama} onChange={e=>p.set({llama:e.target.value})}/></Field>
        <div className="mt-3 flex items-center justify-between bg-slate-900 border border-slate-800 rounded-xl p-3">
          <div className="text-sm">{p.daemonStatus?.connected?<span className="text-emerald-300 flex items-center gap-2"><BadgeCheck size={16}/> Daemon connected {p.daemonStatus.paired?'· token ok':'· token required'}</span>:<span className="text-slate-300 flex items-center gap-2"><AlertTriangle size={16} className="text-amber-400"/> {p.native?'Daemon not paired — check port 8765 and restart Canopy':'Daemon not running — browser history + Practice Canvas only'}</span>}</div>
          <button onClick={p.onPairDaemon} className="bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-medium px-3 py-1.5 rounded-lg">Check / Re-probe</button>
        </div>
        {!p.native&&<button onClick={()=>{const b=new Blob([`canopy — local backends:\n  ollama serve            (${s.ollama})\n  LM Studio → Start Server  (${s.lmstudio})\n  llama-server -m <model.gguf> -ngl 99 -a <model-id> --port 8080  (${s.llama})\n\ncanopy daemon (Node >= 22, no installs):\n  node daemon/index.mjs           # starts on ${s.daemon||'http://127.0.0.1:8765'}\n  node daemon/index.mjs pair      # prints the loopback token to paste above`],{type:'text/plain'});const a=document.createElement('a');a.href=URL.createObjectURL(b);a.download='canopy-daemon.txt';a.click();}} className="mt-3 text-xs text-cyan-300 hover:underline">Download daemon start card (.txt)</button>}
      </div>;
      case 'overlay': return <OverlayPane b={p.bubble} setBubble={p.setBubble} bubbleState={p.bubbleState} hostConnected={p.hostConnected} hostInfo={p.hostInfo} warmInfo={p.warmInfo} onWarmNow={p.onWarmNow} onReset={p.onResetBubble} os={p.hw?.os} native={p.native} llamaConnected={(p.backendProbe||[]).some((x:any)=>x.id==='llama'&&x.status==='connected')}/>;
      case 'developer': return <div>
        <h3 className="text-base font-semibold text-white">Developer</h3>
        <Toggle on={s.rawLogs} set={v=>p.set({rawLogs:v})} label="Raw logs" desc="Show verbatim probe / backend / router logs in Console & Playground."/>
        <Toggle on={s.showJsonSchema} set={v=>p.set({showJsonSchema:v})} label="JSON action schema" desc="Display validated action JSON for every command (and enforce it before execution)."/>
        <Toggle on={s.verboseProbe} set={v=>p.set({verboseProbe:v})} label="Verbose probe timings" desc="Per-endpoint latency + error strings from real fetch attempts."/>
        <div className="mt-4">
          <div className="flex items-center justify-between"><h4 className="text-sm font-semibold">Self-tests (live)</h4><button onClick={p.onRunTests} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1.5 rounded-lg">Run tests</button></div>
          <p className="text-[11px] text-slate-500 mt-1">Routing · danger gating · JSON schema · scaling · kill release · HF masking · real SHA-256 · bubble states · backend payloads · resume validation.</p>
          <div className="mt-2 space-y-1.5">{p.tests.length===0&&<div className="text-xs text-slate-500 bg-slate-900 border border-slate-800 rounded-lg p-3">Not run yet — click Run tests.</div>}
            {p.tests.map((t:any)=> <div key={t.name} className="flex gap-2 bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-xs"><span className={t.pass?'text-emerald-400':'text-red-400'}>{t.pass?'PASS':'FAIL'}</span><span className="text-slate-200 font-medium">{t.name}</span><span className="text-slate-500 ml-auto text-right max-w-[46%] truncate" title={t.detail}>{t.detail}</span></div>)}
          </div>
        </div>
      </div>;
      case 'procmatrix': return <div>
        <h3 className="text-base font-semibold text-white">Process Routing — a different AI for every process</h3>
        <p className="text-xs text-slate-500 mt-1 leading-relaxed">Speech cleanup, the planner, vision, the router/classifier and document processing are <b className="text-slate-300">independent AIs</b>: each has its own provider, model, endpoint, temperature, timeout, fallback and its own system + user prompts. “Inherit” follows the main Language Model below; anything else is fully dedicated and never affects the other processes. Click a process to edit its AI and prompts.</p>
        <div className="flex flex-wrap gap-2 mt-3">
          <button onClick={()=>{const procs={...cloneDefaults()}; (Object.keys(procs) as ProcessId[]).forEach(k=>{procs[k]={...procs[k],provider:'inherit',enabled:true};}); p.set({processes:procs});}} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg">Use main model for all 5</button>
          <button onClick={()=>{const d=cloneDefaults(); d.llm={...d.llm,provider:'inherit',modelId:'qwen35-4b'}; d.vision={...d.vision,provider:'inherit',modelId:'gemma3-4b'}; d.router={...d.router,provider:'inherit',modelId:'deepseek-r1-distill',temperature:0}; d.docs={...d.docs,provider:'inherit',modelId:'phi4mini'}; d.stt={...d.stt,provider:'inherit',modelId:'qwen35-4b'}; p.set({processes:d});}} className="text-xs bg-cyan-800 hover:bg-cyan-700 text-white px-3 py-1.5 rounded-lg">Recommended split (fast router · multimodal vision · accurate docs)</button>
          <button onClick={()=>p.set({processes:cloneDefaults()})} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg flex items-center gap-1.5"><RotateCcw size={13}/> Reset all prompts to defaults</button>
        </div>
        <div className="mt-3 space-y-2">
          {PROCESS_META.map(meta=>{ const procs=s.processes||DEFAULT_PROCESSES; const cfg=procs[meta.id]; const catName=CATALOG.find(m=>m.id===cfg.modelId)?.name||cfg.modelId;
            return <div key={meta.id} className="border border-slate-800 bg-slate-900/60 rounded-xl p-3">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-semibold text-slate-100">{meta.label}</span>
                <span className={`text-[9px] font-bold rounded px-1.5 py-0.5 ${!cfg.enabled?'bg-slate-700 text-slate-400':cfg.provider==='inherit'?'bg-slate-700 text-slate-300':'bg-cyan-700/40 text-cyan-200'}`}>{!cfg.enabled?'OFF':cfg.provider==='inherit'?'INHERITS MAIN':'DEDICATED AI'}</span>
                <span className="text-[11px] mono text-cyan-200/80">{assignmentSummary(meta.id,cfg,catName,'')}</span>
                <button onClick={()=>setTab(meta.id)} className="ml-auto text-[11px] bg-emerald-700 hover:bg-emerald-600 text-white px-2.5 py-1 rounded-lg">Edit AI + prompts →</button>
              </div>
              <div className="text-[11px] text-slate-500 mt-1.5 leading-relaxed"><span className="text-slate-400">Provider:</span> {providerLabel(cfg.provider)} · <span className="text-slate-400">Temp:</span> {cfg.temperature} · <span className="text-slate-400">Fallback:</span> {providerLabel(cfg.fallbackProvider)}</div>
              <div className="text-[11px] mono text-slate-500 mt-1 truncate" title={cfg.systemPrompt}><span className="text-cyan-300/70">system:</span> {cfg.systemPrompt}</div>
              <div className="text-[11px] mono text-slate-600 truncate" title={cfg.userTemplate}><span className="text-cyan-300/50">user:</span> {cfg.userTemplate.replace(/\n/g,' ')}</div>
            </div>;})}
        </div>
        <p className="text-[11px] text-slate-500 mt-3 leading-relaxed">Every panel below (Speech to Text, Language Model, Vision, Router, Documents) contains the full controls for that process's AI — model, endpoint override, sampling, fallback, system prompt, user template with insertable variables, prompt preview and a live test run against that process's own assigned backend.</p>
      </div>;
      case 'stt': return <div>
        <h3 className="text-base font-semibold text-white">Speech to Text</h3><p className="text-xs text-slate-500 mt-1">Speech uses the browser's SpeechRecognition when present. Local Whisper is NOT implemented yet — the Whisper options are saved but do nothing. Transcript is staged in the dock — never auto-executed when confirmation is on.</p>
        <Field label="Engine"><select className={sel} value={s.sttEngine} onChange={e=>p.set({sttEngine:e.target.value as any})}><option value="browser">Browser SpeechRecognition (fallback)</option><option value="whisper">Local Whisper — NOT IMPLEMENTED in this build</option></select></Field>
        <Field label="Whisper model (not implemented)" hint="Saved only — no Whisper engine exists in this build."><select className={sel} value={s.whisperModel} disabled><option>whisper.cpp tiny.en (75 MB)</option><option>whisper.cpp base.en (142 MB)</option><option>whisper.cpp small.en (466 MB)</option></select></Field>
        <Field label="Language"><input className={inp} value={s.sttLanguage} onChange={e=>p.set({sttLanguage:e.target.value})}/></Field>
        <Toggle on={s.ptConfirmed} set={v=>p.set({ptConfirmed:v})} label="PTT transcript confirmation" desc="Show transcript in the command input for edit/confirm before dispatch."/>
        <div className="text-[11px] text-slate-500 bg-slate-900 border border-slate-800 rounded-lg p-3 mt-2">Capability here: {'SpeechRecognition'in window||'webkitSpeechRecognition'in window?'SpeechRecognition API detected in this browser.':'No SpeechRecognition API in this browser — type commands, or pair the daemon for Whisper.'} Mic level in the dock is a real getUserMedia analyser.</div>
        <ProcessAiPanel proc="stt" s={s} set={p.set} backendProbe={p.backendProbe} onTestProcess={p.onTestProcess}/>
      </div>;
      case 'llm': return <div>
        <div className="flex items-start justify-between gap-3"><div><h3 className="text-base font-semibold text-white">Language Model — Hugging Face GGUF</h3><p className="text-xs text-slate-500 mt-1">Catalog filtered for ≤4 GB VRAM (Ryzen 5 5600H / RX 6500M target). “Use” selects a backend preference; it does not install or load a GGUF.</p></div></div>

        <div className="mt-4 bg-slate-900 border border-slate-800 rounded-xl p-3 space-y-2.5">
          <div className="flex items-center gap-2 text-sm"><KeyRound size={15} className="text-cyan-300"/><span className="font-medium">Hugging Face connection</span>
            {p.hfUser?<span className={`ml-auto text-xs flex items-center gap-1 ${p.hfUser.validated===false?'text-amber-300':'text-emerald-300'}`}><CheckCircle2 size={13}/> {p.hfUser.validated===false?'Saved · unverified':(p.hfUser.name||p.hfUser.fullname||'connected')}{p.hfUser.validated!==false&&p.hfUser.email?' · '+p.hfUser.email:''}</span>:<span className="ml-auto text-xs text-slate-500">Not connected</span>}
          </div>
          {!p.hfUser ? <div className="flex gap-2"><input type="password" className={inp} value={p.hfTokenInput} onChange={e=>p.setHfTokenInput(e.target.value)} placeholder="hf_… token (memory-only here; OS keychain in desktop)"/><button disabled={p.hfBusy||!p.hfTokenInput.trim()} onClick={p.onHfConnect} className="shrink-0 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-white text-sm px-3 rounded-lg">{p.hfBusy?'Checking…':'Connect'}</button></div>
          : <div className="flex items-center gap-2 text-xs text-slate-400">Token stored masked{p.native?' (native OS keychain)':p.daemonStatus?.connected&&p.daemonStatus.paired?' (daemon: Windows Credential Manager)':''}. <span className="mono bg-slate-800 rounded px-2 py-1">{p.hfUser._masked||maskToken(p.hfTokenInput||'hf_••••••••')}</span><button onClick={p.onHfDisconnect} className="ml-auto text-red-300 hover:underline flex items-center gap-1"><Trash2 size={13}/> Disconnect</button></div>}
            <p className="text-[11px] text-slate-500 leading-relaxed">Validated live against <span className="mono">GET https://huggingface.co/api/whoami-v2</span>. Raw token is never rendered or logged. {p.native?<>The desktop app saves it only in your OS keychain (Windows Credential Manager / Linux Secret Service); no JSON or SQLite copy. If no keychain is available, saving fails closed.</>:p.daemonStatus?.connected&&p.daemonStatus.paired?<>Browser/developer mode can store it in the daemon's Windows Credential Manager.</>:<>Browser/developer mode keeps it in memory only.</>} <a className="text-cyan-300 hover:underline" href="https://huggingface.co/settings/tokens" target="_blank" rel="noreferrer">Create a read token ↗</a></p>
          <div className="flex gap-2 text-[11px] text-slate-500">{p.native?<span className="bg-slate-800 rounded px-2 py-1 mono">Rust keyring + paired daemon: POST /api/hf/validate</span>:<><span className="bg-slate-800 rounded px-2 py-1 mono">daemon: POST /api/hf/connect</span><span className="bg-slate-800 rounded px-2 py-1 mono">GET /api/hf/status</span><span className="bg-slate-800 rounded px-2 py-1 mono">POST /api/hf/disconnect</span></>}</div>
        </div>

        <div className="mt-4 flex items-center justify-between text-xs text-slate-400"><span>VRAM budget: <b className="text-slate-100">{s.vramBudgetGB} GB</b> · GPU offload: <b className="text-slate-100">{s.ngl}</b></span><input type="range" min={2} max={8} step={0.5} value={s.vramBudgetGB} onChange={e=>p.set({vramBudgetGB:+e.target.value})} className="w-36"/></div>

        <ProcessAiPanel proc="llm" s={s} set={p.set} backendProbe={p.backendProbe} onTestProcess={p.onTestProcess}/>
        <div className="mt-4 text-xs font-semibold text-slate-300">Downloadable GGUF catalog <span className="text-slate-500 font-normal">— pick the model each process should use in its panel above (or in its own tab)</span></div>
        <div className="mt-3 space-y-2">
          {CATALOG.map(m=>{
            const fit=compatForVram(m,s.vramBudgetGB); const dl=p.downloads[m.id]; const active=s.activeModelId===m.id;
            return <div key={m.id} className={`border rounded-xl p-3 ${active?'border-emerald-600/60 bg-emerald-950/20':'border-slate-800 bg-slate-900/60'}`}>
              <div className="flex items-start gap-2.5">
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2"><span className="text-sm font-semibold text-slate-100">{m.name}</span><span className="text-[10px] bg-slate-800 border border-slate-700 rounded px-1.5 py-0.5 mono">{m.quant} · {m.sizeGB} GB</span><span className="text-[10px] bg-slate-800 border border-slate-700 rounded px-1.5 py-0.5">{m.params} · ctx {m.context/1024}k</span>
                  {m.recommended&&<span className="text-[10px] bg-emerald-600/20 text-emerald-300 border border-emerald-700/50 rounded px-1.5 py-0.5">Recommended ≤4 GB</span>}
                  {m.gated&&<span className="text-[10px] bg-amber-600/20 text-amber-300 border border-amber-700/50 rounded px-1.5 py-0.5" title="403 until licence accepted">403 gated</span>}
                  </div>
                  <div className="text-[11px] text-slate-500 mono mt-1 truncate">{m.repo} · {m.file}</div>
                  <div className="text-xs text-slate-400 mt-1">{m.notes} · <span className="text-slate-500">{m.license}</span></div>
                  <div className="mt-1.5 flex items-center gap-2 text-[11px]"><span className="text-slate-500">Compatibility</span><span className={`font-medium ${fit.level==='full'?'text-emerald-300':fit.level==='partial'?'text-amber-300':'text-orange-300'}`}>{fit.label}</span><span className="text-slate-600">·</span><span className="mono text-cyan-300">{m.score}/100</span><span className="text-slate-600">·</span><span>VRAM ≈{m.vramGB} GB</span></div>
                  {m.gated&&<div className="text-[11px] mt-1"><a className="text-amber-300 hover:underline" href={`https://huggingface.co/${m.repo}`} target="_blank" rel="noreferrer">Accept licence on Hugging Face ↗</a> <span className="text-slate-500">(avoiding 403 on download)</span></div>}
                  {dl&&<div className="mt-2">
                    <div className="h-2 bg-slate-800 rounded-full overflow-hidden"><div className="h-full bg-cyan-500 transition-all" style={{width:`${dl.pct}%`}}/></div>
                    <div className="flex justify-between text-[11px] text-slate-400 mt-1"><span>{dl.state} · {dl.pct}% · {(dl.received/1e9).toFixed(2)} / {m.sizeGB.toFixed(1)} GB</span><span className="flex gap-1.5">{dl.resume&&<span className={`text-[10px] font-semibold rounded px-1.5 py-0.5 border ${dl.resume==='resumed'?'bg-emerald-900/40 text-emerald-300 border-emerald-700/50':'bg-amber-900/30 text-amber-200 border-amber-700/50'}`}>{dl.resume==='resumed'?'206 Resumed':dl.resume==='restarted'?'200 Restarted':''}</span>}{dl.hashState&&<HashBadge st={dl.hashState} msg={dl.hashMsg}/>}</span></div>
                    {dl.error&&<div className="text-[11px] text-red-300 mt-1">{dl.error}</div>}
                  </div>}
                </div>
                <div className="flex flex-col gap-1.5 shrink-0">
                  <button onClick={()=>p.set({activeModelId:m.id})} className={`text-xs px-2.5 py-1.5 rounded-lg border ${active?'bg-emerald-600 border-emerald-500 text-white':'bg-slate-800 border-slate-700 hover:bg-slate-700'}`}>{active?'Selected':'Use'}</button>
                  {!dl||['error','cancelled','complete','unverified','idle'].includes(dl.state) ? <button onClick={()=>p.onDownload(m)} className="text-xs px-2.5 py-1.5 rounded-lg bg-cyan-700 hover:bg-cyan-600 text-white flex items-center gap-1"><Download size={12}/>{dl?.state==='complete'?'Verify again':'Download'}</button>:null}
                  {dl?.state==='downloading'&&<button onClick={()=>p.onPauseDownload(m.id)} className="text-xs px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 flex items-center gap-1"><Pause size={12}/>Pause</button>}
                  {dl?.state==='paused'&&<button onClick={()=>p.onResumeDownload(m)} className="text-xs px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 flex items-center gap-1"><Play size={12}/>Resume</button>}
                  {dl&&(dl.state==='downloading'||dl.state==='paused')&&<button onClick={()=>p.onCancelDownload(m.id)} className="text-xs px-2.5 py-1.5 rounded-lg bg-red-900/60 border border-red-800 text-red-200 flex items-center gap-1"><Square size={12}/>Cancel</button>}
                  <button onClick={()=>p.onVerifySha(m)} className="text-xs px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 hover:bg-slate-700" title="Hash the complete on-disk GGUF and compare with the Hugging Face LFS SHA-256">Verify SHA-256</button>
                  <a href={hfResolveUrl(m)} target="_blank" rel="noreferrer" className="text-[11px] text-cyan-300 hover:underline text-center">Direct file ↗</a>
                </div>
              </div>
            </div>;
          })}
        </div>
        <p className="text-[11px] text-slate-500 mt-3 leading-relaxed">Downloads use HTTP <span className="mono">Range: bytes=N-</span> resume: a 206 answer is checked (Content-Range must start at the next byte) before anything is appended; 200 on resume is refused. {p.native?'The bundled daemon streams bytes straight to a private .part file (no multi-GB WebView buffer) and incrementally hashes the actual file before giving it a .gguf name. Only an HF LFS SHA-256 match auto-selects the downloaded model.':'Browser/developer mode uses OPFS when available. A browser may block Hugging Face via CORS; install the desktop app for native disk streaming.'} <span className="text-slate-400">Selected backend preference: <b className="text-emerald-300">{activeModel.name}</b> (not proof it is installed or serving)</span></p>
      </div>;
      case 'vision': return <div>
        <h3 className="text-base font-semibold text-white">Vision & Screen Guide</h3><p className="text-xs text-slate-500 mt-1">Live capture is adaptive 1–3 FPS (fast when the scene changes, idle otherwise). Frames are downscaled to 512–768 px for inference; click overlays map back to full-resolution physical coordinates.</p>
        <Toggle on={s.adaptiveFps} set={v=>p.set({adaptiveFps:v})} label="Adaptive FPS (1–3)" desc="Polls frame-hash every 333 ms; sends a frame only on change."/>
        <Field label="Capture rate"><select className={sel} value={s.visionFps} onChange={e=>p.set({visionFps:+e.target.value})}><option value={1}>1 FPS — lowest CPU</option><option value={2}>2 FPS — balanced</option><option value={3}>3 FPS — responsive</option></select></Field>
        <Field label="Inference downscale (max edge)" hint="Full-res screenshot is kept locally for overlay mapping; only the downscaled frame leaves the machine to the local model."><select className={sel} value={s.visionMaxPx} onChange={e=>p.set({visionMaxPx:+e.target.value})}><option value={512}>512 px</option><option value={640}>640 px</option><option value={768}>768 px</option></select></Field>
        <Toggle on={s.overlayFullRes} set={v=>p.set({overlayFullRes:v})} label="Full-resolution overlay mapping" desc="Normalized click targets are converted with monitor offset + DPI scaleFactor (Windows SendInput is DPI-aware per-monitor)."/>
        <div className="text-[11px] text-slate-500 bg-slate-900 border border-slate-800 rounded-lg p-3 mt-2">Use <b className="text-slate-300">Screen Guide → Start live capture</b> (getDisplayMedia). Nothing is captured until you pick a screen/window.</div>
        <Field label="Vision AI task mode" hint="Shapes both the prompt you edit below and how its JSON is consumed.">
          <select className={sel} value={s.visionMode} onChange={e=>p.set({visionMode:e.target.value as any})}><option value="both">Describe + locate targets (both)</option><option value="targets">Locate targets only (fastest)</option><option value="describe">Describe screen only</option><option value="ocr">Read all on-screen text (OCR-style)</option></select>
        </Field>
        <ProcessAiPanel proc="vision" s={s} set={p.set} backendProbe={p.backendProbe} onTestProcess={p.onTestProcess}/>
      </div>;
      case 'router': return <div>
        <h3 className="text-base font-semibold text-white">AI Router & Processing</h3><p className="text-xs text-slate-500 mt-1">Deterministic fast-path bypasses the LLM for simple commands (&lt;50 ms, measured live in Console). Only multi-step UI tasks go to the local model — and only with a paired backend.</p>
        <Toggle on={s.fastPath} set={v=>p.set({fastPath:v})} label="Deterministic fast-path" desc="open / press / scroll / screenshot / type / click-target patterns matched locally."/>
        <Field label="Fast-path budget (ms)"><input type="number" className={inp} value={s.fastPathMs} onChange={e=>p.set({fastPathMs:+e.target.value})}/></Field>
        <Toggle on={s.llmOnlyMultiStep} set={v=>p.set({llmOnlyMultiStep:v})} label="LLM only for multi-step tasks" desc="If no backend is paired, multi-step commands fail closed with a clear message instead of guessing."/>
        <div className="mt-3 text-xs space-y-1.5">
          <div className="bg-slate-900 border border-slate-800 rounded-lg p-3 mono text-[11px] leading-relaxed text-slate-400">
            <span className="text-emerald-300">fast-path</span> open Notepad · press Ctrl+S · scroll down · screenshot<br/>
            <span className="text-cyan-300">llm</span>&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; “fill the spreadsheet from the PDF and email finance” → plan JSON → approve → execute
          </div>
        </div>
        <Field label={`Router confidence threshold — ${s.routerThreshold}`} hint="A router-AI verdict below this confidence is treated as “llm” (safe default), never as a trusted fast-path/block.">
          <input type="range" min={0} max={1} step={0.05} value={s.routerThreshold} onChange={e=>p.set({routerThreshold:+e.target.value})} className="w-full"/>
        </Field>
        <ProcessAiPanel proc="router" s={s} set={p.set} backendProbe={p.backendProbe} onTestProcess={p.onTestProcess}/>
      </div>;
      case 'docs': return <div>
        <h3 className="text-base font-semibold text-white">Document Processing</h3>
        <div className="mt-2 text-[12px] text-amber-200 bg-amber-950/30 border border-amber-800/50 rounded-lg px-3 py-2 leading-relaxed"><b>Coming with daemon.</b> There is no document upload, text extraction, chunking or embedding pipeline in this build. The Document AI below runs only as a prompt test against its assigned model (Settings › Process Routing › Documents → “Test”). The ingestion controls are disabled until a pipeline exists.</div>
        <fieldset disabled className="opacity-50 mt-2">
          <Toggle on={s.docsEnabled} set={()=>{}} label="Enable local document ingestion (not implemented)" desc="No ingestion pipeline exists in this build."/>
          <Field label="Chunk size (chars)"><input type="number" className={inp} value={s.docChunk} readOnly/></Field>
          <Toggle on={s.docOcr} set={()=>{}} label="Local OCR for scanned PDFs (not implemented)" desc="No OCR sidecar exists in this build."/>
          <Field label="Document AI task mode"><select className={sel} value={s.docsMode} onChange={()=>{}} title="Not implemented"><option value="summarize">Summarize + tag chunks</option><option value="extract">Extract facts verbatim</option><option value="qa">Answer questions over documents</option><option value="facts">Facts + numbers ledger only</option></select></Field>
          <Field label="Embedding model (not implemented)" hint="No embedding call exists in this build."><input className={inp} value={s.docEmbeddingModel} readOnly/></Field>
        </fieldset>
        <ProcessAiPanel proc="docs" s={s} set={p.set} backendProbe={p.backendProbe} onTestProcess={p.onTestProcess}/>
      </div>;
      case 'privacy': return <div>
        <h3 className="text-base font-semibold text-white">Privacy & Data</h3>
        <Field label="History retention (days)" hint="Applied on launch and whenever entries are added: older entries are deleted from this browser's localStorage. With the daemon connected the same value is sent to it and older SQLite rows are deleted there too."><select className={sel} value={s.retentionDays} onChange={e=>{const v=+e.target.value; p.set({retentionDays:v}); p.onDaemonSettings?.({retentionDays:v});}}><option value={7}>7 days</option><option value={30}>30 days</option><option value={90}>90 days</option><option value={365}>1 year</option><option value={0}>Keep until I clear it</option></select></Field>
        <button onClick={p.onClearHistory} className="mt-2 text-xs bg-red-900/60 hover:bg-red-800 border border-red-800 text-red-200 px-3 py-1.5 rounded-lg">Clear history now</button>
        <div className="flex items-start justify-between gap-4 py-2.5 border-b border-slate-800/70">
          <div><div className={`text-sm ${p.daemonStatus?.connected&&p.daemonStatus.paired?'text-slate-200':'text-slate-500'}`}>Store HF token in OS keychain</div><div className="text-xs text-slate-500 mt-0.5 leading-relaxed">{p.native?'Native Rust keyring: Windows Credential Manager or Linux Secret Service. Never stored in JSON/SQLite; unavailable keychain fails closed.':p.daemonStatus?.connected&&p.daemonStatus.paired?'Browser/developer daemon: Windows Credential Manager.':'Browser-only: the token stays in memory.'}</div></div>
          <span className={`shrink-0 text-[10px] font-semibold px-2 py-1 rounded-md border ${p.daemonStatus?.connected&&p.daemonStatus.paired?'border-emerald-800/60 text-emerald-300':'border-slate-700 text-slate-500'}`}>{p.native?'OS keychain':p.daemonStatus?.connected&&p.daemonStatus.paired?'Daemon keychain':'Browser memory only'}</span>
        </div>
        <div className="flex items-start justify-between gap-4 py-2.5 border-b border-slate-800/70">
          <div><div className="text-sm text-slate-200">Anonymous usage telemetry</div><div className="text-xs text-slate-500 mt-0.5 leading-relaxed">Not implemented: Canopy sends no telemetry anywhere.</div></div>
          <span className="shrink-0 text-[10px] font-semibold px-2 py-1 rounded-md border border-slate-700 text-slate-500">Not implemented</span>
        </div>
        <div className="mt-3 bg-slate-900 border border-slate-800 rounded-lg p-3 text-xs text-slate-400 leading-relaxed">Fail-closed posture: no backend → no LLM actions. Dry-run → no OS side-effects. Ungated licence → 403 surfaced, download paused. No daemon → <span className="text-amber-300">Pair Daemon</span> badge, browser history + Practice Canvas only.</div>
      </div>;
      case 'system': return <div>
        <h3 className="text-base font-semibold text-white">System — Hardware Probe</h3><p className="text-xs text-slate-500 mt-1">Real signals from this browser/OS. Desktop daemon adds DMI / Vulkan device enumeration on top.</p>
        {p.hw? <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
          {[['OS',p.hw.os],['Platform',p.hw.platform],['CPU cores',p.hw.cores||'—'],['Device memory',p.hw.deviceMemoryGB?`~${p.hw.deviceMemoryGB} GB`:'not exposed'],['JS heap used',p.hw.heapUsedMB!=null?`${p.hw.heapUsedMB} MB`:'not exposed'],['Screen',`${p.hw.screen} @${p.hw.dpr}×`],['GPU renderer',p.hw.gpuRenderer],['GPU vendor',p.hw.gpuVendor],['WebGL',p.hw.webglVersion],['Backend hint',p.hw.backendHint],['Language',p.hw.language],['Online',p.hw.online?'yes':'no']].map(([k,v])=>(
            <div key={k} className="bg-slate-900 border border-slate-800 rounded-lg px-3 py-2"><div className="text-slate-500 text-[10px] uppercase tracking-wide">{k}</div><div className="text-slate-200 mt-0.5 break-words">{String(v)}</div></div>))}
          <div className="col-span-2 bg-slate-900 border border-slate-800 rounded-lg px-3 py-2"><div className="text-slate-500 text-[10px] uppercase tracking-wide">Micro-benchmark (~200 ms)</div><div className="text-slate-200 mt-0.5">{p.bench?`${p.bench.gflops} GFLOPS · ${p.bench.iterations} iters · ${p.bench.ms} ms`:'Run Re-probe on Home / System Probe'}</div></div>
          <div className="col-span-2 text-[11px] text-slate-500 mono break-all bg-slate-950 border border-slate-800 rounded-lg p-2.5">{p.hw.userAgent}</div>
        </div>:<p className="text-sm text-slate-400 mt-3">No probe yet.</p>}
        <button onClick={p.onReprobe} className="mt-3 bg-emerald-600 hover:bg-emerald-500 text-white text-sm px-3 py-1.5 rounded-lg">Re-probe (~200 ms)</button>
        <div className="mt-4 text-xs space-y-1.5">{(p.backendProbe||[]).map((b:any)=><div key={b.id} className="flex justify-between bg-slate-900 border border-slate-800 rounded-lg px-3 py-2"><span>{b.name} <span className="text-slate-500 mono text-[11px]">{b.endpoint}</span></span><span className={b.status==='connected'?'text-emerald-300':'text-slate-500'}>{b.status}{b.latencyMs?` · ${b.latencyMs} ms`:''}</span></div>)}</div>
      </div>;
      default: return null;
    }
  };

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={p.onClose}>
    <div className="slide-up w-full max-w-4xl h-[min(640px,92vh)] bg-[#0b1424] border border-slate-700/80 rounded-2xl shadow-2xl flex overflow-hidden" onClick={e=>e.stopPropagation()}>
      <aside className="w-[218px] shrink-0 bg-slate-950/60 border-r border-slate-800 flex flex-col">
        <div className="px-4 py-3.5 border-b border-slate-800 flex items-center justify-between"><span className="font-semibold text-sm text-white">Settings</span><span className="text-[10px] bg-slate-800 rounded px-1.5 py-0.5 text-slate-400">Canopy</span></div>
        <nav className="flex-1 overflow-y-auto p-2 space-y-3">
          {GROUPS.map(g=><div key={g.group}>
            <div className="px-2 text-[10px] font-semibold uppercase tracking-widest text-slate-500 mb-1">{g.group}</div>
            {g.items.map(it=>{const Icon=it.icon; const act=tab===it.id; return <button key={it.id} onClick={()=>setTab(it.id)} className={`w-full flex items-center gap-2.5 px-2.5 py-[7px] rounded-lg text-[13px] text-left ${act?'bg-emerald-600/15 text-emerald-200 border border-emerald-700/40':'text-slate-300 hover:bg-slate-800/70 border border-transparent'}`}><Icon size={15} className="shrink-0"/><span className="flex-1 truncate">{it.label}</span>{it.hint&&<span className="text-[9px] text-slate-500">{it.hint}</span>}</button>;})}
          </div>)}
        </nav>
        <div className="p-3 border-t border-slate-800 text-[11px] text-slate-500">Main model<br/><span className="text-emerald-300 font-medium text-xs">{activeModel.name}</span><br/>{activeModel.quant} · {activeModel.sizeGB} GB
          <div className="mt-2 pt-2 border-t border-slate-800 space-y-0.5">
            {PROCESS_META.map(m=>{const c=(s.processes||DEFAULT_PROCESSES)[m.id]; return <button key={m.id} onClick={()=>setTab(m.id)} className="w-full flex justify-between gap-1 text-left hover:text-slate-200"><span>{m.short}</span><span className={c.enabled&&c.provider!=='inherit'?'text-cyan-300':'text-slate-500'}>{!c.enabled?'off':c.provider==='inherit'?'main':providerLabel(c.provider)}</span></button>;})}
          </div>
        </div>
      </aside>
      <section className="flex-1 min-w-0 flex flex-col">
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-800"><span className="text-sm text-slate-300">{GROUPS.flatMap(g=>g.items).find(i=>i.id===tab)?.label}</span><button onClick={p.onClose} className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400"><X size={17}/></button></div>
        <div className="flex-1 overflow-y-auto px-5 py-4">{renderBody()}</div>
      </section>
    </div>
  </div>;
}
