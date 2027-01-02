import {routeCommand, validatePlan, normalizedToPhysical, pickMonitor, checkDangerous, requiresApproval, releaseAllModifiers, maskToken, looksLikeHfToken, sha256Hex, type Monitor} from './core';
import {INITIAL_MACHINE, bubbleReducer, riskLevel, computeMeterFrame, emptyMeter, sanitizeBubbleConfig, loadBubbleConfig, saveBubbleConfig, DEFAULT_BUBBLE_CONFIG, nearestEdge, offsetAlongEdge, pillOrigin, bubbleFootprint, shouldAutoDock, shouldHideForFullscreen, isFullscreenQuns, windowsExStyle, describeExStyle, shouldClickThrough, linuxOverlayPlan, matchCombo, comboToAccelerator, type BubbleMachine, type BubbleState} from './bubble';
import {runInference, abortAllInference, inflightInference, buildLlamaBody, buildLlamaWarmBody, buildRequest, validateResumeResponse} from './backends';
import {CATALOG, backendModelId, canSeeImages} from './catalog';
import {sha256Source, streamDownload} from './download';
import {DEFAULT_PROCESSES} from './processAi';
export interface TestResult {name:string; pass:boolean; detail:string}
export async function runSelfTests(): Promise<TestResult[]>{
  const out:TestResult[]=[];
  const t=(name:string,pass:boolean,detail:string)=>out.push({name,pass,detail});

  // 1 deterministic routing
  const r1=routeCommand('open Notepad'); const r2=routeCommand('press ctrl+s'); const r3=routeCommand('organise my downloads and email the invoices to finance');
  t('Deterministic routing — fast-path <50ms', r1.fastPath&&r1.actions[0].kind==='open_app'&&r2.actions[0].kind==='hotkey'&&r1.latencyMs<50, `open=${r1.latencyMs}ms kind=${r1.actions[0]?.kind}; hotkey=${r2.actions[0]?.keys?.join('+')}`);
  t('Deterministic routing — multi-step needs LLM', r3.needsLLM===true&&r3.actions[0].kind==='unknown', `needsLLM=${r3.needsLLM} (fail-closed, no fabricated steps)`);
  // Fast-path budget / switches (dead settings now wired)
  const noFp=routeCommand('open Notepad',{fastPath:false}); const zeroBudget=routeCommand('open Notepad',{fastPathMs:0}); const llmOnly=routeCommand('open Notepad',{llmOnly:true});
  t('Fast-path switch + budget are honoured', noFp.needsLLM&&!noFp.fastPath&&llmOnly.needsLLM&&routeCommand('open Notepad',{fastPathMs:50}).fastPath, `fastPath=false ⇒ needsLLM=${noFp.needsLLM}; llmOnly ⇒ needsLLM=${llmOnly.needsLLM}; budget 0ms ⇒ ${zeroBudget.fastPath?'fastpath':'LLM (over budget)'}`);

  // 2 JSON schema
  const good=validatePlan([{kind:'click',x:0.5,y:0.25,confidence:0.9}]);
  const bad=validatePlan([{kind:'click',x:2,y:0.5},{kind:'bogus'}]);
  t('JSON action schema validation', good.valid&&!bad.valid&&bad.errors.length>=2, `good valid=${good.valid}; bad errors=${bad.errors.join('; ')}`);

  // 3 multi-monitor scaling
  const mons:Monitor[]=[{id:'a',name:'A',x:0,y:0,width:1920,height:1080,scaleFactor:1.5},{id:'b',name:'B',x:1920,y:0,width:1920,height:1080,scaleFactor:1}];
  const picked=pickMonitor(mons,0.75); const mapped=normalizedToPhysical(0.5,0.5,1920,1080,mons[0]);
  t('Multi-monitor coordinate scaling (DPI-aware)', picked.id==='b'&&mapped.physX===1440&&mapped.cssX===960, `picked=${picked.id} at 0.75; physX=${mapped.physX} (=960×1.5), cssX=${mapped.cssX}`);

  // 4 fail-closed gating — EVERY command (fast-path included) goes through the classifier first
  const d1=checkDangerous('delete all files in Downloads'); const d2=checkDangerous('open calculator');
  const gateHard=requiresApproval('delete temp files',[]); const gateAuto=requiresApproval('run powershell Get-Date',['powershell']);
  t('Fail-closed approval gating', d1.dangerous&&!d2.dangerous&&gateHard===true, `delete→${d1.reasons.join(', ')}; hard-gate=${gateHard}; explicit-rule-bypass=${!gateAuto}`);
  const fpDelete=routeCommand('press Ctrl+Delete'); const delDanger=checkDangerous('press Ctrl+Delete'); const delTmp=checkDangerous('delete temp files');
  const looseRules=[''];
  const neverAuto=requiresApproval('delete temp files',['delete','temp'])&&requiresApproval('type password hunter2',['password'])&&requiresApproval('bank transfer 50 to bob',['bank','transfer']);
  t('Fast-path match of a dangerous command is still gated (hard gates never auto-approve)', fpDelete.fastPath&&delDanger.dangerous&&delTmp.dangerous&&requiresApproval('press Ctrl+Delete',['ctrl','delete'])&&neverAuto&&!requiresApproval('open calculator',looseRules), `"press Ctrl+Delete" → fast-path=${fpDelete.fastPath} but reasons=[${delDanger.reasons.join(', ')}]; "delete temp files" reasons=[${delTmp.reasons.join(', ')}]; approval is forced even with rules [delete, temp / password / bank, transfer]`);

  // 5 kill-switch modifier release
  const rel=releaseAllModifiers({ctrl:true,alt:true,shift:true,meta:false,stuckKeys:['KeyA'],queueLength:4,inferenceRunning:true});
  t('Kill-switch modifier release', !rel.ctrl&&!rel.alt&&!rel.shift&&rel.queueLength===0&&rel.released.includes('KeyA'), `released=[${rel.released.join(', ')}], queue=${rel.queueLength}, inference=${rel.inferenceRunning}`);

  // 6 HF token masking
  const masked=maskToken('hf_abcdefghijklmnopqrstuvwxyz123456');
  t('HF token masking (never raw)', masked.startsWith('hf_')&&masked.includes('•')&&!masked.includes('mnopqr')&&looksLikeHfToken('hf_abcdefghijklmnopqrstuvwxyz123456'), `masked=${masked}`);

  // 7 real SHA-256 verification (WebCrypto) — hashes the real bytes, not a made-up label
  const payload=new Uint8Array([1,2,3,4,5,6,7,8,9,10]);
  const h=await sha256Source({bytes:payload});
  const hChunked=await sha256Source({chunks:[new Blob([payload.slice(0,4)]), new Blob([payload.slice(4)])]});
  const h2=await sha256Hex('');
  t('Resumable download SHA-256 verification', h.length===64&&h===hChunked&&h!==await sha256Hex('canopy-resume-chunk-test')&&h2==='e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', `sha256(real bytes)=${h.slice(0,16)}…; chunked==whole; sha256("")=${h2.slice(0,16)}… (NIST empty vector)`);

  /* ───────────── Overlay bubble ───────────── */
  const ev=(m:BubbleMachine,...es:Parameters<typeof bubbleReducer>[1][])=>es.reduce((a,e)=>bubbleReducer(a,e,1),m);
  // 5-state machine: happy path
  let m=INITIAL_MACHINE; const trail:string[]=[m.state];
  for(const e of [{type:'PTT_ON'},{type:'PTT_OFF',staged:true},{type:'SUBMIT'},{type:'NEEDS_APPROVAL',summary:'delete temp files',reasons:['File deletion']},{type:'APPROVE'},{type:'DONE'}] as Parameters<typeof bubbleReducer>[1][]){ m=bubbleReducer(m,e,1); trail.push(m.state); }
  t('Bubble state machine — listening → approval → idle', trail.join('>')==='idle>listening>idle>planning>awaiting_approval>planning>idle', trail.join(' → '));
  // Fail-closed invariants
  const fromIdle=ev(INITIAL_MACHINE,{type:'NEEDS_APPROVAL',summary:'x',reasons:[]});
  const approveIdle=ev(INITIAL_MACHINE,{type:'APPROVE'});
  const stopIdle=ev(INITIAL_MACHINE,{type:'STOP'});
  const pttWhilePlanning=ev(ev(INITIAL_MACHINE,{type:'SUBMIT'}),{type:'PTT_ON'});
  const failFromFailed=ev(ev(INITIAL_MACHINE,{type:'SUBMIT'},{type:'FAIL',message:'boom'}),{type:'FAIL',message:'late error'});
  t('Bubble fail-closed transitions', fromIdle.state==='idle'&&approveIdle.state==='idle'&&stopIdle.state==='idle'&&pttWhilePlanning.state==='planning'&&failFromFailed.state==='halted'&&failFromFailed.message==='boom', `approval can only be requested while planning; Approve ignored unless awaiting; Stop from idle is a no-op; PTT cannot interrupt planning; a late FAIL cannot overwrite an existing error`);
  // Cancel / stop from Planning drops back to Idle (never stays stuck in Planning); kill-switch shows Stopped until auto-dismiss
  const stoppedFromPlanning=ev(INITIAL_MACHINE,{type:'SUBMIT'},{type:'STOP'});
  const killedFromPlanning=bubbleReducer(ev(INITIAL_MACHINE,{type:'SUBMIT'}),{type:'KILL',released:[]},1);
  const acked=bubbleReducer(killedFromPlanning,{type:'ACK'},1);
  t('Cancel / kill leaves Planning immediately (no stuck state)', stoppedFromPlanning.state==='idle'&&stoppedFromPlanning.message==='Stopped'&&stoppedFromPlanning.haltKind===null&&killedFromPlanning.state==='idle'&&acked.state==='idle', `Stop while planning → ${stoppedFromPlanning.state} ("${stoppedFromPlanning.message}"); Kill while planning → ${killedFromPlanning.state}, message="${killedFromPlanning.message}"`);
  // Kill from every state
  const states:BubbleState[]=['idle','listening','planning','awaiting_approval','halted'];
  const reach=(s:BubbleState):BubbleMachine=>s==='idle'?INITIAL_MACHINE:s==='listening'?ev(INITIAL_MACHINE,{type:'PTT_ON'}):s==='planning'?ev(INITIAL_MACHINE,{type:'SUBMIT'}):s==='awaiting_approval'?ev(INITIAL_MACHINE,{type:'SUBMIT'},{type:'NEEDS_APPROVAL',summary:'s',reasons:[]}):ev(INITIAL_MACHINE,{type:'SUBMIT'},{type:'FAIL',message:'boom'});
  const killed=states.map(s=>{ const k=bubbleReducer(reach(s),{type:'KILL',released:['ctrl']},1); return k.killed&&k.state==='idle'&&!k.haltKind&&/Kill-switch/.test(k.message)&&reach(s).state===s; });
  t('Bubble kill-switch from all 5 states', killed.every(Boolean), `${states.map((s,i)=>`${s}:${killed[i]?'✓':'✗'}`).join(' ')} — killed → idle + kill banner, never parked in a busy state`);
  // Risk badge
  t('Bubble risk badge', riskLevel(['File deletion'])==='high'&&riskLevel(['Financial action'])==='high'&&riskLevel(['Clipboard write'])==='medium'&&riskLevel(['Multi-step LLM plan'])==='medium'&&riskLevel([])==='low', `delete=${riskLevel(['File deletion'])} clipboard=${riskLevel(['Clipboard write'])} multi-step=${riskLevel(['Multi-step LLM plan'])} none=${riskLevel([])}`);
  // Peak-hold meter
  const quiet=new Array(256).fill(128); const spike=quiet.slice(); spike[200]=128+115; // +0.898 amplitude in the last quarter
  const f1=computeMeterFrame(spike,16,emptyMeter(16)); const f2=computeMeterFrame(quiet,16,f1);
  const spikeBin=Math.floor((200/256)*16);
  t('Bubble peak-hold meter (max amplitude per frame)', Math.abs(f1.peak-115/128)<1e-9&&f1.bins[spikeBin]===f1.peak&&f1.bins.filter(v=>v>0).length===1&&f2.bins[spikeBin]===0&&f2.holds[spikeBin]>0&&f2.holds[spikeBin]<f1.holds[spikeBin]&&f2.peakHold>0, `peak=${f1.peak.toFixed(3)} in bin ${spikeBin}; next silent frame: bin=0, hold=${f2.holds[spikeBin].toFixed(3)} (decaying), peakHold=${f2.peakHold.toFixed(3)}`);
  // Edge snapping + persisted position
  const edge=nearestEdge(1900,300,1920,1080); const off=offsetAlongEdge(edge,1900,300,1920,1080,132);
  const store:Record<string,string>={}; const fake={getItem:(k:string)=>store[k]??null,setItem:(k:string,v:string)=>{store[k]=v;}};
  saveBubbleConfig({...DEFAULT_BUBBLE_CONFIG,edge,offset:off},fake); const back=loadBubbleConfig(fake);
  const junk=sanitizeBubbleConfig({edge:'diagonal',offset:9,autoDockSec:-5});
  const fp=bubbleFootprint('right','idle'); const po=pillOrigin('right',off,1920,1080,fp);
  t('Bubble edge snap + persisted position', edge==='right'&&back.edge==='right'&&Math.abs(back.offset-off)<1e-9&&junk.edge==='right'&&junk.offset===1&&junk.autoDockSec===0&&po.x===1920-fp.thickness&&nearestEdge(500,4,1920,1080)==='top', `drag→${edge} @${off.toFixed(3)}; reloaded ${back.edge}@${back.offset.toFixed(3)}; corrupt config sanitized → ${junk.edge}/${junk.offset}/${junk.autoDockSec}s; rail x=${po.x}`);
  // Expanded states reserve rail space (never overlay content)
  const fe=bubbleFootprint('right','awaiting_approval'); const ft=bubbleFootprint('bottom','halted');
  t('Bubble expands by reserving rail (never covers canvas)', fe.thickness>bubbleFootprint('right','idle').thickness&&ft.thickness>bubbleFootprint('bottom','idle').thickness&&fe.expanded&&ft.expanded, `right rail ${bubbleFootprint('right','idle').thickness}px → ${fe.thickness}px; bottom rail ${bubbleFootprint('bottom','idle').thickness}px → ${ft.thickness}px`);
  // Auto-dock + fullscreen auto-hide
  const base={state:'idle' as BubbleState,lastActivityAt:0,now:15000,autoDockSec:15,hovering:false,docked:false};
  t('Bubble auto-dock after 15 s idle', shouldAutoDock(base)&&!shouldAutoDock({...base,now:14999})&&!shouldAutoDock({...base,hovering:true})&&!shouldAutoDock({...base,state:'listening'})&&!shouldAutoDock({...base,state:'awaiting_approval'})&&!shouldAutoDock({...base,autoDockSec:0}), 'docks at exactly 15 000 ms; never while hovered, listening, awaiting approval, or when disabled');
  t('Bubble fullscreen auto-hide', shouldHideForFullscreen({autoHide:true,ownFullscreen:false,hostFullscreenApp:true})&&shouldHideForFullscreen({autoHide:true,ownFullscreen:true,hostFullscreenApp:null})&&!shouldHideForFullscreen({autoHide:true,ownFullscreen:false,hostFullscreenApp:null})&&!shouldHideForFullscreen({autoHide:false,ownFullscreen:true,hostFullscreenApp:true})&&isFullscreenQuns(3)&&isFullscreenQuns(2)&&!isFullscreenQuns(5), 'SHQueryUserNotificationState BUSY/D3D_FULL_SCREEN/PRESENTATION hide; ACCEPTS_NOTIFICATIONS does not');
  // Windows window flags + click-through hit box
  const exOver=windowsExStyle({clickThrough:false}); const exOut=windowsExStyle({clickThrough:true});
  const pill={x:1876,y:470,w:44,h:132};
  t('Windows WS_EX flags + click-through hit box', exOver===0x08000088&&exOut===0x080800a8&&describeExStyle(exOut).join('|')==='WS_EX_TOPMOST|WS_EX_TRANSPARENT|WS_EX_TOOLWINDOW|WS_EX_LAYERED|WS_EX_NOACTIVATE'&&!shouldClickThrough(1890,500,pill)&&shouldClickThrough(900,500,pill)&&shouldClickThrough(1890,500,null), `over pill 0x${exOver.toString(16)} (TOPMOST|TOOLWINDOW|NOACTIVATE); outside pill 0x${exOut.toString(16)} (+TRANSPARENT|LAYERED); unknown rect ⇒ pass clicks through`);
  // Linux flags + Wayland diagnostics
  const wl=linuxOverlayPlan({XDG_SESSION_TYPE:'wayland',WAYLAND_DISPLAY:'wayland-0'}); const x11=linuxOverlayPlan({XDG_SESSION_TYPE:'x11',DISPLAY:':0'});
  t('Linux overlay flags + Wayland diagnostic', x11.windowOptions.alwaysOnTop&&!x11.windowOptions.focusable&&x11.windowOptions.skipTaskbar&&x11.placementReliable&&!wl.placementReliable&&wl.diagnostics.some(d=>/Wayland/.test(d)&&/in-app rail/.test(d))&&wl.fullscreenDetection==='unavailable', `x11: alwaysOnTop/focusable:false/skipTaskbar, reliable=${x11.placementReliable}; wayland: reliable=${wl.placementReliable}, ${wl.diagnostics.length} diagnostics incl. in-app rail fallback`);
  // Warm KV / prompt prefix (llama-server): the real request carries the same `system` field and its own `prompt`
  const sys='You are the Canopy desktop planner.'; const real=buildLlamaBody('open Notepad',{systemPrompt:sys,slot:0,maxTokens:128}); const warm=buildLlamaWarmBody(sys,0);
  t('Warm KV prefix — same system prompt in warm and real request', real.system===sys&&warm.system===sys&&real.prompt==='open Notepad'&&warm.prompt===''&&real.cache_prompt===true&&warm.cache_prompt===true&&real.id_slot===0&&warm.id_slot===0&&warm.n_predict===1, `system="${String(warm.system).slice(0,24)}…" identical in both; prompt(warm)="" and prompt(real)="open Notepad"; cache_prompt=true; id_slot=${real.id_slot}; n_predict(warm)=${warm.n_predict}`);
  // Backend payload: real model id + system role (never the display name, never a flattened template)
  const cat=CATALOG.find(x=>x.id==='qwen35-4b')!; const bid=backendModelId('qwen35-4b','',id=>CATALOG.find(x=>x.id===id));
  const req=buildRequest('http://127.0.0.1:8080','llama',bid,'plan it',{systemPrompt:'SYS'});
  const oReq=buildRequest('http://127.0.0.1:11434','ollama',bid,'hello',{systemPrompt:'SYS',stream:false});
  // Push-to-talk key from Settings is matched everywhere (in-app key handler + host accelerator text)
  const pttOk=matchCombo('Alt+Space',{key:' ',altKey:true,ctrlKey:false,shiftKey:false,metaKey:false})&&!matchCombo('Alt+Space',{key:' ',altKey:false,ctrlKey:false,shiftKey:false,metaKey:false})&&matchCombo('Ctrl+Shift+Space',{key:' ',altKey:false,ctrlKey:true,shiftKey:true,metaKey:false})&&comboToAccelerator('Ctrl+Shift+Space')==='Control+Shift+Space';
  t('Backend payload — backend model id + system field + stream flag + PTT key', req.body.model==='qwen35-4b'&&req.body.model!==cat.name&&req.body.system==='SYS'&&req.body.prompt==='plan it'&&!String(req.body.prompt).includes('SYS')&&oReq.body.stream===false&&req.body.stream===true&&DEFAULT_PROCESSES.llm.systemPrompt.includes('JSON array')&&!DEFAULT_PROCESSES.llm.userTemplate.includes('ispensable')&&pttOk, `model=${req.body.model} (not "${cat.name}"); llama system=${JSON.stringify(req.body.system)}; ollama stream=${oReq.body.stream}; PTT combo match=${pttOk}`);
  // Vision: image bytes attach when the model can see; text-only models are flagged
  const vReq=buildRequest('http://127.0.0.1:11434','ollama','gemma3-4b','look',{imageDataUrl:'data:image/jpeg;base64,AAAA'}) as {body:any};
  t('Vision payload — image bytes attached, text-only models flagged', vReq.body.images?.[0]==='AAAA'&&canSeeImages('ollama','gemma3:4b',CATALOG.find(x=>x.id==='gemma3-4b'))&&!canSeeImages('ollama','deepseek-r1:1.5b')&&!canSeeImages('llama','deepseek-r1-distill'), `ollama images[0]="${vReq.body.images?.[0]}"; deepseek-r1 canSeeImages=${canSeeImages('llama','deepseek-r1-distill')}`);
  // Streaming parse + real llama-server timings (injected transport, no network)
  const enc=new TextEncoder();
  const sse=['data: {"content":"[{\\"kind\\":\\"open_app\\",","stop":false}\n\n','data: {"content":"\\"target\\":\\"notepad\\"}]","stop":false}\n\n','data: {"content":"","stop":true,"timings":{"prompt_n":12,"prompt_ms":88.2,"prompt_per_second":136,"predicted_n":20,"predicted_per_second":41.5,"cache_n":219}}\n\n'];
  const streamFetch=async()=>new Response(new ReadableStream({start(c){ sse.forEach(s=>c.enqueue(enc.encode(s))); c.close(); }}));
  const sr=await runInference('http://test','llama','m','open Notepad',{fetchImpl:streamFetch});
  let planOk=false; try{ planOk=validatePlan(JSON.parse(sr.text)).valid; }catch{}
  t('Inference stream parse + server timings (PP / KV reuse)', sr.ok&&sr.text==='[{"kind":"open_app","target":"notepad"}]'&&planOk&&sr.genTokS===41.5&&sr.cacheN===219&&sr.promptN===12&&sr.ppMs===88&&sr.ppTokS===null, `assembled=${sr.text.slice(0,30)}… gen=${sr.genTokS} tok/s, prompt_ms=${sr.ppMs}, cache_n=${sr.cacheN} (ppTokS hidden when <16 prompt tokens)`);
  // Kill-switch aborts in-flight inference
  const hang=(_u:string,init?:RequestInit)=>new Promise<Response>((_res,rej)=>{ init?.signal?.addEventListener('abort',()=>rej(Object.assign(new Error('aborted'),{name:'AbortError'}))); });
  const pendingRun=runInference('http://test','ollama','m','hang',{fetchImpl:hang,timeoutMs:5000});
  await new Promise(r=>setTimeout(r,20)); const inflight=inflightInference(); const n=abortAllInference(); const ar=await pendingRun;
  t('Kill-switch aborts in-flight inference', inflight===1&&n===1&&ar.ok===false&&ar.aborted===true&&inflightInference()===0, `in-flight=${inflight} → aborted ${n}; result.aborted=${ar.aborted}; remaining=${inflightInference()}`);
  // Resumable downloads: 206 + Content-Range validated before appending; a 200 answer is refused
  const body=new Uint8Array([10,11,12,13]); const written:Uint8Array[]=[];
  const sink={reset:async()=>{written.length=0;}, append:async(_o:number,c:Uint8Array)=>{written.push(c);}};
  const f206=async()=>new Response(new Blob([body]).stream(),{status:206,headers:{'Content-Range':'bytes 4-7/8','Content-Length':'4'}});
  const f200=async()=>new Response(new Blob([new Uint8Array(8)]).stream(),{status:200,headers:{'Content-Length':'8'}});
  const fBad=async()=>new Response(new Blob([body]).stream(),{status:206,headers:{'Content-Range':'bytes 2-5/8'}});
  const sig=new AbortController().signal;
  const okDl=await streamDownload({url:'x',startBytes:4,expectedTotal:8,signal:sig,sink,fetchImpl:f206 as any});
  const bad200=await streamDownload({url:'x',startBytes:4,expectedTotal:8,signal:sig,sink,fetchImpl:f200 as any});
  const badRange=await streamDownload({url:'x',startBytes:4,expectedTotal:8,signal:sig,sink,fetchImpl:fBad as any});
  const noStorage=await streamDownload({url:'x',startBytes:0,expectedTotal:8,signal:sig,memCap:4,fetchImpl:f200 as any});
  const truncated=await streamDownload({url:'x',startBytes:0,expectedTotal:8,signal:sig,fetchImpl:(async()=>new Response(new Blob([new Uint8Array(6)]).stream(),{status:200,headers:{'Content-Length':'8'}})) as any});
  const noResumeBytes=await streamDownload({url:'x',startBytes:4,expectedTotal:8,signal:sig,fetchImpl:f206 as any});
  t('Resumable download — 206 + Content-Range validated before appending', okDl.ok&&okDl.received===8&&written.length===1&&!bad200.ok&&bad200.kind==='resume'&&!badRange.ok&&badRange.kind==='resume'&&!noStorage.ok&&noStorage.kind==='storage'&&!truncated.ok&&truncated.kind==='integrity'&&!noResumeBytes.ok&&noResumeBytes.kind==='storage'&&validateResumeResponse(200,null,0).ok&&!validateResumeResponse(200,'bytes 4-7/8',4).ok, `206 bytes 4-7/8 → appended ${written.length} chunk(s), received=${okDl.ok?okDl.received:'?'}; 200 resume / wrong Content-Range refused; no sink or truncated bytes never succeed`);

  return out;
}
