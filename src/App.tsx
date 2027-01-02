import {useCallback, useEffect, useMemo, useReducer, useRef, useState} from 'react';
import {
  Home, TerminalSquare, ScanEye, History, Blocks, Keyboard, SlidersHorizontal, Activity, Settings as SettingsIcon,
  CircleHelp, Mic, MicOff, Send, Square, Check, OctagonX, Leaf, FolderOpen, Globe, Terminal, Cog, FileText,
  Mail, Image as ImageIcon, Trash2, MousePointer2, Cpu, RefreshCw, Download, ShieldCheck, Zap, X, Play, Crosshair, Gauge
} from 'lucide-react';
import SettingsModal, {DEFAULT_SETTINGS, type CanopySettings} from './components/SettingsModal';
import {probeHardware, microBench, routeCommand, checkDangerous, requiresApproval, hardGate, validatePlan, normalizedToPhysical, simulateMonitors, releaseAllModifiers, maskToken, fmtBytes, type HwProbe, type RouteResult} from './lib/core';
import {probeBackends, runInference, abortAllInference, warmLlamaPrefix, daemonHeaders, type BackendProbe, type InferenceResult, type DaemonStatus} from './lib/backends';
import {CATALOG, backendModelId, canSeeImages, compatForVram, hfResolveUrl, type GgufModel} from './lib/catalog';
import {fetchExpectedSha256, sha256Source, opfsSink, readOpfsFile, streamDownload} from './lib/download';
import {runSelfTests, type TestResult} from './lib/tests';
import {metaOf, renderTemplate, cloneDefaults, isLlmProvider, type ProcessId, type ProcessAiConfig} from './lib/processAi';
import {EdgeRail} from './components/OverlayBubble';
import {INITIAL_MACHINE, bubbleReducer, computeMeterFrame, emptyMeter, loadBubbleConfig, saveBubbleConfig, sanitizeBubbleConfig, shouldHideForFullscreen, getHost, matchCombo, comboToAccelerator, DEFAULT_BUBBLE_CONFIG, BUBBLE_STORAGE_KEY, type BubbleMachine, type BubbleEvent, type BubbleConfig, type BubbleSnapshot, type BubbleAction, type MeterFrame} from './lib/bubble';
import {isTauri, getDaemonToken, getAutostartEnabled, setAutostartEnabled, setCloseToTray, setDaemonDryRun, onNativeDryRun, hfStoreToken, hfStatus, hfDeleteToken, nativeModelDownload, nativeModelStatus, nativeModelVerify, nativeModelPause, type NativeModelStatus} from './lib/tauri';

const VISION_MODES:Record<string,string>={
  both:'Return {"description":"...","targets":[{"label":"...","x":0..1,"y":0..1,"confidence":0..1}]}. Describe the screen briefly and locate the targets.',
  targets:'Return ONLY {"targets":[{"label":"...","x":0..1,"y":0..1,"confidence":0..1}]}. Locate the clickable targets; no description.',
  describe:'Return ONLY {"description":"..."}. Describe what is on the screen; do not list targets.',
  ocr:'Return ONLY {"text":"..."}. Transcribe all readable on-screen text verbatim.',
};
/** Short WebAudio tick for UI sounds (no asset needed). */
let audioCtx:AudioContext|null=null;
function tick(freq=880){ try{ audioCtx=audioCtx||new (window.AudioContext||(window as any).webkitAudioContext)(); const o=audioCtx.createOscillator(), g=audioCtx.createGain(); o.frequency.value=freq; o.type='sine'; g.gain.value=0.04; o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime+0.07); }catch{} }

const reduceBubble=(m:BubbleMachine,e:BubbleEvent)=>bubbleReducer(m,e,Date.now());
/** PP telemetry text from REAL server timings: tok/s once ≥16 prompt tokens were evaluated, otherwise ms (+ how many tokens the warm KV prefix saved). */
function ppText(r:Pick<InferenceResult,'ppTokS'|'ppMs'|'cacheN'>):string|null{
  const cached=r.cacheN&&r.cacheN>0?` (+${r.cacheN} cached)`:'';
  if(r.ppTokS!=null) return `${r.ppTokS} tok/s${cached}`;
  if(r.ppMs!=null) return `${r.ppMs} ms${cached}`;
  return null;
}
const shortBackend=(hint:string)=>/Vulkan/i.test(hint)?'Vulkan':/CPU/i.test(hint)?'CPU':'GPU';

type View='home'|'console'|'guide'|'history'|'integrations'|'shortcuts'|'tone'|'probe';
interface HistEntry{id:string; ts?:number; time:string; cmd:string; status:'pending'|'executed'|'dry-run'|'blocked'|'rejected'|'killed'; detail:string; reasons?:string[]; route?:RouteResult}
interface LogLine{id:number; time:string; kind:string; msg:string}

const TARGETS=[
  {id:'files',label:'Files',icon:FolderOpen,x:9,y:16},
  {id:'browser',label:'Browser',icon:Globe,x:27,y:16},
  {id:'terminal',label:'Terminal',icon:Terminal,x:45,y:16},
  {id:'settings',label:'Settings',icon:Cog,x:63,y:16},
  {id:'notepad',label:'Notepad',icon:FileText,x:81,y:16},
  {id:'mail',label:'Mail',icon:Mail,x:18,y:52},
  {id:'photos',label:'Photos',icon:ImageIcon,x:45,y:62},
  {id:'trash',label:'Trash',icon:Trash2,x:72,y:52},
];
const NAV:{id:View;label:string;icon:any;section:string;sub?:string}[]=[
  {id:'home',label:'Home',icon:Home,section:'MAIN'},
  {id:'console',label:'Console & Playground',icon:TerminalSquare,section:'MAIN'},
  {id:'guide',label:'Screen Guide',icon:ScanEye,section:'MAIN'},
  {id:'history',label:'History & Approvals',icon:History,section:'MAIN'},
  {id:'integrations',label:'Integrations',icon:Blocks,section:'MAIN',sub:'HF + local'},
  {id:'shortcuts',label:'Shortcuts',icon:Keyboard,section:'TOOLS'},
  {id:'tone',label:'Tone & Style',icon:SlidersHorizontal,section:'TOOLS'},
  {id:'probe',label:'System Probe',icon:Activity,section:'TOOLS'},
];
const nowT=()=>new Date().toLocaleTimeString([], {hour12:false});
const uid=()=>Math.random().toString(36).slice(2,9);

function loadSettings():CanopySettings{
  try{
    const raw=localStorage.getItem('canopy-settings-v1');
    if(raw){
      const parsed=JSON.parse(raw);
      const defProc=cloneDefaults();
      const mergedProc={...defProc};
      (Object.keys(defProc) as ProcessId[]).forEach(k=>{ mergedProc[k]={...defProc[k], ...(parsed.processes?.[k]||{})}; });
      const nativeSafety = isTauri() ? {daemon:'http://127.0.0.1:8765',daemonAutoPair:true,daemonDryRun:true,dryRunDefault:true,killKey:'Ctrl+Alt+Shift+X'} : {};
      return {...DEFAULT_SETTINGS, ...parsed, daemonToken:'', processes:mergedProc, ...nativeSafety};
    }
  }catch{}
  return {...DEFAULT_SETTINGS, processes:cloneDefaults(), ...(isTauri()?{daemonAutoPair:true}:{})};
}
function loadHistory():HistEntry[]{
  // The installed app reads history from the paired daemon's SQLite database.
  // Browser/developer mode alone uses localStorage as a non-native fallback.
  if(isTauri()) return [];
  try{ const raw=localStorage.getItem('canopy-history-v1'); if(raw) return JSON.parse(raw).map((h:any,i:number)=>({...h,ts:h.ts??(Date.now()-i*1000)})); }catch{}
  return [];
}

export default function App(){
  const [view,setView]=useState<View>('home');
  const [settingsOpen,setSettingsOpen]=useState(false);
  const tabRef=useRef('procmatrix')
  const setSettingsOpenTracked=useCallback((open:boolean,tab?:string)=>{ if(tab) tabRef.current=tab; setSettingsOpen(open); },[]);
  const [helpOpen,setHelpOpen]=useState(false);
  const [settings,setSettingsState]=useState<CanopySettings>(loadSettings);
  const setSettings=useCallback((patch:Partial<CanopySettings>)=>{
    setSettingsState(prev=>{
      const next={...prev,...patch};
      try{ const {daemonToken,...safe}=next; localStorage.setItem('canopy-settings-v1', JSON.stringify(safe)); }catch{}
      return next;
    });
  },[]);

  const [hw,setHw]=useState<HwProbe|null>(null);
  const [bench,setBench]=useState<ReturnType<typeof microBench>|null>(null);
  const [probing,setProbing]=useState(false);
  const [backends,setBackends]=useState<BackendProbe[]>([]);
  const [metrics,setMetrics]=useState<{gen:number|null;pp:string|null;ttft:number|null;model:string}>({gen:null,pp:null,ttft:null,model:''});
  const [dryRun,setDryRun]=useState(settings.dryRunDefault);

  const [command,setCommand]=useState('');
  const [pending,setPending]=useState<{cmd:string;route:RouteResult;reasons:string[];rank?:number}|null>(null);
  const [running,setRunning]=useState(false);
  const [lastRoute,setLastRoute]=useState<RouteResult|null>(null);
  const [statusLine,setStatusLine]=useState('Deterministic router ready · dry-run rehearsal on Practice Canvas');
  const [history,setHistory]=useState<HistEntry[]>(loadHistory);
  useEffect(()=>{ if(isTauri()) try{localStorage.removeItem('canopy-history-v1');}catch{} },[]);
  const [logs,setLogs]=useState<LogLine[]>([]);
  const [killFlash,setKillFlash]=useState(false);
  const [modState,setModState]=useState({ctrl:false,alt:false,shift:false,meta:false,stuckKeys:[] as string[],queueLength:0,inferenceRunning:false});

  const [pttOn,setPttOn]=useState(false);
  const [daemonStatus,setDaemonStatus]=useState<DaemonStatus|null>(null);
  const daemonRef=useRef<{url:string; token:string; ok:boolean; dryRun:boolean}>({url:'http://127.0.0.1:8765', token:'', ok:false, dryRun:true});
  // Tauri desktop app: autostart (Start on boot) + auto-paired daemon token (memory only, never persisted).
  const native=isTauri();
  const [autostart,setAutostart]=useState(false);
  const [autostartBusy,setAutostartBusy]=useState(false);
  useEffect(()=>{ if(native) getAutostartEnabled().then(setAutostart).catch(()=>{}); },[native]);
  // ── Overlay bubble: persisted edge config + 5-state machine + shared peak-hold meter ──
  // Desktop overlay is opt-in: no second WebView or floating pill on first launch.
  const [bubbleCfg,setBubbleCfgState]=useState<BubbleConfig>(()=>{
    const cfg=loadBubbleConfig();
    try{ if(native&&!localStorage.getItem(BUBBLE_STORAGE_KEY)) return {...cfg,enabled:false}; }catch{}
    return cfg;
  });
  const setBubbleCfg=useCallback((patch:Partial<BubbleConfig>)=>{
    setBubbleCfgState(prev=>{ const next=sanitizeBubbleConfig({...prev,...patch}); saveBubbleConfig(next); return next; });
  },[]);
  const [machine,bubbleDispatch]=useReducer(reduceBubble,INITIAL_MACHINE);
  const meterRef=useRef<MeterFrame>(emptyMeter(24));
  const [ownFullscreen,setOwnFullscreen]=useState(false);
  const [hostInfo,setHostInfo]=useState<{fullscreenApp:boolean|null;diagnostics:string[];exStyle?:string;hotkeys?:Record<string,boolean>;overlayAvailable?:boolean}|null>(null);
  const [warmInfo,setWarmInfo]=useState('');
  const killEpochRef=useRef(0);   // bumped by Stop/Kill: every in-flight executeRoute checks it after each await and bails
  const host=getHost();
  const [micLevel,setMicLevel]=useState(0);
  const [micPeak,setMicPeak]=useState(0);
  const [micErr,setMicErr]=useState('');
  const [listening,setListening]=useState(false);
  const analyserRef=useRef<AnalyserNode|null>(null);
  const audioCtxRef=useRef<AudioContext|null>(null);
  const micStreamRef=useRef<MediaStream|null>(null);
  const rafRef=useRef<number>(0);
  const recogRef=useRef<any>(null);

  const [cursor,setCursor]=useState({x:45,y:16});
  const [activeTarget,setActiveTarget]=useState<string|null>(null);
  const [hoverCoord,setHoverCoord]=useState<{nx:number;ny:number;physX:number;physY:number}|null>(null);

  const [stream,setStream]=useState<MediaStream|null>(null);
  const [capturing,setCapturing]=useState(false);
  const [framesSent,setFramesSent]=useState(0);
  const [actualFps,setActualFps]=useState(0);
  const [screenErr,setScreenErr]=useState('');
  const videoRef=useRef<HTMLVideoElement|null>(null);
  const previewRef=useRef<HTMLCanvasElement|null>(null);
  const canvasWrapRef=useRef<HTMLDivElement|null>(null);
  const fpsTimerRef=useRef<any>(null);
  const lastHashRef=useRef('');

  const [hfTokenInput,setHfTokenInput]=useState('');
  const [hfTokenMem,setHfTokenMem]=useState('');
  const [hfUser,setHfUser]=useState<any>(null);
  const [hfBusy,setHfBusy]=useState(false);
  const [downloads,setDownloads]=useState<Record<string,{pct:number;state:string;received:number;sha?:string;error?:string;resume?:'resumed'|'restarted'|'fresh';hashState?:'hashing'|'verified'|'mismatch'|'unverified';hashMsg?:string}>>({});
  const dlCtlRef=useRef<Record<string,AbortController>>({});
  const dlRecvRef=useRef<Record<string,number>>({});
  const dlCancelledRef=useRef<Set<string>>(new Set());
  const smallDownloadBytesRef=useRef<Record<string,Uint8Array>>({}); // browser-only, bounded by streamDownload's 120 MB cap

  const [tests,setTests]=useState<TestResult[]>([]);
  const [tone,setTone]=useState('Concise');
  const [inferPrompt,setInferPrompt]=useState('Reply with exactly: Canopy online. Then list your model name.');
  const [inferOut,setInferOut]=useState('');
  const [visionOut,setVisionOut]=useState('');
  const [visionAttach,setVisionAttach]=useState<'none'|'text-only'|'attached'>('none');
  const [visionBusy,setVisionBusy]=useState(false);
  const [captureNext,setCaptureNext]=useState(false);
  const [capturedCombo,setCapturedCombo]=useState('');

  const log=useCallback((kind:string,msg:string)=>{
    setLogs(prev=>[...prev.slice(-220),{id:Date.now()+Math.random(),time:nowT(),kind,msg}]);
  },[]);
  const handleSetAutostart=useCallback(async(v:boolean)=>{
    setAutostartBusy(true);
    try { const enabled=await setAutostartEnabled(v); setAutostart(enabled); setSettings({startOnBoot:enabled}); log('autostart',`Start on boot ${enabled?'enabled':'disabled'}`); }
    catch(e:any) { log('autostart',`Start on boot failed: ${e?.message||e}`); }
    finally { setAutostartBusy(false); }
  },[log,setSettings]);
  useEffect(()=>{ if(native) void setCloseToTray(settings.closeToTray).catch(e=>log('tray',`Could not update close-to-tray: ${e}`)); },[native,settings.closeToTray,log]);
  useEffect(()=>{
    if(!native) return;
    let cancelled=false; let off:undefined|(()=>void);
    void onNativeDryRun(v=>{
      if(cancelled) return;
      daemonRef.current.dryRun=v;
      setDryRun(v);
      setSettings({daemonDryRun:v,dryRunDefault:v});
      log('safety',`Native DRY-RUN ${v?'ON':'OFF'}`);
    }).then(fn=>{ if(cancelled) fn(); else off=fn; });
    return()=>{cancelled=true; off?.();};
  },[native,setSettings,log]);
  /** Fire-and-forget write to the paired daemon's SQLite history (no-op without the daemon). `seq` keeps a POST result from touching history order. */
  const daemonHistory=useCallback((e:Omit<HistEntry,'id'|'time'>,seq=true)=>{
    const d=daemonRef.current; if(!d.ok) return;
    fetch(`${d.url}/api/history`,{method:'POST',headers:daemonHeaders(d.token,{'Content-Type':'application/json'}),body:JSON.stringify({cmd:e.cmd,status:e.status,detail:e.detail,reasons:e.reasons||[]})}).then(async r=>{
      if(seq&&r.ok){ const j=await r.json().catch(()=>null); if(j?.ok===false){ setPending(null); setRunning(false); bubbleDispatch({type:'FAIL',message:String(j.detail||'Daemon stopped the action')}); log('daemon',`Daemon did not run "${e.cmd}": ${j.detail}`); } }
    }).catch(()=>{});
  },[]);
  const addHistory=useCallback((e:Omit<HistEntry,'id'|'time'>)=>{
    const entry={...e,id:uid(),time:nowT(),ts:Date.now()};
    const days=settings.retentionDays; const cut=days>0?Date.now()-days*86400000:0;
    setHistory(prev=>{ const next=[entry,...prev].filter(h=>!cut||(h.ts??Date.now())>=cut).slice(0,120); if(!native) try{localStorage.setItem('canopy-history-v1',JSON.stringify(next));}catch{} return next; });
    daemonHistory(e,e.status==='executed'||e.status==='dry-run');
    return entry;
  },[settings.retentionDays,daemonHistory,native]);
  /** One short tick when UI sounds are on. */
  const bounceFade=()=>{ if(settings.uiSounds) tick(920); };

  const activeModel=useMemo(()=>CATALOG.find(m=>m.id===settings.activeModelId)||CATALOG[0],[settings.activeModelId]);
  const connectedBackend=backends.find(b=>b.id!=='daemon'&&b.status==='connected');
  const daemonPaired=!!connectedBackend;               // a LOCAL MODEL backend answered (not the daemon)
  const daemonOk=daemonStatus?.connected===true&&daemonStatus?.paired===true;
  /** URL + headers for a model backend. Models that are not reachable from the browser directly go through the paired daemon proxy. */
  function modelRoute(provider:string, endpoint:string){
    const direct=backends.find(b=>b.id===provider);
    if(direct?.status==='connected'||!daemonOk) return {endpoint, headers:{} as Record<string,string>};
    return {endpoint:`${daemonRef.current.url}/proxy/${provider}`, headers:daemonHeaders(daemonRef.current.token)};
  }
  async function daemonFetch(path:string, init:RequestInit={}){
    if(!daemonOk) return null;
    try{ const r=await fetch(`${daemonRef.current.url}${path}`,{...init,headers:daemonHeaders(daemonRef.current.token,{'Content-Type':'application/json',...(init.headers as Record<string,string>||{})})}); return r.ok?await r.json():null; }catch{ return null; }
  }
  const serverHistory=useRef(false);

  const reprobe=useCallback(async(silent=false)=>{
    if(settings.daemonAutoPair||!silent){ setProbing(true); }
    try{
      const h=probeHardware(); setHw(h);
      const b=microBench(200); setBench(b);
      log('probe',`Hardware: ${h.os} · ${h.cores} cores · ${h.deviceMemoryGB?`~${h.deviceMemoryGB} GB deviceMemory`:'deviceMemory not exposed'} · GPU: ${h.gpuRenderer.slice(0,90)}`);
      log('probe',`Micro-bench: ${b.gflops} GFLOPS (${b.iterations} iters in ${b.ms} ms, JS Float32 FMA loop)`);
      // Never send a native session token to a user-edited URL (including a prior browser setting).
      const dUrl=native?'http://127.0.0.1:8765':(settings.daemon||'http://127.0.0.1:8765').replace(/\/+$/,'');
      let sessionToken=native?'':settings.daemonToken;
      if(native){ try{ sessionToken=await getDaemonToken(); }catch(e:any){ log('daemon',`Native pairing failed: ${e?.message||e}`); } }
      let dStatus:DaemonStatus={connected:false}; let daemonDryRun=true;
      try{
        const r=await fetch(`${dUrl}/api/status`,{headers:daemonHeaders(sessionToken)}); const j=await r.json();
        if(r.ok&&j?.name==='canopy-daemon'){
          daemonDryRun=j.dryRun!==false;
          dStatus={connected:true,paired:j.paired===true,note:j.paired?'token ok':'token required',version:j.version};
        }
      }catch{}
      setDaemonStatus(dStatus); daemonRef.current={url:dUrl,token:sessionToken,ok:!!dStatus.paired,dryRun:daemonDryRun};
      // 2) probes: direct from the browser; when blocked (CORS) and the daemon is paired, retry through the daemon proxy
      let probes=await probeBackends({ollama:settings.ollama,lmstudio:settings.lmstudio,llama:settings.llama,daemon:dUrl,token:sessionToken});
      if(daemonRef.current.ok){ for(const id of ['ollama','lmstudio','llama'] as const){ const p=probes.find(x=>x.id===id); if(p&&p.status!=='connected'){
        const path=`/proxy/${id}${id==='ollama'?'/api/tags':id==='lmstudio'?'/v1/models':'/health'}`;
        // On initial render daemonOk still reflects the previous React state; use this fresh token directly.
        let via:any=null;
        try{ const r=await fetch(dUrl+path,{headers:daemonHeaders(sessionToken),signal:AbortSignal.timeout(1500)}); if(r.ok) via=await r.json(); }catch{}
        if(via){ const models=id==='ollama'?via.models?.map((m:any)=>m.name):id==='lmstudio'?via.data?.map((m:any)=>m.id):undefined; probes=probes.map(x=>x.id===id?{...x,status:'connected' as const,models,detail:`via daemon proxy · ${x.detail}`}:x); }
      } } }
      setBackends(probes);
      const conn=probes.find(x=>x.id!=='daemon'&&x.status==='connected');
      if(conn){ log('backend',`${conn.name} CONNECTED (${conn.latencyMs} ms) — ${conn.detail}`); setStatusLine(`${conn.name} paired · deterministic fast-path still first`); }
      else if(daemonRef.current.ok){ log('backend','Daemon connected; llama-server / Ollama / LM Studio not reachable even through the daemon proxy.'); setMetrics({gen:null,pp:null,ttft:null,model:''}); }
      else if(!silent){ log('backend',`No local backend reachable — fail-closed: deterministic fast-path only. Ollama :11434 / LM Studio :1234 / llama-server :8080 timed out, refused, or browser CORS blocked.`); setMetrics({gen:null,pp:null,ttft:null,model:''}); }
      if(daemonRef.current.ok) log('daemon',`Daemon v${dStatus.version} connected at ${dUrl} — SQLite history + guarded OS input${native?' · auto-paired by desktop app (token in memory only)':' · optional Windows keychain in developer mode'}`);
      else if(dStatus.connected) log('daemon',native?`Daemon at ${dUrl} did not confirm the native session — no commands will run.`:`Daemon at ${dUrl} needs the pairing token (Settings › Daemon & Pairing).`);
    }catch(e:any){ log('probe',`Probe error: ${e?.message||e}`); }
    setProbing(false);
  },[settings.ollama,settings.lmstudio,settings.llama,settings.daemon,settings.daemonToken,settings.daemonAutoPair,settings.daemonDryRun,log,daemonOk]);

  // ── Per-process AI resolution: each process (STT cleanup, Planner, Vision, Router, Docs) ──
  // has its OWN provider/model/endpoint/prompt, or inherits the main Language Model.
  function resolveProcessTarget(cfg:ProcessAiConfig): {endpoint:string; kind:'ollama'|'lmstudio'|'llama'; model:string; headers:Record<string,string>; catalogModel?:GgufModel} | {error:string} {
    if(!cfg.enabled) return {error:'This process AI is disabled in Settings.'};
    if(cfg.provider==='none') return {error:'Provider set to Disabled for this process.'};
    if(!isLlmProvider(cfg.provider) && cfg.provider!=='inherit') return {error:`Provider “${cfg.provider}” is not an LLM backend (template/browser only).`};
    const prov = cfg.provider==='inherit' ? (connectedBackend?.id||'') : cfg.provider;
    if(!prov) return {error:'No local backend paired for the inherited/main model — fail-closed. Start Ollama / LM Studio / llama-server and Re-probe.'};
    const custom = cfg.endpointOverride.trim();
    const globalEp = prov==='ollama'?settings.ollama:prov==='lmstudio'?settings.lmstudio:settings.llama;
    const route = custom ? {endpoint:custom, headers:{} as Record<string,string>} : modelRoute(prov, globalEp);
    const served = backends.find(b=>b.id===prov)?.models;
    const catalogModel = CATALOG.find(m=>m.id===cfg.modelId);
    // Always the REAL backend model id (never a display name like "Qwen3.5 4B Instruct").
    const model = backendModelId(cfg.modelId, cfg.customModel, id=>CATALOG.find(m=>m.id===id), served||[]);
    return {endpoint:route.endpoint, kind:prov as 'ollama'|'lmstudio'|'llama', model, headers:route.headers, catalogModel};
  }
  /** runInference already assembles the streamed tokens into plain text; this strips reasoning blocks (<think>…</think>, e.g. DeepSeek-R1 distills) and ``` fences so JSON extraction is reliable. */
  function extractStreamText(raw:string):string{
    return raw.replace(/<think>[\s\S]*?<\/think>/gi,'').replace(/```(?:json)?/gi,'').trim();
  }
  /** Pre-fill the planner's static system-prompt prefix on llama-server so the first real plan skips it (KV/prompt-prefix reuse). */
  async function warmPlanner(reason:string){
    if(!bubbleCfg.warmPrefix) return;
    const cfg=(settings.processes||cloneDefaults()).llm; const t=resolveProcessTarget(cfg);
    if('error' in t||t.kind!=='llama') return;
    // Warm with the EXACT static system prompt the planner sends (system field) — so slot 0 reuses it.
    const r=await warmLlamaPrefix(t.endpoint,renderTemplate(cfg.systemPrompt,metaOf('llm').sampleVars),0,25000,t.model,t.headers);
    setWarmInfo(r.ok?`KV prefix warm · ${r.detail}`:'');
    log('warm',`${reason}: ${r.detail}`);
  }
  async function runProcessAi(proc:ProcessId, cfg:ProcessAiConfig, vars:Record<string,string>={}, rank=0, imageDataUrl?:string){
    void rank;
    const meta=metaOf(proc);
    const allVars={...meta.sampleVars,...vars};
    // Vision task mode shapes the instruction sent with the frame (describe / targets / ocr / both).
    const renderedUser=renderTemplate(cfg.userTemplate,allVars)+(proc==='vision'?`\n\n${VISION_MODES[settings.visionMode]||VISION_MODES.both}`:'');
    const renderedSys=renderTemplate(cfg.systemPrompt,allVars);
    const attempt=async(c:ProcessAiConfig)=>{
      const t=resolveProcessTarget(c);
      if('error' in t) return {ok:false,text:'',detail:t.error,genTokS:null as number|null,ttftMs:null as number|null,totalMs:0,tokens:null as number|null};
      // Image bytes are attached only for vision and only when the caller verified the model can see images.
      const sees = proc==='vision' && !!imageDataUrl && canSeeImages(t.kind, t.model, t.catalogModel);
      // Honors THIS process's timeout + streaming; the planner is pinned to llama-server slot 0 so its KV prefix stays resident.
      const r=await runInference(t.endpoint,t.kind,t.model,renderedUser,{temperature:c.temperature,systemPrompt:renderedSys,maxTokens:c.maxTokens,timeoutMs:c.timeoutSec*1000,stream:c.streaming,slot:proc==='llm'?0:undefined,headers:t.headers,...(sees?{imageDataUrl}:{})});
      if(r.ok){
        setMetrics({gen:r.genTokS,pp:ppText(r),ttft:r.ttftMs,model:t.model});
        if(r.cacheN!=null){ log('kv',`${meta.short}: KV reuse ${r.cacheN} cached / ${r.promptN??'?'} evaluated prompt tokens (prompt ${r.ppMs??'?'} ms)`); if(proc==='llm') setWarmInfo(`KV prefix warm · last plan reused ${r.cacheN} cached tokens`); }
      }
      return {...r, targetModel:t.model, targetEndpoint:t.endpoint};
    };
    let res:any=await attempt(cfg);
    if(!res.ok && cfg.fallbackProvider!=='none' && cfg.fallbackProvider!==cfg.provider){
      log('process-ai',`${meta.short} primary AI failed (${res.detail}) — trying fallback provider once`);
      const fb:any=await attempt({...cfg,provider:cfg.fallbackProvider,endpointOverride:cfg.endpointOverride});
      if(fb.ok) res=fb;
    }
    return {...res, renderedUser, renderedSys};
  }
  async function testProcessAi(proc:ProcessId, cfg:ProcessAiConfig):Promise<string>{
    const meta=metaOf(proc);
    if(!cfg.enabled||cfg.provider==='none'||cfg.provider==='browser'||cfg.provider==='whisper'){
      return `[${meta.label}] ${!cfg.enabled?'DISABLED':`provider=${cfg.provider} (no LLM call)`}\nRendered prompt preview:\nSYSTEM: ${renderTemplate(cfg.systemPrompt,meta.sampleVars)}\n\nUSER: ${renderTemplate(cfg.userTemplate,meta.sampleVars)}`;
    }
    const r:any=await runProcessAi(proc,cfg);
    const head=`[${meta.label}] provider=${cfg.provider} model=${r.targetModel||cfg.customModel||'—'} temp=${cfg.temperature} endpoint=${r.targetEndpoint||'—'}${proc==='vision'?' · text only (no frame attached in a test run)':''}`;
    if(!r.ok) return `${head}\nFAIL-CLOSED — nothing executed.\n${r.detail}\n\nRendered USER prompt sent:\n${r.renderedUser}`;
    log('process-ai',`${meta.short} AI test OK — TTFT ${r.ttftMs}ms Gen ${r.genTokS} tok/s`);
    return `${head}\nTTFT ${r.ttftMs} ms · Gen ${r.genTokS} tok/s · ${r.totalMs} ms\n\n${String(r.text).slice(0,3000)}`;
  }

  // Launch: probe hardware + backends (auto-pair only when enabled), prune history by retention, run the self-tests.
  useEffect(()=>{ if(settings.daemonAutoPair) reprobe(true); else reprobe(true); runSelfTests().then(setTests); pruneLocalHistory(); log('boot','Canopy started — fail-closed. Dry-run default ON. Kill-switch: Ctrl+Alt+Shift+X.'); /* eslint-disable-next-line */ },[]);
  /** Deletes stored history entries older than the retention setting (0 = keep until cleared). Runs on launch and on every new entry. */
  function pruneLocalHistory(){
    const days=settings.retentionDays; if(!days||days<=0) return;
    const cut=Date.now()-days*86400000;
    setHistory(prev=>{ const next=prev.filter(h=>h.ts==null||h.ts>=cut); if(!native&&next.length!==prev.length){ try{localStorage.setItem('canopy-history-v1',JSON.stringify(next));}catch{} } return next; });
  }
  // Push-to-talk key from Settings → Tauri registers the same OS-global accelerator.
  useEffect(()=>{ const acc=comboToAccelerator((settings.pttKey||'Alt+Space').trim()||'Alt+Space'); Promise.resolve(host?.setHotkey?.(acc)).then((ok:boolean|undefined)=>{ if(ok===false) log('keys',`OS host could not register ${acc} as a global shortcut — ${settings.pttKey} still works while Canopy is focused.`); }).catch(()=>{}); /* eslint-disable-next-line */ },[settings.pttKey,host]);
  // Daemon: keep retention + dry-run setting in sync once the daemon is paired.
  useEffect(()=>{ if(!daemonOk) return; daemonFetch('/api/settings',{method:'POST',body:JSON.stringify(native?{retentionDays:settings.retentionDays}:{retentionDays:settings.retentionDays,dryRun:settings.daemonDryRun})});
    // Load SQLite history when the daemon is connected and the browser store is empty, or merge it in.
    daemonFetch('/api/history',{method:'GET'}).then((j:any)=>{ if(j?.entries){ serverHistory.current=true; setHistory(prev=>{ const ids=new Set(prev.map(h=>h.id)); const extra=j.entries.filter((e:any)=>!ids.has(e.id)).map((e:any)=>({id:e.id,ts:e.ts,time:new Date(e.ts).toLocaleTimeString([],{hour12:false}),cmd:e.cmd,status:e.status,detail:e.detail,reasons:e.reasons||[]})); return [...extra,...prev].slice(0,120); }); } }).catch(()=>{});
    // eslint-disable-next-line
  },[daemonOk,settings.retentionDays,settings.daemonDryRun,native]);
  useEffect(()=>{ setDryRun(settings.dryRunDefault); },[settings.dryRunDefault]);
  const changeDryRun=useCallback(async(v:boolean)=>{
    if(native){
      try{
        const confirmed=await setDaemonDryRun(v); // Rust requires a registered OS-global kill-switch before OFF
        daemonRef.current.dryRun=confirmed;
        setDryRun(confirmed);
        setSettings({dryRunDefault:confirmed,daemonDryRun:confirmed});
        log('safety',`Native DRY-RUN ${confirmed?'ON':'OFF'} (confirmed by the daemon)`);
      }catch(e:any){ log('safety',`DRY-RUN unchanged: ${e?.message||e}`); setStatusLine(`Cannot change DRY-RUN: ${e?.message||e}`); }
    }else{
      setDryRun(v); setSettings({dryRunDefault:v});
      log('safety',`Dry-run ${v?'ON — actions rehearsed only':'OFF — native execution requires a paired daemon'}`);
    }
  },[native,setSettings,log]);
  useEffect(()=>{ if(stream&&videoRef.current&&!(videoRef.current as any).srcObject) (videoRef.current as any).srcObject=stream; },[stream,view,capturing]);

  const toneWrap=(base:string)=>{
    switch(tone){
      case 'Friendly': return `Hey! ${base} 🙂`;
      case 'Formal': return `Acknowledged. ${base}`;
      case 'Developer': return `[canopy] ${base} :: route=deterministic latency<50ms outcome=rehearsed`;
      default: return base;
    }
  };

  /** Safety blocker: a dangerous fast-path command ("delete temp files") that was refused at the gate must not run when the user re-sends it. Cleared by Stop / Kill / an approval. */
  const blockedRef=useRef<string|null>(null);
  const executeRoute=useCallback(async(cmd:string,route:RouteResult,approved:boolean,rank=0)=>{
    const epoch=killEpochRef.current; const halted=()=>epoch!==killEpochRef.current; // Stop/Kill bumps the epoch → this run must not act any further
    if(rank===2&&!daemonOk) rank=1;          // daemon gating only exists when the daemon is paired
    bubbleDispatch({type:'EXEC',label:route.needsLLM?'Planning…':'Executing…'});
    setLastRoute(route); setRunning(true);
    setModState(s=>({...s,queueLength:Math.max(0,s.queueLength)}));
    if(rank===2 && !route.needsLLM && daemonOk){
      // The daemon, not the React router, is the final authority. An approved
      // UI gate is first staged in the daemon, then consumed exactly once.
      setStatusLine('Daemon: checking safety gate…');
      const rules=settings.autoApproveRules.split('\n');
      let r=await daemonFetch('/api/run',{method:'POST',body:JSON.stringify({cmd,approved:false,rules})});
      if(halted()){ setRunning(false); setPending(null); return; }
      if(r?.status==='pending'){
        if(!approved){
          const reasons=Array.isArray(r.reasons)?r.reasons:['Daemon requires approval'];
          setPending({cmd,route,reasons,rank:2});
          bubbleDispatch({type:'NEEDS_APPROVAL',summary:`Daemon approval: “${cmd}”`,reasons});
          addHistory({cmd,status:'pending',detail:`Daemon requires approval — ${reasons.join(', ')}`,reasons,route});
          setStatusLine('Daemon needs approval — nothing executed yet.');
          setRunning(false); return;
        }
        r=await daemonFetch('/api/run',{method:'POST',body:JSON.stringify({cmd,approved:true,rules})});
        if(halted()){ setRunning(false); setPending(null); return; }
      }
      const detail=r?.detail||'Daemon did not answer — nothing executed';
      log('daemon',`${cmd} → ${detail}`);
      addHistory({cmd,status:r?.status==='executed'?'executed':r?.ok&&r?.status==='dry-run'?'dry-run':'blocked',detail,route});
      if(r?.ok) bubbleDispatch({type:'DONE',message:detail}); else bubbleDispatch({type:'FAIL',message:detail});
      setStatusLine(detail);
      setRunning(false); setPending(null); return;
    }
    if(route.needsLLM){
      const procs=settings.processes||cloneDefaults();
      const plannerCfg=procs.llm; const routerCfg=procs.router;
      const dangerNow=checkDangerous(cmd);
      // 1) Router AI (its OWN model/prompt) classifies first when enabled with an LLM provider.
      //    A confident "blocked" verdict stops the task fail-closed BEFORE planning.
      if(routerCfg.enabled && (isLlmProvider(routerCfg.provider)||routerCfg.provider==='inherit') && resolveProcessTarget(routerCfg) && !('error' in resolveProcessTarget(routerCfg))){
        setStatusLine('Router AI classifying…');
        const rv:any=await runProcessAi('router',routerCfg,{command:cmd,deterministic:route.fastPath?'fast-path match (over budget / approval gate)':'no match',dangerReasons:dangerNow.reasons.join(', ')||'none',fastPathMs:String(settings.fastPathMs)},rank);
        if(halted()){ setRunning(false); setPending(null); setModState(s=>({...s,inferenceRunning:false})); return; }
        if(rv.ok){
          const jm=extractStreamText(String(rv.text)).match(/\{[\s\S]*\}/);
          try{
            const verdict=jm?JSON.parse(jm[0]):null;
            if(verdict){
              log('router-ai',`Router verdict: route=${verdict.route} confidence=${verdict.confidence} reason=${verdict.reason||''} (threshold ${settings.routerThreshold})`);
              if(verdict.route==='blocked' && (verdict.confidence??0)>=settings.routerThreshold){
                const msg=`Router AI blocked this task fail-closed: ${verdict.reason||'unsafe/ambiguous'}`;
                log('router-ai',msg); setStatusLine(msg);
                bubbleDispatch({type:'FAIL',message:msg});
                addHistory({cmd,status:'blocked',detail:msg,route}); setRunning(false); setPending(null); return;
              }
            }
          }catch{ log('router-ai','Router AI output was not valid JSON — ignoring verdict, planner still gated by approval rules.'); }
        } else {
          log('router-ai',`Router AI unavailable (${rv.detail}) — continuing to planner assignment (fail-closed gates still apply).`);
        }
      }
      // 2) Planner AI — uses the Planner process's OWN provider/model/endpoint/system+user prompts.
      const target=resolveProcessTarget(plannerCfg);
      if(blockedRef.current===cmd){ setRunning(false); setPending(null); bubbleDispatch({type:'STOP',reason:'Blocked — needs approval'}); setStatusLine('Blocked fail-closed: this dangerous command needs approval. Approve it in the dock, or press Stop.'); return; }
      if('error' in target){
        const msg=`Multi-step task blocked fail-closed — Planner AI: ${target.error}`;
        log('router',msg); setStatusLine(msg);
        bubbleDispatch({type:'FAIL',message:msg});
        addHistory({cmd,status:'blocked',detail:msg,route});
        setRunning(false); setPending(null); return;
      }
      setModState(s=>({...s,inferenceRunning:true}));
      setStatusLine(`Asking Planner AI (${target.model} @ ${target.endpoint}) for a JSON plan…`);
      const res:any=await runProcessAi('llm',plannerCfg,{command:cmd,screen:activeTarget?`Practice Desktop, ${activeTarget} selected`:'Practice Desktop',history:history.slice(0,3).map(h=>h.cmd).join(' · ')||'none',dryRun:String(dryRun),tone},rank);
      setModState(s=>({...s,inferenceRunning:false}));
      if(halted()){ setRunning(false); setPending(null); return; }   // cancelled: Stop/Kill already reset the bubble; never leave the dock in 'running'
      if(!res.ok){ log('llm',`Planner AI failed: ${res.detail}`); setStatusLine(`Planner AI failed (${res.detail}) — nothing executed.`); bubbleDispatch({type:'FAIL',message:`Planner AI failed: ${res.detail}`}); addHistory({cmd,status:'blocked',detail:res.detail,route}); setRunning(false); setPending(null); return; }
      setInferOut(res.text);
      log('llm',`Planner (${res.targetModel||target.model}): TTFT ${res.ttftMs} ms · Gen ${res.genTokS} tok/s · ${res.totalMs} ms total — telemetry strip updated from real response`);
      // extract JSON plan if present and validate
      const m=extractStreamText(res.text).match(/\[[\s\S]*\]/);
      if(m){ try{ const plan=JSON.parse(m[0]); const v=validatePlan(plan); log('schema',v.valid?`Plan valid (${plan.length} actions)`:`Plan INVALID: ${v.errors.join('; ')} — rejected fail-closed`); if(v.valid){ actOnPractice(plan[0],cmd); } }catch{ log('schema','No parseable JSON plan in model output — nothing executed.'); } }
      else log('schema','Model returned no JSON array — nothing executed (fail-closed). Raw output in Console.');
      addHistory({cmd,status:'dry-run',detail:`Planner AI plan rehearsed (${res.targetModel||target.model}) · TTFT ${res.ttftMs}ms · Gen ${res.genTokS} tok/s`,route});
      bubbleDispatch({type:'DONE',message:`Plan ready · ${res.ttftMs}ms TTFT`});
      setRunning(false); setPending(null); return;
    }
    // deterministic
    const a=route.actions[0];
    const delay=new Promise(r=>setTimeout(r,180));
    await delay;
    if(halted()){ setRunning(false); setPending(null); return; }
    actOnPractice(a,cmd);
    // No paired daemon: NEVER send OS input from this fallback. A paired daemon
    // takes the /api/run branch above and enforces its own gate independently.
    const detail=`${describeAction(a)} — rehearsed on Practice Canvas (no OS input)`;
    log('exec',toneWrap(`${detail} · ${route.latencyMs} ms fast-path`));
    setStatusLine(toneWrap(`Rehearsed in ${route.latencyMs} ms (LLM bypassed): ${describeAction(a)}`));
    addHistory({cmd,status:'dry-run',detail,route});
    bounceFade();
    bubbleDispatch({type:'DONE',message:`Done in ${route.latencyMs} ms`});
    setRunning(false); setPending(null);
  },[backends,activeModel,dryRun,log,addHistory,tone,settings,daemonOk]);

  function describeAction(a:any):string{
    if(!a) return 'no action';
    switch(a.kind){ case 'open_app': return `open ${a.target}`; case 'click': return `click ${a.target}`; case 'hotkey': return `press ${(a.keys||[]).join('+')}`; case 'type_text': return `type “${String(a.text||'').slice(0,40)}”`; case 'scroll': return `scroll ${a.text==='-1200'?'down':'up'}`; case 'screenshot': return 'take screenshot'; default: return a.kind; }
  }
  function actOnPractice(a:any,cmd:string){
    if(!a) return;
    const findTarget=(label:string)=>TARGETS.find(t=>t.label.toLowerCase()===label.toLowerCase())||TARGETS.find(t=>label.toLowerCase().includes(t.id)||label.toLowerCase().includes(t.label.toLowerCase()));
    if(a.kind==='open_app'||a.kind==='click'){
      const t=findTarget(a.target||cmd);
      if(t){ setCursor({x:t.x+3,y:t.y+3}); setActiveTarget(t.id); log('canvas',`Cursor → ${t.label} @ ${t.x}%,${t.y}% (click rehearsed)`); }
      else { setCursor({x:30+Math.random()*40,y:30+Math.random()*30}); log('canvas',`No Practice target named “${a.target}” — cursor moved to free canvas space`); }
    } else if(a.kind==='hotkey'){
      const keys=(a.keys||[]).join('+').toLowerCase();
      setModState({ctrl:keys.includes('ctrl'),alt:keys.includes('alt'),shift:keys.includes('shift'),meta:keys.includes('meta')||keys.includes('win'),stuckKeys:[],queueLength:0,inferenceRunning:false});
      log('canvas',`Hotkey rehearsed: ${(a.keys||[]).join('+')} (modifiers shown in System Probe; Kill releases them)`);
      setTimeout(()=>setModState(s=>({...s,ctrl:false,alt:false,shift:false,meta:false})),1200);
    } else if(a.kind==='screenshot'){
      log('canvas','Screenshot rehearsed — use Screen Guide live capture for real frames');
    } else if(a.kind==='type_text'){
      log('canvas',`Typed (rehearsed): “${String(a.text||'').slice(0,80)}”`);
    } else if(a.kind==='scroll'){
      log('canvas',`Scroll rehearsed: ${a.text}`);
    }
  }

  const dispatch=useCallback(async(raw?:string)=>{
    const cmd=(raw??command).trim(); if(!cmd||running) return;
    // Settings → AI Router: fast-path switch, fast-path budget and LLM-only mode all shape the route.
    const route=routeCommand(cmd,{fastPath:settings.fastPath,fastPathMs:settings.fastPathMs,llmOnly:settings.llmOnlyMultiStep});
    // EVERY command — fast-path matches included — goes through the danger classifier BEFORE anything runs.
    const danger=checkDangerous(cmd);
    const ruins = danger.dangerous ? danger.reasons : [];
    setLastRoute(route);
    bubbleDispatch({type:'SUBMIT',label:route.needsLLM?'Planning…':danger.dangerous?'Checking safety…':'Routing…'});
    log('router',`"${cmd}" → ${route.fastPath?`FAST-PATH ${route.latencyMs}ms`:'LLM-REQUIRED'} · ${route.summary}`);
    if(settings.showJsonSchema) log('schema',JSON.stringify(route.actions));
    const rules=settings.autoApproveRules.split('\n');
    const needsDangerGate = danger.dangerous && requiresApproval(cmd, rules);
    const needsMultiGate = route.needsLLM && settings.confirmMultiStep;
    if(danger.dangerous){ blockedRef.current=cmd; }   // a dangerous command may run only after it has been approved
    if(needsDangerGate || needsMultiGate){
      // Hard gates (delete / password / finance) are ALWAYS listed; an auto-approved soft gate is not shown as 'Approval'.
      const gateReasons=needsDangerGate ? ruins : ['Multi-step LLM plan'];
      bubbleDispatch({type:'NEEDS_APPROVAL',summary:route.needsLLM?`Multi-step task: “${cmd}”`:`${describeAction(route.actions[0])} — “${cmd}”`,reasons:gateReasons});
      // With the daemon paired, gated commands are approved in the daemon so IT runs them (otherwise the local runner below).
      const rank=0; // the app previews + answers first; Approve then goes to the daemon (/api/run approved:true)
      setPending({cmd,route,reasons:gateReasons,rank});
      setStatusLine(`Approval required${needsDangerGate?` — ${ruins.join(', ')}`:''}. Nothing executed yet (fail-closed).`);
      addHistory({cmd,status:'pending',detail:`Awaiting approval — ${needsDangerGate?ruins.join(', '):'multi-step plan'}`,reasons:ruins,route});
      log('gate',`FAIL-CLOSED GATE: approval required (${gateReasons.join(', ')||'multi-step'}). Approve in dock or press Stop.`);
      return;
    }
    if(danger.dangerous){
      log('gate',`Auto-approve rule matched a SOFT gate (${ruins.join(', ')}) — recorded as Auto-approved (no gate)${hardGate(ruins)?' (hard gate — never auto-approved)':''}${dryRun?' · rehearsed (dry-run)':''}${daemonOk&&!daemonRef.current.dryRun?' · daemon dry-run is OFF':''}`);
      addHistory({cmd,status:'dry-run',detail:`Auto-approved by rule (soft gate: ${ruins.join(', ')}) — no approval needed${dryRun?' · rehearse':''}`,reasons:ruins,route});
    }
    await executeRoute(cmd,route,false,daemonOk&&!route.needsLLM?2:0);   // paired daemon reclassifies every deterministic command
  },[command,running,settings,executeRoute,log,addHistory,dryRun,daemonOk]);

  /** Releases the microphone completely: analyser loop, MediaStream tracks, AudioContext, recognition, and the shared peak meter. */
  const releaseMic=useCallback(()=>{
    cancelAnimationFrame(rafRef.current);
    try{ recogRef.current?.stop(); }catch{}
    micStreamRef.current?.getTracks().forEach(t=>t.stop()); micStreamRef.current=null;
    try{ audioCtxRef.current?.close(); }catch{}
    audioCtxRef.current=null; analyserRef.current=null;
    meterRef.current=emptyMeter(24);
    setListening(false); setMicLevel(0); setMicPeak(0);
  },[]);
  const stopAction=useCallback((why='Stopped by user')=>{
    killEpochRef.current++;                    // any executeRoute still awaiting a backend must not act when it resumes
    const aborted=abortAllInference();         // closes live HTTP streams → llama-server / Ollama stop generating
    daemonFetch('/api/stop',{method:'POST'}).catch(()=>{});   // tell the daemon to drop its in-flight send
    blockedRef.current=null;
    setPending(null); setRunning(false); setPttOn(false); releaseMic();
    setHistory(prev=>prev.map(h=>h.status==='pending'?{...h,status:'rejected',detail:'Cancelled — nothing executed'}:h));
    Object.values(dlCtlRef.current).forEach(c=>{try{c.abort();}catch{}});
    if(native) setDownloads(d=>Object.fromEntries(Object.entries(d).map(([id,s])=>[id, s.state==='downloading'||s.state==='hashing'?{...s,state:'paused'}:s])));
    // Reset out of Planning / approval at once (bubbleReducer sends STOP from any active state back to idle).
    bubbleDispatch({type:'STOP',reason:why});
    log('stop',`${why} — pending cleared, ${aborted} in-flight inference request(s) aborted, mic released`); setStatusLine(why+'. Planning cleared, queue cleared, modifiers released.');
    setModState(s=>releaseAllModifiers(s));
  },[log,releaseMic,native]);

  const killSwitch=useCallback(()=>{
    const rel=releaseAllModifiers(modState);
    stopAction('KILL-SWITCH');
    setModState(rel);
    bubbleDispatch({type:'KILL',released:rel.released});
    setKillFlash(true); setTimeout(()=>setKillFlash(false),2200);
    log('kill',`Ctrl+Alt+Shift+X — released [${rel.released.join(', ')||'none stuck'}], queue=${rel.queueLength}, inference killed, downloads aborted`);
    addHistory({cmd:'(kill-switch)',status:'killed',detail:`Released: ${rel.released.join(', ')||'—'} · queue cleared · inference stopped`});
    setStatusLine('Kill-switch fired — all actions cancelled, modifiers released.');
  },[modState,stopAction,log,addHistory]);

  /** Approve the pending gated action — shared by the dock, Ctrl+Enter, the bubble and History (same gate, same handler). */
  const approvePending=useCallback(()=>{
    if(!pending||running) return;                   // no pending command (e.g. cleared by Stop/Kill) → do nothing
    const p=pending; setPending(null); if(blockedRef.current===p.cmd) blockedRef.current=null;   // approval unblocks this command
    setHistory(prev=>prev.map(h=>h.status==='pending'&&h.cmd===p.cmd?{...h,detail:'Approved by user',reasons:[]}:h));
    bubbleDispatch({type:'APPROVE'});
    if(daemonOk && !p.rank){ p.rank=2; }   // paired daemon runs approved commands itself
    executeRoute(p.cmd,p.route,true,p.rank??1);
  },[pending,running,executeRoute]);
  /** Approve a History row: the row must match the command that is actually pending. Marks the row so it cannot be approved twice. */
  const approveHistory=useCallback((h:HistEntry)=>{
    if(!pending||pending.cmd!==h.cmd){ setStatusLine('That history entry is no longer pending — nothing executed. Send the command again to get a new approval.'); log('gate',`History approve ignored: "${h.cmd}" is not the pending command`); return; }
    setHistory(prev=>prev.map(x=>x.id===h.id?{...x,status:'rejected',detail:'Superseded — approved from another control'}:x));
    approvePending();
  },[pending,approvePending,log]);

  // Global hotkeys
  useEffect(()=>{
    const onKey=(e:KeyboardEvent)=>{
      const combo=`${e.ctrlKey?'Ctrl+':''}${e.altKey?'Alt+':''}${e.shiftKey?'Shift+':''}${e.metaKey?'Meta+':''}${e.key.length===1?e.key.toUpperCase():e.key}`;
      if(matchCombo(settings.killKey||'Ctrl+Alt+Shift+X',e)){
        e.preventDefault();
        // The OS-global listener already delivers this press even when focused.
        // Never process it twice (and never allow shortcut capture to swallow it).
        if(!native||!hostInfo?.hotkeys?.kill) killSwitch();
        return;
      }
      if(captureNext){ e.preventDefault(); setCapturedCombo(combo); setCaptureNext(false); setSettings({pttKey:combo}); log('keys',`Push-to-talk key set to ${combo}`); return; }
      if(e.key.toLowerCase()==='escape'){  if(settingsOpen) setSettingsOpen(false); else if(helpOpen) setHelpOpen(false); else if(pending||running) stopAction(); return; }
      if(settingsOpen&&tabRef.current==='shortcuts'&&(e.ctrlKey||e.altKey||e.metaKey)&&e.key.toLowerCase()!=='x'){ e.preventDefault(); const c2=[e.ctrlKey?'Ctrl':null,e.altKey?'Alt':null,e.shiftKey?'Shift':null,e.metaKey?'Meta':null,e.key===' '?'Space':e.key.length===1?e.key.toUpperCase():e.key].filter(Boolean).join('+'); setSettings({pttKey:c2}); log('keys',`Push-to-talk key set to ${c2}`); return; }
      if(!settingsOpen&&!helpOpen&&matchCombo(settings.pttKey||'Alt+Space',e)){
        e.preventDefault();
        if(!native||!hostInfo?.hotkeys?.ptt) togglePTT();
        return;
      }
    };
    window.addEventListener('keydown',onKey);
    return ()=>window.removeEventListener('keydown',onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [killSwitch,settingsOpen,helpOpen,pending,running,captureNext,settings.pttKey,settings.killKey,native,hostInfo?.hotkeys?.kill,hostInfo?.hotkeys?.ptt]);

  // Mic analyser loop
  const startMeter=()=>{
    const loop=()=>{
      const an=analyserRef.current;
      if(an){
        const data=new Uint8Array(an.frequencyBinCount); an.getByteTimeDomainData(data);
        let sum=0; for(let i=0;i<data.length;i++){ const v=(data[i]-128)/128; sum+=v*v; }
        const rms=Math.sqrt(sum/data.length);
        meterRef.current=computeMeterFrame(data,24,meterRef.current);   // per-frame MAX amplitude per bin + decaying peak-hold → bubble waveform
        const lvl=Math.min(1,rms*3.2);
        setMicLevel(lvl); setMicPeak(prev=>Math.max(lvl,prev*0.985));
      }
      rafRef.current=requestAnimationFrame(loop);
    };
    rafRef.current=requestAnimationFrame(loop);
  };

  async function togglePTT(force?:boolean){
    const next=force!==undefined?force:!pttOn;
    setPttOn(next);
    if(next){
      bubbleDispatch({type:'PTT_ON'});
      warmPlanner('push-to-talk pressed');   // prefill the planner prefix while the user is still speaking
      setMicErr(''); setListening(true); setStatusLine(`Listening… speak, then toggle PTT off (${settings.pttKey||'Alt+Space'}) or press Enter to dispatch.`);
      // real mic meter
      try{
        const stream=await navigator.mediaDevices.getUserMedia({audio:true});
        micStreamRef.current=stream;
        const ctx=new (window.AudioContext||(window as any).webkitAudioContext)();
        audioCtxRef.current=ctx;
        const src=ctx.createMediaStreamSource(stream); const an=ctx.createAnalyser(); an.fftSize=512; src.connect(an);
        analyserRef.current=an; startMeter();
      }catch(e:any){ setMicErr('Mic unavailable ('+(e?.name||'error')+') — type instead. Meter idle.'); log('mic',`getUserMedia failed: ${e?.message||e} — falling back to typed input`); }
      // speech recognition if available
      const SR=(window as any).SpeechRecognition||(window as any).webkitSpeechRecognition;
      if(SR){
        try{
          const r=new SR(); r.lang=settings.sttLanguage; r.interimResults=true; r.continuous=true;
          recogRef.current=r;
          r.onresult=(ev:any)=>{
            let interim='',finalTxt='';
            for(let i=ev.resultIndex;i<ev.results.length;i++){ const res=ev.results[i]; if(res.isFinal) finalTxt+=res[0].transcript; else interim+=res[0].transcript; }
            if(interim) setCommand(interim);
            if(finalTxt){
              setCommand(finalTxt);
              log('stt',`Final transcript staged: “${finalTxt}” ${settings.confirmTranscript?'(confirm in dock before dispatch)':''}`);
              // STT Cleanup AI (its OWN prompt/model in Settings › Speech to Text) — fail-safe to raw text
              const sttCfg=(settings.processes||cloneDefaults()).stt;
              if(sttCfg.enabled && (isLlmProvider(sttCfg.provider)||sttCfg.provider==='inherit') && !('error' in resolveProcessTarget(sttCfg))){
                runProcessAi('stt',sttCfg,{transcript:finalTxt,language:settings.sttLanguage,rawConfidence:'browser'}).then((cr:any)=>{
                  if(cr.ok){ const cleaned=extractStreamText(cr.text).trim().split('\n').filter(Boolean).pop()||''; if(cleaned && cleaned.length<2000){ setCommand(cleaned); log('stt',`Cleanup AI (${sttCfg.provider}) cleaned transcript → “${cleaned}”`); if(!settings.confirmTranscript) setTimeout(()=>dispatch(cleaned),300); } }
                  else log('stt',`Cleanup AI unavailable (${cr.detail}) — raw transcript kept (fail-safe).`);
                }).catch(()=>{});
              } else if(!settings.confirmTranscript) setTimeout(()=>dispatch(finalTxt),300);
            }
          };
          r.onerror=(ev:any)=>{ log('stt',`Recognition error: ${ev.error}`); };
          r.start();
        }catch(e:any){ log('stt',`SpeechRecognition failed to start: ${e?.message||e}`); }
      } else {
        log('stt', settings.sttEngine==='whisper'?'Local Whisper is not implemented yet (no Whisper engine exists in this build) — type to stage a transcript, or switch the engine to browser SpeechRecognition.':'No SpeechRecognition API in this browser — type to stage transcript.');
      }
    } else {
      releaseMic();
      bubbleDispatch({type:'PTT_OFF',staged:!!command.trim()});
      setStatusLine(command.trim()?'Transcript staged in dock — review, then Enter / Send.':'PTT off.');
    }
  }

  // Screen capture
  async function startCapture(){
    setScreenErr('');
    try{
      const s=await navigator.mediaDevices.getDisplayMedia({video:{frameRate:3} as any,audio:false});
      setStream(s);
      if(videoRef.current) videoRef.current.srcObject=s;
      setTimeout(()=>{ if(videoRef.current) videoRef.current.srcObject=s; },50);
      setCapturing(true); setFramesSent(0);
      log('vision',`Live capture started — adaptive ${settings.adaptiveFps} FPS, inference downscale max ${settings.visionMaxPx}px`);
      const fpsVal=settings.visionFps;
      let lastT=performance.now(); let sent=0;
      const iv=setInterval(()=>{
        const v=videoRef.current; const c=previewRef.current;
        if(v&&c&&v.videoWidth){
          const scale=Math.min(1, settings.visionMaxPx/Math.max(v.videoWidth,v.videoHeight));
          c.width=Math.max(2,Math.round(v.videoWidth*scale)); c.height=Math.max(2,Math.round(v.videoHeight*scale));
          const ctx=c.getContext('2d'); if(ctx) ctx.drawImage(v,0,0,c.width,c.height);
          // cheap frame hash to decide send (adaptive)
          try{ const d=ctx?.getImageData(0,0,Math.min(32,c.width),Math.min(18,c.height)).data; let h=''; if(d) for(let i=0;i<d.length;i+=97) h+=d[i]; if(h!==lastHashRef.current){ lastHashRef.current=h; sent++; setFramesSent(sent); } }catch{}
        }
        const now=performance.now(); setActualFps(Math.round(1000/Math.max(1,now-lastT))); lastT=now;
      }, settings.adaptiveFps? Math.round(1000/fpsVal):1000);
      fpsTimerRef.current=iv;
      s.getVideoTracks()[0].addEventListener('ended',()=>stopCapture(s));
    }catch(e:any){ setScreenErr(`Capture cancelled/unavailable: ${e?.name||e?.message||e}`); log('vision',`getDisplayMedia: ${e?.message||e}`); }
  }
  function stopCapture(existing?:MediaStream){
    const s=existing||stream; s?.getTracks().forEach(t=>t.stop());
    clearInterval(fpsTimerRef.current); setCapturing(false); setStream(null); setActualFps(0);
    log('vision','Live capture stopped — tracks released');
  }

  // Hugging Face — native mode validates via the daemon and stores ONLY in the OS keychain.
  async function hfConnect(){
    const tok=hfTokenInput.trim(); if(!tok){ return; }
    setHfBusy(true);
    if(native){
      try{
        const identity=await hfStoreToken(tok);
        setHfUser({...identity,_masked:identity.masked});
        setHfTokenMem(''); setHfTokenInput('');
        log('hf',`Connected as ${identity.name} · token ${identity.masked} stored in the native OS keychain`);
        setStatusLine(`Hugging Face connected: ${identity.name}`);
      }catch(e:any){ log('hf',`Native HF connect failed: ${e?.message||e} — no plaintext fallback`); setStatusLine(`HF connect failed: ${e?.message||e}`); }
      finally { setHfBusy(false); }
      return;
    }
    try{
      const r=await fetch('https://huggingface.co/api/whoami-v2',{headers:{Authorization:`Bearer ${tok}`}});
      if(!r.ok){ log('hf',`whoami-v2 HTTP ${r.status} — token rejected, not stored`); setStatusLine(`HF connect failed: HTTP ${r.status}. Check token / licence acceptance.`); setHfBusy(false); return; }
      const j=await r.json();
      setHfTokenMem(tok);
      setHfUser({...j,_masked:maskToken(tok)});
      if(daemonOk){ const dh=await daemonFetch('/api/hf/connect',{method:'POST',body:JSON.stringify({token:tok})}).catch(()=>null); if(dh?.connected) log('hf','Daemon: token stored in the Windows Credential Manager'); else if(dh?.error) log('hf','Daemon keychain: '+dh.error+' — token kept in memory only'); }
      log('hf',`Connected as ${j.name||j.fullname||'user'} (whoami-v2 OK) — token kept masked ${maskToken(tok)}, memory-only in browser / OS keychain in desktop`);
      setStatusLine(`Hugging Face connected: ${j.name||''}`);
    }catch(e:any){ log('hf',`whoami-v2 fetch failed: ${e?.message||e} (network/CORS) — not stored`); setStatusLine('HF connect failed (network). Token not stored.'); }
    setHfBusy(false);
  }
  async function hfDisconnect(){
    if(native){
      try{ await hfDeleteToken(); log('hf','Removed HF credential from the native OS keychain'); }
      catch(e:any){ log('hf',`Keychain deletion failed: ${e?.message||e}`); setStatusLine('HF disconnect failed: OS keychain could not delete the credential.'); return; }
    }else if(daemonOk){ const r=await daemonFetch('/api/hf/disconnect',{method:'POST'}).catch(()=>null); if(r) log('hf','Daemon: HF token removed from the OS credential store'); }
    setHfUser(null); setHfTokenMem(''); setHfTokenInput(''); log('hf','Disconnected — token purged from memory');
  }
  useEffect(()=>{
    if(!native) return;
    let live=true;
    void hfStatus().then(identity=>{
      if(!live||!identity) return;
      setHfUser({...identity,_masked:identity.masked});
      if(identity.validated) log('hf',`Reconnected using OS keychain (${identity.masked})`);
      else log('hf','HF token saved in OS keychain but unverified this session (offline or expired). Disconnect or retry when online.');
    }).catch(e=>{ if(live) log('hf',`OS keychain: ${e?.message||e} (no plaintext fallback)`); });
    return()=>{live=false;};
  },[native,log]);

  /** Native downloads are streamed + incrementally hashed by the bundled daemon, not WebView OPFS. */
  function showNativeModelStatus(m:GgufModel,s:NativeModelStatus){
    dlRecvRef.current[m.id]=s.received;
    const total=s.total||m.sizeGB*1e9;
    setDownloads(d=>({...d,[m.id]:{
      pct:Math.max(0,Math.min(100,Math.round(s.received/total*100))),
      state:s.state,received:s.received,
      ...(s.sha?{sha:s.sha}:{}),
      ...(s.mode?{resume:s.mode}:{}),
      hashState:s.hashState,
      hashMsg:s.hashState==='verified'?'Real file SHA-256 matches the Hugging Face LFS oid':s.hashState==='mismatch'?'SHA-256 mismatch — GGUF not trusted':s.state==='hashing'?'Hashing real file bytes on disk without buffering…':undefined,
      ...(s.error?{error:s.error}:{}),
    }}));
  }
  async function pollNativeModel(m:GgufModel, signal:AbortSignal, activate:boolean){
    for(;;){
      const s=await nativeModelStatus(m.id);
      showNativeModelStatus(m,s);
      if(s.state==='complete'&&s.hashState==='verified'){
        if(activate){ setSettings({activeModelId:m.id}); setStatusLine(`Downloaded & SHA-256 verified ${m.name} (${fmtBytes(s.received)})`); }
        else setStatusLine(`SHA-256 verified ${m.name} (${s.sha?.slice(0,16)}…)`);
        log('sha256',`${m.id}: real file digest ${s.sha} matches the HF LFS oid`);
        return;
      }
      if(s.state==='error'||s.state==='cancelled'||s.state==='paused'||s.state==='unverified'){
        if(s.error) { log('download',`${m.id}: ${s.error}`); setStatusLine(`Model download failed: ${s.error}`); }
        return;
      }
      if(signal.aborted) return;
      await new Promise(r=>setTimeout(r,500));
    }
  }
  async function downloadNativeModel(m:GgufModel){
    if(activeDl.current[m.id]) return;
    const ctl=new AbortController();
    dlCtlRef.current[m.id]=ctl;
    activeDl.current[m.id]={ctl,resume:null};
    setDownloads(d=>({...d,[m.id]:{pct:0,state:'downloading',received:0,hashState:'unverified'}}));
    try{
      const started=await nativeModelDownload(m.id);
      showNativeModelStatus(m,started);
      log('download',`${m.id}: native disk stream started (${started.mode==='resumed'?'Range resume requested':'fresh'})`);
      await pollNativeModel(m,ctl.signal,true);
    }catch(e:any){ const error=String(e?.message||e); log('download',`${m.id}: ${error}`); setDownloads(d=>({...d,[m.id]:{pct:0,state:'error',received:dlRecvRef.current[m.id]||0,error}})); }
    finally{ delete activeDl.current[m.id]; delete dlCtlRef.current[m.id]; }
  }
  async function pauseDownload(id:string,cancel=false){
    if(!native){ dlCtlRef.current[id]?.abort(); return; }
    dlCtlRef.current[id]?.abort();
    try{
      const status=await nativeModelPause(id,cancel);
      const model=CATALOG.find(m=>m.id===id);
      if(model) showNativeModelStatus(model,status);
      log('download',`${id}: ${cancel?'cancelled (partial bytes deleted)':'paused (partial bytes kept)'}`);
    }catch(e:any){ log('download',`${id}: could not ${cancel?'cancel':'pause'} — ${e?.message||e}`); }
  }

  /** Verify a model's REAL downloaded bytes against the expected HF LFS SHA-256. No hash of made-up text. */
  async function checkModelSha(m:GgufModel):Promise<{sha:string; match:boolean|null; expected:string|null; source:string}>{
    const small=smallDownloadBytesRef.current[m.id];
    const file=small?null:await readOpfsFile(m.file);
    if(!file&&!small){ throw new Error('No complete download found in this browser (OPFS or bounded memory) for '+m.file); }
    const sha=await sha256Source(file?{chunks:[file]}:{bytes:small});
    const exp=await fetchExpectedSha256(m, fetch);
    return {sha, expected:exp.sha, match: exp.sha ? sha===exp.sha : null, source:exp.source};
  }
  async function shaFile(m:GgufModel):Promise<{sha:string; verdict:string; hs:'verified'|'mismatch'|'unverified'; msg:string}>{
    setDownloads(d=>({...d,[m.id]:{...(d[m.id]||{pct:0,state:'complete',received:0}),hashState:'hashing',hashMsg:'Hashing the downloaded file bytes…'}}));
    let res; try{ res=await checkModelSha(m); }catch(e:any){ setDownloads(d=>({...d,[m.id]:{...(d[m.id]||{pct:0,state:'idle',received:0}),state:'unverified',hashState:'unverified',hashMsg:e?.message||String(e)}})); throw e; }
    const hs: 'verified'|'mismatch'|'unverified' = res.match===true?'verified':res.match===false?'mismatch':'unverified';
    const verdict=hs==='verified'?'Verified — matches the HF LFS hash':hs==='mismatch'?'Mismatch against the expected HF LFS hash':'Unverified — no expected hash from HF ('+res.source+')';
    setDownloads(d=>({...d,[m.id]:{...d[m.id],sha:res.sha,hashState:hs,hashMsg:verdict+(res.expected?' · expected '+res.expected.slice(0,16)+'…':''),...(hs==='mismatch'?{state:'error',error:'SHA-256 mismatch — file not trusted. Delete the file and download again.'}:{})}}));
    return {sha:res.sha, verdict:String(verdict).toUpperCase(), hs, msg:verdict};
  }
  const activeDl = useRef<Record<string,{ctl:AbortController; resume:(()=>void)|null}>>({});

  // Resumable download: streamDownload validates 206 + Content-Range before appending; OPFS keeps multi-GB out of RAM; SHA-256 = real file bytes vs HF LFS oid.
  async function downloadModel(m:GgufModel,resume=false){
    if(native){ await downloadNativeModel(m); return; }
    const prev=activeDl.current[m.id]; if(prev) return;
    if(!resume) delete smallDownloadBytesRef.current[m.id];
    const ctl=new AbortController(); dlCancelledRef.current.delete(m.id); activeDl.current[m.id]={ctl,resume:resume?()=>{downloadModel(m,true);}:null}; dlCtlRef.current[m.id]=ctl;
    const startBytes=resume?(dlRecvRef.current[m.id]||0):0;
    if(!resume) dlRecvRef.current[m.id]=0;
    const json={headers:{} as Record<string,string>}; if(hfTokenMem) json.headers.Authorization=`Bearer ${hfTokenMem}`;
    setDownloads(d=>({...d,[m.id]:{pct:Math.round((startBytes/(m.sizeGB*1e9))*100),state:'downloading',received:startBytes,resume:resume?'resumed':'fresh',hashState:undefined}}));
    log('download',`${resume?'Resuming':'Downloading'} ${m.file} from HF${startBytes?` Range: bytes=${startBytes}-`:''}`);
    const sink=await opfsSink(m.file);
    try{
      const res=await streamDownload({url:hfResolveUrl(m),startBytes,expectedTotal:m.sizeGB*1e9,signal:ctl.signal,headers:json.headers,sink,
        onProgress:(received,total)=>setDownloads(d=>{ dlRecvRef.current[m.id]=received; return {...d,[m.id]:{...d[m.id],pct:Math.min(100,Math.round((received/total)*100)),state:'downloading',received}}; })});
      if(!res.ok){
        if(res.kind==='status'&&(res.status===401||res.status===403)){ setDownloads(d=>({...d,[m.id]:{pct:0,state:'error',received:startBytes,error:`HTTP ${res.status} — ${m.gated?'gated repo: accept licence on HF first':'check HF token scopes'}. Download paused fail-closed.`}})); log('download',`${m.id} HTTP ${res.status} — gated/auth. Accept licence: https://huggingface.co/${m.repo}`); }
        else if(res.kind==='resume'){ setDownloads(d=>({...d,[m.id]:{...d[m.id],pct:Math.round((startBytes/(m.sizeGB*1e9))*100),state:'paused',received:startBytes,resume:'restarted',error:res.error+' Press Download again to start from byte 0 (200 Restarted).'}})); log('download',`${m.id} resume refused: ${res.error} — partial file kept, download paused`); }
        else if(res.kind==='status'){ setDownloads(d=>({...d,[m.id]:{pct:0,state:'error',received:startBytes,error:`HTTP ${res.status} from HF resolve (browser CORS may block large files)`}})); log('download',`${m.id} HTTP ${res.status}`); }
        else if(res.kind==='storage'||res.kind==='integrity'){ setDownloads(d=>({...d,[m.id]:{pct:0,state:'error',received:startBytes,error:res.error,hashState:'unverified'}})); log('download',`${m.id}: ${res.error}`); }
        return;
      }
      dlRecvRef.current[m.id]=res.received;
      if(!res.sinkUsed&&res.bytes) smallDownloadBytesRef.current[m.id]=res.bytes;
      // Resume succeeds only on an exact 206; a 200 on resume is refused.
      const rm: 'resumed'|'restarted'|'fresh' = res.mode;
      const resumeLabel = rm==='resumed'?'206 Resumed':undefined;
      setDownloads(d=>({...d,[m.id]:{...d[m.id],pct:100,state:'complete',received:res.received,resume:rm,hashState:'hashing',hashMsg:'Hashing the downloaded file bytes…'}}));
      log('download',`${m.file} transfer complete · ${resumeLabel||'fresh download'} (HTTP ${res.status})`);
      const verified=await shaFile(m);
      if(verified.hs!=='verified'){
        setDownloads(d=>({...d,[m.id]:{...d[m.id],state:verified.hs==='mismatch'?'error':'unverified',error:verified.msg}}));
        setStatusLine(`${m.name} not activated: ${verified.msg}`);
        log('sha256',`${m.id}: ${verified.msg}`);
        return;
      }
      setDownloads(d=>({...d,[m.id]:{...d[m.id],pct:100,state:'complete',received:res.received,sha:verified.sha,hashState:'verified'}}));
      log('download',`Verified ${m.file} — ${(res.received/1e9).toFixed(2)} GB · SHA-256 ${verified.sha.slice(0,16)}…`);
      setSettings({activeModelId:m.id});
      setStatusLine(`Downloaded & SHA-256 verified ${m.name}`);
    }catch(e:any){
      if(e?.name==='AbortError' && dlCancelledRef.current.has(m.id)){
        setDownloads(d=>({...d,[m.id]:{pct:0,state:'cancelled',received:0}}));
        log('download',`Cancelled ${m.id} — partial bytes discarded`);
      } else if(e?.name==='AbortError'){
        const recv=dlRecvRef.current[m.id]||0;
        setDownloads(d=>({...d,[m.id]:{pct:Math.min(99,Math.round((recv/(m.sizeGB*1e9))*100)),state:'paused',received:recv}}));
        log('download',`Paused ${m.id} at ${fmtBytes(recv)} — Resume will send Range: bytes=${recv}-`);
      } else {
        setDownloads(d=>({...d,[m.id]:{pct:0,state:'error',received:dlRecvRef.current[m.id]||0,error:`Fetch failed: ${e?.message||e} — browser CORS may block large Hugging Face files.`}}));
        log('download',`${m.id} failed: ${e?.message||e}`);
      }
    } finally { delete activeDl.current[m.id]; }
  }
  function cancelDownload(id:string){
    if(native){ void pauseDownload(id,true); return; }
    delete smallDownloadBytesRef.current[id];
    dlCancelledRef.current.add(id); dlCtlRef.current[id]?.abort(); dlRecvRef.current[id]=0; setDownloads(d=>({...d,[id]:{pct:0,state:'cancelled',received:0}})); log('download',`Cancelled ${id} — partial bytes discarded`);
  }
  async function verifySha(m:GgufModel){
    if(native){
      setStatusLine(`Hashing the downloaded file ${m.file} on disk…`);
      try{ const s=await nativeModelVerify(m.id); showNativeModelStatus(m,s); await pollNativeModel(m,new AbortController().signal,false); }
      catch(e:any){ log('sha256',`${m.id}: ${e?.message||e}`); setStatusLine(`SHA-256 check failed: ${e?.message||e}`); }
      return;
    }
    setStatusLine(`Hashing the downloaded file ${m.file} (real bytes)…`);
    try{ const v=await shaFile(m); log('sha256',`${m.id}: SHA-256 of the downloaded file = ${v.sha} — ${v.verdict}`); setStatusLine(`SHA-256 ${v.verdict} (${v.sha.slice(0,20)}…)`); }
    catch(e:any){ log('sha256',`${m.id}: ${e?.message||e}`); setStatusLine(`SHA-256 check failed: ${e?.message||e}`); }
  }

  async function pairDaemon(){
    log('daemon',native?'Re-probing the automatically paired bundled daemon and optional local model servers':`Developer probe: daemon ${settings.daemon||'http://127.0.0.1:8765'} · Ollama ${settings.ollama} · LM Studio ${settings.lmstudio} · llama-server ${settings.llama} ${settings.daemonToken?'with daemon token (masked '+maskToken(settings.daemonToken)+')':'(no daemon token set)'}`);
    await reprobe();
  }
  async function analyzeScreenWithVision(){
    const cfg=(settings.processes||cloneDefaults()).vision;
    const target=resolveProcessTarget(cfg);
    if('error' in target){ setVisionOut(`Vision AI unavailable — fail-closed.\n${target.error}`); return; }
    // Only claim to see the screen when real captured frame bytes are attached.
    const v=videoRef.current; const c=previewRef.current; let frame=''; let pixels=false;
    if(capturing&&v&&c&&v.videoWidth&&c.width>0&&c.height>0){ try{ frame=captureFrameDataUrl(); pixels=!!frame; }catch{} }
    const sees=!!frame&&canSeeImages(target.kind,target.model,target.catalogModel);
    setVisionAttach(!pixels?'none':sees?'attached':'text-only');
    if(!pixels){ setVisionOut('No screen frame yet — nothing was sent. Start live capture on Screen Guide (getDisplayMedia), then run this again. The Vision AI is never called without real frame bytes.'); return; }
    if(!sees){ setVisionOut(`The Vision model “${target.model}” (${target.kind}) cannot read images, so no frame was attached — nothing was sent. Pick a multimodal model (Gemma 3 4B IT) in Settings › Vision & Screen Guide.`); log('vision-ai',`vision model ${target.model} is text-only — request refused, no pretend analysis`); return; }
    setVisionBusy(true); setVisionOut('Vision AI analyzing the captured frame…');
    const r:any=await runProcessAi('vision',cfg,{goal:command.trim()||'locate the clickable targets on this screen',width:String(v!.videoWidth),height:String(v!.videoHeight),maxPx:String(settings.visionMaxPx),fps:String(settings.visionFps),detectedTargets:activeTarget||'none'},0,frame);
    setVisionBusy(false);
    if(!r.ok){ setVisionOut(`Vision AI unavailable — fail-closed.\n${r.detail}\n\nSet a dedicated Vision model/prompt in Settings › Vision & Screen Guide.`); log('vision-ai',`Vision AI failed: ${r.detail}`); return; }
    const cleaned=extractStreamText(r.text);
    setVisionOut(cleaned.slice(0,2500));
    log('vision-ai',`Vision AI (${r.targetModel||cfg.provider}) replied to a ${Math.round(frame.length/1024)} KB JPEG frame — TTFT ${r.ttftMs}ms Gen ${r.genTokS} tok/s`);
    const jm=cleaned.match(/\{[\s\S]*\}/);
    if(jm){ try{ const parsed=JSON.parse(jm[0]); const t=parsed.targets?.[0]; if(t&&typeof t.x==='number'){ setCursor({x:t.x*100,y:t.y*100}); setActiveTarget(null); log('vision-ai',`First target “${t.label||'target'}” → cursor ${Math.round(t.x*100)}%,${Math.round(t.y*100)}% (normalized→physical mapping in Console canvas log)`); } }catch{} }
  }
  function captureFrameDataUrl():string{
    const v=videoRef.current; let c=previewRef.current;
    if(!c){ c=document.createElement('canvas'); }
    const scale=Math.min(1, settings.visionMaxPx/Math.max(v!.videoWidth,v!.videoHeight));
    c.width=Math.max(2,Math.round(v!.videoWidth*scale)); c.height=Math.max(2,Math.round(v!.videoHeight*scale));
    const ctx=c.getContext('2d'); if(!ctx) return ''; ctx.drawImage(v!,0,0,c.width,c.height);
    return c.toDataURL('image/jpeg',0.82);
  }
  async function runBackendInference(){
    const conn=backends.find(b=>b.id!=='daemon'&&b.status==='connected');
    if(!conn){ log('llm','Inference blocked fail-closed — no backend connected. Start Ollama/LM Studio/llama-server and Re-probe.'); setInferOut('No backend connected — fail-closed. Nothing sent.'); return; }
    setInferOut('Streaming…');
    const ep=modelRoute(conn.id,conn.endpoint);
    const model=conn.models?.[0]||activeModel.backendId;
    const res=await runInference(ep.endpoint,conn.id as any,model,inferPrompt,{headers:ep.headers});
    if(res.ok){ setMetrics({gen:res.genTokS,pp:ppText(res),ttft:res.ttftMs,model}); setInferOut(res.text); log('llm',`${conn.name}: TTFT ${res.ttftMs}ms Gen ${res.genTokS} tok/s (${res.detail})`); }
    else { setInferOut(`Failed: ${res.detail}`); log('llm',`Inference failed: ${res.detail}`); }
  }

  const monitors=useMemo(()=>simulateMonitors(),[]);
  const mon=monitors[0];
  const onCanvasMove=(e:React.MouseEvent)=>{
    const el=canvasWrapRef.current; if(!el) return;
    const r=el.getBoundingClientRect(); const nx=(e.clientX-r.left)/r.width, ny=(e.clientY-r.top)/r.height;
    const m=normalizedToPhysical(Math.max(0,Math.min(1,nx)),Math.max(0,Math.min(1,ny)),r.width,r.height,mon);
    setHoverCoord({nx,ny,...m});
  };
  const clickTarget=(t:typeof TARGETS[number])=>{
    setActiveTarget(t.id); setCursor({x:t.x+3,y:t.y+3});
    const el=canvasWrapRef.current; const r=el?.getBoundingClientRect();
    const m=r?normalizedToPhysical(t.x/100,t.y/100,r.width,r.height,mon):null;
    log('canvas',`Target ${t.label} clicked @ ${t.x}%,${t.y}%${m?` → CSS (${m.cssX},${m.cssY}) → physical (${m.physX},${m.physY}) on ${mon.name} @${mon.scaleFactor}×`:''} ${dryRun?'(dry-run rehearsal)':''}`);
    setStatusLine(`${t.label} rehearsed${dryRun?' (dry-run)':''} · physical coords in Console log`);
  };

  const tonePreview=useMemo(()=>toneWrap(`Opened Notepad in 3.1 ms (deterministic).`),[tone]);

  const ramText=hw? (hw.heapUsedMB!=null? `${(hw.heapUsedMB/1024).toFixed(2)} / ${hw.deviceMemoryGB?`~${hw.deviceMemoryGB}`:'—'} GB` : hw.deviceMemoryGB?`~${hw.deviceMemoryGB} GB total`:'—') : '—';
  const signalRows = hw? [
    ['OS',hw.os],['CPU cores',String(hw.cores||'—')],['RAM (heap / device)',ramText],['Free/total',hw.heapTotalMB?`${hw.heapUsedMB} MB heap · total heap ${hw.heapTotalMB} MB`:'deviceMemory only (browser)'],['GPU renderer',hw.gpuRenderer],['VRAM / backend',`${hw.backendHint} · target ≤4 GB`],['Screen',`${hw.screen} @${mon.scaleFactor}× DPI`],
  ]:[];

  const practiceCanvas=(compact=false)=>(
    <div>
      <div ref={canvasWrapRef} onMouseMove={onCanvasMove} className="relative w-full aspect-[16/10] rounded-xl overflow-hidden border border-slate-700/70 select-none"
        style={{background:'linear-gradient(160deg,#0e2a3a 0%,#123a4a 35%,#0b1e33 70%,#071426 100%)'}}>
        <div className="absolute inset-x-0 top-0 h-9 bg-slate-950/70 backdrop-blur flex items-center gap-2 px-3 border-b border-white/10">
          <span className="w-2.5 h-2.5 rounded-full bg-red-400/80"/><span className="w-2.5 h-2.5 rounded-full bg-amber-300/80"/><span className="w-2.5 h-2.5 rounded-full bg-emerald-400/80"/>
          <span className="text-[11px] text-slate-300 ml-1">Practice Desktop — {capturing?'LIVE SCREEN':'rehearsal canvas (no real apps launched)'}</span>
          <span className="ml-auto text-[10px] mono text-slate-400 hidden md:block">{mon.width}×{mon.height} @{mon.scaleFactor}×</span>
        </div>
        {capturing&&<video ref={videoRef} autoPlay playsInline muted className="absolute inset-0 w-full h-full object-cover opacity-85 pointer-events-none"/>}
        {capturing&&stream? <></> : <div className="absolute inset-0 pt-9">
          <div className="absolute left-[6%] top-[18%] w-[52%] h-[46%] rounded-lg bg-slate-100/95 shadow-2xl overflow-hidden">
            <div className="h-6 bg-slate-200 flex items-center px-2 gap-1.5"><span className="w-2 h-2 rounded-full bg-red-400"/><span className="w-2 h-2 rounded-full bg-amber-300"/><span className="text-[10px] text-slate-600 font-medium ml-1">{activeTarget==='notepad'?'Untitled — Notepad (rehearsal)':TARGETS.find(t=>t.id===activeTarget)?.label||'Desktop'}</span></div>
            <div className="p-2.5 text-[11px] leading-relaxed text-slate-700 font-mono">{activeTarget==='terminal'?'$ canopy rehearsal — no shell executed (dry-run gate)':activeTarget==='notepad'?'Type here via command: "type hello" — Canopy rehearses keystrokes on this canvas.':'Click a circular target, or say "open Notepad". Cursor + physical coords log below.'}</div>
          </div>
        </div>}
        {TARGETS.map(t=>{const Icon=t.icon; const act=activeTarget===t.id; return (
          <button key={t.id} onClick={()=>clickTarget(t)} title={`${t.label} — rehearsed click`}
            className="absolute group" style={{left:`${t.x}%`,top:`${t.y}%`,transform:'translate(-50%,-50%)'}}>
            <span className={`absolute inset-0 rounded-full border-2 ${act?'border-emerald-300':'border-cyan-300/70'} pulse-ring`}/>
            <span className={`relative w-11 h-11 rounded-full flex items-center justify-center border-2 shadow-lg backdrop-blur transition-transform group-hover:scale-110 ${act?'bg-emerald-500 border-emerald-200 text-white':'bg-slate-900/80 border-cyan-300/80 text-cyan-200'}`}><Icon size={19}/></span>
            <span className="block text-[10px] font-medium text-white/90 mt-1 drop-shadow" style={{textShadow:'0 1px 4px rgba(0,0,0,.8)'}}>{t.label}</span>
          </button>);})}
        <div className="absolute pointer-events-none transition-all duration-300 z-10" style={{left:`${cursor.x}%`,top:`${cursor.y}%`}}>
          <MousePointer2 size={22} className="text-white fill-white drop-shadow-[0_2px_3px_rgba(0,0,0,.7)]"/>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-[11px] text-slate-400 mono">
        <span>cursor {Math.round(cursor.x)}%,{Math.round(cursor.y)}%</span>
        <span>{hoverCoord?`hover → phys (${hoverCoord.physX}, ${hoverCoord.physY}) @${mon.scaleFactor}×`:'hover canvas for physical coords'}</span>
        <span className="ml-auto">{activeTarget?`selected: ${TARGETS.find(t=>t.id===activeTarget)?.label}`:'no target selected'}</span>
      </div>
      {!compact&&<canvas ref={previewRef} className="hidden"/>}
    </div>
  );

  /* ───────── Overlay bubble: snapshot, host bridge, fullscreen auto-hide, warm prefix ───────── */
  const hiddenByFullscreen=shouldHideForFullscreen({autoHide:bubbleCfg.autoHideFullscreen,ownFullscreen,hostFullscreenApp:hostInfo?.fullscreenApp??null});
  const bubbleSnap:BubbleSnapshot=useMemo(()=>({
    state:machine.state,haltKind:machine.haltKind,message:machine.message,summary:machine.summary,risk:machine.risk,reasons:machine.reasons,killed:machine.killed,
    edge:bubbleCfg.edge,offset:bubbleCfg.offset,autoDockSec:bubbleCfg.autoDockSec,warm:warmInfo||undefined,hidden:!bubbleCfg.enabled||hiddenByFullscreen,
  }),[machine,bubbleCfg,warmInfo,hiddenByFullscreen]);
  const handleBubbleAction=(a:BubbleAction)=>{
    switch(a){
      case 'approve': approvePending(); break;
      case 'stop': stopAction('Stopped from bubble'); break;
      case 'kill': killSwitch(); break;
      case 'ptt': togglePTT(); break;
      case 'ack': bubbleDispatch({type:'ACK'}); break;
    }
  };
  const actionRef=useRef(handleBubbleAction); actionRef.current=handleBubbleAction;
  const hotkeyRef=useRef<{ptt:()=>void;kill:()=>void}>({ptt:()=>{},kill:()=>{}}); hotkeyRef.current={ptt:()=>{ if(!settingsOpen&&!helpOpen) togglePTT(); },kill:killSwitch};

  useEffect(()=>{   // fullscreen of Canopy's OWN page (Fullscreen API / PWA display-mode). Other apps' fullscreen needs the OS host.
    const mq=typeof window.matchMedia==='function'?window.matchMedia('(display-mode: fullscreen)'):null;
    const chk=()=>setOwnFullscreen(!!document.fullscreenElement||!!mq?.matches);
    chk(); document.addEventListener('fullscreenchange',chk); mq?.addEventListener?.('change',chk);
    return()=>{ document.removeEventListener('fullscreenchange',chk); mq?.removeEventListener?.('change',chk); };
  },[]);
  useEffect(()=>{   // Tauri bridge: global hotkeys, overlay-window actions, native diagnostics, dragged position
    if(!host) return;
    const offs=[host.onAction(a=>actionRef.current(a)),host.onHotkey(k=>hotkeyRef.current[k]()),host.onHostInfo(i=>setHostInfo(i)),host.onPosition(p=>setBubbleCfg({edge:p.edge,offset:p.offset}))];
    return()=>offs.forEach(off=>off());
  },[host,setBubbleCfg]);
  useEffect(()=>{ host?.publishState(bubbleSnap); },[host,bubbleSnap]);
  useEffect(()=>{   // live waveform → overlay window at ~30 Hz, only while listening
    if(!host||machine.state!=='listening') return;
    const id=setInterval(()=>host.publishState({...bubbleSnap,meter:meterRef.current}),33);
    return()=>clearInterval(id);
  },[host,machine.state,bubbleSnap]);
  useEffect(()=>{   // error / stopped never linger: auto-acknowledge after 12 s (an approval request is NEVER auto-dismissed — fail-closed)
    if(machine.state!=='halted') return;
    const id=setTimeout(()=>bubbleDispatch({type:'ACK'}),12000);
    return()=>clearTimeout(id);
  },[machine.state,machine.since]);
  useEffect(()=>{   // warm the planner's KV prefix once llama-server is paired (or its prompt changes)
    if(connectedBackend?.id!=='llama'){ setWarmInfo(''); return; }
    warmPlanner('llama-server paired');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[bubbleCfg.warmPrefix,connectedBackend?.id,settings.llama,settings.processes?.llm?.systemPrompt,settings.processes?.llm?.provider]);

  const railOn=bubbleCfg.enabled&&(!host||hostInfo?.overlayAvailable===false)&&!hiddenByFullscreen; // Wayland: reserved rail; Windows/X11: optional native window
  const bubbleRail=railOn?<EdgeRail snap={bubbleSnap} meterRef={meterRef} onAction={handleBubbleAction} onMove={(edge,offset)=>setBubbleCfg({edge,offset})}/>:null;

  const viewTitle=NAV.find(n=>n.id===view)?.label||'Home';

  return (
  <div className="h-screen flex bg-[#070d18] text-slate-200 overflow-hidden">
    {/* ── Persistent left sidebar ── */}
    <aside className="w-[238px] shrink-0 bg-[#0a1322] border-r border-slate-800 flex flex-col min-h-0">
      <div className="px-4 pt-4 pb-3 border-b border-slate-800">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-emerald-400 to-cyan-600 flex items-center justify-center shadow-lg shadow-emerald-900/40"><Leaf size={19} className="text-white"/></div>
          <div><div className="font-bold text-white leading-none tracking-tight">Canopy</div><div className="text-[10px] text-slate-500 mt-1">Local-model desktop agent</div></div>
          <span className="ml-auto text-[9px] mono bg-slate-800 border border-slate-700 rounded px-1.5 py-0.5 text-slate-400">v0.9</span>
        </div>
        <div className="mt-3 flex items-center gap-1.5 text-[11px] bg-slate-900/80 border border-slate-800 rounded-lg px-2.5 py-1.5">
          <span className={`w-2 h-2 rounded-full ${daemonPaired?'bg-emerald-400':'bg-amber-400'} ${!daemonPaired?'blink':''}`}/>
          <span className="text-slate-300">{daemonPaired?`Backend connected · ${connectedBackend?.name}`:'Backend not connected'}</span>
        </div>
      </div>

      <nav className="flex-1 overflow-y-auto px-2.5 py-3 space-y-4 min-h-0">
        {['MAIN','TOOLS'].map(sec=>(
          <div key={sec}>
            <div className="px-2 text-[10px] font-semibold tracking-widest text-slate-500 mb-1.5">{sec}</div>
            <div className="space-y-0.5">
              {NAV.filter(n=>n.section===sec).map(n=>{const Icon=n.icon; const act=view===n.id; const pendingCount=n.id==='history'?history.filter(h=>h.status==='pending').length:0; return (
                <button key={n.id} onClick={()=>setView(n.id)} className={`w-full flex items-center gap-2.5 px-2.5 py-[8px] rounded-lg text-[13px] text-left transition-colors ${act?'bg-emerald-600/15 text-emerald-100 border border-emerald-700/40':'text-slate-300 hover:bg-slate-800/70 border border-transparent'}`}>
                  <Icon size={16} className={`shrink-0 ${act?'text-emerald-300':'text-slate-400'}`}/>
                  <span className="flex-1 truncate">{n.label}</span>
                  {n.id==='integrations'&&<span className="flex items-center gap-1"><span title={hfUser?'HF connected':'HF not connected'} className={`text-[8px] font-bold px-1 py-0.5 rounded ${hfUser?'bg-cyan-600/30 text-cyan-200':'bg-slate-800 text-slate-500'}`}>HF</span><span title={daemonPaired?'Local backend connected':'No local backend'} className={`text-[8px] font-bold px-1 py-0.5 rounded ${daemonPaired?'bg-emerald-600/30 text-emerald-200':'bg-slate-800 text-slate-500'}`}>LOCAL</span></span>}
                  {pendingCount>0&&<span className="text-[10px] bg-amber-500 text-black font-bold rounded-full px-1.5 py-0.5">{pendingCount}</span>}
                  {n.sub&&n.id!=='integrations'&&<span className="text-[9px] text-slate-500">{n.sub}</span>}
                </button>);})}
            </div>
          </div>
        ))}
        <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-3">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-200"><ShieldCheck size={13} className="text-emerald-300"/> Fail-closed</div>
          <p className="text-[11px] text-slate-500 leading-relaxed mt-1">Dry-run default · approval for delete / shell / clipboard / passwords / finance · no backend = no LLM actions.</p>
        </div>
      </nav>

      <div className="p-2.5 border-t border-slate-800 space-y-1">
        <button onClick={()=>setSettingsOpenTracked(true)} className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] text-slate-200 hover:bg-slate-800/80"><SettingsIcon size={16} className="text-slate-400"/> Settings<span className="ml-auto text-[9px] bg-slate-800 border border-slate-700 rounded px-1.5 py-0.5 text-slate-400">2-pane</span></button>
        <button onClick={()=>setHelpOpen(true)} className="w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] text-slate-300 hover:bg-slate-800/80"><CircleHelp size={16} className="text-slate-400"/> Get Help</button>
        <button onClick={()=>{setSettingsOpen(true);}} className="w-full flex items-center gap-2.5 bg-slate-900 border border-slate-800 hover:border-slate-700 rounded-xl px-2.5 py-2 text-left">
          <span className="w-8 h-8 rounded-full bg-gradient-to-br from-emerald-400 to-cyan-600 flex items-center justify-center text-[11px] font-bold text-white shrink-0">{settings.profileName.slice(0,2).toUpperCase()}</span>
          <span className="flex-1 min-w-0"><span className="block text-[12px] font-medium text-slate-100 truncate">{settings.profileName}</span><span className={`block text-[10px] truncate ${daemonOk?'text-emerald-300':'text-slate-500'}`}>{daemonOk?'Daemon paired':'Daemon not paired'}</span></span>
          <span className={`w-2 h-2 rounded-full shrink-0 ${daemonOk?'bg-emerald-400':'bg-slate-600'}`}/>
        </button>
      </div>
    </aside>

    {/* ── Main column ── */}
    <main className="flex-1 min-w-0 flex flex-col min-h-0 relative">
      {/* Single-line telemetry strip */}
      <header className="h-11 shrink-0 bg-[#0a1322] border-b border-slate-800 flex items-center gap-0 px-3 overflow-x-auto whitespace-nowrap text-[12px]">
        <span className="flex items-center gap-1.5 pr-3"><span className={`w-2 h-2 rounded-full ${daemonPaired?'bg-emerald-400':'bg-slate-600'}`}/><span className={`font-semibold ${daemonPaired?'text-emerald-300':'text-slate-400'}`}>{daemonPaired?`Backend connected · ${connectedBackend!.name}`:'Backend not connected'}</span><span className="text-slate-500 text-[10px] hidden xl:inline" title={`Active model: ${activeModel.name} ${activeModel.quant} · backend id ${activeModel.backendId}`}>· {activeModel.params} {activeModel.quant}</span>
          {!daemonPaired&&<button onClick={pairDaemon} className="ml-1 text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-600/50 hover:bg-amber-500/25 rounded-full px-2 py-0.5" title="Probe Ollama / LM Studio / llama-server">Probe backends</button>}
          <span className="ml-2 flex items-center gap-1 text-[10px]" title="Canopy daemon: SQLite history, retention, HF token keychain (Windows), allow-listed hotkeys. Paired = the daemon answered and accepted the token."><span className={`w-1.5 h-1.5 rounded-full ${daemonOk?'bg-emerald-400':'bg-slate-600'}`}/><span className={daemonOk?'text-emerald-300':'text-slate-500'}>{daemonOk?'Daemon paired':'Daemon not paired'}</span></span>
        </span>
        <Sep/><Tel label="Gen" value={metrics.gen!=null?`${metrics.gen} tok/s`:'—'} title="Generation speed from last real streaming inference"/>
        <Sep/><Tel label="PP" value={metrics.pp??'—'} title="Prompt processing from llama-server / Ollama timings: tok/s once ≥16 prompt tokens were evaluated, else ms. (+N cached) = tokens served from the warm KV prefix."/>
        <Sep/><Tel label="TTFT" value={metrics.ttft!=null?`${metrics.ttft} ms`:'—'} title="Time to first token (real, measured)"/>
        <Sep/><Tel label="RAM" value={ramText} title="JS heap used / deviceMemory total (browser signals)"/>
        <Sep/><span className="px-2.5 flex items-baseline gap-1.5 shrink-0" title={`${hw?.gpuRenderer||'GPU unknown'} — browsers cannot read free VRAM; the GB figure is your VRAM budget from Settings › Language Model, the backend tag comes from the real WebGL renderer.`}><span className="text-slate-500">VRAM</span><span className="font-medium text-slate-100 mono text-[11.5px]">≤{settings.vramBudgetGB} GB</span><span className="text-slate-400 text-[11px]">· {hw?shortBackend(hw.backendHint):'—'}</span></span>
        <span className="ml-auto flex items-center gap-2 pl-3">
          <button onClick={()=>{void changeDryRun(!dryRun);}} className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${dryRun?'bg-amber-500/15 border-amber-600/60 text-amber-300':'bg-slate-800 border-slate-700 text-slate-300'}`}>
            <span className={`w-2 h-2 rounded-full ${dryRun?'bg-amber-400':'bg-slate-500'}`}/> DRY-RUN {dryRun?'ON':'OFF'}
          </button>
          <button onClick={killSwitch} className="flex items-center gap-1.5 bg-red-600 hover:bg-red-500 text-white rounded-lg px-2.5 py-1 text-[11px] font-bold shadow-lg shadow-red-900/30"><OctagonX size={14}/> KILL <span className="hidden xl:inline font-normal text-red-100/90 text-[10px]">Ctrl+Alt+Shift+X</span></button>
        </span>
      </header>

      {killFlash&&<div className="absolute top-14 left-1/2 -translate-x-1/2 z-40 bg-red-600 text-white text-sm font-semibold px-4 py-2 rounded-xl shadow-2xl slide-up flex items-center gap-2"><OctagonX size={16}/> Kill-switch fired — queue cleared, modifiers released, inference stopped</div>}

      {/* Overlay bubble rail: a reserved layout strip below the telemetry strip — it PUSHES the workspace aside, it never overlays it (and never narrows the strip) */}
      {bubbleCfg.edge==='top'&&bubbleRail}
      <div className="flex-1 min-h-0 flex">
      {bubbleCfg.edge==='left'&&bubbleRail}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
      {/* Scrollable workspace — pb-24 keeps canvas clear of the dock */}
      <div className="flex-1 overflow-y-auto pb-24 min-h-0">
        <div className="px-4 lg:px-5 pt-4 max-w-[1440px] mx-auto w-full">
          <div className="flex items-center gap-3 mb-3.5">
            <h1 className="text-[17px] font-bold text-white tracking-tight">{viewTitle}</h1>
            <span className="text-[11px] text-slate-500">{view==='home'?'Practice canvas + real probe + model status':view==='console'?'Router, schema & raw backend I/O':view==='guide'?'Live getDisplayMedia capture → downscaled inference frames':view==='history'?'Every gated action, forever (locally)':view==='integrations'?'Hugging Face + Ollama / LM Studio / llama-server':view==='shortcuts'?'PTT Alt+Space · Kill Ctrl+Alt+Shift+X':view==='tone'?'How Canopy phrases confirmations':'Real signals from this machine/browser'}</span>
            <span className="ml-auto hidden md:flex items-center gap-1.5 text-[11px] mono text-slate-500"><span className="w-1.5 h-1.5 rounded-full bg-emerald-400"/>{hw?.online?'online':'offline'} · {nowT()}</span>
          </div>

          {view==='home'&&<div className="grid xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-4 items-start">
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-3.5">
              <div className="flex items-center gap-2 mb-3 flex-wrap">
                <h2 className="text-sm font-semibold text-white">Practice Desktop / Screen Guide Canvas</h2>
                <span className={`text-[10px] font-semibold rounded-full px-2 py-0.5 border ${capturing?'bg-red-500/15 text-red-300 border-red-700/50':dryRun?'bg-amber-500/10 text-amber-300 border-amber-700/40':'bg-cyan-500/10 text-cyan-300 border-cyan-700/40'}`}>{capturing?'● LIVE CAPTURE':dryRun?'DRY-RUN REHEARSAL':'REHEARSAL (browser)'}</span>
                <span className="ml-auto flex gap-1.5">
                  {!capturing?<button onClick={startCapture} className="text-[11px] bg-cyan-700 hover:bg-cyan-600 text-white px-2.5 py-1.5 rounded-lg flex items-center gap-1"><ScanEye size={13}/> Start live capture</button>:<button onClick={()=>stopCapture()} className="text-[11px] bg-red-700 hover:bg-red-600 text-white px-2.5 py-1.5 rounded-lg flex items-center gap-1"><Square size={13}/> Stop capture</button>}
                  <button onClick={()=>setView('guide')} className="text-[11px] bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1.5 rounded-lg">Screen Guide →</button>
                </span>
              </div>
              {practiceCanvas(false)}
              {screenErr&&<div className="text-xs text-red-300 mt-2">{screenErr}</div>}
              <div className="grid grid-cols-3 gap-2 mt-3 text-center">
                {[['Fast-path',lastRoute?`${lastRoute.latencyMs} ms`:'—'],['Route',lastRoute?(lastRoute.fastPath?'Deterministic':'LLM-required'):'—'],['Backend',connectedBackend?connectedBackend.name:'None (fail-closed)']].map(([k,v])=>(
                  <div key={k} className="bg-slate-900/70 border border-slate-800 rounded-lg py-2"><div className="text-[10px] text-slate-500 uppercase tracking-wide">{k}</div><div className="text-xs font-medium text-slate-200 mt-0.5 truncate px-1">{v}</div></div>))}
              </div>
            </section>

            <div className="space-y-4">
              <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
                <div className="flex items-center gap-2"><Blocks size={16} className="text-cyan-300"/><h2 className="text-sm font-semibold text-white">Integration & Models</h2>
                  <span className={`ml-auto text-[10px] font-semibold rounded-full px-2 py-0.5 ${hfUser?.validated===false?'bg-amber-600/20 text-amber-300':hfUser?'bg-emerald-600/20 text-emerald-300':'bg-slate-800 text-slate-400'}`}>{hfUser?.validated===false?'HF Saved · Unverified':hfUser?'HF Connected':'HF Not connected'}</span></div>
                <div className="mt-3 space-y-2 text-[13px]">
                  <Row k="Hugging Face" v={hfUser?`${hfUser.name||hfUser.fullname||'connected'} · ${hfUser._masked||maskToken(hfTokenMem)}`:'Not connected — token in Settings › Language Model'}/>
                  <Row k="Local backend" v={connectedBackend?`${connectedBackend.name} · ${connectedBackend.latencyMs} ms`:'None reachable — deterministic only'}/>
                  <Row k="Selected model" v={`${activeModel.name} · ${activeModel.quant} · ${activeModel.sizeGB} GB (backend preference)`}/>
                  <Row k="Compatibility" v={`${compatForVram(activeModel,settings.vramBudgetGB).label} · ${activeModel.score}/100 · VRAM ≈${activeModel.vramGB} GB`}/>
                  <Row k="Per-process AIs" v={(['llm','vision','router','docs','stt'] as ProcessId[]).map(pid=>{const c=(settings.processes||cloneDefaults())[pid]; return `${({llm:'Planner',vision:'Vision',router:'Router',docs:'Docs',stt:'STT'})[pid]}:${!c.enabled?'off':c.provider==='inherit'?'main':c.provider}`;}).join(' · ')}/>
                </div>
                {(()=>{ const dl=downloads[activeModel.id]; return dl&&dl.state!=='complete'? <div className="mt-3">
                  <div className="flex justify-between text-[11px] text-slate-400 mb-1"><span>{dl.state} — {activeModel.file}</span><span className="flex gap-1.5 items-center">{dl.resume&&dl.resume!=='fresh'&&<span className={`text-[10px] font-semibold rounded px-1.5 py-0.5 border ${dl.resume==='resumed'?'bg-emerald-900/40 text-emerald-300 border-emerald-700/50':'bg-amber-900/30 text-amber-200 border-amber-700/50'}`}>{dl.resume==='resumed'?'206 Resumed':'200 Restarted'}</span>}{dl.hashState&&<span className={`text-[10px] font-semibold rounded px-1.5 py-0.5 border ${dl.hashState==='verified'?'bg-emerald-900/40 text-emerald-300 border-emerald-700/50':dl.hashState==='mismatch'?'bg-red-900/50 text-red-200 border-red-700/60':dl.hashState==='hashing'?'bg-cyan-900/40 text-cyan-200 border-cyan-700/50':'bg-slate-800 text-slate-400 border-slate-700'}`} title={dl.hashMsg}>SHA-256 {dl.hashState==='verified'?'Verified':dl.hashState==='mismatch'?'Mismatch':dl.hashState==='hashing'?'Hashing…':'Unverified'}</span>}{dl.pct}% · {fmtBytes(dl.received)}</span></div>
                  <div className="h-2 bg-slate-800 rounded-full overflow-hidden"><div className="h-full bg-cyan-500 transition-all" style={{width:`${dl.pct}%`}}/></div>
                  {dl.error&&<div className="text-[11px] text-red-300 mt-1">{dl.error}</div>}
                </div>: dl?.state==='complete'? <div className="mt-3 text-[11px] text-emerald-300 flex items-center gap-1.5"><Check size={13}/> Downloaded · SHA-256 {dl.sha?.slice(0,16)}… · active</div>: <div className="mt-3 text-[11px] text-slate-500">No active download. Catalog is filtered for ≤4 GB VRAM; gated repos show a 403 badge + licence link.</div>; })()}
                <div className="mt-3 flex gap-2">
                  <button onClick={()=>{setSettingsOpenTracked(true,'llm');}} className="text-xs bg-cyan-700 hover:bg-cyan-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-1.5"><Download size={13}/> Open GGUF catalog</button>
                  <button onClick={()=>setView('integrations')} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg">Backends</button>
                </div>
              </section>

              <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
                <div className="flex items-center gap-2"><Cpu size={16} className="text-emerald-300"/><h2 className="text-sm font-semibold text-white">Hardware & GPU Probe</h2><span className="ml-auto text-[10px] text-slate-500 mono">real signals</span></div>
                <div className="mt-3 space-y-1.5">
                  {signalRows.map(([k,v])=> <div key={k} className="flex gap-3 text-[12px] py-1 border-b border-slate-800/60 last:border-0"><span className="text-slate-500 w-[118px] shrink-0">{k}</span><span className="text-slate-200 flex-1 min-w-0 truncate" title={v}>{v}</span></div>)}
                  <div className="flex gap-3 text-[12px] py-1"><span className="text-slate-500 w-[118px] shrink-0">Micro-bench</span><span className="text-emerald-300 font-medium">{bench?`${bench.gflops} GFLOPS · ${bench.ms} ms`:'—'}</span></div>
                </div>
                <button disabled={probing} onClick={()=>reprobe(false)} className="mt-3 w-full bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 text-sm py-2 rounded-lg flex items-center justify-center gap-2"><RefreshCw size={14} className={probing?'animate-spin':''}/> {probing?'Probing…':'Re-probe (~200 ms)'}</button>
                <p className="text-[10px] text-slate-600 mt-2 leading-relaxed">No Override / Simulate controls — values above are measured. Vulkan vs CPU hint comes from your real WebGL renderer string.</p>
              </section>
            </div>
          </div>}

          {view==='console'&&<div className="grid lg:grid-cols-2 gap-4 items-start">
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2"><TerminalSquare size={16} className="text-cyan-300"/> Router Playground</h2>
              <p className="text-xs text-slate-500 mt-1">Try a command — deterministic patterns bypass the LLM (&lt;50 ms). Anything else needs a paired backend and fails closed without one.</p>
              <div className="flex flex-wrap gap-1.5 mt-3">
                {['Open Notepad','Press Ctrl+S','Open Terminal and delete temp files','Organise my downloads and email invoices to finance','Screenshot'].map(q=> <button key={q} onClick={()=>{setCommand(q);}} className="text-[11px] bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-full px-2.5 py-1">{q}</button>)}
              </div>
              <div className="mt-3 flex gap-2">
                <input value={command} onChange={e=>setCommand(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')dispatch();}} placeholder="Type a test command…" className="flex-1 bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm outline-none focus:border-emerald-500/60"/>
                <button onClick={()=>dispatch()} className="bg-emerald-600 hover:bg-emerald-500 text-white text-sm px-3 rounded-lg flex items-center gap-1.5"><Play size={14}/> Run</button>
              </div>
              {lastRoute&&<div className="mt-3 bg-slate-950 border border-slate-800 rounded-xl p-3 text-xs">
                <div className="flex gap-3 flex-wrap"><span className={lastRoute.fastPath?'text-emerald-300':'text-cyan-300 font-semibold'}>{lastRoute.fastPath?'FAST-PATH (LLM bypassed)':'LLM-REQUIRED'}</span><span className="mono text-slate-400">{lastRoute.latencyMs} ms</span><span className="text-slate-400">{lastRoute.summary}</span></div>
                {settings.showJsonSchema&&<pre className="mono text-[11px] text-emerald-200/90 mt-2 overflow-x-auto leading-relaxed">{JSON.stringify(lastRoute.actions,null,1)}</pre>}
                <div className="text-[11px] text-slate-500 mt-1.5">Tone preview: {tonePreview}</div>
              </div>}
              <div className="mt-4 border-t border-slate-800 pt-3">
                <h3 className="text-xs font-semibold text-slate-300 mb-2">Backend inference test (real streaming)</h3>
                <input value={inferPrompt} onChange={e=>setInferPrompt(e.target.value)} className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm outline-none focus:border-emerald-500/60"/>
                <button onClick={runBackendInference} className="mt-2 text-xs bg-cyan-700 hover:bg-cyan-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-1.5"><Zap size={13}/> Run inference on {connectedBackend?connectedBackend.name:'(no backend — will fail closed)'}</button>
                {inferOut&&<pre className="mt-2 bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[11px] mono text-slate-300 max-h-40 overflow-auto whitespace-pre-wrap">{inferOut}</pre>}
              </div>
            </section>
            <section className="bg-[#070d18] border border-slate-800 rounded-2xl p-4">
              <div className="flex items-center justify-between"><h2 className="text-sm font-semibold text-white">Log</h2><span className="text-[10px] text-slate-500">{settings.rawLogs?'raw ON':'summary (enable Raw logs in Settings › Developer)'}</span></div>
              <div className="mt-3 space-y-1 max-h-[520px] overflow-y-auto pr-1">
                {logs.slice().reverse().map(l=> <div key={l.id} className="text-[11px] mono leading-relaxed flex gap-2"><span className="text-slate-600 shrink-0">{l.time}</span><span className={`shrink-0 w-[62px] ${l.kind==='kill'?'text-red-300':l.kind==='gate'?'text-amber-300':l.kind==='llm'?'text-cyan-300':l.kind==='exec'?'text-emerald-300':'text-slate-500'}`}>{l.kind}</span><span className="text-slate-300 break-words">{l.msg}</span></div>)}
                {logs.length===0&&<div className="text-xs text-slate-500">No log lines yet.</div>}
              </div>
            </section>
          </div>}

          {view==='guide'&&<div className="grid xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-4 items-start">
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-3.5">
              <div className="flex items-center gap-2 mb-3 flex-wrap"><h2 className="text-sm font-semibold text-white">Screen Guide — Live Capture</h2>
                <span className={`text-[10px] font-semibold rounded-full px-2 py-0.5 border ${capturing?'bg-red-500/15 text-red-300 border-red-700/50':'bg-slate-800 text-slate-400 border-slate-700'}`}>{capturing?`● LIVE · ${framesSent} frames sent`:'Idle — nothing captured'}</span>
                {!capturing?<button onClick={startCapture} className="ml-auto text-xs bg-cyan-700 hover:bg-cyan-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-1.5"><ScanEye size={14}/> Start live capture</button>:<button onClick={()=>stopCapture()} className="ml-auto text-xs bg-red-700 hover:bg-red-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-1.5"><Square size={14}/> Stop</button>}
              </div>
              <div className="relative">
                {practiceCanvas(true)}
                <canvas ref={previewRef} className="hidden"/>
              </div>
              {screenErr&&<div className="text-xs text-red-300 mt-2">{screenErr}</div>}
              <p className="text-[11px] text-slate-500 mt-2 leading-relaxed">getDisplayMedia asks you to pick a screen/window. Inference frames are downscaled to ≤{settings.visionMaxPx}px; overlay clicks convert normalized → CSS px → physical px with monitor offset + DPI ({mon.scaleFactor}× here, {mon.name}). The attachment badge shows <b className="text-slate-300">Image attached</b> only after a real captured JPEG was sent; without a captured frame the request is <b className="text-slate-300">text-only</b> and is refused for the Vision AI.</p>
            </section>
            <div className="space-y-4">
              <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2"><Crosshair size={15} className="text-emerald-300"/> Vision settings</h3>
                <div className="mt-2 space-y-1.5 text-[12px]">
                  <Row k="Adaptive FPS" v={settings.adaptiveFps?`1–${settings.visionFps} FPS (frame-hash gated)`:`${settings.visionFps} FPS fixed`}/>
                  <Row k="Actual capture" v={capturing?`${actualFps} ms/frame tick · ${framesSent} changed frames sent`:'—'}/>
                  <Row k="Inference downscale" v={`max ${settings.visionMaxPx}px edge`}/>
                  <Row k="Overlay mapping" v={settings.overlayFullRes?'Full-res physical coords':'CSS px only'}/>
                  <Row k="Monitor" v={`${mon.name} · ${mon.width}×${mon.height} · offset (${mon.x},${mon.y}) · scale ${mon.scaleFactor}×`}/>
                  <Row k="Hover physical" v={hoverCoord?`(${hoverCoord.physX}, ${hoverCoord.physY})`:'move over canvas'}/>
                  <Row k="Image attachment" v=""/>
                  <div className="-mt-1.5 mb-1"><span className={`inline-flex items-center gap-1.5 text-[11px] font-semibold rounded-full px-2.5 py-1 border ${visionAttach==='attached'?'bg-emerald-900/40 text-emerald-300 border-emerald-700/50':visionAttach==='text-only'?'bg-amber-900/30 text-amber-200 border-amber-700/50':'bg-slate-800 text-slate-400 border-slate-700'}`}>{visionAttach==='attached'?'Image attached':visionAttach==='text-only'?'No screenshot attached (text-only)':capturing?'Image attached on next analysis (capture running)':'No screenshot attached (text-only)'}</span></div>
                </div>
                <button onClick={()=>setSettingsOpenTracked(true,'vision')} className="mt-3 text-xs bg-slate-800 border border-slate-700 hover:bg-slate-700 px-3 py-1.5 rounded-lg">Vision & Screen Guide settings</button>
                <button disabled={visionBusy} onClick={analyzeScreenWithVision} className="mt-2 w-full text-xs bg-cyan-700 hover:bg-cyan-600 disabled:opacity-50 text-white px-3 py-2 rounded-lg flex items-center justify-center gap-1.5"><ScanEye size={14}/> {visionBusy?'Vision AI analyzing…':'Analyze current screen with Vision AI'}</button>
                <div className="text-[10px] text-slate-500 mt-1">Uses the Vision process's OWN model + prompt (Settings › Vision & Screen Guide). Goal = dock command if typed, else “locate clickable targets”.</div>
                {visionOut&&<pre className="mt-2 bg-slate-950 border border-cyan-900/50 rounded-lg p-2.5 text-[11px] mono text-cyan-100/90 whitespace-pre-wrap max-h-52 overflow-auto">{visionOut}</pre>}
              </section>
              <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
                <h3 className="text-sm font-semibold text-white">Windows / Linux hook diagnostics</h3>
                <div className="mt-2 text-[12px] space-y-2 leading-relaxed text-slate-400">
                  {hw?.os==='Windows'&&<p><b className="text-slate-200">Windows detected.</b> Daemon plan: Win32 <span className="mono">SendInput</span> (DPI-aware, per-monitor) + UI Automation before vision fallback. DRY-RUN is ON by default; approved deterministic actions can use the paired daemon only when explicitly disabled.</p>}
                  {hw?.os==='Linux'&&<p><b className="text-slate-200">Linux detected.</b> Daemon runs <span className="mono">xdotool</span> (X11) / <span className="mono">ydotool</span> (Wayland via uinput) with explicit X11/Wayland diagnostics. Browser build rehearses only.</p>}
                  {hw?.os==='macOS'&&<p><b className="text-slate-200">macOS detected.</b> Daemon needs Accessibility permission for synthetic events (CGEvent). Browser build rehearses only.</p>}
                  {hw&&!['Windows','Linux','macOS'].includes(hw.os)&&<p>Unknown OS in browser — daemon diagnostics (SendInput / xdotool) require the desktop build.</p>}
                  <p className="text-slate-500">Coordinates: normalized (0–1) → CSS px → ×DPI scaleFactor → +monitor offset. Validated by the multi-monitor self-test in Settings › Developer.</p>
                </div>
              </section>
            </div>
          </div>}

          {view==='history'&&<section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
            <div className="flex items-center gap-2"><History size={16} className="text-amber-300"/><h2 className="text-sm font-semibold text-white">History & Approvals</h2>
              <span className="text-xs text-slate-500">{history.length} entr{history.length===1?'y':'ies'} · retention {settings.retentionDays>0?`${settings.retentionDays} days`:'until cleared'} · {daemonOk?'stored in the daemon SQLite + this browser':'this browser (localStorage)'}</span>
              <button onClick={()=>{setHistory([]); setPending(null); try{localStorage.removeItem('canopy-history-v1');}catch{} daemonFetch('/api/history',{method:'DELETE'}); log('history','History cleared by user');}} className="ml-auto text-xs bg-slate-800 border border-slate-700 hover:bg-slate-700 px-2.5 py-1.5 rounded-lg">Clear history</button></div>
            <div className="mt-3 space-y-2">
              {history.length===0&&<div className="text-sm text-slate-500 bg-slate-900/60 border border-dashed border-slate-700 rounded-xl p-6 text-center">No commands yet. Type or say a command in the dock — gated actions will wait here for approval.</div>}
              {history.map(h=>(
                <div key={h.id} className="flex gap-3 bg-slate-900/60 border border-slate-800 rounded-xl px-3.5 py-3 items-start">
                  <span className={`text-[10px] font-bold rounded-full px-2 py-0.5 shrink-0 mt-0.5 ${h.status==='pending'?'bg-amber-500 text-black':h.status==='blocked'?'bg-red-600/25 text-red-300 border border-red-700/50':h.status==='killed'?'bg-red-600 text-white':h.status==='rejected'?'bg-slate-700 text-slate-300':'bg-emerald-600/20 text-emerald-300 border border-emerald-700/40'}`}>{h.status.toUpperCase()}</span>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm text-slate-100 break-words">{h.cmd}</div>
                    <div className="text-xs text-slate-500 mt-0.5">{h.time} · {h.detail}{h.reasons&&h.reasons.length>0?` · gates: ${h.reasons.join(', ')}`:''}</div>
                  </div>
                  {h.status==='pending'&&<div className="flex gap-1.5 shrink-0">
                    <button disabled={!pending||pending.cmd!==h.cmd} title={pending&&pending.cmd===h.cmd?'Approve and dispatch this pending command':'This entry is not pending — nothing to approve'} onClick={()=>approveHistory(h)} className="text-xs bg-amber-500 hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed text-black font-semibold px-2.5 py-1.5 rounded-lg flex items-center gap-1"><Check size={13}/> Approve</button>
                    <button onClick={()=>{ setHistory(prev=>prev.map(x=>x.id===h.id?{...x,status:'rejected',detail:'Rejected by user — nothing executed'}:x)); if(pending?.cmd===h.cmd){ setPending(null); bubbleDispatch({type:'STOP',reason:'Rejected by user'}); } log('gate',`Rejected: “${h.cmd}”`); }} className="text-xs bg-red-700 hover:bg-red-600 text-white px-2.5 py-1.5 rounded-lg flex items-center gap-1"><X size={13}/> Reject</button>
                  </div>}
                </div>))}
            </div>
          </section>}

          {view==='integrations'&&<div className="space-y-4">
            <div className="grid lg:grid-cols-3 gap-4 items-start">
              <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
                <div className="flex items-center gap-2"><span className="text-[11px] font-bold bg-cyan-600/25 text-cyan-200 rounded px-1.5 py-0.5">HF</span><h2 className="text-sm font-semibold text-white">Hugging Face</h2><span className={`ml-auto text-[10px] font-semibold rounded-full px-2 py-0.5 ${hfUser?'bg-emerald-600/20 text-emerald-300':'bg-slate-800 text-slate-400'}`}>{hfUser?'Connected':'Not connected'}</span></div>
                <div className="mt-3 space-y-1.5 text-[12px]">
                  <Row k="whoami-v2" v={hfUser?`${hfUser.name||''} ${hfUser.email||''}`:'—'}/>
                  <Row k="Token" v={hfUser?`${hfUser._masked||maskToken(hfTokenMem)} ${native?'(OS keychain)':'(memory/keychain)'}`:'not connected'}/>
                  <Row k="Active GGUF" v={`${activeModel.name} · ${activeModel.quant}`}/>
                </div>
                <pre className="mt-2 bg-slate-950 border border-slate-800 rounded-lg p-2 text-[10px] mono text-slate-500 overflow-x-auto">POST /api/hf/connect · GET /api/hf/status · POST /api/hf/disconnect</pre>
                <button onClick={()=>setSettingsOpen(true)} className="mt-3 text-xs bg-cyan-700 hover:bg-cyan-600 text-white px-3 py-1.5 rounded-lg">Connect / manage in Settings › Language Model</button>
              </section>
              {['daemon','ollama','lmstudio','llama'].map(id=>{ const b=backends.find(x=>x.id===id); return (
                <section key={id} className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
                  <div className="flex items-center gap-2"><h2 className="text-sm font-semibold text-white">{b?.name||id}</h2><span className={`ml-auto text-[10px] font-semibold rounded-full px-2 py-0.5 ${b?.status==='connected'?'bg-emerald-600/20 text-emerald-300':'bg-slate-800 text-slate-400'}`}>{b?b.status:'not probed'}</span></div>
                  <div className="mt-3 space-y-1.5 text-[12px]">
                    <Row k="Endpoint" v={b?.endpoint||'—'}/>
                    <Row k="Latency" v={b?.latencyMs?`${b.latencyMs} ms`:'—'}/>
                    <Row k="Detail" v={b?.detail||'—'}/>
                    {b?.models&&b.models.length>0&&<Row k="Models" v={b.models.slice(0,3).join(', ')+(b.models.length>3?` +${b.models.length-3}`:'')}/>}
                  </div>
                </section>);})}
            </div>
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
              <div className="flex items-center gap-2 flex-wrap"><h2 className="text-sm font-semibold text-white">Local backends</h2><span className="text-xs text-slate-500">Health + streaming completion (<span className="mono">/api/generate</span> · <span className="mono">/v1/chat/completions</span> · <span className="mono">/completion</span>) with clean lifecycle — probes are real fetches, results above are honest.</span>
                <span className="ml-auto flex gap-2"><button disabled={probing} onClick={()=>reprobe(false)} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg flex items-center gap-1.5"><RefreshCw size={13} className={probing?'animate-spin':''}/> Re-probe all</button>
                <button onClick={()=>setSettingsOpen(true)} className="text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg">Endpoints (Daemon & Pairing)</button></span></div>
              <div className="mt-3 flex gap-2 flex-wrap items-center">
                <input value={inferPrompt} onChange={e=>setInferPrompt(e.target.value)} className="flex-1 min-w-[240px] bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-sm outline-none focus:border-emerald-500/60"/>
                <button onClick={runBackendInference} className="bg-cyan-700 hover:bg-cyan-600 text-white text-sm px-3 py-2 rounded-lg flex items-center gap-1.5"><Zap size={14}/> Run inference test</button>
              </div>
              {inferOut&&<pre className="mt-2 bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-[11px] mono text-slate-300 max-h-44 overflow-auto whitespace-pre-wrap">{inferOut}</pre>}
              <p className="text-[11px] text-slate-500 mt-2">Start commands: <span className="mono text-slate-400">ollama serve</span> · LM Studio → Start Server (:1234) · <span className="mono text-slate-400">llama-server -m model.gguf -ngl 99 --port 8080</span> (Vulkan/GPU first, CPU fallback if VRAM exhausts). Browser CORS may block loopback in some setups — the desktop daemon proxies these without CORS.</p>
            </section>
          </div>}

          {view==='shortcuts'&&<div className="grid lg:grid-cols-2 gap-4 items-start">
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2"><Keyboard size={16} className="text-cyan-300"/> Global shortcuts</h2>
              <div className="mt-3 space-y-2">
                {[['Alt + Space','Push-to-talk toggle','Mic + SpeechRecognition (or Whisper via daemon)'],['Ctrl + Alt + Shift + X','Emergency kill-switch','Cancels queue, releases stuck modifiers, kills inference & downloads'],['Esc','Stop / close','Clears pending approval, closes modals'],['Enter (in dock)','Dispatch command','Transcript staged → route → gate → execute/rehearse']].map(([k,v,d])=>(
                  <div key={k} className="flex items-center gap-3 bg-slate-900/70 border border-slate-800 rounded-xl px-3.5 py-3"><kbd className="mono text-xs bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 shrink-0">{k}</kbd><div className="flex-1"><div className="text-sm text-slate-100">{v}</div><div className="text-xs text-slate-500">{d}</div></div></div>))}
              </div>
              <div className="mt-3 flex gap-2 flex-wrap">
                <button onClick={()=>togglePTT()} className={`text-xs px-3 py-2 rounded-lg flex items-center gap-1.5 ${pttOn?'bg-red-700 text-white':'bg-emerald-600 hover:bg-emerald-500 text-white'}`}>{pttOn?<MicOff size={14}/>:<Mic size={14}/>} {pttOn?'Stop PTT':'Test push-to-talk'}</button>
                <button onClick={killSwitch} className="text-xs bg-red-600 hover:bg-red-500 text-white px-3 py-2 rounded-lg flex items-center gap-1.5"><OctagonX size={14}/> Test kill-switch</button>
                <button onClick={()=>setCaptureNext(true)} className="text-xs bg-slate-800 border border-slate-700 hover:bg-slate-700 px-3 py-2 rounded-lg">{captureNext?'Press a combo now…':'Capture next key combo'}</button>
              </div>
              {capturedCombo&&<div className="mt-2 text-xs mono text-cyan-300">Captured: {capturedCombo}</div>}
              <div className="mt-3 text-xs bg-slate-900 border border-slate-800 rounded-xl p-3">
                <span className="text-slate-400">Modifier state now: </span>
                {['ctrl','alt','shift','meta'].map(k=> <span key={k} className={`mono rounded px-1.5 py-0.5 mr-1 ${(modState as any)[k]?'bg-amber-500/25 text-amber-200':'bg-slate-800 text-slate-500'}`}>{k.toUpperCase()}</span>)}
                <span className="text-slate-500">queue {modState.queueLength} · inference {modState.inferenceRunning?'running':'idle'}</span>
              </div>
            </section>
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
              <h2 className="text-sm font-semibold text-white">Configured in Settings</h2>
              <div className="mt-3 space-y-2 text-sm">
                <Row k="Push-to-talk" v={settings.pttKey}/><Row k="Kill-switch" v={settings.killKey}/><Row k="Transcript confirmation" v={settings.confirmTranscript&&settings.ptConfirmed?'Required':'Staged only'}/>
              </div>
              <button onClick={()=>setSettingsOpenTracked(true,'shortcuts')} className="mt-3 text-xs bg-slate-800 border border-slate-700 hover:bg-slate-700 px-3 py-1.5 rounded-lg">Open Settings › Shortcuts</button>
              <p className="text-[11px] text-slate-500 mt-3 leading-relaxed">{native?'Tauri registers push-to-talk and the kill-switch as OS-global shortcuts, including while minimized to tray. Settings › Shortcuts shows whether the OS accepted each one.':'Browser/developer mode hotkeys fire only while Canopy is focused. Install the desktop app for OS-global shortcuts.'}</p>
            </section>
          </div>}

          {view==='tone'&&<div className="space-y-4">
            <div className="grid md:grid-cols-4 gap-3">
              {[{n:'Concise',d:'Short confirmations, latency-first.'},{n:'Friendly',d:'Warm phrasing for everyday use.'},{n:'Formal',d:'Precise, audit-friendly wording.'},{n:'Developer',d:'Route, latency & outcome codes.'}].map(t=>(
                <button key={t.n} onClick={()=>setTone(t.n)} className={`text-left rounded-2xl border p-4 ${tone===t.n?'border-emerald-600/60 bg-emerald-950/20':'border-slate-800 bg-[#0b1424] hover:border-slate-700'}`}>
                  <div className="text-sm font-semibold text-white">{t.n}</div><p className="text-xs text-slate-500 mt-1 leading-relaxed">{t.d}</p>
                  {tone===t.n&&<div className="text-[10px] text-emerald-300 font-semibold mt-2 flex items-center gap-1"><Check size={12}/> Active</div>}
                </button>))}
            </div>
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
              <h2 className="text-sm font-semibold text-white">Preview</h2>
              <div className="mt-2 bg-slate-950 border border-slate-800 rounded-xl p-3.5 text-sm text-slate-200">“{tonePreview}”</div>
              <p className="text-[11px] text-slate-500 mt-2">Tone affects confirmation phrasing only — routing, gating and coordinates are tone-independent (and covered by self-tests).</p>
              <div className="mt-3 grid md:grid-cols-2 gap-3 text-xs">
                <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-3"><span className="text-slate-400">STT language</span><div className="text-slate-100 mt-1">{settings.sttLanguage} · {settings.sttEngine==='whisper'?settings.whisperModel:'Browser SpeechRecognition'}</div></div>
                <div className="bg-slate-900/60 border border-slate-800 rounded-xl p-3"><span className="text-slate-400">Confirmations</span><div className="text-slate-100 mt-1">Multi-step confirm: {settings.confirmMultiStep?'on':'off'} · Dry-run: {dryRun?'on':'off'}</div></div>
              </div>
            </section>
          </div>}

          {view==='probe'&&<div className="grid lg:grid-cols-2 gap-4 items-start">
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
              <div className="flex items-center gap-2"><Cpu size={16} className="text-emerald-300"/><h2 className="text-sm font-semibold text-white">System Probe</h2>
              <button disabled={probing} onClick={()=>reprobe(false)} className="ml-auto text-xs bg-slate-800 hover:bg-slate-700 border border-slate-700 px-3 py-1.5 rounded-lg flex items-center gap-1.5"><RefreshCw size={13} className={probing?'animate-spin':''}/> Re-probe (~200 ms)</button></div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                {signalRows.map(([k,v])=> <div key={k} className="bg-slate-900/70 border border-slate-800 rounded-lg px-3 py-2"><div className="text-[10px] text-slate-500 uppercase tracking-wide">{k}</div><div className="text-[12px] text-slate-200 mt-0.5 break-words">{v}</div></div>)}
                <div className="col-span-2 bg-slate-900/70 border border-emerald-800/40 rounded-lg px-3 py-2 flex items-center gap-3"><Gauge size={16} className="text-emerald-300"/><div><div className="text-[10px] text-slate-500 uppercase tracking-wide">Micro-benchmark · Float32 FMA loop</div><div className="text-sm text-emerald-200 font-semibold">{bench?`${bench.gflops} GFLOPS`:'—'} <span className="text-xs text-slate-500 font-normal">{bench?`${bench.iterations} iters · ${bench.ms} ms · ${bench.opsPerIter} ops/iter`:''}</span></div></div></div>
                {hw&&<div className="col-span-2 text-[11px] mono text-slate-500 bg-slate-950 border border-slate-800 rounded-lg p-2.5 break-all">{hw.userAgent}</div>}
              </div>
              <div className="mt-3 space-y-1.5">{backends.map(b=> <div key={b.id} className="flex justify-between text-xs bg-slate-900/70 border border-slate-800 rounded-lg px-3 py-2"><span className="text-slate-200">{b.name} <span className="mono text-slate-500 text-[11px]">{b.endpoint}</span></span><span className={b.status==='connected'?'text-emerald-300':'text-slate-500'}>{b.status}{b.latencyMs?` · ${b.latencyMs} ms`:''} — {b.detail}</span></div>)}</div>
            </section>
            <section className="bg-[#0b1424] border border-slate-800 rounded-2xl p-4">
              <div className="flex items-center gap-2"><ShieldCheck size={16} className="text-cyan-300"/><h2 className="text-sm font-semibold text-white">Self-tests (live, real)</h2>
              <button onClick={async()=>{const r=await runSelfTests(); setTests(r); log('tests',`${r.filter(t=>t.pass).length}/${r.length} self-tests passed`);}} className="ml-auto text-xs bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-1.5 rounded-lg">Run tests</button></div>
              <div className="mt-3 space-y-1.5">
                {tests.map(t=> <div key={t.name} className="flex gap-2 items-start bg-slate-900/70 border border-slate-800 rounded-lg px-3 py-2 text-xs"><span className={`font-bold shrink-0 ${t.pass?'text-emerald-300':'text-red-300'}`}>{t.pass?'PASS':'FAIL'}</span><div className="flex-1 min-w-0"><div className="text-slate-200 font-medium">{t.name}</div><div className="text-slate-500 mono text-[11px] break-words mt-0.5">{t.detail}</div></div></div>)}
                {tests.length===0&&<div className="text-xs text-slate-500">Running…</div>}
              </div>
              <p className="text-[11px] text-slate-500 mt-3 leading-relaxed">Same assertions as the CI suite in <span className="mono">src/lib/tests.ts</span> — routing, schema, scaling, gating, kill-release, masking, SHA-256 (WebCrypto, NIST empty-vector checked).</p>
            </section>
          </div>}
        </div>
      </div>

      {/* ── Anchored bottom command dock ── */}
      <div className="shrink-0 border-t border-slate-800 bg-[#0a1322]/97 backdrop-blur px-4 pt-3 pb-4 relative z-20">
        <div className="max-w-[1440px] mx-auto">
          <div className="flex items-center gap-2 text-[11px] text-slate-400 mb-2 min-w-0">
            <Zap size={12} className="text-emerald-300 shrink-0"/>
            <span className="truncate">{statusLine}</span>
            {pending&&<span className="shrink-0 bg-amber-500/15 text-amber-300 border border-amber-600/50 rounded-full px-2 py-0.5 font-semibold">Approval required: {pending.reasons.join(', ')}</span>}
            {lastRoute&&<span className="ml-auto shrink-0 mono text-slate-500 hidden md:inline">{lastRoute.fastPath?'fast-path':'llm'} · {lastRoute.latencyMs} ms</span>}
          </div>
          <div className="flex items-center gap-3">
            <button onClick={()=>togglePTT()} title={`Push-to-talk (${settings.pttKey||'Alt+Space'})`} className={`shrink-0 w-11 h-11 rounded-full flex items-center justify-center border transition-all ${pttOn?'bg-red-600 border-red-400 text-white shadow-lg shadow-red-900/40':'bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700'}`}>
              {pttOn?<MicOff size={18}/>:<Mic size={18}/>}
            </button>
            <div className="shrink-0 w-[118px]">
              <div className="flex items-center justify-between text-[9px] text-slate-500 mb-1"><span>{pttOn?(listening?'LISTENING':'PTT ON'):`PTT · ${settings.pttKey||'Alt+Space'}`}</span><span className="mono">{Math.round(micLevel*100)}%</span></div>
              <div className="relative h-2.5 bg-slate-800 rounded-full overflow-visible">
                <div className={`h-full rounded-full transition-[width] duration-75 ${pttOn?'bg-gradient-to-r from-emerald-500 via-amber-400 to-red-400':'bg-slate-700'}`} style={{width:`${Math.max(pttOn?2:0,micLevel*100)}%`}}/>
                <div className="absolute top-[-3px] w-[2px] h-4 bg-white rounded" style={{left:`calc(${micPeak*100}% - 1px)`}} title="Peak hold"/>
              </div>
              {micErr?<div className="text-[9px] text-red-300 mt-1 leading-tight">{micErr}</div>:<div className="text-[9px] text-slate-600 mt-1">peak-hold ▸ white tick</div>}
            </div>
            <input value={command} onChange={e=>setCommand(e.target.value)}
              onKeyDown={e=>{ if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)&&pending){approvePending();} else if(e.key==='Enter'){dispatch();} }}
              placeholder={pttOn?'Listening… transcript appears here — edit then Enter':'Type or say a command…  (e.g. “open Notepad”, “press Ctrl+S”)'}
              className="flex-1 min-w-0 bg-slate-900 border border-slate-700 rounded-xl px-4 py-3 text-sm text-slate-100 placeholder:text-slate-500 outline-none focus:border-emerald-500/60"/>
            {(pending||running)&&<>
              {pending&&<button onClick={approvePending} className="shrink-0 bg-amber-500 hover:bg-amber-400 text-black font-bold text-sm px-4 py-3 rounded-xl flex items-center gap-1.5 shadow-lg shadow-amber-900/30"><Check size={16}/> Approve</button>}
              <button onClick={()=>stopAction()} className="shrink-0 bg-red-600 hover:bg-red-500 text-white font-bold text-sm px-4 py-3 rounded-xl flex items-center gap-1.5 shadow-lg shadow-red-900/30"><Square size={15}/> Stop</button>
            </>}
            {!pending&&!running&&<button onClick={()=>dispatch()} disabled={!command.trim()} className="shrink-0 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white font-semibold text-sm px-4 py-3 rounded-xl flex items-center gap-1.5"><Send size={15}/> Send</button>}
          </div>
          <div className="flex items-center gap-3 mt-1.5 text-[10px] text-slate-600">
            <span>{dryRun?'Dry-run ON — actions are rehearsed on the Practice Canvas only':daemonOk&&!daemonRef.current.dryRun?'Dry-run OFF · validated, approved deterministic actions may reach the OS via the daemon; LLM plans remain rehearsals':'Dry-run OFF in UI but no native daemon execution available — actions are rehearsed'}</span>
            <span className="hidden lg:inline">· delete / password / finance always need approval</span>
            <button onClick={()=>setBubbleCfg({enabled:!bubbleCfg.enabled})} title="Toggle the docked overlay bubble (Settings › Desktop Agent › Overlay Bubble)" className={`ml-auto rounded-full border px-2 py-0.5 text-[10px] font-semibold ${bubbleCfg.enabled?'border-emerald-700/60 text-emerald-300 bg-emerald-900/20':'border-slate-700 text-slate-500 hover:text-slate-300'}`}>Bubble {bubbleCfg.enabled?(host&&hostInfo?.overlayAvailable!==false?'on · OS overlay':`on · ${bubbleCfg.edge} rail`):'off'}</button>
            <span className="mono hidden md:inline">{settings.killKey} = kill · {settings.pttKey} = PTT</span>
          </div>
        </div>
      </div>
      </div>{/* /workspace column */}
      {bubbleCfg.edge==='right'&&bubbleRail}
      </div>{/* /rail row */}
      {bubbleCfg.edge==='bottom'&&bubbleRail}
    </main>

    <SettingsModal
      open={settingsOpen} onClose={()=>setSettingsOpen(false)} s={settings} set={setSettings} initialTab={tabRef.current} onTab={(t)=>tabRef.current=t}
      daemonStatus={daemonStatus?{connected:daemonStatus.connected,version:daemonStatus.version,paired:daemonStatus.note==='token ok'}:undefined}
      onDaemonSettings={(patch)=>{ if(patch.dryRun!=null){ daemonRef.current.dryRun=patch.dryRun; daemonFetch('/api/settings',{method:'POST',body:JSON.stringify(patch)}); } else daemonFetch('/api/settings',{method:'POST',body:JSON.stringify(patch)}); }}
      onClearHistory={()=>{setHistory([]); setPending(null); try{localStorage.removeItem('canopy-history-v1');}catch{} daemonFetch('/api/history',{method:'DELETE'}); log('history','History cleared by user');}}
      hfTokenInput={hfTokenInput} setHfTokenInput={setHfTokenInput} hfUser={hfUser} hfBusy={hfBusy}
      onHfConnect={hfConnect} onHfDisconnect={hfDisconnect}
      downloads={downloads} onDownload={(m)=>{void downloadModel(m,false);}} onPauseDownload={(id)=>{void pauseDownload(id);}} onResumeDownload={(m)=>{void downloadModel(m,true);}} onCancelDownload={cancelDownload} onVerifySha={verifySha}
      hw={hw} bench={bench} onReprobe={()=>{reprobe(false);}} tests={tests} onRunTests={async()=>setTests(await runSelfTests())} backendProbe={backends}
      daemonPaired={daemonPaired} onPairDaemon={pairDaemon}
      daemonTokenMem={!!settings.daemonToken||native}
      native={native} autostartEnabled={autostart} autostartBusy={autostartBusy} onSetAutostart={handleSetAutostart} onSetDryRun={v=>{void changeDryRun(v);}}
      onTestProcess={testProcessAi}
      bubble={bubbleCfg} setBubble={setBubbleCfg} bubbleState={machine.state} hostConnected={!!host} hostInfo={hostInfo} warmInfo={warmInfo}
      onWarmNow={()=>{ warmPlanner('manual warm-up'); }} onResetBubble={()=>setBubbleCfg({edge:DEFAULT_BUBBLE_CONFIG.edge,offset:DEFAULT_BUBBLE_CONFIG.offset})}
    />

    {helpOpen&&<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={()=>setHelpOpen(false)}>
      <div className="slide-up w-full max-w-lg bg-[#0b1424] border border-slate-700 rounded-2xl p-5 max-h-[88vh] overflow-y-auto" onClick={e=>e.stopPropagation()}>
        <div className="flex items-center justify-between"><h2 className="font-bold text-white flex items-center gap-2"><CircleHelp size={18} className="text-emerald-300"/> Get Help — Canopy</h2><button onClick={()=>setHelpOpen(false)} className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400"><X size={17}/></button></div>
        <div className="mt-3 space-y-3 text-sm text-slate-300 leading-relaxed">
          <p><b className="text-white">First 60 seconds.</b> {native?'Canopy started its bundled daemon and paired automatically — no browser or terminal needed.':'Browser/developer mode: start the daemon separately and paste its token in Settings › Daemon & Pairing.'} 1) Settings › Language Model: add an HF read token (or skip — deterministic mode works offline). 2) Start an optional local Ollama / LM Studio / llama-server backend, then press <b>Probe backends</b>. 3) Type “open Notepad” in the dock; try “delete temp files” to see the fail-closed approval gate.</p>
          <p><b className="text-white">Safety model.</b> Dry-run is ON by default (top strip). Every command — fast-path too — goes through the danger check first. Deletion, password and finance always need Approve and can never be auto-approved; shell, clipboard, settings and power need Approve unless an auto-approve rule matches. <span className="mono text-cyan-300">{settings.killKey}</span> kills everything and releases stuck modifiers.</p>
          <p><b className="text-white">Voice.</b> <span className="mono text-cyan-300">{settings.pttKey}</span> toggles push-to-talk (change it in Settings › Shortcuts). The meter is a real mic analyser; the transcript stages in the dock for confirmation. Local Whisper is not implemented yet — speech uses the browser's SpeechRecognition when present, or type.</p>
          <p><b className="text-white">Screen Guide.</b> Start live capture and pick a window — frames are downscaled (≤{settings.visionMaxPx}px) for inference while overlays map to full-res physical coordinates. “Analyze current screen” only runs with a captured frame and a multimodal model.</p>
          <p><b className="text-white">Honest limits.</b> {native?'Canopy can send validated OS input through its paired daemon only after you explicitly turn DRY-RUN OFF and approve dangerous commands. LLM plans are still rehearsed on the Practice Canvas; local model servers are optional.':'A normal browser cannot send real keystrokes. Use the native app for bundled daemon, tray and OS-global shortcuts.'} See README “Building and verification”.</p>
          <div className="flex gap-2 pt-1">
            <button onClick={()=>{setHelpOpen(false); setSettingsOpen(true);}} className="bg-emerald-600 hover:bg-emerald-500 text-white text-sm px-3 py-2 rounded-lg">Open Settings</button>
            <button onClick={()=>{setHelpOpen(false); setView('probe');}} className="bg-slate-800 border border-slate-700 hover:bg-slate-700 text-sm px-3 py-2 rounded-lg">Run System Probe</button>
          </div>
        </div>
      </div>
    </div>}
  </div>);
}

function Sep(){ return <span className="w-px h-5 bg-slate-800 shrink-0"/>; }
function Tel({label,value,title}:{label:string;value:string;title?:string}){ return <span className="px-2.5 flex items-baseline gap-1.5 shrink-0" title={title}><span className="text-slate-500">{label}</span><span className="font-medium text-slate-100 mono text-[11.5px]">{value}</span></span>; }
function Row({k,v}:{k:string;v:string}){ return <div className="flex gap-3 text-[12px]"><span className="text-slate-500 w-[128px] shrink-0">{k}</span><span className="text-slate-200 flex-1 min-w-0 break-words">{v}</span></div>; }
