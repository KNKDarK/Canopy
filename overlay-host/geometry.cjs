'use strict';
// Plain-Node geometry reference fixture. Mirrors src/lib/bubble.ts EXACTLY —
// `node scripts/check-overlay-parity.mjs` compiles the TypeScript and diffs the two.
// The old Electron runtime is gone; this fixture is deliberately dependency-free.
// No Electron imports here so it can be tested under plain Node.

const WS_EX = { TOPMOST: 0x00000008, TRANSPARENT: 0x00000020, TOOLWINDOW: 0x00000080, LAYERED: 0x00080000, NOACTIVATE: 0x08000000 };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isSideEdge = (e) => e === 'left' || e === 'right';

function nearestEdge(x, y, w, h) {
  const d = [['left', x], ['right', w - x], ['top', y], ['bottom', h - y]];
  return d.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
}
function offsetAlongEdge(edge, x, y, w, h, length) {
  const side = isSideEdge(edge); const span = (side ? h : w) - length;
  if (span <= 0) return 0.5;
  return clamp(((side ? y : x) - length / 2) / span, 0, 1);
}
/** Top-left of the pill inside an area (areaW × areaH); thickness = pill size across the edge, length = along it. */
function pillOrigin(edge, offset, areaW, areaH, thickness, length) {
  const side = isSideEdge(edge);
  const along = clamp(offset, 0, 1) * Math.max(0, (side ? areaH : areaW) - length);
  if (edge === 'left') return { x: 0, y: along };
  if (edge === 'right') return { x: Math.max(0, areaW - thickness), y: along };
  if (edge === 'top') return { x: along, y: 0 };
  return { x: along, y: Math.max(0, areaH - thickness) };
}
/** Screen bounds of the overlay window: the pill rect + a transparent margin ring, flush with the display work area. */
function overlayBounds(edge, offset, wa, pillW, pillH, margin) {
  const side = isSideEdge(edge);
  const po = pillOrigin(edge, offset, wa.width, wa.height, side ? pillW : pillH, side ? pillH : pillW);
  return { x: Math.round(wa.x + po.x - margin), y: Math.round(wa.y + po.y - margin), width: pillW + 2 * margin, height: pillH + 2 * margin };
}

function windowsExStyle({ clickThrough, base = 0 }) {
  let s = (base | WS_EX.TOPMOST | WS_EX.TOOLWINDOW | WS_EX.NOACTIVATE);
  if (clickThrough) s |= WS_EX.TRANSPARENT | WS_EX.LAYERED; else s &= ~WS_EX.TRANSPARENT;
  return s >>> 0;
}
function pointInRect(px, py, r, pad = 0) { return px >= r.x - pad && px <= r.x + r.w + pad && py >= r.y - pad && py <= r.y + r.h + pad; }
/** Click-through everywhere EXCEPT inside the pill. Unknown rect ⇒ pass clicks through (never block the desktop). */
function shouldClickThrough(px, py, pill, pad = 2) { return !pill || !pointInRect(px, py, pill, pad); }
/** SHQueryUserNotificationState: QUNS_BUSY=2, RUNNING_D3D_FULL_SCREEN=3, PRESENTATION_MODE=4. */
function isFullscreenQuns(q) { return q === 2 || q === 3 || q === 4; }

function detectSession(env) {
  const t = (env.XDG_SESSION_TYPE || '').toLowerCase();
  if (t === 'wayland' || (!t && env.WAYLAND_DISPLAY)) return 'wayland';
  if (t === 'x11' || (!t && env.DISPLAY)) return 'x11';
  return 'unknown';
}
function linuxDiagnostics(session) {
  const d = [];
  if (session === 'wayland') {
    d.push('Wayland session: Tauri cannot guarantee always-on-top, positioning or click-through; Canopy disables the native overlay and uses its reserved in-app rail.');
    d.push('Workaround: log in to an X11 session for a non-focus-stealing native overlay.');
    d.push('Fullscreen-app auto-hide is unavailable on Wayland (no global window-state query); the in-app rail still hides for Canopy fullscreen.');
  } else if (session === 'x11') {
    d.push('X11 session: always-on-top and non-focusable overlay flags work with EWMH window managers; desktop-cursor hit testing keeps transparent margins click-through. Other-app fullscreen detection is unavailable.');
  } else {
    d.push('Session type unknown (no XDG_SESSION_TYPE / WAYLAND_DISPLAY / DISPLAY) — assuming placement may be unreliable.');
  }
  return d;
}

module.exports = { WS_EX, clamp, isSideEdge, nearestEdge, offsetAlongEdge, pillOrigin, overlayBounds, windowsExStyle, pointInRect, shouldClickThrough, isFullscreenQuns, detectSession, linuxDiagnostics };
