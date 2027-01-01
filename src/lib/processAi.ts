// Per-process AI assignments — every Canopy process (STT cleanup, main planner,
// Vision, Router/Classifier, Document) can use a DIFFERENT provider/model/prompt.
export type ProcessId = 'stt' | 'llm' | 'vision' | 'router' | 'docs';
export type AiProvider = 'inherit' | 'ollama' | 'lmstudio' | 'llama' | 'browser' | 'whisper' | 'none';

export interface ProcessAiConfig {
  enabled: boolean;
  provider: AiProvider;          // inherit = follow the main Language Model assignment
  modelId: string;               // catalog id, or 'custom'
  customModel: string;           // backend-served model name e.g. "llama3.2", "qwen2.5:7b-instruct-q4_K_M"
  endpointOverride: string;      // blank = use the global endpoint for that provider
  temperature: number;           // 0..1
  maxTokens: number;
  timeoutSec: number;
  streaming: boolean;
  fallbackProvider: AiProvider;  // tried once if primary fails (fail-closed still applies to gating)
  systemPrompt: string;
  userTemplate: string;          // {{variables}} substituted at run time
}

export interface ProcessMeta {
  id: ProcessId;
  label: string;
  short: string;
  description: string;
  variables: string[];
  sampleVars: Record<string, string>;
  multimodal?: boolean;
  jsonCritical?: boolean;
}

export const PROCESS_META: ProcessMeta[] = [
  {
    id: 'stt', label: 'Speech-to-Text Cleanup AI', short: 'STT',
    description: 'Post-processes the raw Whisper / browser transcript (punctuation, filler words, command phrasing) before it is staged in the dock. The transcription engine itself is chosen above; this AI only cleans its output.',
    variables: ['transcript', 'language', 'rawConfidence'],
    sampleVars: { transcript: 'um open notepad and type hello world please', language: 'en-US', rawConfidence: '0.87' },
    jsonCritical: false,
  },
  {
    id: 'llm', label: 'Main Language Model / Planner AI', short: 'Planner',
    description: 'The multi-step planner. Receives the command + screen context and must return a validated JSON action plan. This is the “main” AI that other processes inherit from when set to “Use main model”.',
    variables: ['command', 'screen', 'history', 'dryRun', 'tone'],
    sampleVars: { command: 'open Notepad and type Canopy ready', screen: 'Practice Desktop, Notepad window focused', history: 'open calculator (done)', dryRun: 'true', tone: 'Concise' },
    jsonCritical: true,
  },
  {
    id: 'vision', label: 'Vision & Screen Guide AI', short: 'Vision',
    description: 'Analyzes downscaled live screen frames (512–768px) and returns UI targets in normalized 0–1 coordinates, which Canopy maps to full-res physical pixels. Best paired with a multimodal model (e.g. Gemma 3 4B).',
    variables: ['goal', 'width', 'height', 'maxPx', 'fps', 'detectedTargets'],
    sampleVars: { goal: 'locate the Save button and the Notepad document area', width: '1920', height: '1080', maxPx: '640', fps: '2', detectedTargets: 'none yet' },
    multimodal: true,
    jsonCritical: true,
  },
  {
    id: 'router', label: 'AI Router & Classifier', short: 'Router',
    description: 'Classifies each command before the planner runs: deterministic fast-path, LLM multi-step, or blocked (dangerous/ambiguous). Its JSON verdict can stop a task fail-closed before any planning happens.',
    variables: ['command', 'deterministic', 'dangerReasons', 'fastPathMs'],
    sampleVars: { command: 'organise my downloads and email the invoices to finance', deterministic: 'no match', dangerReasons: 'none', fastPathMs: '50' },
    jsonCritical: true,
  },
  {
    id: 'docs', label: 'Document Processing AI', short: 'Documents',
    description: 'Summarizes, extracts and tags ingested documents (PDF/TXT/MD/DOCX) locally. Output is chunked into the local store; numbers/names must be preserved verbatim. Embedding model is set separately below.',
    variables: ['document', 'question', 'chunk', 'totalChunks'],
    sampleVars: { document: 'Canopy stores history locally for 30 days. The kill-switch is Ctrl+Alt+Shift+X. Dry-run is on by default.', question: 'How long is history kept and what is the kill-switch?', chunk: '1', totalChunks: '1' },
    jsonCritical: false,
  },
];
export const metaOf = (id: ProcessId) => PROCESS_META.find(m => m.id === id)!;

export const DEFAULT_PROCESSES: Record<ProcessId, ProcessAiConfig> = {
  stt: {
    enabled: true, provider: 'inherit', modelId: 'qwen35-4b', customModel: '', endpointOverride: '',
    temperature: 0.1, maxTokens: 256, timeoutSec: 15, streaming: false, fallbackProvider: 'none',
    systemPrompt: 'You clean up dictated speech for a desktop control agent. Preserve every command word, name, number and path exactly. Remove filler (um, uh), fix punctuation and capitalization, and expand obvious speech errors only when unambiguous. Never add new instructions, never execute anything, output ONLY the cleaned transcript.',
    userTemplate: 'Clean this transcript into a single clear command/sentence. Language: {{language}} (raw confidence {{rawConfidence}}).\n\nTranscript:\n{{transcript}}',
  },
  llm: {
    enabled: true, provider: 'inherit', modelId: 'qwen35-4b', customModel: '', endpointOverride: '',
    temperature: 0.2, maxTokens: 1024, timeoutSec: 60, streaming: true, fallbackProvider: 'none',
    systemPrompt: 'You are the Canopy desktop planner on a local model. Reply with ONLY a JSON array of actions, no prose. Schema: [{"kind":"open_app|click|type_text|hotkey|scroll|screenshot","target":"...","text":"...","x":0..1,"y":0..1,"confidence":0..1}]. Coordinates are normalized 0..1. Prefer the fewest actions. Never invent files, passwords or payments; if a step is destructive, still emit it — Canopy will gate it for approval.',
    userTemplate: 'Plan this desktop task (dry-run: {{dryRun}}, tone: {{tone}}).\nScreen context: {{screen}}\nRecent history: {{history}}\n\nCommand:\n{{command}}',
  },
  vision: {
    enabled: true, provider: 'inherit', modelId: 'gemma3-4b', customModel: '', endpointOverride: '',
    temperature: 0.1, maxTokens: 512, timeoutSec: 30, streaming: false, fallbackProvider: 'none',
    systemPrompt: 'You are the Canopy vision screen-guide. You receive a downscaled screenshot (max {{maxPx}}px edge, original {{width}}x{{height}}). Identify UI elements relevant to the goal and reply with ONLY JSON: {"description":"...","targets":[{"label":"...","x":0..1,"y":0..1,"confidence":0..1}]}. x/y are normalized fractions of the FULL original frame, not the downscaled copy. Never guess text you cannot read.',
    userTemplate: 'Goal: {{goal}}\nCapture: {{fps}} FPS adaptive, downscaled to <={{maxPx}}px for you. Already-detected targets: {{detectedTargets}}.\nDescribe the screen and locate the target elements as JSON.',
  },
  router: {
    enabled: true, provider: 'inherit', modelId: 'deepseek-r1-distill', customModel: '', endpointOverride: '',
    temperature: 0, maxTokens: 128, timeoutSec: 10, streaming: false, fallbackProvider: 'none',
    systemPrompt: 'You are the Canopy command router. Classify the command and reply with ONLY JSON: {"route":"fastpath|llm|blocked","confidence":0..1,"reason":"short phrase"}. fastpath = one simple deterministic action (open/press/scroll/screenshot/type/click one target). llm = multi-step or ambiguous. blocked = destructive, credential, financial or unsafe with no clear target. When unsure choose llm, never fastpath.',
    userTemplate: 'Deterministic matcher result: {{deterministic}}. Danger gates: {{dangerReasons}}. Fast-path budget: {{fastPathMs}}ms.\n\nCommand:\n{{command}}',
  },
  docs: {
    enabled: true, provider: 'inherit', modelId: 'phi4mini', customModel: '', endpointOverride: '',
    temperature: 0.1, maxTokens: 768, timeoutSec: 45, streaming: true, fallbackProvider: 'none',
    systemPrompt: 'You process documents locally for Canopy. Preserve every number, date, name and path verbatim — never round, paraphrase figures, or invent content. Reply with ONLY JSON: {"summary":"<=80 words","tags":["..."],"facts":["verbatim fact with its number"],"answer":"direct answer to the question, or empty"}. If the document does not answer the question, set "answer":"".',
    userTemplate: 'Chunk {{chunk}} of {{totalChunks}}.\nQuestion: {{question}}\n\nDocument:\n{{document}}',
  },
};

export function providerLabel(p: AiProvider): string {
  return { inherit: 'Use main Language Model', ollama: 'Ollama', lmstudio: 'LM Studio', llama: 'llama-server (llama.cpp)', browser: 'Browser built-in', whisper: 'Local Whisper / browser STT', none: 'Disabled (no AI)' }[p];
}
export function isLlmProvider(p: AiProvider) { return p === 'ollama' || p === 'lmstudio' || p === 'llama'; }

/** Substitute {{var}} from vars; unknown vars become empty string (validated separately). */
export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, k) => vars[k] ?? '');
}
export function templateVarsUsed(tpl: string): string[] {
  const out: string[] = []; const re = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g; let m: RegExpExecArray | null;
  while ((m = re.exec(tpl)) !== null) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}
export function unknownTemplateVars(tpl: string, allowed: string[]): string[] {
  return templateVarsUsed(tpl).filter(v => !allowed.includes(v));
}
export function effectiveModelName(cfg: ProcessAiConfig, catalogName: string): string {
  if (cfg.customModel.trim()) return cfg.customModel.trim();
  return catalogName;
}
export function assignmentSummary(_id: ProcessId, cfg: ProcessAiConfig, catalogName: string, resolvedEndpoint: string): string {
  if (!cfg.enabled || cfg.provider === 'none') return 'Disabled';
  const prov = cfg.provider === 'inherit' ? 'Main model' : providerLabel(cfg.provider);
  return `${prov} · ${effectiveModelName(cfg, catalogName)} · temp ${cfg.temperature} · ≤${cfg.maxTokens} tok · ${cfg.timeoutSec}s timeout${cfg.endpointOverride ? ' · custom endpoint' : ''}${resolvedEndpoint && cfg.provider !== 'inherit' ? '' : ''}`;
}
export function cloneDefaults(): Record<ProcessId, ProcessAiConfig> {
  return JSON.parse(JSON.stringify(DEFAULT_PROCESSES)) as Record<ProcessId, ProcessAiConfig>;
}
