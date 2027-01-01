export interface GgufModel {
  id:string; name:string; org:string; params:string; quant:string; sizeGB:number; context:number;
  vramGB:number; gated:boolean; license:string; repo:string; file:string;
  backendId:string;                    // exact model id for Ollama / LM Studio / llama-server (llama-server: `-a <backendId>`)
  sha256:string;                       // empty = hash comes from the HF API / sha256: field in the repo
  score:number; notes:string; recommended?:boolean;
}
// Pre-loaded catalog filtered for ≤4 GB VRAM target (Ryzen 5 5600H / RX 6500M 4GB).
// Sizes are GGUF Q4_K_M / Q5_K_M on-disk. Compatibility score = fit on 4GB VRAM + speed + context.
export const CATALOG: GgufModel[] = [
  {id:'qwen35-4b', name:'Qwen3.5 4B Instruct', org:'Qwen', params:'4B', quant:'Q4_K_M', sizeGB:2.6, context:32768, vramGB:3.1, gated:false, license:'Apache-2.0', repo:'Qwen/Qwen3.5-4B-GGUF', file:'Qwen3.5-4B-Instruct-Q4_K_M.gguf', backendId:'qwen35-4b', sha256:'', score:94, notes:'Best fit for 4 GB VRAM. Strong tool-call JSON.', recommended:true},
  {id:'llama32-3b', name:'Llama 3.2 3B Instruct', org:'Meta', params:'3B', quant:'Q4_K_M', sizeGB:2.0, context:131072, vramGB:2.5, gated:true, license:'Meta Llama 3.2', repo:'bartowski/meta-llama_Llama-3.2-3B-Instruct-GGUF', file:'meta-llama_Llama-3.2-3B-Instruct-Q4_K_M.gguf', backendId:'llama32-3b', sha256:'', score:91, notes:'Gated repo — accept license on HF first (403 until accepted).'},
  {id:'phi4mini', name:'Phi-4 Mini 3.8B', org:'Microsoft', params:'3.8B', quant:'Q4_K_M', sizeGB:2.4, context:131072, vramGB:3.0, gated:false, license:'MIT', repo:'microsoft/Phi-4-mini-instruct-GGUF', file:'Phi-4-mini-instruct-Q4_K_M.gguf', backendId:'phi4mini', sha256:'', score:89, notes:'Excellent reasoning, MIT licence.'},
  {id:'gemma3-4b', name:'Gemma 3 4B IT', org:'Google', params:'4B (3.88B)', quant:'Q4_K_M', sizeGB:2.5, context:131072, vramGB:3.2, gated:true, license:'Gemma Terms', repo:'bartowski/google_gemma-3-4b-it-GGUF', file:'google_gemma-3-4b-it-Q4_K_M.gguf', backendId:'gemma3-4b', sha256:'', score:87, notes:'Multimodal-capable instruct; gated terms.'},
  {id:'qwen25-7b-q3', name:'Qwen2.5 7B Instruct', org:'Qwen', params:'7B', quant:'Q3_K_M', sizeGB:3.4, context:131072, vramGB:3.9, gated:false, license:'Apache-2.0', repo:'Qwen/Qwen2.5-7B-Instruct-GGUF', file:'qwen2.5-7b-instruct-q3_k_m.gguf', backendId:'qwen25-7b-q3', sha256:'', score:78, notes:'Fits ≤4 GB only at Q3. Slower; CPU offload spill likely.'},
  {id:'deepseek-r1-distill', name:'DeepSeek-R1-Distill-Qwen-1.5B', org:'DeepSeek', params:'1.5B', quant:'Q4_K_M', sizeGB:1.1, context:32768, vramGB:1.8, gated:false, license:'MIT', repo:'bartowski/deepseek-ai_DeepSeek-R1-Distill-Qwen-1.5B-GGUF', file:'DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf', backendId:'deepseek-r1-distill', sha256:'', score:82, notes:'Fastest TTFT; reasoning traces, weaker JSON discipline.'},
];
export function hfResolveUrl(m:GgufModel){ return `https://huggingface.co/${m.repo}/resolve/main/${m.file}`; }
/** HF hub API route: gives the LFS sha256 for a file in a repo. */
export function hfHubApiUrl(m:GgufModel){ const dir=m.file.split('/').slice(0,-1).join('/'); return `https://huggingface.co/api/models/${m.repo}/tree/main${dir?'/'+dir:''}`; }
export function compatForVram(m:GgufModel, vramGB:number){
  if (m.vramGB<=vramGB) return {label:'Fits fully on GPU', level:'full' as const};
  if (m.vramGB<=vramGB+1.2) return {label:'Partial offload + CPU spill', level:'partial' as const};
  return {label:'CPU-heavy on this machine', level:'cpu' as const};
}

/** Model id to send to a backend: the catalog's backendId when it is a catalog model, else the raw string. (Display names like "Qwen3.5 4B Instruct" are never sent.) */
export function backendModelId(modelId:string, custom:string, catalogById:(id:string)=>GgufModel|undefined, served:string[] = []){
  if (custom.trim()) return custom.trim();
  return served[0] || catalogById(modelId)?.backendId || catalogById('qwen35-4b')!.backendId;
}
/** True only when the model / backend can accept image bytes (Ollama llama3.2/DeepSeek/Qwen without vision, text-only llama-server etc. cannot). */
export function canSeeImages(kind:'ollama'|'lmstudio'|'llama', backendModel:string, catalogModel?:GgufModel){
  if (kind==='ollama' && /^(llama3\.2|deepseek-r1|phi4-mini|qwen2\.5|llama3\.1)/i.test(backendModel)) return false;
  if (/deepseek-r1/i.test(backendModel)) return false;
  if (catalogModel && !/gemma3|vision|llava|qwen2\.?5?-vl|minicpm/i.test(catalogModel.id+backendModel)) return false;
  return true;
}
