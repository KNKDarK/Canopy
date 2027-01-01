// Canopy core — deterministic router, fail-closed gating, coordinate scaling,
// schema validation, token masking, SHA-256, hardware probe. All real JS — no mocks.

export type ActionKind = 'open_app'|'click'|'type_text'|'hotkey'|'scroll'|'screenshot'|'wait'|'shell'|'delete'|'clipboard_write'|'navigate'|'unknown';
export interface CanopyAction { kind: ActionKind; target?: string; text?: string; x?: number; y?: number; keys?: string[]; confidence: number; source: 'deterministic'|'llm'|'user'; }
export interface RouteResult { fastPath: boolean; latencyMs: number; actions: CanopyAction[]; summary: string; needsLLM: boolean; }

export interface RouteOpts { fastPath?: boolean; fastPathMs?: number; llmOnly?: boolean; }

export function routeCommand(raw: string, opts: RouteOpts = {}): RouteResult {
  const t0 = performance.now();
  const cmd = raw.trim().toLowerCase();
  const actions: CanopyAction[] = [];
  let needsLLM = false;
  const fastPath = opts.fastPath !== false;
  const budget = opts.fastPathMs ?? Infinity;
  const llmOnly = opts.llmOnly === true || !fastPath; // no fast-path ⇒ every command goes to the LLM

  const openMatch = cmd.match(/^(?:open|launch|start)\s+(.+)$/);
  const clickMatch = cmd.match(/click(?:\s+on)?\s+(?:the\s+)?(.+)$/);
  const typeMatch = cmd.match(/^(?:type|write|enter)\s+(.+)$/);
  const pressMatch = cmd.match(/^press\s+(.+)$/);
  const scrollMatch = cmd.match(/scroll\s+(up|down)(?:\s+(\d+))?/);

  if (llmOnly && cmd.length > 0) {
    // User asked for the LLM to handle every command — the deterministic matcher is bypassed.
    needsLLM = true;
    actions.push({kind:'unknown', target: cmd, confidence:0, source:'llm'});
  } else if (openMatch) {
    const target = openMatch[1].replace(/\s+please$/,'').trim();
    actions.push({kind:'open_app', target, confidence:0.97, source:'deterministic'});
  } else if (pressMatch) {
    const keys = pressMatch[1].split(/\+|\s+/).map(s=>s.trim()).filter(Boolean);
    actions.push({kind:'hotkey', keys, confidence:0.96, source:'deterministic'});
  } else if (scrollMatch) {
    actions.push({kind:'scroll', text:scrollMatch[1]==='down'?'-1200':'1200', confidence:0.95, source:'deterministic'});
  } else if (/screenshot|capture screen|take a picture of (?:the )?screen/.test(cmd)) {
    actions.push({kind:'screenshot', confidence:0.98, source:'deterministic'});
  } else if (typeMatch && !/password/.test(cmd)) {
    actions.push({kind:'type_text', text: typeMatch[1], confidence:0.94, source:'deterministic'});
  } else if (clickMatch) {
    actions.push({kind:'click', target: clickMatch[1].trim(), confidence:0.9, source:'deterministic'});
  } else if (/^(hi|hello|hey)\b/.test(cmd)) {
    actions.push({kind:'type_text', text: cmd, confidence:0.6, source:'deterministic'});
  } else if (cmd.length>0) {
    // Multi-step / ambiguous → LLM required. Fail-closed: do not fabricate steps.
    needsLLM = true;
    actions.push({kind:'unknown', target: cmd, confidence:0, source:'llm'});
  }
  const latencyMs = Math.round((performance.now()-t0)*100)/100;
  // Fast-path budget: a match that took longer than the budget is no longer a fast-path result.
  if (!needsLLM && actions.length>0 && latencyMs>budget) {
    needsLLM = true; actions.length = 0;
    actions.push({kind:'unknown', target: cmd, confidence:0, source:'llm'});
  }
  const overBudget = needsLLM && fastPath && latencyMs>budget;
  const summary = needsLLM
    ? `${overBudget?`Deterministic match exceeded the ${budget} ms fast-path budget →`:!fastPath?'Deterministic fast-path is disabled →':llmOnly?'LLM-only mode →':'Multi-step task →'} routed to local LLM. No backend = fail-closed (no action executed).`
    : actions.length ? `Deterministic fast-path (${latencyMs} ms) — LLM bypassed.` : 'No action parsed.';
  return { fastPath: fastPath && !needsLLM && actions.length>0, latencyMs: Math.max(latencyMs,0.01), actions, summary, needsLLM };
}

export const DANGER_PATTERNS: {re: RegExp; label: string}[] = [
  {re:/\b(delete|remove|rm\s+-rf|erase|wipe|format)\b/i, label:'File deletion'},
  {re:/\b(powershell|cmd\.exe|terminal|shell|bash|run command|execute)\b/i, label:'Shell command'},
  {re:/clipboard|copy .* to clipboard|set-clipboard/i, label:'Clipboard write'},
  {re:/password|passcode|credential|api[_\s-]?key|secret/i, label:'Password / credential field'},
  {re:/payment|pay |buy |transfer|bank|credit card/i, label:'Financial action'},
  {re:/system settings|change settings|registry|admin|elevat/i, label:'System settings change'},
  {re:/shutdown|restart|log ?off|kill (all|process)/i, label:'System power action'},
];
export function checkDangerous(cmd: string): {dangerous:boolean; reasons:string[]} {
  const reasons = DANGER_PATTERNS.filter(p=>p.re.test(cmd)).map(p=>p.label);
  return { dangerous: reasons.length>0, reasons };
}
/** Hard gates: deletion, credentials and financial actions can NEVER be auto-approved. */
export const HARD_GATE_LABELS = ['File deletion','Password / credential field','Financial action'];
export const hardGate = (reasons: string[]) => HARD_GATE_LABELS.some(l => reasons.includes(l));
export function requiresApproval(cmd:string, autoApproveRules:string[]): boolean {
  const {dangerous, reasons} = checkDangerous(cmd);
  if (!dangerous) return false;
  // Auto-approve only if the user explicitly listed a matching rule AND it is not a hard gate.
  if (hardGate(reasons)) return true;
  const lower = cmd.toLowerCase();
  return !autoApproveRules.some(r=>r.trim() && lower.includes(r.trim().toLowerCase()));
}

// JSON action schema validation (strict — rejects unknown kinds / out-of-range coords)
export function validateAction(a: any): {valid:boolean; errors:string[]} {
  const errors:string[]=[];
  const kinds: ActionKind[]=['open_app','click','type_text','hotkey','scroll','screenshot','wait','shell','delete','clipboard_write','navigate','unknown'];
  if (!a || typeof a!=='object') errors.push('action is not an object');
  else {
    if (!kinds.includes(a.kind)) errors.push(`invalid kind: ${String(a.kind)}`);
    if (a.x!==undefined && (typeof a.x!=='number'||a.x<0||a.x>1)) errors.push('x must be normalized 0..1');
    if (a.y!==undefined && (typeof a.y!=='number'||a.y<0||a.y>1)) errors.push('y must be normalized 0..1');
    if (a.kind==='open_app' && !a.target) errors.push('open_app requires target');
    if (a.kind==='type_text' && a.text===undefined) errors.push('type_text requires text');
    if (typeof a.confidence==='number' && (a.confidence<0||a.confidence>1)) errors.push('confidence 0..1');
  }
  return {valid: errors.length===0, errors};
}
export function validatePlan(plan:any): {valid:boolean; errors:string[]} {
  if (!Array.isArray(plan)) return {valid:false, errors:['plan must be an array']};
  const errs:string[]=[];
  plan.forEach((a,i)=>{ const r=validateAction(a); r.errors.forEach(e=>errs.push(`[${i}] ${e}`)); });
  return {valid: errs.length===0, errors: errs};
}

// Multi-monitor coordinate scaling: normalized (0..1 per-canvas) → CSS px → physical px (DPI) → global desktop coords
export interface Monitor { id:string; name:string; x:number; y:number; width:number; height:number; scaleFactor:number; primary?:boolean; }
export function normalizedToPhysical(nx:number, ny:number, canvasW:number, canvasH:number, monitor:Monitor){
  const cssX = nx*canvasW, cssY = ny*canvasH;
  const physX = Math.round((monitor.x + cssX) * monitor.scaleFactor);
  const physY = Math.round((monitor.y + cssY) * monitor.scaleFactor);
  return {cssX: Math.round(cssX), cssY: Math.round(cssY), physX, physY, globalX: Math.round(monitor.x + cssX*monitor.scaleFactor), globalY: Math.round(monitor.y + cssY*monitor.scaleFactor)};
}
export function pickMonitor(monitors:Monitor[], nx:number){
  // canvas spans all monitors left→right; choose by fraction
  const total = monitors.reduce((s,m)=>s+m.width,0);
  let acc=0;
  for (const m of monitors){ acc+=m.width; if (nx*total<=acc) return m; }
  return monitors[monitors.length-1] ?? monitors[0];
}
export function simulateMonitors(): Monitor[] {
  const dpr = window.devicePixelRatio||1;
  const w = window.screen?.width||1920, h = window.screen?.height||1080;
  return [{id:'primary', name:'Primary display', x:0,y:0,width:w,height:h,scaleFactor:dpr,primary:true}];
}

// HF token masking — never expose raw token in UI/logs
export function maskToken(t:string):string{
  if (!t) return '';
  const clean=t.trim();
  if (clean.length<=8) return '••••••••';
  return `${clean.slice(0,3)}••••${clean.slice(-4)}`;
}
export function looksLikeHfToken(t:string):boolean{ return /^hf_[A-Za-z0-9]{20,}$/.test(t.trim()); }

// SHA-256 of bytes/string via WebCrypto (real)
export async function sha256Hex(data: string|ArrayBuffer): Promise<string>{
  const buf = typeof data==='string' ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash)).map(b=>b.toString(16).padStart(2,'0')).join('');
}

// Kill-switch modifier release model (real state machine used by UI + tests)
export interface ModifierState { ctrl:boolean; alt:boolean; shift:boolean; meta:boolean; stuckKeys:string[]; queueLength:number; inferenceRunning:boolean; }
export function releaseAllModifiers(s:ModifierState): ModifierState & {released:string[]} {
  const released:string[]=[];
  (['ctrl','alt','shift','meta'] as const).forEach(k=>{ if(s[k]) released.push(k); });
  released.push(...s.stuckKeys);
  return {ctrl:false,alt:false,shift:false,meta:false,stuckKeys:[],queueLength:0,inferenceRunning:false,released};
}

// Hardware probe — real browser/OS signals
export interface HwProbe {
  os:string; platform:string; arch:string; cores:number; deviceMemoryGB:number|null;
  heapUsedMB:number|null; heapTotalMB:number|null; screen:string; dpr:number;
  gpuRenderer:string; gpuVendor:string; webglVersion:string;
  backendHint:string; isTouch:boolean; language:string; online:boolean;
  userAgent:string;
}
export function probeHardware(): HwProbe {
  const nav:any = navigator;
  let renderer='Unknown (WebGL unavailable)', vendor='Unknown', ver='—';
  try{
    const c=document.createElement('canvas'); const gl:any=c.getContext('webgl2')||c.getContext('webgl');
    if(gl){
      const ext=gl.getExtension('WEBGL_debug_renderer_info');
      renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      ver = gl.getParameter(gl.VERSION);
    }
  }catch{}
  const ua = nav.userAgent||'';
  const os = /Windows NT/.test(ua)?'Windows':/Mac OS X|Macintosh/.test(ua)?'macOS':/Linux/.test(ua)?'Linux':/Android/.test(ua)?'Android':'Unknown OS';
  const backendHint = /Vulkan/i.test(renderer)?'Vulkan (GPU)':/ANGLE|Direct3D|Metal/i.test(renderer)?'GPU offload available':/SwiftShader|llvmpipe/i.test(renderer)?'CPU fallback (software GL)':'CPU fallback';
  return {
    os, platform: nav.platform||'—', arch: (nav.userAgentData?.platform||'—'),
    cores: nav.hardwareConcurrency||0, deviceMemoryGB: nav.deviceMemory??null,
    heapUsedMB: (performance as any).memory ? Math.round((performance as any).memory.usedJSHeapSize/1048576):null,
    heapTotalMB: (performance as any).memory ? Math.round((performance as any).memory.totalJSHeapSize/1048576):null,
    screen: `${window.screen.width}×${window.screen.height}`, dpr: window.devicePixelRatio||1,
    gpuRenderer: renderer, gpuVendor: vendor, webglVersion: ver,
    backendHint, isTouch: 'ontouchstart' in window, language: nav.language||'—', online: nav.onLine,
    userAgent: ua,
  };
}

// ~200 ms micro-benchmark — real FMA-ish loop, returns GFLOPS estimate
export function microBench(durationMs=200): {gflops:number; iterations:number; ms:number; opsPerIter:number} {
  const N=256; const a=new Float32Array(N).fill(1.0001); const b=new Float32Array(N).fill(0.9999); const c=new Float32Array(N);
  const t0=performance.now(); let iter=0;
  while(performance.now()-t0 < durationMs){
    for(let i=0;i<N;i++){ c[i]=a[i]*b[i]+c[i]; }
    iter++;
  }
  const elapsed=(performance.now()-t0)/1000;
  const opsPerIter=N*2;
  const gflops=(iter*opsPerIter/elapsed)/1e9;
  // consume c to prevent dead-code elim in some engines
  if(c[0]===-1) console.debug(c[0]);
  return {gflops: Math.round(gflops*100)/100, iterations:iter, ms:Math.round(elapsed*1000), opsPerIter};
}

export function fmtBytes(n:number){ return n>=1e9?`${(n/1e9).toFixed(2)} GB`:n>=1e6?`${(n/1e6).toFixed(1)} MB`:`${Math.round(n/1024)} KB`; }
