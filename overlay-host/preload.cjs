'use strict';
// Exposes the narrow window.canopyHost bridge (see CanopyHostBridge in src/lib/bubble.ts). No Node APIs leak to the page.
const { contextBridge, ipcRenderer } = require('electron');
const sub = (ch, cb) => { const h = (_e, v) => cb(v); ipcRenderer.on(ch, h); return () => ipcRenderer.removeListener(ch, h); };

contextBridge.exposeInMainWorld('canopyHost', {
  platform: process.platform,
  role: new URLSearchParams(location.search).get('overlay') === '1' ? 'overlay' : 'main',
  publishState: (s) => ipcRenderer.send('bubble:state', s),
  onState: (cb) => sub('bubble:state', cb),
  sendAction: (a) => ipcRenderer.send('bubble:action', a),
  onAction: (cb) => sub('bubble:action', cb),
  onHotkey: (cb) => sub('host:hotkey', cb),
  onHostInfo: (cb) => sub('host:info', cb),
  onPosition: (cb) => sub('host:position', cb),
  reportPillRect: (r) => ipcRenderer.send('bubble:rect', r),
  dragEnd: (x, y) => ipcRenderer.send('bubble:dragend', { x, y }),
  setHotkey: (acc) => ipcRenderer.invoke('host:set-hotkey', acc),
});
