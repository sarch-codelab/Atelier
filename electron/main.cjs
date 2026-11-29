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
  shell,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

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
    const detail = entry.stderr.join(' ').slice(-240);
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

ipcMain.handle('remote:start', async () => {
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
});

ipcMain.handle('remote:stop', async () => {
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

function buildEncoderArgs(opts) {
  const inputFormat = opts.inputFormat === 'matroska' ? 'matroska' : 'webm';
  const args = ['-hide_banner', '-loglevel', 'warning', '-y', '-f', inputFormat, '-i', 'pipe:0'];
  const encoder = pickVideoEncoder(opts.videoEncoder);
  // Copiar el H.264 del navegador es lo mas barato; recodificar da CBR estable.
  const copyVideo = opts.codec === 'h264' && !opts.forceTranscode;

  if (opts.target === 'stream') {
    if (copyVideo) args.push('-c:v', 'copy');
    else args.push(...videoEncodeArgs(encoder, opts.bitrateKbps));
    args.push('-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-f', 'flv', opts.rtmpUrl);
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

function startEncoder(opts, sender) {
  const target = opts.target === 'stream' ? 'stream' : 'record';
  if (encoders.has(target)) return { ok: false, error: 'Esa salida de ffmpeg ya está activa' };
  const bin = ffmpegBin();
  const args = buildEncoderArgs({ ...opts, target });
  let proc;
  try {
    proc = spawn(bin, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  } catch (err) {
    return { ok: false, error: String(err) };
  }
  const session = { proc, target, stderr: [], sender, stopping: false };
  encoders.set(target, session);
  proc.stderr.on('data', (buf) => {
    const text = String(buf);
    session.stderr.push(text);
    if (session.stderr.length > 60) session.stderr.shift();
    if (sender && !sender.isDestroyed()) {
      sender.send('app:log', { kind: 'encoder', text: text.trim().slice(0, 400) });
    }
  });
  proc.on('error', (err) => {
    if (sender && !sender.isDestroyed()) {
      sender.send('app:log', { kind: 'error', text: `ffmpeg: ${err.message}` });
    }
  });
  proc.on('close', (code) => {
    if (encoders.get(target) === session) encoders.delete(target);
    if (!session.stopping && sender && !sender.isDestroyed()) {
      sender.send('encoder:exit', { target, code: typeof code === 'number' ? code : -1 });
    }
  });
  return { ok: true, path: bin, encoder: pickVideoEncoder(opts.videoEncoder) };
}

ipcMain.handle('encoder:probe', () => probeFfmpeg());

ipcMain.handle('encoder:start', async (event, opts) => {
  await probeFfmpeg();
  return startEncoder(opts, event.sender);
});

ipcMain.on('encoder:write', (_event, target, chunk) => {
  const session = encoders.get(target);
  if (!session) return;
  try {
    session.proc.stdin.write(Buffer.from(chunk));
  } catch {
    /* process already closed */
  }
});

ipcMain.handle('encoder:stop', async (_event, target) => {
  const session = encoders.get(target);
  if (!session) return { ok: false, code: null, stderr: '' };
  session.stopping = true;
  encoders.delete(target);
  const stderr = session.stderr.join('');
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    session.proc.once('close', finish);
    setTimeout(finish, 8000);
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
    fs.writeFileSync(configPath(), JSON.stringify(data, null, 2), 'utf8');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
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

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1120,
    minHeight: 700,
    show: false,
    backgroundColor: '#0b0d10',
    title: 'ATELIER',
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

  mainWindow.once('ready-to-show', () => mainWindow.show());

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
          const ads = { scanned: -1, playlist: false, onAir: false, painted: 0, cleared: null, brokenStart: null, brokenRecovered: null, brokenSeconds: null, sceneChangeOnAir: null, sceneChangeClean: null, streamStart: null, streamRetrying: null, streamStopped: null, streamBridge: null, streamBridgeStopped: null, remoteStart: null, remotePage: null, remoteAuth: null, remoteRecord: null, remoteState: null, remoteRecordStopped: null };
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

            // Si ffmpeg no puede conectar, la app debe reintentar sola y no colgarse.
            api.setStream({ url: 'rtmp://127.0.0.1:1/live', key: 'smoke' });
            step('stream-start');
            const streamStart = await api.engine.startStreaming();
            step('stream-started');
            await new Promise((resolve) => setTimeout(resolve, 900));
            await window.atelier.encoder.smokeKill('stream');
            await new Promise((resolve) => setTimeout(resolve, 1500));
            ads.streamStart = streamStart.ok;
            ads.streamRetrying = api.engine.isStreamRetrying();
            ads.streamStopped = !api.engine.streaming;
            step('stream-wait');
            api.engine.cancelStreamRetry();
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
          });
        })()`;
        let state = '{}';
        try {
          state = await mainWindow.webContents.executeJavaScript(probe);
        } catch (err) {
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

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (remoteServer) {
    try {
      remoteServer.close();
    } catch {
      /* ignore */
    }
    remoteServer = null;
  }
  for (const id of [...liveInputs.keys()]) stopLiveInput(id);
  for (const session of encoders.values()) {
    try {
      session.proc.kill();
    } catch {
      /* ignore */
    }
  }
  encoders.clear();
  app.quit();
});
