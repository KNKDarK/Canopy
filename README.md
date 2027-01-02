# Canopy — standalone, fail-closed desktop agent

Canopy is a Tauri v2 Windows/Linux application with one native WebView, the existing React UI (`src/`), and an automatically launched, bundled Node/SQLite daemon (`daemon/index.mjs`, `daemon/executors.mjs`). **Users launch the installed app normally: no browser, separate Node installation, pasted pairing token, `npm run dev`, or manually started daemon is required.** An optional local model server (Ollama, LM Studio, or llama-server) is needed only for LLM features; deterministic routing and the Practice Canvas work without one. There is no PostgreSQL, Drizzle, Electron runtime, or telemetry.

> **Build status (2027-01-02):** Frontend and daemon checks pass locally and in CI. GitHub Actions compiled the Tauri host and produced Windows NSIS/MSI and Linux deb/AppImage installers; it also installed the Debian package and opened its GUI with the automatically started, authenticated, dry-run-ON daemon under Xvfb. This Debian development sandbox itself has no Rust/Cargo or WebKit build libraries. The Windows installed app, frontend pairing state, native keychain, tray, shortcuts, overlay, and graceful Quit still need real-desktop testing. Installers are **unsigned test builds** in short-lived workflow artifacts, not checked into Git or a signed release.

## Install and start

Download a test installer from the [successful native-build workflow](https://github.com/KNKDarK/Canopy/actions/workflows/native-installers.yml) (artifacts are retained for 7 days): Windows NSIS `.exe` or MSI `.msi`; Linux `.deb` or `.AppImage`. Unzip the appropriate platform artifact, verify its `SHA256SUMS.txt` against the included installer, install it (or make the AppImage executable), then open **Canopy** from your application launcher. These builds are unsigned; Windows may display a publisher warning. No separate Node installation is needed. On startup the native host checks that loopback port `8765` is free, starts its private Node 22 sidecar without a console window, creates a fresh per-session pairing token and a distinct host-only owner token, and waits for an authenticated dry-run-ON handshake. It refuses to send the token to a different session on that port. The daemon and its input children are stopped on Quit; closing the window can optionally minimize to the tray instead.

If port `8765` is occupied by another process, startup fails closed rather than attaching to it. The desktop UI does not offer manual token or endpoint entry. Settings › Preferences offers native **Start Canopy on boot** and **Close to tray** switches; tray menu includes Show, Toggle DRY-RUN, Kill Switch, and Quit. A second app launch raises the existing window rather than starting a second daemon.

### Optional local model servers

The GGUF catalog is a download/selection tool, **not** a bundled inference runtime. Ollama (`:11434`), LM Studio (`:1234`), and llama-server (`:8080`) are optional independent backends. Settings › Daemon & Pairing probes them; the paired daemon can proxy requests if WebView CORS blocks direct access. Model selection is a preference, not evidence that a model is downloaded or being served. If no server responds, multi-step LLM commands fail closed instead of inventing plans, while deterministic commands still work.

## Safety and credentials

- **DRY-RUN is ON for each desktop launch.** Turning it OFF requires an explicit action and a successfully registered OS-global kill shortcut. Only the Rust host has the owner secret needed to change the daemon to OFF or shut it down; the ordinary per-session WebView pairing token cannot. Turning dry-run back ON stops active input and clears pending approvals. Both secrets exist only for the session (passed in the child environment); unlike browser/developer mode, desktop mode never creates `token.json`.
- `Ctrl+Alt+Shift+X` is the OS-global kill shortcut, even if the window is unfocused or in the tray. It clears pending actions, stops child input, pauses downloads, aborts inference, and releases the UI's modifier/mic state. Push-to-talk defaults to `Alt+Space`; Windows may reserve it, so choose another key in Settings › Shortcuts if registration fails. When a global registration fails, the app reports it; it will not allow dry-run OFF without a global kill switch.
- The paired daemon reclassifies every deterministic command. Dangerous commands require staging and one-time approval; deletion, password/credential, and financial hard gates cannot be auto-approved. The direct `/api/exec` bypass is disabled in all modes. Allow-listed app launch, validated click/type, and limited hotkeys may use OS input only after dry-run is OFF. Multi-step LLM plans are JSON-schema checked and **rehearsed on the Practice Canvas**, not automatically sent to the OS.
- Hugging Face read tokens are validated using the daemon's HTTPS `whoami-v2` endpoint and saved only to the native OS keychain (Windows Credential Manager or Linux Secret Service). If the keychain is unavailable, saving fails; there is no plaintext JSON/SQLite/localStorage fallback. The desktop WebView only receives masked identity/status, not a stored raw token. Existing settings in browser/developer mode are separate.
- Desktop history is kept in the daemon's **SQLite** database in the app data directory. Browser/developer mode can use localStorage. The default history retention is 30 days; Settings can clear it. Do not put secrets in command text, since approved command history can record command text.

### Model downloads

Settings › Language Model downloads one of six catalog-only GGUF files through the bundled daemon to the app data directory (`models/*.gguf.part`). It requests Hugging Face's LFS SHA-256 independently, streams network bytes directly to disk, checks HTTP `206` and the exact `Content-Range` before appending on resume, hashes the **entire on-disk file** incrementally, and publishes `.gguf` only when the real digest matches. A `200` response to a resume or a missing/mismatched digest never marks the model verified. Pause keeps the partial file; Cancel deletes it. Gated repos require the user to accept the license on Hugging Face; a `403` is surfaced rather than bypassed.

Browser/developer mode is not the installed product. It uses OPFS when present, incremental SHA-256, and refuses to claim success for a truncated response, an unverified digest, or a download exceeding its 120 MB in-memory limit when OPFS is unavailable. Browser CORS can still prevent large HF transfers; the native path does not depend on WebView CORS.

## Optional overlay and voice

The overlay is **OFF on first desktop launch**. Enabling it creates a second transparent Tauri WebView only while needed. Windows uses `TOPMOST | TOOLWINDOW | NOACTIVATE` and a polled click-through margin outside the pill; Linux X11 requests always-on-top, non-focusable, skip-taskbar, and click-through. If the window manager cannot provide click-through, it hides the native overlay. Wayland's positioning/topmost behavior cannot be guaranteed, so the native overlay is disabled there and Canopy uses its reserved in-app edge rail. The rail is also used in browser/developer mode and never covers the Practice Canvas. A fullscreen application can auto-hide the native overlay on Windows; Linux reports that other-app fullscreen detection is unavailable.

Voice push-to-talk uses the WebView's microphone and Web Speech `SpeechRecognition` where supported. Browser/WebKit support varies; a typed command is the fallback. Local Whisper is **not** included. Live screen capture requires user permission; on unsupported platforms it reports an error rather than claiming to see a screen. Linux real input additionally requires `xdotool` (X11) or a running `ydotool` service (Wayland); these are optional OS tools, not prerequisites for launching Canopy.

`overlay-host/geometry.cjs` remains as a dependency-free parity reference, **not** an Electron app. The Electron main/preload/package files were removed.

## Building and verification (contributors only)

Prerequisites: Node **22.22.3**, npm, Rust/Cargo with a supported Tauri v2 toolchain, and on Linux the WebKit2GTK 4.1, Ayatana appindicator, librsvg, OpenSSL, DBus/keyutils development libraries, and `patchelf` (see the workflow). Building is not needed to run an installer.

```bash
npm ci
npm run check                       # tsc + Vite + 20 daemon tests + 28 in-app tests + 3,009 geometry comparisons
npm run build:tauri -- --bundles nsis,msi       # Windows x64; requires Windows toolchain
npm run build:tauri -- --bundles deb,appimage    # Linux x64; requires Linux Tauri packages
```

`tauri.conf.json` runs `scripts/prepare-sidecar.mjs` during native builds. That script pins Node 22.22.3's Windows/Linux npm tarball SHA-512 **and** extracted binary SHA-256, verifies the cache, and places the target-suffixed binary under ignored `src-tauri/binaries/`. The bundler strips the target suffix when packaging. The daemon's ESM modules are Tauri resources. `npm run dev:tauri` is an optional contributor workflow; neither it nor `node daemon/index.mjs` is an end-user step.

| Checked in this workspace | Result |
|---|---|
| TypeScript `tsc --noEmit` and Vite production bundle | Passed |
| `daemon/executors.test.mjs` (pure input validators) | 13/13 |
| `daemon/downloads.test.mjs` (206/disk/real-file SHA) | 6/6, mocked HF responses |
| `daemon/desktop.test.mjs` (real bundled Linux Node runtime, session/owner pairing, stop, shutdown, no token file) | 1/1 |
| `scripts/check-self-tests.mjs` (same suite as in-app System Probe) | 28/28 |
| `scripts/check-overlay-parity.mjs` (TS geometry vs Node fixture) | 3,009 comparisons |
| Native Rust compile and Windows NSIS/MSI + Linux deb/AppImage installers | **Passed in GitHub Actions** on both OS runners; not compilable in this Rust-free development sandbox |
| Installed Debian GUI, bundled Node, host-to-daemon authenticated pairing, dry-run ON | **Passed in GitHub Actions** under Xvfb: a visible native window and the owned, healthy daemon were observed. The host refuses to show a window if its pairing handshake fails. |
| Windows installed-app launch, frontend token/CORS pairing, tray, keychain, global keys, overlay, graceful native Quit | **Not yet verified on actual Windows/Linux desktops.** The headless Linux smoke only proves host-to-daemon pairing and a mapped WebView, not these interactive integrations. |
| Real Hugging Face multi-GB fetch, gated access and local-model inference | **Not verified here** — network/model servers unavailable in this sandbox |

To confirm Git identity and attribution on the committed result:

```bash
scripts/check-commit-hygiene.sh 5
```

The `.githooks/commit-msg` hook can be installed with `git config core.hooksPath .githooks`. All commits for this task must have `knkDarK` as **both** author and committer and no co-author, AI-attribution or bot trailers.
