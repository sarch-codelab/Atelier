const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('atelier', {
  isDev: process.env.ATELIER_DEV === '1',
  smoke: process.env.ATELIER_SMOKE === '1',
  app: {
    ready: () => ipcRenderer.send('app:ready'),
  },
  config: {
    load: () => ipcRenderer.invoke('config:load'),
    save: (data) => ipcRenderer.invoke('config:save', data),
  },
  account: {
    status: () => ipcRenderer.invoke('account:status'),
    login: () => ipcRenderer.invoke('account:login'),
    logout: () => ipcRenderer.invoke('account:logout'),
    setConfig: (patch) => ipcRenderer.invoke('account:setConfig', patch),
  },
  project: {
    save: (data) => ipcRenderer.invoke('project:save', data),
    open: () => ipcRenderer.invoke('project:open'),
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
      ? {
          smokeCount: () => ipcRenderer.invoke('stream:count'),
          smokeListen: (port) => ipcRenderer.invoke('stream:smokeListen', port),
          smokeListenerStop: (port) => ipcRenderer.invoke('stream:smokeListenerStop', port),
        }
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
  phone: {
    start: () => ipcRenderer.invoke('phone:start'),
    stop: () => ipcRenderer.invoke('phone:stop'),
    status: () => ipcRenderer.invoke('phone:status'),
    config: () => ipcRenderer.invoke('phone:config'),
    setConfig: (patch) => ipcRenderer.invoke('phone:setConfig', patch),
    createPairing: (options) => ipcRenderer.invoke('phone:pairing:create', options),
    cancelPairing: (code) => ipcRenderer.invoke('phone:pairing:cancel', code),
    revoke: (linkId) => ipcRenderer.invoke('phone:revoke', linkId),
    forget: (linkId) => ipcRenderer.invoke('phone:forget', linkId),
    offer: (payload) => ipcRenderer.invoke('phone:offer', payload),
    candidate: (payload) => ipcRenderer.send('phone:candidate', payload),
    setState: (payload) => ipcRenderer.send('phone:state', payload),
    setAttached: (payload) => ipcRenderer.send('phone:attached', payload),
    setMetrics: (payload) => ipcRenderer.send('phone:metrics', payload),
    setTally: (payload) => ipcRenderer.send('phone:tally', payload),
    onPeer: (handler) => {
      const listener = (_event, payload) => handler(payload.link, payload.greeting);
      ipcRenderer.on('phone:peer', listener);
      return () => ipcRenderer.removeListener('phone:peer', listener);
    },
    onAnswer: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('phone:answer', listener);
      return () => ipcRenderer.removeListener('phone:answer', listener);
    },
    onCandidate: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('phone:candidate', listener);
      return () => ipcRenderer.removeListener('phone:candidate', listener);
    },
    onRestart: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('phone:restart', listener);
      return () => ipcRenderer.removeListener('phone:restart', listener);
    },
    onClosed: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('phone:closed', listener);
      return () => ipcRenderer.removeListener('phone:closed', listener);
    },
    onLink: (handler) => {
      const listener = (_event, link) => handler(link);
      ipcRenderer.on('phone:link', listener);
      return () => ipcRenderer.removeListener('phone:link', listener);
    },
    onLinks: (handler) => {
      const listener = (_event, links) => handler(links);
      ipcRenderer.on('phone:links', listener);
      return () => ipcRenderer.removeListener('phone:links', listener);
    },
  },
  update: {
    check: () => ipcRenderer.invoke('update:check'),
    open: (url) => ipcRenderer.invoke('update:open', url),
    notify: (payload) => ipcRenderer.invoke('update:notify', payload),
    download: (payload) => ipcRenderer.invoke('update:download', payload),
    install: () => ipcRenderer.invoke('update:install'),
    onProgress: (handler) => {
      const listener = (_event, payload) => handler(payload);
      ipcRenderer.on('update:progress', listener);
      return () => ipcRenderer.removeListener('update:progress', listener);
    },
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
