const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('atelier', {
  isDev: process.env.ATELIER_DEV === '1',
  smoke: process.env.ATELIER_SMOKE === '1',
  config: {
    load: () => ipcRenderer.invoke('config:load'),
    save: (data) => ipcRenderer.invoke('config:save', data),
  },
  dialog: {
    open: (options) => ipcRenderer.invoke('dialog:open', options),
    openFolder: (options) => ipcRenderer.invoke('dialog:openFolder', options),
    saveRecording: (suggested) => ipcRenderer.invoke('dialog:saveRecording', suggested),
  },
  file: {
    write: (filePath, data) => ipcRenderer.invoke('file:write', filePath, data),
    reveal: (filePath) => ipcRenderer.invoke('shell:reveal', filePath),
    scan: (dir, kinds) => ipcRenderer.invoke('fs:scanMedia', dir, kinds),
  },
  encoder: {
    probe: () => ipcRenderer.invoke('encoder:probe'),
    start: (opts) => ipcRenderer.invoke('encoder:start', opts),
    write: (target, chunk) => ipcRenderer.send('encoder:write', target, chunk),
    stop: (target) => ipcRenderer.invoke('encoder:stop', target),
    abort: (target) => ipcRenderer.invoke('encoder:abort', target),
    onExit: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('encoder:exit', listener);
      return () => ipcRenderer.removeListener('encoder:exit', listener);
    },
    ...(process.env.ATELIER_SMOKE === '1'
      ? { smokeKill: (target) => ipcRenderer.invoke('encoder:smokeKill', target) }
      : {}),
  },
  asrun: {
    append: (entry) => ipcRenderer.invoke('asrun:append', entry),
    path: () => ipcRenderer.invoke('asrun:path'),
  },
  stream: {
    start: (opts) => ipcRenderer.invoke('stream:start', opts),
    stop: (id) => ipcRenderer.invoke('stream:stop', id),
    ...(process.env.ATELIER_SMOKE === '1'
      ? { smokeCount: () => ipcRenderer.invoke('stream:count') }
      : {}),
  },
  remote: {
    start: () => ipcRenderer.invoke('remote:start'),
    stop: () => ipcRenderer.invoke('remote:stop'),
    info: () => ipcRenderer.invoke('remote:info'),
    push: (snapshot) => ipcRenderer.send('remote:push', snapshot),
    onCommand: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('remote:command', listener);
      return () => ipcRenderer.removeListener('remote:command', listener);
    },
  },
  recording: {
    autoPath: (suggested) => ipcRenderer.invoke('recording:autoPath', suggested),
  },
  system: {
    info: () => ipcRenderer.invoke('system:info'),
    stats: () => ipcRenderer.invoke('system:stats'),
  },
  desktop: {
    sources: () => ipcRenderer.invoke('desktop:sources'),
    select: (id) => ipcRenderer.invoke('desktop:select', id),
  },
  onLog: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('app:log', listener);
    return () => ipcRenderer.removeListener('app:log', listener);
  },
});
