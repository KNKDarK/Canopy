import {useEffect, useRef, useState} from 'react';
import type {CSSProperties, MutableRefObject, PointerEvent as RPointerEvent} from 'react';
import {createPortal} from 'react-dom';
import {Mic, MicOff, Loader2, ShieldAlert, OctagonX, AlertTriangle, Check, Square, GripVertical, GripHorizontal, Zap, Bot} from 'lucide-react';
import {bubbleFootprint, nearestEdge, offsetAlongEdge, shouldAutoDock, stateLabel, getHost, RAIL, type BubbleSnapshot, type BubbleAction, type Edge, type MeterFrame} from '../lib/bubble';

/* Peak-hold waveform — its own rAF loop reads the shared meter ref, so 60 fps audio never re-renders React. */
function PeakWaveform({meterRef,vertical,w,h}:{meterRef:MutableRefObject<MeterFrame>;vertical:boolean;w:number;h:number}){
  const ref=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const c=ref.current; if(!c) return; const dpr=window.devicePixelRatio||1;
    c.width=Math.round(w*dpr); c.height=Math.round(h*dpr);
    const ctx=c.getContext('2d'); if(!ctx) return; ctx.setTransform(dpr,0,0,dpr,0,0);
    let raf=0;
    const draw=()=>{
      const m=meterRef.current; const n=m.bins.length||1; const gap=1.5;
      ctx.clearRect(0,0,w,h);
      const span=vertical?h:w; const cross=vertical?w:h; const bar=Math.max(1,(span-gap*(n-1))/n);
      for(let i=0;i<n;i++){
        const a=m.bins[i]??0; const hold=m.holds[i]??0; const pos=i*(bar+gap);
        const len=Math.max(2,a*cross); const hl=Math.max(2,hold*cross);
        ctx.fillStyle=a>0.85?'#f87171':a>0.6?'#fbbf24':'#34d399';
        if(vertical) ctx.fillRect((cross-len)/2,pos,len,bar); else ctx.fillRect(pos,(cross-len)/2,bar,len);
        ctx.fillStyle='#fde68a';                         // peak-hold tick (max amplitude, slow decay)
        if(vertical){ ctx.fillRect((cross-hl)/2-1.5,pos,1.5,bar); ctx.fillRect((cross+hl)/2,pos,1.5,bar); }
        else { ctx.fillRect(pos,(cross-hl)/2-1.5,bar,1.5); ctx.fillRect(pos,(cross+hl)/2,bar,1.5); }
      }
      raf=requestAnimationFrame(draw);
    };
    draw(); return()=>cancelAnimationFrame(raf);
  },[meterRef,vertical,w,h]);
  return <canvas ref={ref} style={{width:w,height:h}} aria-label="Microphone level with peak hold"/>;
}

const TONE:Record<string,{ring:string;dot:string;glow:string}>={
  idle:{ring:'border-slate-600/70',dot:'bg-emerald-400',glow:''},
  listening:{ring:'border-red-500/70',dot:'bg-red-500 blink',glow:'shadow-[0_0_18px_rgba(239,68,68,.35)]'},
  planning:{ring:'border-cyan-500/60',dot:'bg-cyan-400 blink',glow:'shadow-[0_0_16px_rgba(34,211,238,.25)]'},
  awaiting_approval:{ring:'border-amber-500/70',dot:'bg-amber-400 blink',glow:'shadow-[0_0_20px_rgba(245,158,11,.35)]'},
  halted_error:{ring:'border-red-500/70',dot:'bg-red-500',glow:'shadow-[0_0_16px_rgba(239,68,68,.3)]'},
  halted_stopped:{ring:'border-slate-500/70',dot:'bg-slate-400',glow:''},
};
const FLUSH:Record<Edge,string>={left:'rounded-r-2xl border-l-0',right:'rounded-l-2xl border-r-0',top:'rounded-b-2xl border-t-0',bottom:'rounded-t-2xl border-b-0'};
const RISK={
  high:{t:'HIGH RISK',c:'bg-red-600/25 text-red-200 border-red-500/60'},
  medium:{t:'MEDIUM RISK',c:'bg-amber-500/20 text-amber-200 border-amber-500/60'},
  low:{t:'LOW RISK',c:'bg-emerald-600/20 text-emerald-200 border-emerald-600/50'},
};

export interface OverlayBubbleProps{
  mode:'rail'|'window';
  snap:BubbleSnapshot;
  meterRef:MutableRefObject<MeterFrame>;
  onAction:(a:BubbleAction)=>void;
  onMove?:(edge:Edge,offset:number)=>void;              // rail: commit a dragged position (parent persists it)
  onDragEndScreen?:(sx:number,sy:number)=>void;          // window: host snaps to the display edge
}

export function OverlayBubble({mode,snap,meterRef,onAction,onMove,onDragEndScreen}:OverlayBubbleProps){
  const {state,edge}=snap;
  const pttLabel=snap.pttKey||'Alt+Space';
  // Idle = quiet pill. A STOP or KILL only shows its message briefly (banner), it never parks the bubble in a busy state.
  const [banner,setBanner]=useState('');
  const [docked,setDocked]=useState(false);
  const dockedRef=useRef(false); dockedRef.current=docked;
  const hoverRef=useRef(false);
  const lastAct=useRef(Date.now());
  const [ghost,setGhost]=useState<{x:number;y:number;edge:Edge}|null>(null);
  const dragRef=useRef<{sx:number;sy:number;moved:boolean}|null>(null);

  const wake=()=>{ lastAct.current=Date.now(); setDocked(false); };
  // Any non-idle state (or new message) is activity → undock.
  useEffect(()=>{ if(state!=='idle'||snap.message){ lastAct.current=Date.now(); setDocked(false); } 
    if(state==='idle'&&snap.message&&(snap.killed||/Stopped|^Kill-switch|Rejected/i.test(snap.message))){ setBanner(snap.message); const t=setTimeout(()=>setBanner(''),snap.killed?8000:3000); return()=>clearTimeout(t); }
    if(state!=='idle') setBanner('');
  },[state,snap.message,snap.killed]);
  // Auto-dock after N s idle (default 15).
  useEffect(()=>{
    const id=setInterval(()=>{
      if(shouldAutoDock({state,lastActivityAt:lastAct.current,now:Date.now(),autoDockSec:snap.autoDockSec,hovering:hoverRef.current,docked:dockedRef.current})) setDocked(true);
    },1000);
    return()=>clearInterval(id);
  },[state,snap.autoDockSec]);

  const fp=bubbleFootprint(edge,state,docked);
  const vertical=fp.vertical;
  const w=vertical?fp.thickness:fp.length;
  const h=vertical?fp.length:fp.thickness;
  const tone=TONE[state==='halted'?(snap.haltKind==='error'?'halted_error':'halted_stopped'):state];

  // Tell the OS overlay host where the hit box is (click-through everywhere else).
  useEffect(()=>{
    if(mode!=='window') return;
    getHost()?.reportPillRect({x:8,y:8,w,h,edge,docked});
  },[mode,w,h,edge,docked]);

  const place=(pw:number,ph:number):CSSProperties=>{
    if(mode==='window') return {position:'absolute',left:8,top:8,width:pw,height:ph};
    const base:CSSProperties={position:'absolute',width:pw,height:ph};
    if(vertical) return {...base,top:`calc((100% - ${ph}px) * ${snap.offset})`,...(edge==='left'?{left:0}:{right:0})};
    return {...base,left:`calc((100% - ${pw}px) * ${snap.offset})`,...(edge==='top'?{top:0}:{bottom:0})};
  };

  const onPD=(e:RPointerEvent<HTMLDivElement>)=>{
    if(e.button!==0||(e.target as HTMLElement).closest('[data-nodrag]')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current={sx:e.clientX,sy:e.clientY,moved:false};
  };
  const onPM=(e:RPointerEvent<HTMLDivElement>)=>{
    const d=dragRef.current; if(!d) return;
    if(!d.moved&&Math.hypot(e.clientX-d.sx,e.clientY-d.sy)<5) return;
    if(!d.moved&&mode==='window') getHost()?.reportPillRect({x:-5000,y:-5000,w:20000,h:20000,edge,docked}); // drag in progress: host must keep the window interactive everywhere until dragEnd
    d.moved=true;
    if(mode==='rail') setGhost({x:e.clientX,y:e.clientY,edge:nearestEdge(e.clientX,e.clientY,window.innerWidth,window.innerHeight)});
  };
  const onPU=(e:RPointerEvent<HTMLDivElement>)=>{
    const d=dragRef.current; dragRef.current=null; setGhost(null);
    if(!d||!d.moved) return;
    if(mode==='rail'){
      const ne=nearestEdge(e.clientX,e.clientY,window.innerWidth,window.innerHeight);
      onMove?.(ne,offsetAlongEdge(ne,e.clientX,e.clientY,window.innerWidth,window.innerHeight,bubbleFootprint(ne,state,false).length));
    } else onDragEndScreen?.(e.screenX,e.screenY);
  };

  const Grip=vertical?GripHorizontal:GripVertical;
  const noFocus=(e:{preventDefault:()=>void})=>e.preventDefault(); // buttons must never steal keyboard focus from the app / foreground window
  const btn="shrink-0 rounded-full flex items-center justify-center transition-colors";

  const collapsed=(
    <div className={`h-full w-full flex ${vertical?'flex-col py-1.5':'flex-row px-1.5'} items-center justify-between gap-1 ${docked?'opacity-0':'opacity-100'} transition-opacity duration-150`}>
      <Grip size={14} className="text-slate-500 shrink-0 cursor-grab"/>
      <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${tone.dot}`}/>
      {state==='idle'&&!banner&&<span className={`text-[10px] font-semibold text-slate-400 tracking-wide ${vertical?'[writing-mode:vertical-rl]':''}`}>{snap.warm?<Zap size={10} className="inline text-amber-300 mb-0.5" aria-label={snap.warm}/>:null}{vertical?'':' '}IDLE</span>}
      {state==='idle'&&banner&&<span className={`text-[10px] font-semibold ${snap.killed?'text-red-300':'text-slate-300'} truncate max-w-full px-1`} title={banner}>{banner}</span>}
      {state==='listening'&&<PeakWaveform meterRef={meterRef} vertical={vertical} w={vertical?26:120} h={vertical?110:26}/>}
      {state==='planning'&&<span className="flex items-center gap-1.5 text-cyan-200"><Loader2 size={15} className="animate-spin"/><span className={`text-[10px] font-semibold ${vertical?'[writing-mode:vertical-rl]':''}`}>{snap.message||'Planning'}</span></span>}
      <button data-nodrag tabIndex={-1} onMouseDown={noFocus} onClick={()=>onAction('ptt')} title={`Push-to-talk (${pttLabel})`} aria-label="Toggle push-to-talk"
        className={`${btn} w-8 h-8 border ${state==='listening'?'bg-red-600 border-red-400 text-white':'bg-slate-800 border-slate-600 text-slate-200 hover:bg-slate-700'}`}>
        {state==='listening'?<MicOff size={15}/>:<Mic size={15}/>}
      </button>
      {(state==='listening'||state==='planning')&&<button data-nodrag tabIndex={-1} onMouseDown={noFocus} onClick={()=>onAction('stop')} title="Stop" aria-label="Stop" className={`${btn} w-7 h-7 bg-red-700 hover:bg-red-600 text-white`}><Square size={11}/></button>}
    </div>
  );

  const card=(
    <div className="h-full w-full p-2">
      <div className={`h-full w-full rounded-2xl border bg-slate-900/95 backdrop-blur p-3 flex flex-col gap-2 ${tone.ring} ${tone.glow}`}>
        <div className="flex items-center gap-2 cursor-grab shrink-0">
          <Grip size={14} className="text-slate-500 shrink-0"/>
          <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${tone.dot}`}/>
          <span className="text-[12px] font-bold text-white">{stateLabel({state,haltKind:snap.haltKind})}</span><span className="text-[9px] mono text-slate-500">{pttLabel}</span><span className="text-[9px] mono text-slate-500">{pttLabel}</span>
          {state==='awaiting_approval'&&snap.risk&&<span className={`ml-auto text-[9px] font-bold border rounded-full px-2 py-0.5 flex items-center gap-1 ${RISK[snap.risk].c}`}><ShieldAlert size={10}/>{RISK[snap.risk].t}</span>}
          {state==='halted'&&<span className="ml-auto">{snap.haltKind==='error'?<AlertTriangle size={15} className="text-red-300"/>:snap.killed?<OctagonX size={15} className="text-red-300"/>:<Square size={13} className="text-slate-300"/>}</span>}
        </div>
        <div data-bubble-summary className={`text-[13px] leading-snug text-slate-100 break-words min-h-0 ${vertical?'line-clamp-3':'line-clamp-2'}`} aria-live="polite">{state==='awaiting_approval'?(snap.summary||snap.message):snap.message}</div>
        {state==='awaiting_approval'&&snap.reasons.length>0&&<div className="flex flex-wrap gap-1 shrink-0">{snap.reasons.slice(0,3).map(r=><span key={r} className="text-[10px] bg-slate-800 border border-slate-700 text-slate-300 rounded-full px-2 py-0.5">{r}</span>)}</div>}
        <div className="mt-auto flex gap-2 shrink-0" data-nodrag>
          {state==='awaiting_approval'?<>
            <button tabIndex={-1} onMouseDown={noFocus} onClick={()=>onAction('approve')} className="flex-1 bg-amber-500 hover:bg-amber-400 text-black font-bold text-[12px] py-2 rounded-xl flex items-center justify-center gap-1.5"><Check size={14}/> Approve</button>
            <button tabIndex={-1} onMouseDown={noFocus} onClick={()=>onAction('stop')} className="flex-1 bg-red-600 hover:bg-red-500 text-white font-bold text-[12px] py-2 rounded-xl flex items-center justify-center gap-1.5"><Square size={12}/> Stop</button>
          </>:<button tabIndex={-1} onMouseDown={noFocus} onClick={()=>onAction('ack')} className="flex-1 bg-slate-700 hover:bg-slate-600 text-white font-semibold text-[12px] py-2 rounded-xl">Dismiss</button>}
        </div>
      </div>
    </div>
  );

  return <>
    {mode==='rail'&&docked&&<div style={place(vertical?RAIL:w,vertical?h:RAIL)} onPointerEnter={wake} aria-hidden/>}
    <div role="status" aria-label={`Canopy bubble: ${stateLabel({state,haltKind:snap.haltKind})}`}
      style={{...place(w,h),touchAction:'none'}}
      onMouseDown={noFocus} onPointerDown={onPD} onPointerMove={onPM} onPointerUp={onPU} onPointerCancel={()=>{dragRef.current=null;setGhost(null);}}
      onPointerEnter={()=>{hoverRef.current=true;wake();}} onPointerLeave={()=>{hoverRef.current=false;lastAct.current=Date.now();}}
      title={snap.warm?`${snap.message||stateLabel({state,haltKind:snap.haltKind})} · ${snap.warm}`:(snap.message||undefined)}
      className={`overflow-hidden select-none border bg-slate-900/95 backdrop-blur transition-[width,height,top,left] duration-200 ease-out ${fp.expanded?'border-0 bg-transparent':`${FLUSH[edge]} ${tone.ring} ${tone.glow}`}`}>
      {docked?<div className="h-full w-full flex items-center justify-center"><Bot size={9} className="text-slate-400"/></div>:fp.expanded?card:collapsed}
    </div>
    {ghost&&createPortal(<>
      <div className="fixed z-[70] pointer-events-none rounded-2xl border border-emerald-400/70 bg-slate-900/90 px-3 py-2 text-[11px] text-emerald-200 shadow-2xl flex items-center gap-2" style={{left:Math.max(8,Math.min(ghost.x-46,window.innerWidth-150)),top:Math.max(8,Math.min(ghost.y-18,window.innerHeight-44))}}><span className="w-2 h-2 rounded-full bg-emerald-400"/> snap → {ghost.edge}</div>
      <div className="fixed z-[69] pointer-events-none bg-emerald-400/25 border border-emerald-400/60" style={ghost.edge==='left'?{left:0,top:0,bottom:0,width:RAIL}:ghost.edge==='right'?{right:0,top:0,bottom:0,width:RAIL}:ghost.edge==='top'?{top:0,left:0,right:0,height:RAIL}:{bottom:0,left:0,right:0,height:RAIL}}/>
    </>,document.body)}
  </>;
}

/** Reserved edge rail: a real flex sibling of the app, so the bubble can NEVER cover the Practice Desktop / canvas. Expanded states grow the rail (content reflows). */
export function EdgeRail(props:Omit<OverlayBubbleProps,'mode'>){
  const {edge,state}=props.snap; const fp=bubbleFootprint(edge,state,false);
  const border:Record<Edge,string>={left:'border-r',right:'border-l',top:'border-b',bottom:'border-t'};
  return <div data-bubble-rail={edge} className={`relative shrink-0 overflow-hidden bg-[#060b14] ${border[edge]} border-slate-800/80 transition-[width,height] duration-200 ease-out`} style={fp.vertical?{width:fp.thickness}:{height:fp.thickness}}>
    <OverlayBubble mode="rail" {...props}/>
  </div>;
}
