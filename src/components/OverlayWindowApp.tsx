import {useEffect, useRef, useState} from 'react';
import {OverlayBubble} from './OverlayBubble';
import {emptyMeter, getHost, snapshotKey, type BubbleSnapshot, type MeterFrame} from '../lib/bubble';

const BOOT:BubbleSnapshot={state:'idle',haltKind:null,message:'',summary:'',risk:null,reasons:[],killed:false,edge:'right',offset:0.5,autoDockSec:15};

/** Rendered by the optional second Tauri window (`?overlay=1`): only the bubble on a transparent page. State arrives over the native host bridge; actions go back to the main window. */
export default function OverlayWindowApp(){
  const host=getHost();
  const meterRef=useRef<MeterFrame>(emptyMeter(24));
  const [snap,setSnap]=useState<BubbleSnapshot>(BOOT);
  useEffect(()=>{ document.documentElement.classList.add('overlay-window'); },[]);
  useEffect(()=>host?.onState(s=>{
    if(s.meter) meterRef.current=s.meter;                       // 30 Hz waveform → ref, no React render
    setSnap(prev=>snapshotKey(prev)===snapshotKey(s)?prev:{...s,meter:undefined});
  }),[host]);
  if(!host) return <div className="m-2 p-2 rounded-lg bg-slate-900 text-[11px] text-slate-300">Overlay window mode needs the Canopy overlay host (window.canopyHost is missing).</div>;
  return <div className="fixed inset-0"><OverlayBubble mode="window" snap={snap} meterRef={meterRef} onAction={a=>host.sendAction(a)} onDragEndScreen={(x,y)=>host.dragEnd(x,y)}/></div>;
}
