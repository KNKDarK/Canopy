// Verifies the plain-Node geometry reference fixture behaves IDENTICALLY to
// src/lib/bubble.ts (used by the Tauri app + in-app self-tests). No Electron dependency.
// Run: node scripts/check-overlay-parity.mjs
import { createRequire } from 'node:module';
import { build } from 'esbuild';           // ships with Vite
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const out = join(tmpdir(), 'canopy-bubble.cjs');
await build({ entryPoints: ['src/lib/bubble.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: out, logLevel: 'silent' });
const T = require(out);
const H = require('../overlay-host/geometry.cjs');

let checks = 0;
const same = (label, a, b) => { checks++; assert.deepEqual(a, b, `${label}: TS=${JSON.stringify(a)} host=${JSON.stringify(b)}`); };

// constants
same('WS_EX', { ...T.WS_EX }, { ...H.WS_EX });
// edge snapping + offset math over a grid of pointer positions on two display sizes
for (const [w, h] of [[1920, 1080], [2560, 1440], [1366, 768]]) {
  for (let x = 0; x <= w; x += Math.round(w / 16)) for (let y = 0; y <= h; y += Math.round(h / 12)) {
    const e = T.nearestEdge(x, y, w, h);
    same(`nearestEdge ${x},${y}`, e, H.nearestEdge(x, y, w, h));
    for (const len of [132, 236, 430]) same(`offsetAlongEdge ${e} ${x},${y} len=${len}`, T.offsetAlongEdge(e, x, y, w, h, len), H.offsetAlongEdge(e, x, y, w, h, len));
  }
}
// window bounds == pill origin − margin, for every edge / state footprint / offset
const M = 8, wa = { x: 0, y: 0, width: 1920, height: 1040 };
for (const edge of ['left', 'right', 'top', 'bottom']) for (const state of ['idle', 'listening', 'planning', 'awaiting_approval', 'halted']) for (const docked of [false, true]) for (const off of [0, 0.25, 0.5, 1]) {
  const fp = T.bubbleFootprint(edge, state, docked);
  const pw = fp.vertical ? fp.thickness : fp.length, ph = fp.vertical ? fp.length : fp.thickness;
  const po = T.pillOrigin(edge, off, wa.width, wa.height, fp);
  same(`pillOrigin ${edge}/${state}`, po, H.pillOrigin(edge, off, wa.width, wa.height, fp.thickness, fp.length));
  const b = H.overlayBounds(edge, off, wa, pw, ph, M);
  same(`overlayBounds ${edge}/${state}/${off}`, b, { x: Math.round(wa.x + po.x - M), y: Math.round(wa.y + po.y - M), width: pw + 2 * M, height: ph + 2 * M });
}
// Windows extended styles + click-through hit-box + fullscreen codes
for (const ct of [true, false]) for (const base of [0, 0x00000100, 0x08000000]) same(`exStyle ct=${ct} base=${base}`, T.windowsExStyle({ clickThrough: ct, base }), H.windowsExStyle({ clickThrough: ct, base }));
same('exStyle over pill (0x08000088)', H.windowsExStyle({ clickThrough: false }), 0x08000088);
same('exStyle outside pill (0x080800A8)', H.windowsExStyle({ clickThrough: true }), 0x080800a8);
const pill = { x: 8, y: 8, w: 44, h: 132 };
for (const [px, py] of [[0, 0], [8, 8], [30, 70], [52, 140], [53, 141], [60, 60], [-5, 200], [1000, 1000]]) same(`clickThrough ${px},${py}`, T.shouldClickThrough(px, py, pill), H.shouldClickThrough(px, py, pill));
same('clickThrough null rect', T.shouldClickThrough(10, 10, null), H.shouldClickThrough(10, 10, null));
for (let q = 0; q <= 8; q++) same(`isFullscreenQuns ${q}`, T.isFullscreenQuns(q), H.isFullscreenQuns(q));
// Linux session detection + diagnostics text
for (const env of [{ XDG_SESSION_TYPE: 'wayland' }, { XDG_SESSION_TYPE: 'x11' }, { WAYLAND_DISPLAY: 'wayland-0' }, { DISPLAY: ':0' }, {}]) {
  same(`detectSession ${JSON.stringify(env)}`, T.detectSession(env), H.detectSession(env));
  same(`linux diagnostics ${JSON.stringify(env)}`, T.linuxOverlayPlan(env).diagnostics, H.linuxDiagnostics(H.detectSession(env)));
}
console.log(`overlay parity OK — ${checks} comparisons between src/lib/bubble.ts and overlay-host/geometry.cjs`);
