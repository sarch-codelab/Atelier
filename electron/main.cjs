const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  protocol,
  net,
  session,
  desktopCapturer,
  Menu,
  Notification,
  shell,
  safeStorage,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const isDev = process.env.ATELIER_DEV === '1';
const isSmoke = process.env.ATELIER_SMOKE === '1';
const devUrl = 'http://127.0.0.1:5273';

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'atelier-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

let mainWindow = null;
let splashWindow = null;
let splashCreatedAt = 0;
let splashShownAt = 0;
let appReady = false;
/*
 * La pantalla de carga tiene que durar lo suficiente para verse. El logo entra
 * con 0.55 s de animación y la barra necesita al menos una pasada completa.
 * Antes el mínimo era 900 ms contados desde la creación de la ventana, así que
 * en un arranque rápido se cerraba antes de terminar de aparecer: se veía un
 * parpadeo. Ahora el mínimo cuenta desde que la ventana se muestra de verdad y
 * el cierre tiene un fundido.
 */
const SPLASH_MIN_MS = 2400;
let pendingDesktopId = null;

const configPath = () => path.join(app.getPath('userData'), 'atelier-config.json');
const recordingsDir = () => {
  const dir = path.join(app.getPath('videos'), 'ATELIER');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* ignore */
  }
  return dir;
};

/* ------------------------------------------------------------------ */
/* ffmpeg                                                              */
/* ------------------------------------------------------------------ */

function ffmpegBin() {
  if (process.env.ATELIER_FFMPEG) return process.env.ATELIER_FFMPEG;
  try {
    const staticPath = require('ffmpeg-static');
    if (staticPath) {
      return app.isPackaged ? staticPath.replace('app.asar', 'app.asar.unpacked') : staticPath;
    }
  } catch {
    /* ffmpeg-static is optional */
  }
  return 'ffmpeg';
}

let probeCache = null;
const H264_ENCODERS = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf', 'libx264'];

function probeFfmpeg() {
  if (probeCache) return Promise.resolve(probeCache);
  const bin = ffmpegBin();
  const run = (args) =>
    new Promise((resolve) => {
      execFile(bin, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        resolve({ err, stdout: String(stdout || '') });
      });
    });
  return (async () => {
    const version = await run(['-hide_banner', '-version']);
    if (version.err) {
      probeCache = {
        available: false,
        path: bin,
        version: null,
        error: String(version.err.message).slice(0, 240),
        encoders: [],
      };
      return probeCache;
    }
    const list = await run(['-hide_banner', '-encoders']);
    const found = new Set();
    for (const line of list.stdout.split('\n')) {
      const match = line.match(/\s(h264_[a-z0-9_]+|libx264)\s/);
      if (match) found.add(match[1]);
    }
    const protocolsOut = await run(['-hide_banner', '-protocols']);
    const protocols = new Set();
    for (const line of protocolsOut.stdout.split('\n')) {
      const match = line.match(/^\s{2}([a-z0-9_]+)\s*$/i);
      if (match) protocols.add(match[1].toLowerCase());
    }
    const formatsOut = await run(['-hide_banner', '-formats']);
    const devicesOut = await run(['-hide_banner', '-devices']);
    const hasNdi = /libndi/i.test(formatsOut.stdout) || /libndi/i.test(devicesOut.stdout);
    const hasDecklink = /decklink/i.test(formatsOut.stdout) || /decklink/i.test(devicesOut.stdout);
    probeCache = {
      available: true,
      path: bin,
      version: version.stdout.split('\n')[0].slice(0, 160),
      error: null,
      encoders: H264_ENCODERS.filter((name) => found.has(name)),
      protocols: [...protocols],
      ndi: hasNdi,
      decklink: hasDecklink,
    };
    return probeCache;
  })();
}

/** Encoder H.264 disponible: el pedido, si no el mejor por hardware, si no libx264. */
function pickVideoEncoder(preferred) {
  const available = (probeCache && probeCache.encoders) || [];
  const wanted = { x264: 'libx264', nvenc: 'h264_nvenc', qsv: 'h264_qsv', amf: 'h264_amf' }[preferred];
  if (wanted && available.includes(wanted)) return wanted;
  return ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf'].find((name) => available.includes(name)) || 'libx264';
}

function videoEncodeArgs(encoder, bitrateKbps) {
  const kbps = Math.max(400, Number(bitrateKbps) || 2000);
  const rate = ['-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`];
  const common = ['-pix_fmt', 'yuv420p', '-g', '48'];
  if (encoder === 'h264_nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'll', '-rc', 'cbr', ...rate, ...common];
  }
  if (encoder === 'h264_qsv') {
    return ['-c:v', 'h264_qsv', '-preset', 'veryfast', ...rate, ...common];
  }
  if (encoder === 'h264_amf') {
    return ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cbr', ...rate, ...common];
  }
  return ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', ...common, ...rate];
}

const encoders = new Map();
const liveInputs = new Map();

/* ------------------------------------------------------------------ */
/* senales profesionales: RTSP, SRT, HTTP, RTMP, UDP, NDI, DeckLink   */
/* ------------------------------------------------------------------ */

function liveInputArgs(url, format, probe) {
  const scheme = (String(url).match(/^([a-z0-9+.-]+):/i) || [])[1]?.toLowerCase() || '';
  const kind = format && format !== 'auto' ? format : scheme;
  if (kind === 'ndi') {
    if (!probe.ndi) {
      return { error: 'Este ffmpeg no incluye NDI. Se necesita un build con libndi o un puente NDI a SRT.' };
    }
    return { args: ['-f', 'libndi_newtek'] };
  }
  if (kind === 'decklink') {
    if (!probe.decklink) {
      return { error: 'Este ffmpeg no incluye DeckLink. Se necesita un build con Blackmagic DeckLink SDK.' };
    }
    return { args: ['-f', 'decklink'] };
  }
  if (kind === 'rtsp') return { args: ['-rtsp_transport', 'tcp'] };
  return { args: [] };
}

function buildLiveArgs(url, format, probe) {
  const input = liveInputArgs(url, format, probe);
  if (input.error) return input;
  return {
    args: [
      '-hide_banner',
      '-loglevel',
      'warning',
      '-nostdin',
      '-fflags',
      'nobuffer',
      '-analyzeduration',
      '2000000',
      '-probesize',
      '2000000',
      '-rw_timeout',
      '15000000',
      '-re',
      ...input.args,
      '-i',
      url,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '48',
      '-b:v',
      '3000k',
      '-maxrate',
      '3000k',
      '-bufsize',
      '6000k',
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-movflags',
      '+frag_keyframe+empty_moov+default_base_moof',
      '-f',
      'mp4',
      'pipe:1',
    ],
  };
}

function stopLiveInput(id) {
  const entry = liveInputs.get(id);
  if (!entry) return false;
  liveInputs.delete(id);
  try {
    entry.server.close();
  } catch {
    /* ya cerrado */
  }
  try {
    entry.proc.kill();
  } catch {
    /* ya termino */
  }
  return true;
}

ipcMain.handle('stream:start', async (_event, opts = {}) => {
  const probe = await probeFfmpeg();
  const url = String(opts.url || '').trim();
  if (!url) return { ok: false, error: 'Falta la dirección de la señal' };
  const built = buildLiveArgs(url, opts.format || 'auto', probe);
  if (built.error) return { ok: false, error: built.error };

  let proc;
  try {
    proc = spawn(ffmpegBin(), built.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return { ok: false, error: String(err) };
  }

  const id = `live-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const entry = { id, proc, server: null, stderr: [] };
  proc.stderr.on('data', (buf) => {
    const text = String(buf).trim();
    if (!text) return;
    entry.stderr.push(text);
    if (entry.stderr.length > 20) entry.stderr.shift();
  });

  const server = http.createServer((req, res) => {
    if (req.url && !req.url.startsWith('/stream')) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    if (proc.exitCode !== null || proc.killed) {
      res.end();
      return;
    }
    proc.stdout.pipe(res);
    req.on('close', () => {
      try {
        proc.stdout.unpipe(res);
      } catch {
        /* ya desenganchado */
      }
      res.end();
    });
  });
  entry.server = server;

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (err) {
    try {
      proc.kill();
    } catch {
      /* ignore */
    }
    return { ok: false, error: `No se pudo abrir el puerto local: ${String(err)}` };
  }

  liveInputs.set(id, entry);
  const port = server.address().port;

  // Si ffmpeg no puede abrir la fuente, se avisa en vez de dejar un video mudo.
  await new Promise((resolve) => setTimeout(resolve, 600));
  if (proc.exitCode !== null) {
    const detail = redactStreamText(entry.stderr.join(' '), url).slice(-240);
    stopLiveInput(id);
    return { ok: false, error: detail || 'La señal no se pudo abrir' };
  }

  proc.on('close', () => {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    liveInputs.delete(id);
  });

  return { ok: true, id, url: `http://127.0.0.1:${port}/stream.mp4` };
});

ipcMain.handle('stream:stop', async (_event, id) => ({ ok: stopLiveInput(String(id || '')) }));

ipcMain.handle('stream:count', async () => liveInputs.size);

/* ------------------------------------------------------------------ */
/* control remoto por red local                                        */
/* ------------------------------------------------------------------ */

let remoteServer = null;
/**
 * Túnel del control remoto hacia el relay, para que el teléfono pueda prender
 * la grabación desde otra red. Se abre con la cuenta y se cierra sin ella.
 */
let remoteBridge = null;
let remoteToken = null;
let remotePort = 0;
let remoteState = {};

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

function remoteInfo() {
  return {
    running: !!remoteServer,
    url: remoteServer ? `http://${lanAddress()}:${remotePort}/?t=${remoteToken}` : null,
    token: remoteToken,
    port: remotePort || null,
    // Si el túnel está conectado, el teléfono puede entrar **por cuenta**.
    relay: remoteBridge ? remoteBridge.status().connected === true : false,
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type, x-atelier-token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(body));
}

function remotePage(token) {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="theme-color" content="#0b1622" />
<title>ATELIER Remoto</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background:#070c12; color:#e8eef5; padding:20px 16px 40px; }
  header { display:flex; justify-content:space-between; align-items:center; margin-bottom:18px; }
  h1 { font-size:15px; letter-spacing:.14em; margin:0; color:#9fb3c8; font-weight:600; }
  .dot { width:9px; height:9px; border-radius:50%; background:#4b5b6b; display:inline-block; margin-right:8px; }
  .dot.on { background:#e94b4b; box-shadow:0 0 10px #e94b4b; }
  .card { background:#0e1824; border:1px solid #1e2c3a; border-radius:14px; padding:16px; margin-bottom:14px; }
  .status { display:flex; gap:18px; font-variant-numeric: tabular-nums; }
  .status div span { display:block; font-size:11px; letter-spacing:.1em; color:#7f93a8; text-transform:uppercase; }
  .status strong { font-size:21px; font-weight:600; }
  button { font:inherit; border:0; border-radius:12px; padding:16px; width:100%; background:#1f2c3b; color:#e8eef5; font-weight:600; }
  button.rec { background:#b3261e; color:#fff; font-size:17px; }
  button.rec.on { background:#33414f; color:#ffb4a8; }
  button.ghost { background:transparent; border:1px solid #26374a; color:#9fb3c8; }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  .scene { text-align:left; padding:14px; font-weight:500; }
  .scene.on { outline:2px solid #e94b4b; background:#241417; }
  .scene small { display:block; font-size:11px; color:#ff8f8f; margin-top:4px; font-weight:500; }
  h2 { font-size:12px; letter-spacing:.12em; text-transform:uppercase; color:#7f93a8; margin:0 0 12px; }
  .msg { min-height:18px; font-size:12px; color:#ffb4a8; margin-top:8px; }
  .file { font-size:11px; color:#7f93a8; margin-top:10px; word-break:break-all; }
</style>
</head>
<body>
<header><h1><span class="dot" id="dot"></span>ATELIER · REMOTO</h1></header>
<div class="card">
  <div class="status">
    <div><span>Programa</span><strong id="rec">—</strong></div>
    <div><span>Grabación</span><strong id="elapsed">—</strong></div>
    <div><span>Transmisión</span><strong id="live">—</strong></div>
  </div>
  <div class="file" id="file"></div>
</div>
<div class="card">
  <button class="rec" id="recBtn">Grabar</button>
  <div class="msg" id="msg"></div>
</div>
<div class="card">
  <h2>Escenas</h2>
  <div class="grid" id="scenes"></div>
</div>
<div class="card">
  <button class="ghost" id="adBtn">Tanda publicitaria</button>
  <button class="ghost" id="streamBtn" style="margin-top:10px">Detener transmisión</button>
</div>
<script>
var TOKEN = ${JSON.stringify(token)};
var state = {};
var msgTimer = 0;
function el(id){ return document.getElementById(id); }
function api(path, opts){
  var sep = path.indexOf('?') >= 0 ? '&' : '?';
  return fetch(path + sep + 't=' + encodeURIComponent(TOKEN), opts || {});
}
function fmt(sec){
  sec = Math.max(0, Math.round(sec || 0));
  var h = Math.floor(sec/3600), m = Math.floor((sec%3600)/60), s = sec%60;
  return (h ? h + ':' : '') + String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0');
}
function say(text){
  el('msg').textContent = text || '';
  clearTimeout(msgTimer);
  msgTimer = setTimeout(function(){ el('msg').textContent = ''; }, 4000);
}
function send(){
  var args = Array.prototype.slice.call(arguments);
  api('/api/cmd', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ cmd: args }) })
    .then(function(r){ return r.json(); })
    .then(function(res){ if (!res.ok) say(res.error || 'No se pudo ejecutar'); refresh(); })
    .catch(function(){ say('Sin conexión con ATELIER'); });
}
function render(){
  var rec = !!state.recording;
  el('dot').className = 'dot' + (rec || state.streaming ? ' on' : '');
  el('rec').textContent = rec ? 'GRABANDO' : (state.streaming ? 'AL AIRE' : 'DETENIDO');
  el('elapsed').textContent = rec ? fmt(state.recordSeconds) : '—';
  el('live').textContent = state.streaming ? (state.retrying ? 'RECONECTANDO' : 'AL AIRE') : '—';
  el('file').textContent = state.recordingFile || '';
  var btn = el('recBtn');
  btn.textContent = rec ? 'Detener grabación' : 'Empezar a grabar';
  btn.className = 'rec' + (rec ? ' on' : '');
  el('adBtn').textContent = state.adOnAir ? 'Detener tanda' : 'Tanda publicitaria';
  var box = el('scenes');
  var scenes = state.scenes || [];
  var sig = scenes.map(function(s){ return s.id + ':' + s.onAir + ':' + s.name; }).join('|');
  if (box.getAttribute('data-sig') !== sig) {
    box.setAttribute('data-sig', sig);
    box.innerHTML = '';
    scenes.forEach(function(scene){
      var b = document.createElement('button');
      b.className = 'scene' + (scene.onAir ? ' on' : '');
      b.appendChild(document.createTextNode(scene.name));
      if (scene.onAir) { var small = document.createElement('small'); small.textContent = 'AL AIRE'; b.appendChild(small); }
      b.onclick = function(){ send('scene', scene.id); };
      box.appendChild(b);
    });
  }
}
function refresh(){
  api('/api/state').then(function(r){ return r.json(); }).then(function(data){ state = data || {}; render(); }).catch(function(){ });
}
el('recBtn').onclick = function(){ send(state.recording ? 'record-stop' : 'record-start'); };
el('adBtn').onclick = function(){ send('ad-toggle'); };
el('streamBtn').onclick = function(){ send('stream-stop'); };
refresh();
setInterval(refresh, 1200);
</script>
</body>
</html>`;
}

function handleRemoteRequest(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'OPTIONS') {
    sendJson(res, 204, {});
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(remotePage(remoteToken));
    return;
  }
  const given = url.searchParams.get('t') || req.headers['x-atelier-token'];
  if (given !== remoteToken) {
    sendJson(res, 401, { ok: false, error: 'Token inválido' });
    return;
  }
  if (url.pathname === '/api/state') {
    sendJson(res, 200, remoteState || {});
    return;
  }
  if (url.pathname === '/api/cmd' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 8192) req.destroy();
    });
    req.on('end', () => {
      let payload = {};
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        /* comando invalido */
      }
      const cmd = Array.isArray(payload.cmd)
        ? payload.cmd.filter((part) => typeof part === 'string').slice(0, 2)
        : [];
      if (!cmd.length) {
        sendJson(res, 400, { ok: false, error: 'Comando vacío' });
        return;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('remote:command', cmd);
        sendJson(res, 200, { ok: true });
      } else {
        sendJson(res, 503, { ok: false, error: 'La aplicación no está abierta' });
      }
    });
    return;
  }
  sendJson(res, 404, { ok: false, error: 'No encontrado' });
}

async function startRemoteServer() {
  if (remoteServer) return { ok: true, ...remoteInfo() };
  remoteToken = crypto.randomBytes(12).toString('hex');
  const server = http.createServer(handleRemoteRequest);
  const ports = [8420, 8421, 8422, 8423, 0];
  for (const port of ports) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '0.0.0.0');
      });
      break;
    } catch {
      if (port === 0) {
        remoteToken = null;
        return { running: false, url: null, token: null, port: null, error: 'No se pudo abrir el puerto de control' };
      }
    }
  }
  remoteServer = server;
  remotePort = server.address().port;
  server.on('close', () => {
    if (remoteServer === server) {
      remoteServer = null;
      remoteToken = null;
      remotePort = 0;
    }
  });
  return { ok: true, ...remoteInfo() };
}

/**
 * Abre (o vuelve a abrir) el túnel del control remoto hacia el relay.
 *
 * Solo con cuenta y con relay configurado: sin token no hay a quién
 * autenticar, y el control local sigue funcionando por la LAN como siempre.
 */
async function syncRemoteBridge() {
  const session = accountService ? accountService.relaySession() : { accountId: '', accessToken: '' };
  const relayUrl = phoneService ? String(phoneService.config().relayUrl || '') : '';
  if (!remoteServer || !session.accountId || !session.accessToken || !relayUrl) {
    if (remoteBridge) {
      remoteBridge.stop('sin cuenta o sin control remoto');
      remoteBridge = null;
    }
    return;
  }
  if (remoteBridge) return;
  try {
    const { createRemoteBridge } = await import('./remote/bridge.mjs');
    remoteBridge = createRemoteBridge({
      url: relayUrl,
      relayToken: phoneService?.identity?.token?.() || '',
      identity: phoneService?.identity || null,
      accountToken: session.accessToken,
      accountId: session.accountId,
      currentState: () => remoteState,
      // El mismo camino que usa la página LAN: el renderer ejecuta los
      // comandos, así no hay dos implementaciones que se despeguen.
      onCommand: (cmd) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('remote:command', cmd);
        }
      },
      logger: phoneLog,
    });
    remoteBridge.start();
  } catch (err) {
    remoteBridge = null;
    phoneLog('warn', `Control remoto: no se pudo abrir el túnel (${String((err && err.message) || err)})`);
  }
}

ipcMain.handle('remote:start', async () => {
  const info = await startRemoteServer();
  await syncRemoteBridge();
  return info;
});

ipcMain.handle('remote:stop', async () => {
  if (remoteBridge) {
    remoteBridge.stop('control remoto detenido');
    remoteBridge = null;
  }
  if (remoteServer) {
    await new Promise((resolve) => remoteServer.close(() => resolve()));
  }
  remoteServer = null;
  remoteToken = null;
  remotePort = 0;
  return { ok: true };
});

ipcMain.handle('remote:info', async () => remoteInfo());

ipcMain.on('remote:push', (_event, snapshot) => {
  remoteState = snapshot && typeof snapshot === 'object' ? snapshot : {};
});

ipcMain.handle('recording:autoPath', async (_event, suggested) => {
  const ext = path.extname(String(suggested || '')) || '.mp4';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let target = path.join(recordingsDir(), `atelier-${stamp}${ext}`);
  let n = 2;
  while (fs.existsSync(target)) {
    target = path.join(recordingsDir(), `atelier-${stamp}-${n}${ext}`);
    n += 1;
  }
  return target;
});

const {
  maskStreamUrl,
  redactStreamText,
  classifyStreamError,
  isFatalEncoderLine,
} = require('./stream-errors.cjs');

function buildEncoderArgs(opts) {
  const inputFormat = opts.inputFormat === 'matroska' ? 'matroska' : 'webm';
  const args = ['-hide_banner', '-loglevel', 'warning', '-y', '-f', inputFormat, '-i', 'pipe:0'];
  const encoder = pickVideoEncoder(opts.videoEncoder);
  // Copiar el H.264 del navegador es lo mas barato; recodificar da CBR estable.
  const copyVideo = opts.codec === 'h264' && !opts.forceTranscode;

  if (opts.target === 'stream') {
    if (copyVideo) args.push('-c:v', 'copy');
    else args.push(...videoEncodeArgs(encoder, opts.bitrateKbps));
    // El muxer depende del destino: RTMP habla FLV; SRT/UDP viajan en MPEG-TS.
    const targetUrl = String(opts.rtmpUrl || '');
    const muxer = /^(srt|udp):\/\//i.test(targetUrl) ? 'mpegts' : 'flv';
    args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-f', muxer, targetUrl);
    return args;
  }

  if (copyVideo) {
    args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', opts.outputPath);
  } else {
    args.push(
      ...videoEncodeArgs(encoder, opts.bitrateKbps),
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-movflags',
      '+faststart',
      opts.outputPath,
    );
  }
  return args;
}

/** Ultima linea util de stderr, sin la clave del destino ni ruido de cierre. */
function lastEncoderLine(session) {
  if (!session) return '';
  const lines = redactStreamText(session.stderr.join(''), session.streamUrl)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/Failed to update header with correct (duration|filesize)/i.test(line));
  return (lines[lines.length - 1] || '').slice(0, 300);
}

async function startEncoder(opts, sender) {
  const target = opts.target === 'stream' ? 'stream' : 'record';
  if (encoders.has(target)) return { ok: false, error: 'Esa salida de ffmpeg ya está activa' };
  const bin = ffmpegBin();
  const args = buildEncoderArgs({ ...opts, target });
  const streamUrl = target === 'stream' ? String(opts.rtmpUrl || '') : '';
  if (target === 'stream' && !/^(rtmps?|srt|udp):\/\//i.test(streamUrl.trim())) {
    return { ok: false, error: 'La dirección debe empezar con rtmp://, rtmps://, srt:// o udp://' };
  }
  let proc;
  try {
    proc = spawn(bin, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (err) {
    return { ok: false, error: String(err) };
  }
  const session = {
    proc,
    target,
    stderr: [],
    sender,
    stopping: false,
    streamUrl,
    queue: [],
    writing: false,
    dropped: 0,
    broken: false,
  };
  encoders.set(target, session);
  /*
   * Si ffmpeg muere (caida de red, el servidor corta la publicacion, se cierra
   * el proceso), su stdin se rompe y la escritura pendiente falla con
   * "write EOF". Sin este listener, Node emite 'error' en un stream que nadie
   * escucha y eso se vuelve una excepcion no capturada en el proceso principal:
   * Electron mostraba "A JavaScript error occurred in the main process" y la
   * transmision no llegaba a reconectar. Ahora se marca la sesion como rota y
   * se avisa en el registro; el cierre normal sigue por 'encoder:exit'.
   */
  proc.stdin.on('error', (err) => {
    session.broken = true;
    session.queue.length = 0;
    const message = String((err && err.message) || err);
    const benign = /EOF|EPIPE|ERR_STREAM|closed|destroyed/i.test(message);
    if (sender && !sender.isDestroyed()) {
      sender.send('app:log', {
        kind: benign ? 'warn' : 'error',
        text: `ffmpeg dejó de recibir datos (${message.slice(0, 160)})`,
      });
    }
  });
  proc.stderr.on('data', (buf) => {
    const text = String(buf);
    session.stderr.push(text);
    if (session.stderr.length > 60) session.stderr.shift();
    const redacted = redactStreamText(text, streamUrl);
    if (!/Failed to update header with correct (duration|filesize)/i.test(redacted)) {
      if (sender && !sender.isDestroyed()) {
        sender.send('app:log', { kind: 'encoder', text: redacted.trim().slice(0, 400) });
      }
    }
    // Si ffmpeg reporta un fallo de conexión o de escritura, abortar enseguida
    // en vez de esperar al timeout de 1,5 s.
    if (isFatalEncoderLine(redacted)) {
      try {
        proc.kill();
      } catch {
        /* ya termino */
      }
    }
  });
  proc.on('error', (err) => {
    if (sender && !sender.isDestroyed()) {
      sender.send('app:log', { kind: 'error', text: `ffmpeg: ${err.message}` });
    }
  });
  proc.on('close', (code) => {
    session.broken = true;
    session.queue.length = 0;
    if (encoders.get(target) === session) encoders.delete(target);
    if (!session.stopping && sender && !sender.isDestroyed()) {
      // La última línea de ffmpeg viaja con el aviso para que el registro diga
      // por qué se cayó, no solo el código de salida.
      sender.send('encoder:exit', {
        target,
        code: typeof code === 'number' ? code : -1,
        detail: lastEncoderLine(session),
      });
    }
  });

  // Espera breve a que ffmpeg confirme la conexion. Si sale enseguida (host
  // inexistente, clave invalida, TLS fallido), se informa como error en vez de
  // marcar "en el aire" y reintentar.
  if (target === 'stream') {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 1500);
      proc.once('exit', finish);
      proc.once('error', finish);
    });
    if (proc.exitCode !== null) {
      try {
        proc.kill();
      } catch {
        /* ya termino */
      }
      if (encoders.get(target) === session) encoders.delete(target);
      const detail = redactStreamText(session.stderr.join(' '), streamUrl).trim().slice(-240);
      return { ok: false, error: classifyStreamError(detail, streamUrl) };
    }
  }

  return { ok: true, path: bin, encoder: pickVideoEncoder(opts.videoEncoder) };
}

ipcMain.handle('encoder:probe', () => probeFfmpeg());

ipcMain.handle('encoder:start', async (event, opts) => {
  await probeFfmpeg();
  return await startEncoder(opts, event.sender);
});

function flushEncoderQueue(session) {
  if (!session || session.stopping || session.writing || session.broken) return;
  const stdin = session.proc.stdin;
  // El proceso ya se fue y su tubería está cerrada: escribir acá es lo que
  // producía el "write EOF" sin capturar.
  if (!stdin || stdin.destroyed || !stdin.writable) {
    session.broken = true;
    session.queue.length = 0;
    return;
  }
  while (session.queue.length > 0) {
    const buf = session.queue.shift();
    if (stdin.destroyed || !stdin.writable) {
      session.broken = true;
      session.queue.length = 0;
      return;
    }
    let ok = true;
    try {
      ok = stdin.write(buf);
    } catch {
      /* process already closed */
      session.broken = true;
      session.queue.length = 0;
      return;
    }
    if (!ok) {
      session.writing = true;
      stdin.once('drain', () => {
        session.writing = false;
        flushEncoderQueue(session);
      });
      return;
    }
  }
}

ipcMain.on('encoder:write', (_event, target, chunk) => {
  const session = encoders.get(target);
  if (!session || session.stopping || session.broken) return;
  // Evita crecer sin limite si ffmpeg no consume tan rapido como llega.
  if (session.queue.length > 50) {
    session.queue.shift();
    session.dropped += 1;
    if (session.dropped === 1 || session.dropped % 50 === 0) {
      if (session.sender && !session.sender.isDestroyed()) {
        session.sender.send('app:log', {
          kind: 'warn',
          text: `ffmpeg no consume a tiempo: se descartaron ${session.dropped} chunks`,
        });
      }
    }
  }
  try {
    session.queue.push(Buffer.from(chunk));
  } catch {
    /* chunk invalido */
    return;
  }
  flushEncoderQueue(session);
});

ipcMain.handle('encoder:stop', async (_event, target) => {
  const session = encoders.get(target);
  if (!session) return { ok: false, code: null, stderr: '' };
  session.stopping = true;
  encoders.delete(target);
  const stderr = redactStreamText(session.stderr.join(''), session.streamUrl);
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        session.proc.kill();
      } catch {
        /* ya termino */
      }
      finish();
    }, 8000);
    session.proc.once('close', finish);
    try {
      session.proc.stdin.end();
    } catch {
      finish();
    }
  });
  return { ok: session.proc.exitCode === 0, code: session.proc.exitCode, stderr: stderr.slice(-1200) };
});

if (isSmoke) {
  // Solo para la prueba de humo: simula la caida del proceso de ffmpeg.
  ipcMain.handle('encoder:smokeKill', async (_event, target) => {
    const session = encoders.get(target);
    if (!session) return { ok: false };
    session.stopping = false;
    try {
      session.proc.kill();
    } catch {
      /* ya termino */
    }
    return { ok: true };
  });

  // Listener RTMP local para probar una publicacion real y su caida a mitad.
  const smokeListeners = new Map();
  ipcMain.handle('stream:smokeListen', async (_event, port) => {
    const p = Number(port) || 19499;
    if (smokeListeners.has(p)) return { ok: true, port: p };
    const out = path.join(os.tmpdir(), `atelier-smoke-rtmp-${p}.flv`);
    try {
      fs.rmSync(out, { force: true });
    } catch {
      /* ignore */
    }
    const proc = spawn(
      ffmpegBin(),
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-listen',
        '1',
        '-i',
        `rtmp://127.0.0.1:${p}/live/t`,
        '-c',
        'copy',
        '-f',
        'flv',
        out,
      ],
      { windowsHide: true, stdio: 'ignore' },
    );
    smokeListeners.set(p, proc);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    if (proc.exitCode !== null) {
      smokeListeners.delete(p);
      return { ok: false, error: 'listener no arrancó' };
    }
    return { ok: true, port: p };
  });
  ipcMain.handle('stream:smokeListenerStop', async (_event, port) => {
    const p = Number(port) || 19499;
    const proc = smokeListeners.get(p);
    if (proc) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      smokeListeners.delete(p);
    }
    return { ok: true };
  });
}

ipcMain.handle('encoder:abort', async (_event, target) => {
  const session = encoders.get(target);
  if (!session) return { ok: true };
  session.stopping = true;
  encoders.delete(target);
  try {
    session.proc.stdin.end();
    session.proc.kill();
  } catch {
    /* ignore */
  }
  return { ok: true };
});


/* ------------------------------------------------------------------ */
/* atelier phone: vinculacion y senalizacion WebRTC                   */
/* ------------------------------------------------------------------ */

/**
 * El servicio solo arranca si el operador lo activa (Ajustes o + Fuente).
 * No hay ningun puerto abierto al iniciar la aplicacion.
 */
let phoneService = null;
let phoneServicePromise = null;

const phoneLog = (level, text) => {
  const kind = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info';
  console.log(`[$phone] ${text}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:log', { kind, text: `Atelier Field: ${text}` });
  }
};

function sendToWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

/** Receptor WebRTC del renderer: el proceso principal solo es transporte. */
const phoneHost = {
  onPeer: (link, greeting) =>
    sendToWindow('phone:peer', { link, greeting: { ...greeting, resumed: greeting?.resumed === true } }),
  onAnswer: (linkId, pcId, sdp) => sendToWindow('phone:answer', { linkId, pcId, sdp }),
  onCandidate: (linkId, pcId, candidate) => sendToWindow('phone:candidate', { linkId, pcId, candidate }),
  onRestart: (linkId, pcId, reason) => sendToWindow('phone:restart', { linkId, pcId, reason }),
  onClose: (linkId, reason) => sendToWindow('phone:closed', { linkId, reason }),
  onLink: (link) => sendToWindow('phone:link', link),
  onLinks: (links) => sendToWindow('phone:links', links),
  onTick: () => {
    /* el renderer pide estado con phone:status cada segundo */
  },
};

function savePhoneConfig(phone) {
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(configPath(), 'utf8')) || {};
  } catch {
    current = {};
  }
  current.phone = phone;
  try {
    fs.writeFileSync(configPath(), JSON.stringify(current, null, 2), 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function loadPhoneConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8')) || null;
  } catch {
    return null;
  }
}

function ensurePhoneService() {
  if (phoneService) return phoneService;
  if (!phoneServicePromise) {
    phoneServicePromise = Promise.all([import('./phone/service.mjs'), import('./phone/identity.mjs')])
      .then(([{ PhoneService }, { PhoneIdentity }]) => {
        // Identidad de esta instalación: se crea al primer arranque y vive en
        // la carpeta de datos del usuario. Es lo que autentica la PC contra el
        // relay, sin ningún secreto dentro del instalador.
        const identity = new PhoneIdentity({
          dataDir: app.getPath('userData'),
          logger: (level, text) => phoneLog(level, text),
        });
        try {
          identity.load();
        } catch (err) {
          phoneLog('warn', `Atelier Field: no se pudo preparar la identidad (${String((err && err.message) || err)})`);
        }
        phoneService = new PhoneService({
          identity,
          // Cuenta abierta en esta PC. Se consulta al arrancar el servidor y no
          // se copia: si el operador entra o sale después, `account:login` y
          // `account:logout` reinician el servicio para que el relay lo sepa.
          account: {
            id: () => (accountService ? accountService.relaySession().accountId : ''),
            token: () => (accountService ? accountService.relaySession().accessToken : ''),
          },
          loadConfig: loadPhoneConfig,
          saveConfig: savePhoneConfig,
          host: phoneHost,
          log: phoneLog,
          asrun: (entry) => {
            try {
              const file = asrunFile();
              if (!fs.existsSync(file)) fs.writeFileSync(file, 'fecha_hora,tipo,detalle\r\n', 'utf8');
              fs.appendFileSync(file, `${new Date().toISOString()},${csvCell(entry.kind || 'phone')},${csvCell(entry.text || '')}\r\n`, 'utf8');
            } catch {
              /* el registro es opcional */
            }
          },
        });
        return phoneService;
      })
      .catch((err) => {
        phoneServicePromise = null;
        phoneLog('error', `No se pudo cargar el servicio: ${String((err && err.message) || err)}`);
        throw err;
      });
  }
  return phoneServicePromise;
}

ipcMain.handle('phone:status', async () => {
  try {
    const service = await ensurePhoneService();
    return service.info();
  } catch (err) {
    return { v: 1, running: false, phase: 'error', links: [], warnings: [String((err && err.message) || err)] };
  }
});

ipcMain.handle('phone:config', async () => {
  const service = await ensurePhoneService();
  const config = service.config();
  const safe = { ...config };
  delete safe.turnSecret;
  delete safe.tlsKey;
  delete safe.relaySecret;
  // Ya no hay secretos en la configuración del paquete: la PC se identifica
  // con su clave local. Se informa solo si el relay está configurado.
  safe.relayConfigured = !!config.relayUrl;
  return { config: safe, info: service.info() };
});

ipcMain.handle('phone:setConfig', async (_event, patch = {}) => {
  const service = await ensurePhoneService();
  try {
    const before = service.config();
    const wasRunning = !!service.server?.running;
    const settingsChanged =
      before.port !== (patch.port ?? before.port) ||
      String(patch.tlsCert ?? before.tlsCert) !== before.tlsCert ||
      String(patch.tlsKey ?? before.tlsKey) !== before.tlsKey;
    const config = service.setConfig(patch && typeof patch === 'object' ? patch : {});
    if (patch.enabled === true && !service.server?.running) {
      const started = await service.start();
      if (!started.ok) return { ok: false, error: started.error, config, info: service.info() };
    } else if (patch.enabled === false && service.server?.running) {
      await service.stop();
    } else if (wasRunning && settingsChanged) {
      await service.restart();
    }
    const safe = { ...config };
    delete safe.turnSecret;
    delete safe.tlsKey;
    return { ok: true, config: safe, info: service.info() };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('phone:start', async () => {
  const service = await ensurePhoneService();
  const started = await service.start();
  service.setConfig({ enabled: true });
  return { ...started, info: service.info() };
});

ipcMain.handle('phone:stop', async () => {
  const service = await ensurePhoneService();
  await service.stop();
  service.setConfig({ enabled: false });
  return { ok: true, info: service.info() };
});

ipcMain.handle('phone:pairing:create', async (_event, options = {}) => {
  const service = await ensurePhoneService();
  if (!service.server?.running) {
    const started = await service.start();
    if (!started.ok) {
      return { ok: false, error: started.error || 'Atelier Field no pudo iniciar', warnings: [], code: '' };
    }
    service.setConfig({ enabled: true });
  }
  return service.createPairing({ label: typeof options.label === 'string' ? options.label : '' });
});

ipcMain.handle('phone:pairing:cancel', async (_event, code) => {
  const service = await ensurePhoneService();
  return { ok: service.cancelPairing(typeof code === 'string' ? code : '') };
});

ipcMain.handle('phone:revoke', async (_event, linkId) => {
  const service = await ensurePhoneService();
  return service.revoke(String(linkId || ''));
});

ipcMain.handle('phone:forget', async (_event, linkId) => {
  const service = await ensurePhoneService();
  return service.forget(String(linkId || ''));
});

ipcMain.handle('phone:offer', async (_event, payload = {}) => {
  const service = await ensurePhoneService();
  const ok = service.sendOffer(
    String(payload.linkId || ''),
    String(payload.pcId || ''),
    String(payload.sdp || ''),
    { iceRestart: payload.iceRestart === true },
  );
  return { ok };
});

ipcMain.on('phone:candidate', (_event, payload = {}) => {
  if (!phoneService) return;
  phoneService.sendCandidate(String(payload.linkId || ''), String(payload.pcId || ''), payload.candidate);
});

ipcMain.on('phone:state', (_event, payload = {}) => {
  if (!phoneService) return;
  phoneService.setPcState(String(payload.linkId || ''), payload.state, String(payload.detail || ''));
});

ipcMain.on('phone:attached', (_event, payload = {}) => {
  if (!phoneService) return;
  phoneService.attach(String(payload.linkId || ''), payload.attached === true);
});

ipcMain.on('phone:metrics', (_event, payload = {}) => {
  if (!phoneService) return;
  phoneService.setMetrics(String(payload.linkId || ''), payload.metrics);
});

ipcMain.on('phone:tally', (_event, payload = {}) => {
  if (!phoneService) return;
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  phoneService.setTally(entries);
});

/* ------------------------------------------------------------------ */
/* files, config, system                                               */
/* ------------------------------------------------------------------ */

ipcMain.handle('config:load', async () => {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
});

ipcMain.handle('config:save', async (_event, data) => {
  try {
    // El guardado del proyecto no incluye `phone`: se conserva la sección de
    // Atelier Field (y cualquier otra clave ajena) para no borrarla.
    let previous = {};
    try {
      previous = JSON.parse(fs.readFileSync(configPath(), 'utf8')) || {};
    } catch {
      previous = {};
    }
    const next = data && typeof data === 'object' ? { ...data } : {};
    if (previous.phone && next.phone === undefined) next.phone = previous.phone;
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2), 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

/*
 * Copias de proyecto: un archivo JSON con escenas, fuentes, parrilla y ajustes.
 * El autoguardado sigue en config:save; esto es para transportar o versionar la
 * producción, no para reemplazarlo.
 */
ipcMain.handle('project:save', async (_event, payload) => {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'Proyecto inválido' };
  const stamp = new Date().toISOString().slice(0, 10);
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Guardar proyecto ATELIER',
    defaultPath: path.join(app.getPath('documents'), `atelier-${stamp}.atelier.json`),
    filters: [
      { name: 'Proyecto ATELIER', extensions: ['json'] },
      { name: 'Todos', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  try {
    fs.writeFileSync(
      result.filePath,
      JSON.stringify({ format: 'atelier-project', version: 1, savedAt: new Date().toISOString(), data: payload }, null, 2),
      'utf8',
    );
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('project:open', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Abrir proyecto ATELIER',
    properties: ['openFile'],
    filters: [
      { name: 'Proyecto ATELIER', extensions: ['json'] },
      { name: 'Todos', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
  const file = result.filePaths[0];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const data = parsed && parsed.format === 'atelier-project' ? parsed.data : parsed;
    if (!data || !Array.isArray(data.scenes) || !data.scenes.length) {
      return { ok: false, error: 'El archivo no tiene escenas de ATELIER' };
    }
    return { ok: true, path: file, data };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

/* ------------------------------------------------------------------ */
/* Cuentas InfiniHon (OIDC + PKCE en el navegador del sistema)         */
/* ------------------------------------------------------------------ */

/*
 * Emisor y client_id vienen de fábrica (los de la app pública de Atelier) y
 * el equipo puede reemplazarlos desde Ajustes: quedan en su carpeta de datos.
 * `ATELIER_OIDC_ISSUER` / `ATELIER_OIDC_CLIENT_ID` siguen como atajo de
 * desarrollo. Todo sale del discovery del emisor: no hay endpoints inventados,
 * y los tokens no salen de este proceso.
 */
let accountService = null;
let accountServicePromise = null;

const accountLog = (level, text) => {
  const kind = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info';
  console.log(`[$account] ${text}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:log', { kind, text: `Cuenta: ${text}` });
  }
};

function ensureAccountService() {
  if (accountService) return Promise.resolve(accountService);
  if (!accountServicePromise) {
    accountServicePromise = import('./account/service.mjs')
      .then(({ createAccountService }) => {
        accountService = createAccountService({
          dataDir: app.getPath('userData'),
          openExternal: (url) => shell.openExternal(url),
          // El renderer nunca ve los tokens; viven cifrados con DPAPI.
          safeStorage: {
            encrypt: (text) => safeStorage.encryptString(text).toString('base64'),
            decrypt: (payload) => safeStorage.decryptString(Buffer.from(payload, 'base64')),
          },
          logger: accountLog,
        });
        return accountService;
      })
      .catch((err) => {
        accountServicePromise = null;
        accountLog('error', `no se pudo preparar el acceso: ${String((err && err.message) || err)}`);
        throw err;
      });
  }
  return accountServicePromise;
}

ipcMain.handle('account:status', async () => {
  try {
    return (await ensureAccountService()).status();
  } catch (err) {
    return {
      configured: false,
      signedIn: false,
      profile: null,
      error: String((err && err.message) || err),
    };
  }
});

/**
 * Ajusta Field y el control remoto a la sesión de cuenta.
 *
 * Con teléfonos ya vinculados **no** se reinicia el servidor: se cambia la
 * cuenta en caliente y solo se rehace el registro del relay. Reiniciar cortaría
 * la señalización y el video de quien está en vivo. Si no hay teléfonos, se
 * reinicia como antes para que el túnel salga con la sesión nueva. El
 * interruptor de Ajustes decide si se abren solos cuando no están corriendo.
 */
async function refreshPhoneAccount() {
  const session = accountService ? accountService.relaySession() : { accountId: '', accessToken: '' };
  const signedIn = Boolean(session.accountId && session.accessToken);
  let autoStart = true;
  try {
    const service = await ensurePhoneService();
    // Ajustes → Atelier Field: si está apagado, no se abre nada por cuenta.
    autoStart = service.config().autoStart !== false;
    if (signedIn) {
      if (service.server) {
        if (service.hasLinkedPhones() || !autoStart) {
          // Teléfonos en vivo o arranque automático apagado: nada de reiniciar.
          service.updateAccount({ accountId: session.accountId, accountToken: session.accessToken });
        } else {
          await service.restart();
        }
      } else if (autoStart) {
        // Con la cuenta abierta, Atelier Field arranca solo. Es lo que permite
        // prender la cámara desde el teléfono sin estar delante de la PC.
        await service.start();
      }
      if (autoStart && !remoteServer) {
        const info = await startRemoteServer();
        if (info?.error) phoneLog('warn', `Control remoto: ${info.error}`);
      }
    } else if (service.server && service.hasLinkedPhones()) {
      // Cerrar sesión tampoco corta a los teléfonos que están en vivo: se les
      // quita el camino por cuenta y la LAN sigue igual.
      service.updateAccount({ accountId: '', accountToken: '' });
    } else if (service.server) {
      // Sin cuenta se cierra el camino por relay; la LAN sigue igual.
      await service.restart();
    }
  } catch (err) {
    phoneLog('warn', `Atelier Field: no se pudo reabrir el túnel con la cuenta (${String((err && err.message) || err)})`);
  }
  // El túnel del remoto se rehace siempre: el token pudo cambiar.
  if (remoteBridge) {
    remoteBridge.stop('sesión de cuenta actualizada');
    remoteBridge = null;
  }
  await syncRemoteBridge();
}

ipcMain.handle('account:login', async () => {
  try {
    const result = await (await ensureAccountService()).login();
    if (result?.ok) await refreshPhoneAccount();
    return result;
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('account:logout', async () => {
  try {
    const result = (await ensureAccountService()).logout();
    await refreshPhoneAccount();
    return result;
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

// Emisor y client_id nativo cargados desde Ajustes: quedan en la carpeta de
// datos del usuario, que es lo único que existe en una PC instalada.
ipcMain.handle('account:setConfig', async (_event, patch = {}) => {
  try {
    return (await ensureAccountService()).setConfig(patch && typeof patch === 'object' ? patch : {});
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.handle('dialog:open', async (_event, options = {}) => {
  const properties = Array.isArray(options.properties) && options.properties.length ? options.properties : ['openFile'];
  const result = await dialog.showOpenDialog(mainWindow, {
    title: options.title || 'Seleccionar archivo',
    properties,
    filters: options.filters || [
      { name: 'Video', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'ts', 'mxf'] },
      { name: 'Audio', extensions: ['mp3', 'wav', 'aac', 'm4a', 'ogg', 'flac'] },
      { name: 'Imagen', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] },
      { name: 'Todos', extensions: ['*'] },
    ],
  });
  if (result.canceled || !result.filePaths.length) return null;
  if (properties.includes('multiSelections')) return result.filePaths;
  return result.filePaths[0];
});

ipcMain.handle('dialog:openFolder', async (_event, options = {}) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: options.title || 'Seleccionar carpeta',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

const MEDIA_EXTENSIONS = {
  video: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'ts', 'm2ts', 'mpg', 'mpeg'],
  image: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'],
  audio: ['mp3', 'wav', 'aac', 'm4a', 'ogg', 'flac'],
};

function scanMedia(root, kinds = ['video', 'image', 'audio']) {
  const wanted = new Set(kinds);
  const extensions = new Map();
  for (const kind of wanted) {
    for (const ext of MEDIA_EXTENSIONS[kind] || []) extensions.set(ext, kind);
  }
  const files = [];
  let truncated = false;

  const walk = (dir, depth) => {
    if (files.length >= 2000) {
      truncated = true;
      return;
    }
    if (depth > 6) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('$')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).slice(1).toLowerCase();
      const kind = extensions.get(ext);
      if (!kind) continue;
      let size = 0;
      try {
        size = fs.statSync(full).size;
      } catch {
        size = 0;
      }
      files.push({ path: full, name: entry.name, kind, size, ext });
    }
  };

  walk(root, 0);
  files.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));
  return { ok: true, folder: root, files, truncated };
}

ipcMain.handle('fs:scanMedia', async (_event, dir, kinds) => {
  if (!dir || typeof dir !== 'string') return { ok: false, files: [], error: 'Carpeta no válida' };
  return scanMedia(dir, kinds);
});

ipcMain.handle('dialog:saveRecording', async (_event, suggested) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Guardar grabacion',
    defaultPath: path.join(recordingsDir(), suggested || 'atelier-grabacion.webm'),
  });
  if (result.canceled || !result.filePath) return null;
  return result.filePath;
});

ipcMain.handle('file:write', async (_event, filePath, data) => {
  try {
    fs.writeFileSync(filePath, Buffer.from(data));
    return { ok: true, path: filePath };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('shell:reveal', async (_event, filePath) => {
  shell.showItemInFolder(filePath);
  return true;
});

/* ------------------------------------------------------------------ */
/* registro de emision (as-run log)                                    */
/* ------------------------------------------------------------------ */

function asrunFile() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return path.join(recordingsDir(), `atelier-asrun-${stamp}.csv`);
}

const csvCell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;

ipcMain.handle('asrun:append', async (_event, entry = {}) => {
  try {
    const file = asrunFile();
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, 'fecha_hora,tipo,detalle\r\n', 'utf8');
    }
    const line = [new Date().toISOString(), csvCell(entry.type || 'evento'), csvCell(entry.detail || '')].join(',');
    fs.appendFileSync(file, `${line}\r\n`, 'utf8');
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('asrun:path', () => asrunFile());

/* ------------------------------------------------------------------ */
/* aviso de actualizacion                                              */
/* ------------------------------------------------------------------ */

/*
 * El aviso se publica como un JSON estático en el repo y se consulta por
 * HTTPS: no hay servidor propio ni costo. Para avisar de una versión nueva
 * alcanza con editar `updates/latest.json` desde la laptop y subirlo.
 * `ATELIER_UPDATES_URL` permite apuntar a otro archivo (pruebas o espejo).
 */
const UPDATE_FEED_URL =
  process.env.ATELIER_UPDATES_URL ||
  'https://raw.githubusercontent.com/sarch-codelab/Atelier-Studio/main/updates/latest.json';

const { compareVersions, parseUpdateFeed } = require('./update-feed.cjs');
const { portableExecutable, replaceScript, isPortableBuild } = require('./update-install.cjs');

ipcMain.handle('update:check', async () => {
  const current = app.getVersion();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await net.fetch(UPDATE_FEED_URL, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) return { ok: false, current, error: `HTTP ${response.status}` };
    const feed = parseUpdateFeed(await response.json());
    if (!feed) return { ok: false, current, error: 'El aviso no trae una versión válida' };
    return {
      ok: true,
      current,
      latest: feed.version,
      notes: feed.notes,
      url: feed.url,
      page: feed.page,
      sha256: feed.sha256,
      available: compareVersions(feed.version, current) > 0,
    };
  } catch (err) {
    // Sin red o sin el archivo publicado no hay aviso: nunca bloquea el arranque.
    return { ok: false, current, error: String((err && err.message) || err).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('update:open', async (_event, url) => {
  const target = String(url || '').trim();
  if (!/^https?:\/\//i.test(target)) return { ok: false };
  await shell.openExternal(target);
  return { ok: true };
});

/*
 * Aviso nativo: la app puede estar minimizada o tapada por otra ventana toda
 * la jornada, así que además de la tarjeta se muestra una notificación de
 * Windows. Se repite una sola vez por versión para no molestar.
 */
let lastNotifiedVersion = '';

ipcMain.handle('update:notify', async (_event, payload = {}) => {
  const version = String((payload && payload.version) || '').trim();
  if (!version || version === lastNotifiedVersion) return { ok: false };
  lastNotifiedVersion = version;
  if (isSmoke) return { ok: false };
  try {
    const notice = new Notification({
      title: 'ATELIER: actualización disponible',
      body: `La versión ${version} ya se puede instalar.`,
    });
    notice.on('click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
    notice.show();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 160) };
  }
});

/*
 * Descarga del instalador: la app lo baja sola a Descargas y muestra el
 * progreso; el operador no entra a GitHub. Solo se aceptan https con
 * extensión de instalador.
 */
let pendingUpdateFile = null;

/** Huella del archivo descargado, para compararla con la publicada. */
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function installerExtension(url) {
  const match = String(url || '').match(/\.(exe|msi)(?:$|[?#])/i);
  return match ? match[1].toLowerCase() : '';
}

ipcMain.handle('update:download', async (event, payload = {}) => {
  const url = String((payload && payload.url) || '').trim();
  const ext = installerExtension(url);
  if (!/^https:\/\//i.test(url) || !ext) {
    return { ok: false, error: 'La dirección de descarga no es un instalador https' };
  }
  const version = String((payload && payload.version) || '').trim().replace(/^v/i, '') || 'nueva';
  const target = path.join(app.getPath('downloads'), `ATELIER-${version}.${ext}`);
  // Sin huella publicada no se descarga ni se ofrece instalar.
  const expected = String((payload && payload.sha256) || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    return { ok: false, error: 'El aviso no trae una huella sha256 válida' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);
  try {
    const response = await net.fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!response.ok || !response.body) return { ok: false, error: `HTTP ${response.status}` };
    const total = Number(response.headers.get('content-length')) || 0;
    let received = 0;
    let lastSent = 0;
    /*
     * `pipeline` propaga los errores de red o de disco como rechazo de la
     * promesa. Con escrituras sueltas, un fallo del stream quedaba como un
     * evento 'error' sin escuchar y tumbaba el proceso principal.
     */
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (Date.now() - lastSent > 250) {
          lastSent = Date.now();
          if (event.sender && !event.sender.isDestroyed()) {
            event.sender.send('update:progress', { received, total });
          }
        }
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), counter, fs.createWriteStream(target));
    if (total && received !== total) {
      fs.rmSync(target, { force: true });
      return { ok: false, error: 'La descarga quedó incompleta' };
    }
    // La huella del feed se verifica antes de ofrecer "Instalar": si no
    // coincide, el archivo se borra y no queda nada para ejecutar.
    const actual = await sha256File(target);
    if (actual !== expected) {
      fs.rmSync(target, { force: true });
      return { ok: false, error: 'El instalador no coincide con el sha256 publicado' };
    }
    pendingUpdateFile = target;
    return { ok: true, path: target, bytes: received, sha256: actual };
  } catch (err) {
    try {
      fs.rmSync(target, { force: true });
    } catch {
      /* nada que borrar */
    }
    return { ok: false, error: String((err && err.message) || err).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('update:install', async () => {
  const file = pendingUpdateFile;
  if (!file || !fs.existsSync(file)) return { ok: false, error: 'No hay una actualización descargada' };
  /*
   * En el build portable se reemplaza el ejecutable que abrió el operador
   * (`PORTABLE_EXECUTABLE_FILE`, no el descomprimido en temp): queda una sola
   * copia, en la misma carpeta y con el mismo nombre. El archivo está en uso
   * hasta que la app sale, así que lo hace un .cmd que espera y reintenta.
   *
   * Solo si lo publicado es un portable: si el feed ofrece el instalador, se
   * abre como siempre, porque renombrarlo dejaría un instalador con el nombre
   * del portable en lugar de la versión nueva.
   */
  const portable = String(process.env.PORTABLE_EXECUTABLE_FILE || '').trim();
  const target = portableExecutable(process.env, process.execPath);
  // Solo el portable real se reemplaza en el lugar. En una instalación NSIS el
  // ejecutable vive en Program Files: ahí corresponde abrir el instalador.
  const canReplace =
    process.platform === 'win32' &&
    app.isPackaged &&
    Boolean(portable) &&
    isPortableBuild(file) &&
    /\.exe$/i.test(target);
  if (canReplace) {
    try {
      const script = replaceScript({ source: file, target });
      if (!script) return { ok: false, error: 'No se pudo preparar la actualización' };
      const scriptPath = path.join(os.tmpdir(), `atelier-update-${Date.now()}.cmd`);
      fs.writeFileSync(scriptPath, script, 'utf8');
      spawn('cmd.exe', ['/c', scriptPath], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      pendingUpdateFile = null;
      // Se corta ffmpeg y los puertos antes de salir: si no, seguiría al aire.
      stopSidecars();
      setTimeout(() => app.exit(0), 600);
      return { ok: true, path: target, replaced: true };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err).slice(0, 200) };
    }
  }
  try {
    await shell.openPath(file);
    // Sin reemplazo automático (desarrollo u otro sistema) se abre el archivo.
    setTimeout(() => app.quit(), 900);
    return { ok: true, path: file, replaced: false };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err).slice(0, 200) };
  }
});

ipcMain.handle('system:info', async () => {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    arch: process.arch,
    cpuModel: cpus[0] ? cpus[0].model.trim() : 'desconocido',
    cpuCount: cpus.length,
    memGB: Math.round((os.totalmem() / 1073741824) * 10) / 10,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    recordingsDir: recordingsDir(),
    configPath: configPath(),
    asrunPath: asrunFile(),
  };
});

let lastCpu = null;
ipcMain.handle('system:stats', async () => {
  const memInfo = await process.getProcessMemoryInfo();
  const total = os.totalmem();
  const free = os.freemem();
  let cpu = 0;
  try {
    const usage = process.getCPUUsage();
    cpu = lastCpu === null ? 0 : Math.max(0, Math.min(100, usage.percentCPUUsage));
    lastCpu = usage.percentCPUUsage;
  } catch {
    cpu = lastCpu || 0;
  }
  return {
    cpuPercent: Math.round(cpu * 10) / 10,
    appMemMB: Math.round(memInfo.private / 1024),
    systemMemPercent: Math.round(((total - free) / total) * 100),
    totalMemGB: Math.round((total / 1073741824) * 10) / 10,
  };
});

ipcMain.handle('desktop:sources', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: false,
  });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    display: s.display_id || '',
    thumbnail: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
  }));
});

ipcMain.handle('desktop:select', async (_event, id) => {
  pendingDesktopId = id;
  return { ok: true };
});

/* ------------------------------------------------------------------ */
/* window                                                              */
/* ------------------------------------------------------------------ */

function createSplash() {
  if (isSmoke) return;
  splashCreatedAt = Date.now();
  splashWindow = new BrowserWindow({
    width: 560,
    height: 300,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    center: true,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  splashWindow.loadFile(path.join(__dirname, 'splash.html'));
  splashWindow.once('ready-to-show', () => {
    if (!splashWindow || splashWindow.isDestroyed()) return;
    splashWindow.show();
    splashShownAt = Date.now();
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

function revealMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const show = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.show();
    mainWindow.focus();
  };
  if (mainWindow.webContents.isLoadingMainFrame()) {
    mainWindow.once('ready-to-show', show);
  } else {
    show();
  }
  dismissSplash();
}

function dismissSplash() {
  const win = splashWindow;
  if (!win || win.isDestroyed()) return;

  // Si el renderer avisa antes de que la splash llegue a mostrarse, esperamos
  // a que aparezca para contar el mínimo desde ese momento.
  if (!splashShownAt) {
    win.once('show', dismissSplash);
    setTimeout(() => {
      if (!splashShownAt && win === splashWindow && !win.isDestroyed()) {
        win.destroy();
        splashWindow = null;
      }
    }, 4000);
    return;
  }

  const since = Math.max(splashCreatedAt, splashShownAt);
  const wait = Math.max(0, SPLASH_MIN_MS - (Date.now() - since));
  const fade = 240;
  setTimeout(() => {
    if (!win.isDestroyed()) {
      // Fundido de salida: sin esto la ventana desaparece de golpe.
      win.webContents.executeJavaScript("document.body.classList.add('closing')").catch(() => {});
    }
    setTimeout(() => {
      if (!win.isDestroyed()) win.destroy();
      if (splashWindow === win) splashWindow = null;
    }, fade);
  }, wait);
}

ipcMain.on('app:ready', () => {
  if (appReady) return;
  appReady = true;
  revealMainWindow();
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1120,
    minHeight: 700,
    show: false,
    backgroundColor: '#111512',
    title: 'ATELIER',
    // Icono de la ventana (barra de título y Alt+Tab en Windows). El del
    // ejecutable lo pone electron-builder desde build/icon.ico; en desarrollo
    // Windows usa este si el `.exe` es el genérico de Electron.
    // Dentro del .asar la ruta `build/` no existe, pero Electron no necesita el
    // icono explícito ahí: usa el del ejecutable. Solo se resuelve si el
    // archivo está (mismo criterio que otros recursos opcionales del proyecto).
    icon: fs.existsSync(path.join(__dirname, '..', 'build', 'icon.png'))
      ? path.join(__dirname, '..', 'build', 'icon.png')
      : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  Menu.setApplicationMenu(null);

  if (isSmoke) mainWindow.once('ready-to-show', () => mainWindow.show());

  // Si el renderer no avisa que montó (error de arranque), mostramos la app
  // igual para no dejar la pantalla de carga colgada.
  setTimeout(() => {
    if (!appReady) {
      appReady = true;
      revealMainWindow();
    }
  }, 9000);

  if (isDev) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  if (isSmoke) {
    let sawError = false;
    mainWindow.webContents.on('console-message', (event, level, message) => {
      const details = event && event.message ? event : null;
      const text = (details ? details.message : message) || '';
      const lvl = details ? details.level : typeof level === 'number' ? level : level;
      console.log(`[renderer:${lvl}] ${text}`);
      if (lvl === 'error' || lvl === 3) sawError = true;
    });
    mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
      console.log(`[smoke] fallo de carga ${code} ${desc}`);
      sawError = true;
    });
    mainWindow.webContents.on('did-finish-load', () => {
      setTimeout(async () => {
        const fixtureDir = path.join(os.tmpdir(), 'atelier-smoke-media');
        const brokenDir = path.join(os.tmpdir(), 'atelier-smoke-broken');
        try {
          fs.rmSync(fixtureDir, { recursive: true, force: true });
          fs.mkdirSync(fixtureDir, { recursive: true });
          const bin = ffmpegBin();
          for (const name of ['programa', 'spot-01', 'spot-02']) {
            execFileSync(
              bin,
              [
                '-hide_banner',
                '-loglevel',
                'error',
                '-y',
                '-f',
                'lavfi',
                '-i',
                'testsrc=size=320x180:rate=15:duration=4',
                '-f',
                'lavfi',
                '-i',
                'sine=frequency=440:duration=4',
                '-c:v',
                'libx264',
                '-preset',
                'ultrafast',
                '-pix_fmt',
                'yuv420p',
                '-c:a',
                'aac',
                '-shortest',
                path.join(fixtureDir, `${name}.mp4`),
              ],
              { timeout: 30000, windowsHide: true, stdio: 'ignore' },
            );
          }
        } catch (err) {
          console.log('[smoke] no se pudieron generar los videos de prueba', String(err).slice(0, 160));
        }
        // Archivo con extension de video pero contenido invalido: prueba que la tanda no se cuelga.
        try {
          fs.rmSync(brokenDir, { recursive: true, force: true });
          fs.mkdirSync(brokenDir, { recursive: true });
          fs.writeFileSync(path.join(brokenDir, 'anuncio-roto.mp4'), 'esto no es un video');
        } catch {
          /* ignore */
        }

        const probe = `(async () => {
          const canvas = document.querySelector('.monitor-program canvas');
          let painted = 0;
          let size = 'sin lienzo';
          if (canvas) {
            size = canvas.width + 'x' + canvas.height;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
              for (let i = 0; i < data.length; i += 4000) {
                if (data[i] || data[i + 1] || data[i + 2]) painted++;
              }
            }
          }
          const step = (label) => console.log('[probe] ' + label);
          const api = window.__atelierSmoke || null;
          step(api ? 'api' : 'sin api');
          const ads = { scanned: -1, playlist: false, onAir: false, painted: 0, cleared: null, brokenStart: null, brokenRecovered: null, brokenSeconds: null, sceneChangeOnAir: null, sceneChangeClean: null, streamStart: null, streamRetrying: null, streamStopped: null, streamMidDropListener: null, streamMidDropStart: null, streamMidDropRetrying: null, streamMidDropStopped: null, streamBridge: null, streamBridgeStopped: null, remoteStart: null, remotePage: null, remoteAuth: null, remoteRecord: null, remoteState: null, remoteRecordStopped: null, phoneOffByDefault: null, phoneStart: null, phonePairing: null, phonePage: null, phoneLinked: null, phoneSource: null, phoneTally: null, phoneStopped: null };
          if (api) {
            // Higiene: quita fuentes de pruebas anteriores que hayan quedado guardadas.
            for (const scene of api.getState().scenes) {
              for (const source of scene.sources) {
                if (source.name === 'SMOKE') api.removeSource(scene.id, source.id);
              }
            }
            const scan = await window.atelier.file.scan(${JSON.stringify(fixtureDir)}, ['video']);
            ads.scanned = scan.files ? scan.files.length : -1;
            step('scan');
            const sceneId = api.getState().activeSceneId;
            const original = api.getState().ads;
            const playlist = api.createSource('playlist', {
              name: 'SMOKE',
              playlist: (scan.files || []).map((file) => file.path),
              fit: 'contain',
            });
            api.addSource(sceneId, playlist);
            await new Promise((resolve) => setTimeout(resolve, 1800));
            ads.playlist = !!api.engine.playlistState(playlist.id);
            step('playlist');
            api.setAds({
              files: (scan.files || []).map((file) => file.path),
              enabled: false,
              maxPerBreak: 2,
              maxSeconds: 20,
              programSourceId: playlist.id,
            });
            const started = await api.engine.startAdBreak();
            step('ad-start');
            ads.started = started.ok;
            ads.onAir = api.engine.isAdOnAir();
            await new Promise((resolve) => setTimeout(resolve, 1800));
            const main = document.querySelector('.monitor-program canvas');
            if (main) {
              const mctx = main.getContext('2d');
              const data = mctx.getImageData(0, 0, main.width, main.height).data;
              for (let i = 0; i < data.length; i += 4000) if (data[i + 1] > 40) ads.painted++;
            }
            api.engine.stopAdBreak();
            ads.cleared = api.engine.isAdOnAir();
            step('ad-stop');

            // Un anuncio que no abre no debe dejar la tanda al aire para siempre.
            const brokenPath = ${JSON.stringify(path.join(os.tmpdir(), 'atelier-smoke-broken', 'anuncio-roto.mp4'))};
            api.setAds({ files: [brokenPath], enabled: false, maxPerBreak: 1, maxSeconds: 30, programSourceId: playlist.id });
            const broken = await api.engine.startAdBreak();
            ads.brokenStart = broken.ok;
            const brokenAt = Date.now();
            while (api.engine.isAdOnAir() && Date.now() - brokenAt < 15000) {
              await new Promise((resolve) => setTimeout(resolve, 300));
            }
            ads.brokenRecovered = !api.engine.isAdOnAir();
            ads.brokenSeconds = Math.round((Date.now() - brokenAt) / 1000);
            step('broken');
            if (api.engine.isAdOnAir()) api.engine.stopAdBreak();

            // Cambiar de escena con la tanda al aire no debe romper nada.
            const otherScene = api.getState().scenes.find((item) => item.id !== sceneId);
            api.setAds({
              files: (scan.files || []).map((file) => file.path),
              enabled: false,
              maxPerBreak: 2,
              maxSeconds: 20,
              programSourceId: playlist.id,
            });
            await api.engine.startAdBreak();
            await new Promise((resolve) => setTimeout(resolve, 900));
            if (otherScene) api.engine.transitionTo(otherScene.id, 'cut', 0);
            await new Promise((resolve) => setTimeout(resolve, 900));
            ads.sceneChangeOnAir = api.engine.isAdOnAir();
            ads.limiter = !!api.getState().output.limiter;
            ads.asrunApi = typeof window.atelier.asrun?.append === 'function';
            try {
              api.engine.stopAdBreak();
              ads.sceneChangeClean = !api.engine.isAdOnAir();
            } catch {
              ads.sceneChangeClean = false;
            }
            api.engine.transitionTo(sceneId, 'cut', 0);
            await new Promise((resolve) => setTimeout(resolve, 400));
            step('scene');

            // Sin servidor RTMP alcanzable, la transmision no debe marcarse en el aire.
            api.setStream({ url: 'rtmp://127.0.0.1:1/live', key: 'smoke' });
            step('stream-start');
            const streamStart = await api.engine.startStreaming();
            step('stream-started');
            await new Promise((resolve) => setTimeout(resolve, 300));
            ads.streamStart = streamStart.ok;
            ads.streamRetrying = api.engine.isStreamRetrying();
            ads.streamStopped = !api.engine.streaming;
            step('stream-wait');
            api.engine.cancelStreamRetry();
            api.setStream({ url: '', key: '' });

            // Caída a mitad de transmisión: con un listener RTMP local se publica
            // y, al matar ffmpeg, el motor debe pasar a «RECONECTANDO».
            try {
              const listen = await window.atelier.stream.smokeListen(19499);
              ads.streamMidDropListener = !!listen?.ok;
              if (listen?.ok) {
                if (api.engine.streaming) await api.engine.stopStreaming();
                api.engine.cancelStreamRetry();
                api.setStream({ url: 'rtmp://127.0.0.1:19499/live', key: 'smoke' });
                const midStart = await api.engine.startStreaming();
                ads.streamMidDropStart = !!midStart?.ok && !!api.engine.streaming;
                await new Promise((resolve) => setTimeout(resolve, 1500));
                if (window.atelier.encoder.smokeKill) await window.atelier.encoder.smokeKill('stream');
                await new Promise((resolve) => setTimeout(resolve, 2500));
                ads.streamMidDropRetrying = !!api.engine.isStreamRetrying();
                ads.streamMidDropStopped = !api.engine.streaming;
                api.engine.cancelStreamRetry();
                await window.atelier.stream.smokeListenerStop(19499);
              }
            } catch (err) {
              ads.streamMidDropListener = false;
              console.log('[smoke] mid-drop error', String(err).slice(0, 200));
            }
            api.setStream({ url: '', key: '' });

            // Senal profesional: ffmpeg decodifica y sirve fMP4 local que el motor dibuja.
            const livePath = ${JSON.stringify(path.join(fixtureDir, 'programa.mp4'))};
            const greenCount = () => {
              const canvas = document.querySelector('.monitor-program canvas');
              if (!canvas) return 0;
              const ctx = canvas.getContext('2d');
              if (!ctx) return 0;
              const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
              let hits = 0;
              for (let i = 0; i < data.length; i += 400) {
                if (data[i + 1] > 90 && data[i + 1] > data[i] + 30 && data[i + 1] > data[i + 2] + 30) hits++;
              }
              return hits;
            };
            const greenBefore = greenCount();
            const streamSource = api.createSource('stream', {
              name: 'SMOKE-STREAM',
              url: livePath,
              streamFormat: 'auto',
              fit: 'contain',
            });
            api.addSource(sceneId, streamSource);
            const liveAt = Date.now();
            let greenAfter = greenBefore;
            while (Date.now() - liveAt < 10000) {
              await new Promise((resolve) => setTimeout(resolve, 500));
              greenAfter = greenCount();
              if (greenAfter > greenBefore + 40) break;
            }
            ads.streamBridge = greenAfter > greenBefore + 40;
            step('stream-bridge');
            api.removeSource(sceneId, streamSource.id);
            await new Promise((resolve) => setTimeout(resolve, 1200));
            ads.streamBridgeStopped = (await window.atelier.stream.smokeCount()) === 0;
            step('stream-cleaned');

            // Control remoto: la app sirve su pagina y acepta comandos con token.
            const remote = await window.atelier.remote.start();
            ads.remoteStart = !!remote.ok && !!remote.url;
            const remoteBase = 'http://127.0.0.1:' + remote.port;
            ads.remotePage = await fetch(remoteBase + '/')
              .then((response) => response.text())
              .then((html) => html.indexOf('ATELIER · REMOTO') >= 0)
              .catch(() => false);
            const remoteToken = new URL(remote.url).searchParams.get('t');
            const remoteCmd = (cmd) =>
              fetch(remoteBase + '/api/cmd?t=' + remoteToken, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cmd }),
              }).then((response) => response.ok);
            ads.remoteAuth = await fetch(remoteBase + '/api/state?t=malo').then((response) => response.status === 401);
            await remoteCmd(['record-start']);
            await new Promise((resolve) => setTimeout(resolve, 2500));
            ads.remoteRecord = api.engine.recording;
            const remoteElapsed = await fetch(remoteBase + '/api/state?t=' + remoteToken)
              .then((response) => response.json())
              .then((data) => data.recordSeconds || 0)
              .catch(() => -1);
            ads.remoteState = remoteElapsed > 0;
            await remoteCmd(['record-stop']);
            await new Promise((resolve) => setTimeout(resolve, 2200));
            ads.remoteRecordStopped = !api.engine.recording;
            await window.atelier.remote.stop();
            step('remote');

            // Atelier Field: no debe abrir puertos al iniciar; al activarlo
            // entrega code+QR, sirve /phone y acepta una vinculacion real por
            // WebSocket. La camara del telefono no se puede probar aca.
            const phoneBefore = await window.atelier.phone.status();
            ads.phoneOffByDefault = !phoneBefore.running && phoneBefore.port === null;
            step('phone-off');
            const phoneStart = await window.atelier.phone.start();
            ads.phoneStart = !!phoneStart.ok && !!phoneStart.info && phoneStart.info.running;
            const pairing = await window.atelier.phone.createPairing({ label: 'SMOKE-PHONE' });
            ads.phonePairing = !!pairing && pairing.ok !== false && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(pairing.displayCode || '') && /^<svg/.test(pairing.qrSvg || '');
            ads.phonePage = await fetch('http://127.0.0.1:' + phoneStart.info.port + '/phone')
              .then((response) => response.text())
              .then((html) => html.indexOf('ATELIER PHONE') >= 0)
              .catch(() => false);
            if (pairing && pairing.code) {
              const socket = new WebSocket('ws://127.0.0.1:' + phoneStart.info.port + '/signal');
              ads.phoneLinked = await new Promise((resolve) => {
                const timer = setTimeout(() => resolve(false), 4000);
                socket.onopen = () => socket.send(JSON.stringify({ v: 1, type: 'hello', code: pairing.code, device: { name: 'SMOKE', platform: 'test', app: 'smoke' } }));
                socket.onmessage = (event) => {
                  try {
                    const message = JSON.parse(String(event.data));
                    if (message.type === 'welcome') { clearTimeout(timer); resolve(true); }
                  } catch { /* ignorar */ }
                };
                socket.onerror = () => { clearTimeout(timer); resolve(false); };
              });
              await new Promise((resolve) => setTimeout(resolve, 300));
              const status = await window.atelier.phone.status();
              // Si la vinculación no prosperó no hay enlace: se informa false y
              // se sigue. Antes esto rompía la prueba entera y se perdía el
              // estado de todo lo demás, que sí había funcionado.
              const link = status.links[0];
              // El enlace nace «esperando» y pasa a «vinculado» en cuanto llega
              // el hello, así que lo que se comprueba es que siga vivo.
              ads.phoneLinked = ads.phoneLinked && status.links.length === 1 && link.state !== 'desconectado';
              if (link) {
                const phoneSource = api.createSource('phone', {
                  name: 'SMOKE-PHONE',
                  phoneLinkId: link.id,
                  fit: 'contain',
                });
                api.addSource(sceneId, phoneSource);
                await new Promise((resolve) => setTimeout(resolve, 1200));
                // El tally solo debe afirmarse si el proceso principal encuentra
                // el socket abierto y el enlace vigente.
                window.atelier.phone.setTally({ entries: [{ linkId: link.id, onAir: true, scene: 'EN VIVO' }] });
                await new Promise((resolve) => setTimeout(resolve, 300));
                ads.phoneSource = await window.atelier.phone.status()
                  .then((next) => next.links.length === 1 && next.links[0].pgm.onAir === true)
                  .catch(() => false);
                const revoke = await window.atelier.phone.revoke(link.id);
                await new Promise((resolve) => setTimeout(resolve, 400));
                const afterRevoke = await window.atelier.phone.status();
                ads.phoneTally = !!revoke.ok && (afterRevoke.links.length === 0 || afterRevoke.links[0].pgm.onAir === false);
                api.removeSource(sceneId, phoneSource.id);
              }
              try { socket.close(); } catch { /* ya cerrado */ }
            }
            await window.atelier.phone.stop();
            const phoneAfter = await window.atelier.phone.status();
            ads.phoneStopped = !phoneAfter.running && phoneAfter.port === null;
            step('phone');

            api.removeSource(sceneId, playlist.id);
            api.setAds(original);
            await new Promise((resolve) => setTimeout(resolve, 900));
            step('cleaned');
          }

          const tileCanvases = Array.from(document.querySelectorAll('.mv-tile canvas'));
          let mvPainted = 0;
          for (const tile of tileCanvases) {
            const tctx = tile.getContext('2d');
            if (!tctx) continue;
            const data = tctx.getImageData(0, 0, tile.width, tile.height).data;
            let hit = 0;
            for (let i = 0; i < data.length; i += 700) if (data[i] || data[i + 1] || data[i + 2]) hit++;
            if (hit > 4) mvPainted++;
          }

          let broadcastOpen = false;
          let settingsHasStream = null;
          let adTab = false;
          const topButtons = Array.from(document.querySelectorAll('.topbar-actions button'));
          const broadcastBtn = topButtons.find((button) => /Transmit/i.test(button.textContent || ''));
          if (broadcastBtn) {
            broadcastBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 300));
            broadcastOpen = !!document.querySelector('.air-card');
            const closeBtn = document.querySelector('.modal .icon-btn');
            if (closeBtn) closeBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          const settingsBtn = topButtons[topButtons.length - 1];
          if (settingsBtn) {
            settingsBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 300));
            settingsHasStream = !!document.querySelector('.modal input[type=password]');
            const closeBtn = document.querySelector('.modal .icon-btn');
            if (closeBtn) closeBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          const adsTab = Array.from(document.querySelectorAll('.tabs .tab')).find((tab) =>
            /Anuncios/i.test(tab.textContent || ''),
          );
          if (adsTab) {
            adsTab.click();
            await new Promise((resolve) => setTimeout(resolve, 250));
            adTab = !!document.querySelector('.ads-panel');
          }

          // Cuentas: comprueba el puente real (preload → IPC → servicio). Sin
          // proveedor configurado el botón no aparece y queda el acceso de prueba.
          const account = window.atelier && window.atelier.account ? await window.atelier.account.status() : null;

          let ffmpeg = 'sin puente';
          if (window.atelier) {
            const p = await window.atelier.encoder.probe();
            ffmpeg = p.available ? p.version : 'no disponible';
          }
          const codecs = ['video/webm;codecs=h264,opus', 'video/x-matroska;codecs=avc1,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus'].map(
            (mime) => mime + '=' + MediaRecorder.isTypeSupported(mime),
          );
          step('ui');
          const asrunPath = await window.atelier.asrun.path();
          step('done');
          return JSON.stringify({
            root: !!document.querySelector('#root > *'),
            title: document.title,
            boot: window.__atelierBoot || null,
            asrunPath,
            encoders: await (async () => (await window.atelier.encoder.probe()).encoders || [])()
              .then((list) => list)
              .catch(() => []),
            canvas: size,
            paintedSamples: painted,
            scenes: document.querySelectorAll('.scene-row').length,
            sources: document.querySelectorAll('.source-row').length,
            thumbnails: document.querySelectorAll('.mv-tile').length,
            mvPainted,
            ads,
            broadcastOpen,
            settingsHasStream,
            adTab,
            ffmpeg,
            codecs,
            account: account
              ? { configured: account.configured, signedIn: account.signedIn, error: account.error || null }
              : null,
          });
        })()`;
        let state = '{}';
        try {
          state = await mainWindow.webContents.executeJavaScript(probe);
        } catch (err) {
          // Un probe que se cae no es una prueba aprobada: no hay estado que
          // leer, así que la corrida se informa como fallo.
          sawError = true;
          console.log('[smoke] probe error', String((err && err.stack) || err).slice(0, 600));
        }
        console.log('[smoke] state', state);
        try {
          const csv = fs.readFileSync(asrunFile(), 'utf8');
          const lines = csv.trim().split('\r\n');
          console.log('[smoke] asrun', lines.length - 1, 'eventos |', lines.slice(1, 3).join(' | ').slice(0, 240));
        } catch (err) {
          console.log('[smoke] asrun no disponible', String(err).slice(0, 120));
        }
        console.log(sawError ? 'SMOKE_FAIL' : 'SMOKE_OK');
        app.exit(sawError ? 1 : 0);
      }, 4500);
    });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.destroy();
      splashWindow = null;
    }
  });
}

app.whenReady().then(async () => {
  app.setAppUserModelId('tv.atelier.studio');

  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    const allowed = [
      'media',
      'display-capture',
      'audioCapture',
      'videoCapture',
      'clipboard-read',
      'clipboard-sanitized-write',
    ];
    callback(allowed.includes(permission));
  });

  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return ['media', 'display-capture', 'audioCapture', 'videoCapture'].includes(permission);
  });

  session.defaultSession.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
        const pick = sources.find((s) => s.id === pendingDesktopId) || sources[0];
        if (!pick) return callback({});
        callback({ video: pick, audio: 'loopback' });
      } catch {
        callback({});
      }
    },
    { useSystemPicker: false },
  );

  protocol.handle('atelier-media', async (request) => {
    try {
      const url = new URL(request.url);
      const filePath = decodeURIComponent(url.pathname.replace(/^\//, ''));
      const response = await net.fetch(pathToFileURL(filePath).toString(), {
        headers: request.headers,
        method: request.method,
      });
      const headers = new Headers(response.headers);
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
      headers.set('Accept-Ranges', 'bytes');
      return new Response(response.body, { status: response.status, headers });
    } catch (err) {
      return new Response(`No se pudo abrir el archivo: ${String(err)}`, { status: 404 });
    }
  });

  createSplash();
  createWindow();

  // Con una sesión guardada, Field y el control remoto arrancan solos: es lo
  // que permite activar cosas desde el teléfono en otra red sin tocar la PC.
  // La prueba de humo verifica justamente que **no** se abran puertos al
  // iniciar, así que ahí no se hace.
  setTimeout(() => {
    if (process.env.ATELIER_SMOKE === '1') return;
    void (async () => {
      try {
        await ensureAccountService();
        if (accountService?.relaySession?.().accountId) await refreshPhoneAccount();
      } catch {
        /* sin cuenta no hay nada que prender */
      }
    })();
  }, 1500);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

/**
 * Corta lo que quedaría vivo si la app se va de golpe: al actualizar se llama
 * antes de `app.exit`, porque ese cierre no dispara 'window-all-closed' y
 * ffmpeg seguiría publicando desde el proceso viejo.
 */
function stopSidecars() {
  if (phoneService) {
    phoneService.stop().catch(() => {});
    phoneService = null;
  }
  if (remoteServer) {
    try {
      remoteServer.close();
    } catch {
      /* ya cerrado */
    }
    remoteServer = null;
  }
  for (const id of [...liveInputs.keys()]) stopLiveInput(id);
  for (const session of encoders.values()) {
    try {
      session.proc.kill();
    } catch {
      /* ya termino */
    }
  }
  encoders.clear();
}

app.on('window-all-closed', () => {
  stopSidecars();
  app.quit();
});
