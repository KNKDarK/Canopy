# Canopy — Local-Model, Fail-Closed Desktop Control Agent

> **What exists today (honest).** Three parts: the browser app (`src/`, Vite + React), the optional OS overlay host (`overlay-host/`, Electron), and a minimal daemon (`daemon/index.mjs`, Node ≥ 22, no npm installs).
>
> The **daemon** is real and loopback-only (`http://127.0.0.1:8765`, token required): SQLite history + retention, HF token in the Windows credential store, and allow-listed hotkeys sent on Windows (dry-run ON by default). It also runs `open-app`, `click` and `type` behind the same approval gate and dry-run switch: `open-app` is allow-list only, `click` validates integer bounds and needs `xdotool` (X11) or `ydotool` (Wayland), `type` has a 500-character limit and escapes SendKeys. macOS input is not implemented.
>
> **Local models** are three backends the browser talks to directly (Ollama, LM Studio, llama-server). "Connect models" probes them; when the daemon is paired, it can proxy them if browser CORS blocks loopback.
>
> **Not implemented yet:** local Whisper (browser SpeechRecognition only), document ingestion / OCR / embeddings (the Documents tab only tests the prompt), anonymous telemetry, start-on-boot. Rows in the matrix below say so.

## Commands

```bash
npm install && npm run build          # build the app → dist/index.html
node daemon/index.mjs                 # start the daemon (prints nothing secret; token below)
node daemon/index.mjs pair            # print the loopback token → paste in Settings › Daemon & Pairing
node scripts/check-overlay-parity.mjs # 3,009 comparisons of overlay geometry (app vs host)
```


A dark slate/navy desktop control surface (OpenWhispr-inspired): persistent left sidebar,
single-line telemetry strip, two-column Home workspace, anchored bottom command dock,
and a two-pane categorized Settings modal. Designed for **Ryzen 5 5600H / RX 6500M 4 GB VRAM /
8–16 GB RAM**: Vulkan/GPU offloading (`-ngl`) first, CPU fallback when VRAM exhausts.

> **Zero bloat, by design:** no PostgreSQL, no Drizzle ORM, no simulated GPU bars, no
> `Architecture` / `Humanoid` tabs, no floating bubble that can cover content (the bubble
> is a toggleable, edge-docked rail — see “Overlay bubble”). History is local
> (SQLite in the desktop daemon; `localStorage` in this browser build). The HF token
> lives in the OS keychain in the desktop build — never in SQLite, plaintext JSON, or logs.

## Run

```bash
npm install
npm run dev     # Vite UI
npm run build   # production bundle (dist/index.html)
```

Pair a local backend for LLM actions (all optional — deterministic mode works offline):

```bash
ollama serve                                            # http://127.0.0.1:11434
# LM Studio → Start Server                              # http://127.0.0.1:1234
llama-server -m model.gguf -ngl 99 --port 8080          # http://127.0.0.1:8080 (llama.cpp)
canopy daemon pair                                      # issues a loopback pairing token
```

Then click **Pair Daemon** in the telemetry strip. If nothing answers, Canopy shows a
subtle `Pair Daemon` badge (never a red error banner) and stays in deterministic-only,
fail-closed mode.

## Safety model (fail-closed)

- `--dry-run` **ON by default** (top telemetry strip is the *only* DRY-RUN control).
  Actions are rehearsed on the Practice Canvas; native execution needs the desktop daemon.
- Explicit approval is required for: file deletion, shell commands, clipboard writes,
  password fields, system-settings changes, and financial keywords. Hard gates
  (delete / password / finance) can never be auto-approved.
- Multi-step LLM plans are validated against the JSON action schema before execution;
  an invalid plan is rejected, nothing runs.
- **Kill-switch `Ctrl+Alt+Shift+X`**: cancels the action queue, aborts downloads and
  in-flight inference, stops push-to-talk, and releases stuck modifier keys.
  Push-to-talk: `Alt+Space`.
- No backend ⇒ multi-step commands are blocked with a clear message. Canopy never
  fabricates LLM steps or telemetry: Gen tok/s / PP / TTFT only appear after a real
  streaming inference; otherwise they read `—`.

## Routing

Deterministic fast-path (`open X`, `press Ctrl+S`, `scroll down`, `screenshot`,
`type …`, `click …`) runs locally in <50 ms (measured, shown in Console) and bypasses
the LLM. Everything multi-step goes to the local model and must return a validated
JSON plan: `[{kind, target?, text?, x?, y?, confidence}]` with normalized coords.

## Per-process AIs (every process, its own AI + prompt)

Settings › AI Models › **Process Routing** is the master matrix. Each of the five
processes has a **fully independent** assignment — provider (inherit main / Ollama /
LM Studio / llama-server / browser / Whisper / disabled), model (HF catalog,
backend-served, or a free-text backend model id), endpoint override, temperature,
max tokens, timeout, streaming, fallback provider, **its own system prompt and its
own user-prompt template** (with insertable `{{variables}}`, a rendered-prompt
preview, and a live test run against that process's assigned backend):

| Process | Default AI assignment | Its prompt controls |
|---|---|---|
| STT Cleanup | Inherits main (Whisper/browser transcribes; this AI only cleans the transcript) | `{{transcript}} {{language}} {{rawConfidence}}` |
| Planner (main LLM) | Qwen3.5 4B Q4_K_M, temp 0.2, streaming | JSON-plan-only system prompt; `{{command}} {{screen}} {{history}} {{dryRun}} {{tone}}` |
| Vision & Screen Guide | Gemma 3 4B (multimodal), temp 0.1 + task mode (describe/targets/OCR/both) | Normalized-target JSON; `{{goal}} {{width}} {{height}} {{maxPx}} {{fps}} {{detectedTargets}}` |
| Router / Classifier | DeepSeek-R1-Distill-1.5B, temp 0, confidence threshold 0.6 | `fastpath\|llm\|blocked` JSON verdict (a confident `blocked` stops the task before planning); `{{command}} {{deterministic}} {{dangerReasons}} {{fastPathMs}}` |
| Document Processing | Phi-4 Mini, temp 0.1 + separate embedding model | Verbatim-facts JSON; `{{document}} {{question}} {{chunk}} {{totalChunks}}` |

Execution is wired to these assignments: the planner prompt/model actually runs
multi-step tasks, the router AI classifies first, the STT cleanup AI post-processes
dictated transcripts (fail-safe to raw text), and Screen Guide's “Analyze current
screen with Vision AI” runs the vision process's own prompt and maps its first
target onto the canvas. Changing one process's temperature/model/prompt never
affects the others. Presets: “Use main model for all 5”, “Recommended split”, and
per-process “Restore default prompt”.

## Overlay bubble (toggleable, non-blocking)

Settings › Desktop Agent › **Overlay Bubble** (or the `Bubble on/off` chip under the dock).

**In this app** the bubble lives in a *reserved edge rail* — a real flex sibling of the
workspace, placed below the telemetry strip. It pushes content aside instead of floating over
it, so it can never cover the Practice Desktop / canvas, and it never narrows the strip.
Drag the grip to any edge: it snaps, and `{edge, offset}` is saved to `localStorage`
(`canopy-bubble-v1`). Off = no rail at all.

| State | Look | Notes |
|---|---|---|
| `idle` | minimal edge pill | auto-docks to a 12 px sliver after 15 s idle (configurable, `0` = never); hover / activity wakes it |
| `listening` | peak-hold waveform | per-frame **max** amplitude per bin + slowly-decaying hold ticks, drawn on its own rAF loop (no React re-render) |
| `planning` | spinner + label | router / planner / executor running; Stop available |
| `awaiting_approval` | expands to a card | action summary + **risk badge** (LOW / MEDIUM / HIGH) + reasons + `Approve` / `Stop`; buttons never take keyboard focus; never auto-dismissed |
| `error` / `stopped` | card with message + Dismiss | auto-clears after 12 s; kill-switch shows which modifiers were released |

`Alt+Space` = push-to-talk, `Ctrl+Alt+Shift+X` = kill (works from all five states). Kill now
also **aborts every in-flight inference request** (closing the HTTP stream makes llama-server
/ Ollama stop generating), bumps an epoch so any awaiting step cannot act when it resumes,
and fully releases the microphone (tracks, AudioContext, recognition).

**Fullscreen auto-hide:** a browser can only see *its own* page go fullscreen. Other apps' /
games' fullscreen is detected by the OS host (Windows `SHQueryUserNotificationState`; X11
`_NET_WM_STATE_FULLSCREEN` via `xprop`; Wayland: not detectable — reported, never guessed).
A pending approval stays pending while the bubble is hidden.

**Warm KV / prompt prefix (llama-server):** the planner's system prompt is always sent first
and static, with `cache_prompt:true` and a pinned `id_slot:0`. It is pre-filled when
llama-server pairs and when push-to-talk is pressed (`n_predict:1`). The real effect is read
from the server's own `timings` (`cache_n`, `prompt_n`, `prompt_ms`) and shown in the **PP**
telemetry + log — nothing is estimated. Recommended: `llama-server … --cache-reuse 256`.
Ollama gets `keep_alive: 30m`.

### Real OS overlay window (optional) — `overlay-host/`

An Electron host loads the *same* bundle twice: the normal app, and `?overlay=1` (only the pill
on a transparent page). It replaces the in-app rail with a true overlay window.

| | Flags |
|---|---|
| **Windows** | `WS_EX_TOPMOST \| WS_EX_TOOLWINDOW \| WS_EX_NOACTIVATE` always (`0x08000088`); `+ WS_EX_TRANSPARENT \| WS_EX_LAYERED` (`0x080800A8`) **only while the cursor is outside the pill hit-box** (33 ms cursor poll; the window starts click-through — fail-safe). Electron options `alwaysOnTop`, `focusable:false`, `skipTaskbar`, `type:'toolbar'` are the fallback; exact styles are set/read back through `user32` if `koffi` is installed |
| **Linux** | `alwaysOnTop`, `focusable:false`, `skipTaskbar`, frameless + transparent. **Wayland**: Electron documents `alwaysOnTop` and programmatic positioning as unsupported → the host logs explicit diagnostics, verifies the window actually landed where requested, and offers `CANOPY_FORCE_X11=1` (XWayland) |

```bash
npm run build                       # produces dist/index.html
cd overlay-host && npm install      # electron (+ optional koffi on Windows)
npm start                           # CANOPY_FORCE_X11=1 npm start  (Wayland → XWayland)
```

Global hotkeys are registered with Electron `globalShortcut`; failures (e.g. Windows reserves
`Alt+Space`) are reported in Settings instead of being hidden. **This host has not been run on
a real Windows or Linux desktop** — see the matrix. Its pure logic (`overlay-host/geometry.cjs`)
is diffed against `src/lib/bubble.ts` by `node scripts/check-overlay-parity.mjs`
(3,009 comparisons: edge snapping, offsets, window bounds, ex-styles, hit-box, fullscreen codes,
Wayland diagnostics text).

## Coordinates

Normalized canvas coords → CSS px → × per-monitor DPI `scaleFactor` → + monitor offset
→ physical desktop coords (Windows `SendInput` is DPI-aware per-monitor in the daemon;
`xdotool`/`ydotool` on Linux with X11/Wayland diagnostics).

## Hugging Face / GGUF

Settings › Language Model ships a catalog filtered for ≤4 GB VRAM with compatibility
scores, gated-license (`403`) badges + accept links, and resumable HTTP Range downloads
(pause keeps received bytes; resume sends `Range: bytes=N-`) with SHA-256 verification
(WebCrypto; full-file LFS hash verified by the daemon on completion). Switching the
active model updates the telemetry strip. Token validation is a live
`GET https://huggingface.co/api/whoami-v2` call (the daemon exposes
`POST /api/hf/connect`, `GET /api/hf/status`, `POST /api/hf/disconnect`); the token is
only ever shown masked (`hf_••••wxyz`) and is never persisted by this web build.

## Self-tests

Settings › Developer (or System Probe) runs the live suite in `src/lib/tests.ts`:
deterministic routing (incl. fast-path switch/budget/LLM-only), JSON schema validation, multi-monitor scaling, fail-closed
gating (fast-path dangerous commands stay gated; hard gates never auto-approve), kill-switch modifier release, HF token masking, real-bytes SHA-256 verification
(NIST empty-string vector), resumable-download 206/Content-Range validation, backend payloads (backend model id, system field, stream flag, vision bytes), and configured PTT key matching — plus the overlay bubble: 5-state machine (happy path, fail-closed
transitions, kill from all 5 states), risk badge, peak-hold meter, edge snap + persisted config,
rail expansion, 15 s auto-dock, fullscreen auto-hide, Windows `WS_EX_*` flags + click-through
hit-box, Linux flags + Wayland diagnostic, warm-prefix request shape, stream parsing with real
server timings, and kill aborting in-flight inference. **28/28 must pass.**

Beyond the in-app suite, the UI was driven in headless Chromium (1440×900 and 1280×800, fake
microphone): state flow, approval via the bubble (focus stays in the dock input), kill, PTT
waveform painted, drag-to-snap + persistence across reload, auto-dock to 12 px after 15 s,
toggle off removes the rail, and the bubble never intersects the canvas or clips the telemetry
strip in any state.

## Daemon (minimal)

`daemon/index.mjs` (Node ≥ 22, uses built-in `node:sqlite`, no dependencies) listens on **127.0.0.1 only**.
Every `/api/*` route except `/api/status` needs `Authorization: Bearer <token>`; the token is generated on first start into `daemon/data/token.json` (mode 600 on POSIX).

| Route | What it does |
|---|---|
| `GET /api/status` | name, version, platform, `dryRun`, whether the caller's token is valid |
| `POST /api/run` `{cmd, approved?, rules?}` | runs a **deterministic** command with the same danger rules as the app. Dangerous commands are staged (`pending`) until `approved:true` is sent; an approval for a command that is not pending is ignored. Hard gates (delete / password / finance) never auto-approve. Dry-run (default ON) = nothing is sent. Only `hotkey` actions can reach the OS; on Windows they go through PowerShell SendKeys with an allow-list of keys. Other actions and other OSes are refused with an explicit message. |
| `POST /api/stop` | bumps a stop epoch: a send in its wait window is dropped |
| `GET/POST/DELETE /api/history` | SQLite history (last 200 entries), retention pruning from the saved setting, clear |
| `POST /api/settings` | dry-run, retention days, auto-approve rules (stored in SQLite) |
| `POST /api/hf/connect` · `GET /api/hf/status` · `POST /api/hf/disconnect` | validates the HF token against whoami-v2 and stores it in the Windows Credential Manager (`cmdkey.exe`, secret passed via env var). Linux/macOS keychains are not implemented — the call returns 501 and stores nothing. |
| `/proxy/ollama/…`, `/proxy/lmstudio/…`, `/proxy/llama/…` | fixed loopback targets the browser can use when CORS blocks direct access |

Security note: `/api/status` is public (it only reports `paired:false` to callers without the token). CORS allows `http://localhost:5173` for development only.

## Verified vs. Untested

| Surface | Status | Notes |
|---|---|---|
| Deterministic routing + <50 ms fast-path | ✅ Verified (in-app tests) | Measured with `performance.now()` |
| JSON action schema validation | ✅ Verified | Rejects bad kinds/coords; unit-tested live |
| Multi-monitor / DPI coordinate scaling | ✅ Verified (logic) | DPI-aware math unit-tested; physical `SendInput` needs daemon |
| Fail-closed approval gating | ✅ Verified | Hard gates cannot auto-approve |
| Kill-switch modifier release | ✅ Verified (state machine) | Global hotkey works while Canopy is focused (browser); OS-global needs daemon |
| HF token masking | ✅ Verified | Masked everywhere; raw token never rendered/logged |
| SHA-256 (WebCrypto) | ✅ Verified | NIST empty-vector + sample-chunk hashing |
| Hardware probe (OS/cores/GPU/bench) | ✅ Verified | Real `navigator`/WebGL/`deviceMemory`; ~200 ms JS FMA micro-benchmark |
| **Windows** — Win32 `SendInput` + UI Automation | ⚠️ Untested in browser build | Requires desktop daemon; browser rehearses on Practice Canvas |
| **Linux X11** — `xdotool` | ⚠️ Untested | Daemon-only; diagnostics surface shown in Screen Guide |
| **Linux Wayland** — `ydotool` (uinput) | ⚠️ Untested | Daemon-only; explicit Wayland diagnostics in daemon |
| **macOS** — Accessibility / CGEvent | ⚠️ Untested | Daemon-only; permission flow documented in Help |
| Live screen share (`getDisplayMedia`) | ✅ Verified where supported | Adaptive 1–3 FPS frame-hash gating, ≤512–768 px downscale for inference |
| Voice — mic meter / PTT | ✅ Verified where supported | Real `getUserMedia` analyser + peak-hold; denied-mic fallback is typed input |
| Voice — SpeechRecognition | ⚠️ Browser-dependent | Uses Web Speech API when present; local Whisper needs daemon |
| HF auth (`whoami-v2`) | ✅ Real call | Succeeds/fails honestly per token; CORS/network errors surfaced, token not stored |
| HF GGUF download (multi-GB) | ⚠️ Daemon recommended | Range/pause/resume/SHA transport is real; browser CORS may block multi-GB files — daemon streams + verifies full LFS hash |
| Ollama backend | ⚠️ Real probe/inference code | Works when `ollama serve` + CORS allow; otherwise honest “unreachable” |
| LM Studio backend | ⚠️ Real probe/inference code | Server on :1234 must be enabled |
| llama-server backend | ⚠️ Real probe/inference code | `-ngl 99` GPU offload; Gen / PP / cache reuse come from the server's `timings`. Stream parsing verified against an injected SSE stream; **not** run against a live server here |
| Bubble — in-app edge rail, 5 states, drag-snap, persistence, auto-dock, Approve/Stop | ✅ Verified | Headless Chromium 1440 & 1280 wide + in-app self-tests; no canvas overlap, strip never clipped |
| Bubble — peak-hold waveform | ✅ Verified (fake mic) | Canvas painted while listening; per-frame max/hold math unit-tested. Real microphones untested |
| Bubble — kill aborts inference, releases mic | ✅ Verified (injected transport) | `abortAllInference` test; earlier versions did **not** abort requests or stop the mic — fixed |
| Bubble — fullscreen auto-hide (own page) | ✅ Logic verified | Decision rule unit-tested; browser sees only its own fullscreen |
| Bubble — fullscreen games / other apps | ⚠️ Untested | Host: `SHQueryUserNotificationState` (Windows), `xprop` (X11); Wayland can't detect |
| **OS overlay window — Windows** (`TOPMOST\|TOOLWINDOW\|NOACTIVATE`, `TRANSPARENT` outside pill) | ⚠️ Untested | Values/composition + hit-test parity-tested; Electron + `koffi` FFI code never run on Windows |
| **OS overlay window — Linux X11** (`alwaysOnTop`, `focusable:false`, `skipTaskbar`) | ⚠️ Untested | Window options per Electron docs; placement self-check implemented |
| **OS overlay window — Linux Wayland** | ⚠️ Known-limited | Electron documents `alwaysOnTop` / positioning as unsupported; host emits explicit diagnostics + XWayland workaround |
| Global hotkeys (`Alt+Space`, `Ctrl+Alt+Shift+X`) | ⚠️ In-app only verified | OS-global registration exists in the host, untested; Windows reserves `Alt+Space` |
| Warm KV / prompt-prefix reuse | ⚠️ Request shape verified | `cache_prompt`, `id_slot`, strict-prefix property unit-tested; real `cache_n` savings need a live llama-server |
| Daemon: token auth, 401 without token, gated dangerous command, approve-once, dry-run, SQLite history, retention, proxy route syntax | ✅ Tested locally (Node, this machine) | `/api/run`, `/api/history`, `/api/status` exercised over HTTP |
| Daemon: real Windows SendKeys send | ⚠️ Untested | Code path exists (dry-run OFF + `approved:true` + Windows); never exercised against a real foreground app |
| Daemon: Windows Credential Manager (cmdkey) | ⚠️ Untested | Written, not run against a real HF token here |
| Daemon: Linux/macOS input + keychain | ❌ Not implemented | Returns 501 / explicit refusal |
| Real SHA-256 of downloaded file vs HF LFS oid | ✅ Logic verified (in-app tests, synthetic bytes) | Needs a live multi-GB download to exercise OPFS + HF API |
| Resumed download 206 + Content-Range check | ✅ Verified (injected responses) | 200 across a resume and wrong Content-Range are refused |
| Overlay host with configured PTT key | ⚠️ Untested | Host code updated (`host:set-hotkey`), Electron never run here |

## Git hygiene

A `commit-msg` hook that strips `Co-Authored-By:` and AI/tool-attribution trailers is
versioned at `.githooks/commit-msg`. Install it once per clone:

```bash
git config core.hooksPath .githooks
chmod +x .githooks/commit-msg scripts/check-commit-hygiene.sh
scripts/check-commit-hygiene.sh 5     # = git log -n 5 --pretty=fuller + audit
```

The hook removes any `Co-Authored-By:`, `Generated-/Assisted-/Written-by:` trailers, “Generated
with …” lines naming an AI tool, the 🤖 marker, and `Signed-off-by` / `Reviewed-by` lines only when
they name an AI tool or `[bot]` — human sign-offs are kept. (An earlier version matched the substring
`ai` and would have deleted sign-offs such as “Fabian”; fixed.) It was exercised with real `git commit`s
in a scratch repo: all variants stripped, human trailers kept. `git commit --no-verify` bypasses any
hook, so `scripts/check-commit-hygiene.sh` audits history and fails on any forbidden trailer or any
author/committer other than `knkDarK` (override with `CANOPY_OWNER`).

Every commit must be authored solely by the repo owner (`knkDarK`) — no co-author trailers,
tool attributions, or bot signatures. This workspace is not a git repository, so no commits were
created here.
