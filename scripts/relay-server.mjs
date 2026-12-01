#!/usr/bin/env node
/**
 * Servicio de relay de Atelier Phone.
 *
 * Es el punto público mínimo para que la PC y los teléfonos se encuentren cuando
 * están en redes distintas. No guarda video ni audio: solo reenvía los frames
 * JSON de señalización (unos KB) entre el host (la PC) y cada móvil.
 *
 * Modelo:
 *   PC  ──(una conexión WSS saliente)──┐
 *                                      ├─ relay ── teléfono 1 (4G)
 *                                      ├─ relay ── teléfono 2 (WiFi del canal)
 *                                      └─ relay ── teléfono 3 (hotel)
 *
 *   Cada teléfono recibe un canal (`<sala>#1`, `#2`, …). El host abre una
 *   conexión local por canal y todo lo demás funciona igual que en la LAN.
 *
 * Dos formas de entrar a una sala:
 *   1. **Cuenta (recomendado).** Studio inicia sesión con correo y contraseña,
 *      el relay lo registra en `acc:<id>` y Field, con la misma cuenta, entra a
 *      esa sala sin códigos. Funciona desde cualquier red.
 *   2. **Código de un solo uso.** El QR de siempre, con el secreto de host
 *      compartido. Queda como respaldo para invitados y para instalaciones que
 *      todavía no usan cuentas.
 *
 * API HTTP (misma URL, detrás del TLS del proxy):
 *   POST /api/accounts/register  {email, password, name?} → {token, account}
 *   POST /api/accounts/login     {email, password}        → {token, account}
 *   GET  /api/accounts/me        (Bearer)                 → {account}
 *   GET  /api/studio             (Bearer)                 → {online, ws, room, phones}
 *   GET  /healthz                                         → {ok, rooms}
 *
 * Uso:
 *   PHONE_RELAY_SECRET=<secreto-largo> node scripts/relay-server.mjs \
 *     [--port 8787] [--host 0.0.0.0] [--data ./relay-data/accounts.json] \
 *     [--public-url https://relay.atelier.tv] \
 *     [--origin https://atelier-graphics.vercel.app] \
 *     [--tls-cert cert.pem --tls-key key.pem] [--verbose]
 *
 * Producción: detrás de un proxy TLS (nginx/Caddy) o con `--tls-cert`, en una
 * URL `wss://`. Un solo proceso aguanta cientos de teléfonos; el límite real
 * es el ancho de banda del TURN, no el relay.
 *
 * Reglas:
 *  - el host presenta un token de cuenta o el secreto compartido en la
 *    cabecera `authorization: Bearer …`;
 *  - los teléfonos entran sin secreto, pero solo desde el origen permitido;
 *  - un socket lento o un frame grande se descarta en vez de acumular memoria.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

import { WebSocket, WebSocketServer } from 'ws';

import { createAccountStore } from './relay-accounts.mjs';

const PROTOCOL = 1;
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_HTTP_BODY = 16 * 1024;
const IDLE_TIMEOUT_MS = 120_000;
const HELLO_TIMEOUT_MS = 10_000;
/** Tope de teléfonos simultáneos por host. */
const MAX_PHONES_PER_ROOM = 12;
/** Ventana de intentos de acceso por IP (login/registro). */
const AUTH_WINDOW_MS = 10 * 60_000;
const AUTH_MAX_ATTEMPTS = 30;

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const port = Number(value('port', process.env.PHONE_RELAY_PORT || '8787')) || 8787;
const host = value('host', '0.0.0.0');
const tlsCert = value('tls-cert', '');
const tlsKey = value('tls-key', '');
const verbose = flag('verbose');
const publicUrl = String(value('public-url', process.env.PHONE_RELAY_PUBLIC_URL || '')).trim();
const dataFile = path.resolve(value('data', process.env.PHONE_RELAY_DATA || 'relay-data/accounts.json'));
/** Tope de cuentas: evita que un registro masivo llene el disco del VPS. */
const maxAccounts = Math.max(1, Number(value('max-accounts', process.env.PHONE_MAX_ACCOUNTS || '500')) || 500);
const originList = String(
  value('origin', process.env.PHONE_ALLOWED_ORIGINS || 'https://atelier-graphics.vercel.app'),
)
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

/** El secreto se compara en tiempo constante y nunca se registra en logs. */
const secret = String(process.env.PHONE_RELAY_SECRET || value('secret', ''));

if (!secret || secret.length < 24) {
  console.error('Falta PHONE_RELAY_SECRET (mínimo 24 caracteres).');
  process.exit(1);
}

/** El mismo secreto firma los tokens de cuenta; el archivo guarda los hashes. */
let accounts;
try {
  accounts = createAccountStore({ file: dataFile, secret });
} catch (error) {
  // Un archivo corrupto no se pisa: el relay se detiene y pide revisarlo.
  console.error(`[relay] ${String(error?.message || error)}`);
  process.exit(1);
}

const log = (level, message) => {
  if (level !== 'info' || verbose) console.log(`[relay] ${message}`);
};

const safeOrigin = (raw) => {
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
};

const allowedOrigins = new Set(originList.map(safeOrigin).filter(Boolean));

const secretMatches = (presented) => {
  const a = Buffer.from(String(presented || ''), 'utf8');
  const b = Buffer.from(secret, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const send = (ws, payload) => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
};

/**
 * Salas vivas: `roomId` → { host, phones: Map<channel, ws>, seq }.
 * El host es uno; los teléfonos, muchos.
 */
const rooms = new Map();

const accountRoom = (id) => `acc:${String(id || '').slice(0, 64)}`;

const closeSocket = (ws, code, reason) => {
  try {
    ws.close(code, String(reason || '').slice(0, 100));
  } catch {
    try {
      ws.terminate();
    } catch {
      /* ya cerrado */
    }
  }
};

const detach = (ws) => {
  const room = ws.atelierRoom ? rooms.get(ws.atelierRoom) : null;
  if (!room) return;
  const channel = ws.atelierChannel;
  if (room.host === ws) {
    room.host = null;
    // Si la PC se cae, cada teléfono se entera y deja de esperar.
    for (const [ch, phone] of room.phones) send(phone, { v: PROTOCOL, type: 'host-gone', channel: ch });
    room.phones.clear();
  } else if (channel && room.phones.get(channel) === ws) {
    room.phones.delete(channel);
    room.ready.delete(channel);
    room.pending.delete(channel);
    // Aviso al host para que cierre ese enlace local.
    send(room.host, { v: PROTOCOL, type: 'phone-left', channel });
    log('info', `sala ${ws.atelierRoom}: ${channel} se desconectó (quedan ${room.phones.size})`);
  }
  if (!room.host && !room.phones.size) rooms.delete(ws.atelierRoom);
  ws.atelierRoom = null;
  ws.atelierChannel = null;
};

/* ------------------------------------------------------------------ */
/* API HTTP de cuentas                                                */
/* ------------------------------------------------------------------ */

/** Intentos por IP: frena el martilleo de contraseñas sin bloquear a nadie. */
const authAttempts = new Map();
const attemptStatus = (ip) => {
  const record = authAttempts.get(ip);
  if (!record) return { count: 0, resetAt: 0 };
  if (Date.now() > record.resetAt) {
    authAttempts.delete(ip);
    return { count: 0, resetAt: 0 };
  }
  return record;
};
const noteAttempt = (ip) => {
  // Poda barata: sin esto, un ataque desde muchas IPs deja el mapa creciendo.
  if (authAttempts.size > 5000) {
    const now = Date.now();
    for (const [key, record] of authAttempts) if (now > record.resetAt) authAttempts.delete(key);
  }
  const record = attemptStatus(ip);
  const next = record.count
    ? { count: record.count + 1, resetAt: record.resetAt }
    : { count: 1, resetAt: Date.now() + AUTH_WINDOW_MS };
  authAttempts.set(ip, next);
  return next;
};

const readJsonBody = (req) =>
  new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_HTTP_BODY) {
        resolve({ ok: false, error: 'cuerpo demasiado grande' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({ ok: true, body: {} });
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return resolve({ ok: false, error: 'JSON inválido' });
        }
        resolve({ ok: true, body: parsed });
      } catch {
        resolve({ ok: false, error: 'JSON inválido' });
      }
    });
    req.on('error', () => resolve({ ok: false, error: 'lectura interrumpida' }));
  });

const corsHeaders = (req) => {
  const origin = safeOrigin(req.headers.origin || '');
  if (!origin || !allowedOrigins.has(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '600',
    vary: 'origin',
  };
};

const json = (req, res, status, payload) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...corsHeaders(req),
  });
  res.end(JSON.stringify(payload));
};

const bearer = (req) => {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
};

const requestIp = (req) => {
  // El proxy agrega la IP real al final de la cadena; el primer valor lo puede
  // inventar el cliente y usarlo para saltear el límite de intentos.
  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .pop();
  return forwarded || req.socket?.remoteAddress || '';
};

/** URL wss pública del relay, para que Field sepa a dónde entrar. */
const signalUrlFor = (req) => {
  if (publicUrl) {
    try {
      const url = new URL(publicUrl);
      if (url.protocol === 'https:') url.protocol = 'wss:';
      else if (url.protocol === 'http:') url.protocol = 'ws:';
      if (!url.pathname || url.pathname === '/') url.pathname = '/relay';
      return url.toString().replace(/\/$/, '');
    } catch {
      /* cae al cálculo por cabeceras */
    }
  }
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (tlsCert ? 'https' : 'http');
  const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${port}`).split(',')[0].trim();
  return `${proto === 'https' ? 'wss' : 'ws'}://${hostHeader}/relay`;
};

async function handleApi(req, res, url) {
  const ip = requestIp(req);
  const route = `${req.method} ${url.pathname}`;

  // Un navegador de otro origen no debe ni ejecutar la petición: la API es del
  // dominio del canal. Los clientes nativos (Studio, pruebas) no mandan Origin.
  const origin = safeOrigin(req.headers.origin || '');
  if (origin && !allowedOrigins.has(origin)) {
    json(req, res, 403, { ok: false, error: 'Origen no permitido' });
    return true;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return true;
  }

  if (route === 'POST /api/accounts/register' || route === 'POST /api/accounts/login') {
    const status = attemptStatus(ip);
    if (status.count >= AUTH_MAX_ATTEMPTS) {
      json(req, res, 429, { ok: false, error: 'Demasiados intentos. Probá más tarde.' });
      return true;
    }
    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      json(req, res, 400, { ok: false, error: parsed.error });
      return true;
    }
    const isRegister = route.endsWith('register');
    if (isRegister && accounts.count() >= maxAccounts) {
      json(req, res, 403, { ok: false, error: 'El servicio alcanzó su cupo de cuentas.' });
      return true;
    }
    const result = isRegister ? accounts.register(parsed.body) : accounts.login(parsed.body);
    if (!result.ok) {
      // Solo los intentos fallidos cuentan para el límite: una red de canal
      // con varias PCs detrás del mismo NAT no se bloquea por entrar bien.
      noteAttempt(ip);
      json(req, res, 401, { ok: false, error: result.error });
      return true;
    }
    authAttempts.delete(ip);
    log('info', `cuenta ${route.endsWith('register') ? 'creada' : 'conectada'} (${result.account.id})`);
    json(req, res, 200, { ok: true, token: result.token, account: result.account });
    return true;
  }

  if (route === 'POST /api/accounts/revoke') {
    const account = accounts.verifyToken(bearer(req));
    if (!account) {
      json(req, res, 401, { ok: false, error: 'Sesión no válida. Volvé a iniciar sesión.' });
      return true;
    }
    const rotated = accounts.revokeTokens(account.id);
    if (!rotated.ok) {
      json(req, res, 400, { ok: false, error: rotated.error });
      return true;
    }
    log('info', `cuenta ${account.id}: accesos revocados`);
    json(req, res, 200, { ok: true, token: rotated.token, account });
    return true;
  }

  if (route === 'GET /api/accounts/me' || route === 'GET /api/studio') {
    const account = accounts.verifyToken(bearer(req));
    if (!account) {
      json(req, res, 401, { ok: false, error: 'Sesión no válida. Volvé a iniciar sesión.' });
      return true;
    }
    if (route === 'GET /api/accounts/me') {
      json(req, res, 200, { ok: true, account });
      return true;
    }
    const roomId = accountRoom(account.id);
    const room = rooms.get(roomId);
    json(req, res, 200, {
      ok: true,
      online: !!room?.host,
      room: roomId,
      ws: signalUrlFor(req),
      phones: room?.phones.size || 0,
      account,
    });
    return true;
  }

  return false;
}

const createServer = () => {
  const handler = async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    // Endpoint de salud para el balanceador/monitor.
    if (url.pathname === '/healthz' || url.pathname === '/api/health') {
      json(req, res, 200, { ok: true, rooms: rooms.size, v: PROTOCOL });
      return;
    }
    try {
      if (await handleApi(req, res, url)) return;
    } catch (error) {
      log('warn', `API: ${String(error?.message || error)}`);
      json(req, res, 500, { ok: false, error: 'error interno' });
      return;
    }
    res.writeHead(404);
    res.end();
  };
  if (tlsCert && tlsKey) {
    return https.createServer({ cert: fs.readFileSync(tlsCert), key: fs.readFileSync(tlsKey) }, handler);
  }
  return http.createServer(handler);
};

const server = createServer();
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, clientTracking: false });

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/relay' && url.pathname !== '/signal') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const origin = safeOrigin(req.headers.origin || '');
  // Un cliente nativo (la PC) no manda Origin; un navegador siempre.
  if (origin && !allowedOrigins.has(origin)) {
    log('warn', `origen rechazado: ${origin}`);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

/** Abre el canal de un teléfono en una sala y avisa al host. */
const joinPhoneRoom = (ws, roomId, room, account = null) => {
  if (room.phones.size >= MAX_PHONES_PER_ROOM) {
    send(ws, { v: PROTOCOL, type: 'error', message: 'demasiados teléfonos' });
    closeSocket(ws, 1013, 'sala llena');
    return false;
  }
  room.seq += 1;
  ws.atelierChannel = `${roomId}#${room.seq}`;
  ws.atelierRole = 'phone';
  ws.atelierRoom = roomId;
  if (account) ws.atelierAccount = account.id;
  room.phones.set(ws.atelierChannel, ws);
  // El canal queda en cola hasta que la PC confirme que lo abrió: si el
  // primer frame se manda antes, el host no tiene a quién entregarlo y se
  // pierde el `hello` (el teléfono vería "código inválido" con un código
  // que sí es válido). La cola es por canal, no por socket.
  room.pending.set(ws.atelierChannel, []);
  send(room.host, {
    v: PROTOCOL,
    type: 'phone-joined',
    channel: ws.atelierChannel,
    ...(account ? { account: account.id } : {}),
  });
  send(ws, { v: PROTOCOL, type: 'joined', room: roomId, channel: ws.atelierChannel });
  log('info', `sala ${roomId}: ${ws.atelierChannel} entró (${room.phones.size} teléfono/s)`);
  return true;
};

wss.on('connection', (ws, req) => {
  // Se guarda para el registro del host; nunca se registra en logs.
  ws.atelierAuth = req.headers.authorization || '';
  ws.atelierRoom = null;
  ws.atelierChannel = null;
  ws.atelierRole = null;
  ws.atelierAccount = null;
  ws.atelierAlive = true;

  const helloTimer = setTimeout(() => {
    if (!ws.atelierRole) closeSocket(ws, 1008, 'sin registro');
  }, HELLO_TIMEOUT_MS);
  helloTimer.unref?.();

  const idleTimer = setInterval(() => {
    if (!ws.atelierAlive) {
      closeSocket(ws, 1001, 'sin actividad');
      return;
    }
    ws.atelierAlive = false;
    try {
      ws.ping();
    } catch {
      /* el cierre llega solo */
    }
  }, IDLE_TIMEOUT_MS / 2);
  idleTimer.unref?.();

  ws.on('pong', () => {
    ws.atelierAlive = true;
  });

  ws.on('message', (raw, isBinary) => {
    ws.atelierAlive = true;
    if (isBinary || raw.length > MAX_FRAME_BYTES) {
      closeSocket(ws, 1003, 'solo JSON pequeño');
      return;
    }
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      closeSocket(ws, 1003, 'JSON inválido');
      return;
    }
    if (!message || typeof message !== 'object') {
      closeSocket(ws, 1003, 'mensaje inválido');
      return;
    }
    // Los mensajes del teléfono son opacos: el relay los reenvía tal cual y la
    // PC es la que valida el contrato. Solo el protocolo del relay (registro,
    // `join` y frames del host) lleva `v`.
    const isPhoneTraffic = ws.atelierRole === 'phone' || (!ws.atelierRole && message.type !== 'register');
    if (!isPhoneTraffic && message.v !== PROTOCOL) {
      closeSocket(ws, 1003, 'protocolo no soportado');
      return;
    }

    /* ---------------- host: registro ---------------- */
    if (message.type === 'register') {
      if (ws.atelierRole) {
        send(ws, { v: PROTOCOL, type: 'error', message: 'ya registrado' });
        return;
      }
      const role = message.role === 'host' ? 'host' : 'phone';
      if (role !== 'host') {
        closeSocket(ws, 1008, 'los teléfonos no se registran: envían hello o join');
        return;
      }
      const presented = String(ws.atelierAuth || '').replace(/^Bearer\s+/i, '');
      const account = presented ? accounts.verifyToken(presented) : null;
      let roomId;
      if (account) {
        roomId = accountRoom(account.id);
        ws.atelierAccount = account.id;
      } else {
        if (!secretMatches(presented)) {
          log('warn', 'registro de host rechazado: credencial inválida');
          closeSocket(ws, 1008, 'credencial inválida');
          return;
        }
        roomId = String(message.room || 'atelier-phone').trim().slice(0, 64) || 'atelier-phone';
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/i.test(roomId)) {
          closeSocket(ws, 1008, 'sala inválida');
          return;
        }
      }
      const room = rooms.get(roomId) || {
        host: null,
        phones: new Map(),
        seq: 0,
        accountId: account?.id || null,
        /** Canales que la PC ya abrió. */
        ready: new Set(),
        /** Frames esperando que la PC abra el canal. */
        pending: new Map(),
      };
      // Se reemplaza un host cuya conexión ya está cerrada (reinicio del
      // estudio, cambio de red): si no, el nuevo registro queda fuera hasta
      // que el relay detecte el socket muerto.
      if (room.host && room.host !== ws && room.host.readyState === WebSocket.OPEN) {
        // Nunca se desplaza a un host con un vivo en curso.
        send(ws, { v: PROTOCOL, type: 'error', message: 'sala ocupada' });
        closeSocket(ws, 1008, 'sala ocupada');
        return;
      }
      room.host = ws;
      room.accountId = account?.id || null;
      rooms.set(roomId, room);
      ws.atelierRoom = roomId;
      ws.atelierRole = 'host';
      clearTimeout(helloTimer);
      send(ws, { v: PROTOCOL, type: 'registered', role, room: roomId, account: account?.id || null });
      log('info', `sala ${roomId}: host conectado${account ? ` (cuenta ${account.id})` : ''}`);
      return;
    }

    /* ---------------- teléfono: entrar a la sala de su cuenta ---------- */
    if (message.type === 'join') {
      if (ws.atelierRole) {
        send(ws, { v: PROTOCOL, type: 'error', message: 'ya registrado' });
        return;
      }
      const account = accounts.verifyToken(String(message.token || ''));
      if (!account) {
        send(ws, { v: PROTOCOL, type: 'error', message: 'cuenta inválida', code: 401 });
        closeSocket(ws, 1008, 'cuenta inválida');
        return;
      }
      const roomId = accountRoom(account.id);
      const room = rooms.get(roomId);
      if (!room || !room.host) {
        send(ws, { v: PROTOCOL, type: 'error', message: 'la PC no está conectada con esa cuenta' });
        closeSocket(ws, 1013, 'host ausente');
        return;
      }
      clearTimeout(helloTimer);
      joinPhoneRoom(ws, roomId, room, account);
      return;
    }

    /* ---------------- teléfonos: cualquier mensaje entra a la sala ------- */
    //
    // El cliente del teléfono habla el protocolo de señalización tal cual (su
    // primer mensaje es `hello` con el código de un solo uso, o `hello` con la
    // cuenta tras `join`). El relay no necesita entenderlo.
    if (ws.atelierRole === 'phone' || (!ws.atelierRole && message.type !== 'frame')) {
      const roomId = ws.atelierRoom || 'atelier-phone';
      const room = rooms.get(roomId);
      if (!room || !room.host) {
        send(ws, { v: PROTOCOL, type: 'error', message: 'la PC no está conectada' });
        closeSocket(ws, 1013, 'host ausente');
        return;
      }
      if (!ws.atelierChannel) {
        if (!joinPhoneRoom(ws, roomId, room)) return;
        clearTimeout(helloTimer);
      }
      if (raw.length > MAX_FRAME_BYTES) {
        closeSocket(ws, 1009, 'frame demasiado grande');
        return;
      }
      if (!room.ready.has(ws.atelierChannel)) {
        // Tope de espera: si la PC no confirma, no se acumula memoria.
        const queue = room.pending.get(ws.atelierChannel) || [];
        if (queue.length >= 32) {
          closeSocket(ws, 1013, 'la PC no responde');
          return;
        }
        queue.push(String(raw));
        room.pending.set(ws.atelierChannel, queue);
        return;
      }
      send(room.host, { v: PROTOCOL, type: 'frame', channel: ws.atelierChannel, data: String(raw) });
      return;
    }

    /* ---------------- la PC confirma que abrió un canal ---------------- */
    if (message.type === 'channel-ready') {
      const channel = String(message.channel || '').slice(0, 64);
      const room = rooms.get(ws.atelierRoom);
      const phone = room?.phones.get(channel);
      if (ws.atelierRole === 'host' && phone && !room.ready.has(channel)) {
        room.ready.add(channel);
        // Se entrega lo que el teléfono mandó mientras la PC abría el canal.
        for (const frame of room.pending.get(channel) || []) {
          send(room.host, { v: PROTOCOL, type: 'frame', channel, data: frame });
        }
        room.pending.delete(channel);
      }
      return;
    }

    /* ---------------- frames del host hacia un teléfono ---------------- */
    if (message.type === 'frame') {
      if (ws.atelierRole !== 'host') {
        closeSocket(ws, 1008, 'no registrado');
        return;
      }
      const data = typeof message.data === 'string' ? message.data : '';
      if (!data || Buffer.byteLength(data, 'utf8') > MAX_FRAME_BYTES) {
        closeSocket(ws, 1009, 'frame demasiado grande');
        return;
      }
      const room = rooms.get(ws.atelierRoom);
      if (!room) return;
      const channel = String(message.channel || '').slice(0, 64);
      const target = room.phones.get(channel);
      if (!target) {
        send(ws, { v: PROTOCOL, type: 'peer-gone', channel });
        return;
      }
      // Al teléfono le llega el frame crudo, como si hablara con la PC directo.
      if (target.readyState === WebSocket.OPEN) {
        try {
          target.send(data);
        } catch {
          /* el cierre llega solo */
        }
      }
      return;
    }

    /* ---------------- cierre explícito de un canal ---------------- */
    if (message.type === 'close') {
      const channel = String(message.channel || '').slice(0, 64);
      if (ws.atelierRole === 'host' && channel) {
        const phone = rooms.get(ws.atelierRoom)?.phones.get(channel);
        if (phone) closeSocket(phone, Number(message.code) || 1000, message.reason || 'cerrado por la PC');
      }
      return;
    }

    send(ws, { v: PROTOCOL, type: 'error', message: `tipo desconocido: ${message.type}` });
  });

  ws.on('close', () => {
    clearTimeout(helloTimer);
    clearInterval(idleTimer);
    detach(ws);
  });
  ws.on('error', () => {
    clearTimeout(helloTimer);
    clearInterval(idleTimer);
    detach(ws);
  });
});

server.listen(port, host, () => {
  const secure = tlsCert && tlsKey;
  log('info', `relay escuchando en ${secure ? 'wss' : 'ws'}://${host}:${port}/relay`);
  log('info', `cuentas en ${dataFile}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log('info', 'cerrando');
    for (const room of rooms.values()) {
      if (room.host) closeSocket(room.host, 1001, 'servidor detenido');
      for (const phone of room.phones.values()) closeSocket(phone, 1001, 'servidor detenido');
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref?.();
  });
}
