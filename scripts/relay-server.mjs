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
 * Uso:
 *   PHONE_RELAY_SECRET=<secreto-largo> node scripts/relay-server.mjs \
 *     [--port 8787] [--host 0.0.0.0] \
 *     [--origin https://atelier-graphics.vercel.app] \
 *     [--tls-cert cert.pem --tls-key key.pem] [--verbose]
 *
 * Producción: detrás de un proxy TLS (nginx/Caddy) o con `--tls-cert`, en una
 * URL `wss://`. Un solo proceso aguanta cientos de teléfonos; el límite real
 * es el ancho de banda del TURN, no el relay.
 *
 * Reglas:
 *  - el host presenta un secreto en la cabecera `authorization: Bearer …`;
 *  - los teléfonos entran sin secreto, pero solo desde el origen permitido;
 *  - un socket lento o un frame grande se descarta en vez de acumular memoria.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

import { WebSocket, WebSocketServer } from 'ws';

const PROTOCOL = 1;
const MAX_FRAME_BYTES = 256 * 1024;
const IDLE_TIMEOUT_MS = 120_000;
const HELLO_TIMEOUT_MS = 10_000;
/** Tope de teléfonos simultáneos por host. */
const MAX_PHONES_PER_ROOM = 12;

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

const createServer = () => {
  const handler = (req, res) => {
    // Endpoint de salud para el balanceador/monitor.
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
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

wss.on('connection', (ws, req) => {
  // Se guarda para el registro del host; nunca se registra en logs.
  ws.atelierAuth = req.headers.authorization || '';
  ws.atelierRoom = null;
  ws.atelierChannel = null;
  ws.atelierRole = null;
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
    // PC es la que valida el contrato. Solo el protocolo del relay (registro y
    // frames del host) lleva `v`.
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
        closeSocket(ws, 1008, 'los teléfonos no se registran: envían hello');
        return;
      }
      const presented = String(ws.atelierAuth || '').replace(/^Bearer\s+/i, '');
      if (!secretMatches(presented)) {
        log('warn', 'registro de host rechazado: secreto inválido');
        closeSocket(ws, 1008, 'secreto inválido');
        return;
      }
      const roomId = String(message.room || 'atelier-phone').trim().slice(0, 64) || 'atelier-phone';
      const room = rooms.get(roomId) || {
        host: null,
        phones: new Map(),
        seq: 0,
        /** Canales que la PC ya abrió. */
        ready: new Set(),
        /** Frames esperando que la PC abra el canal. */
        pending: new Map(),
      };
      if (room.host && room.host !== ws) {
        // Nunca se desplaza a un host con un vivo en curso.
        send(ws, { v: PROTOCOL, type: 'error', message: 'sala ocupada' });
        closeSocket(ws, 1008, 'sala ocupada');
        return;
      }
      room.host = ws;
      rooms.set(roomId, room);
      ws.atelierRoom = roomId;
      ws.atelierRole = 'host';
      clearTimeout(helloTimer);
      send(ws, { v: PROTOCOL, type: 'registered', role, room: roomId });
      log('info', `sala ${roomId}: host conectado`);
      return;
    }

    /* ---------------- teléfonos: cualquier mensaje entra a la sala ------- */
    //
    // El cliente del teléfono habla el protocolo de señalización tal cual (su
    // primer mensaje es `hello` con el código de un solo uso). El relay no
    // necesita entenderlo: al primer mensaje de un socket sin rol le asigna un
    // canal y reenvía el JSON íntegro al host, que valida el código. Así el
    // relay no conoce códigos, ni sesiones, ni el contenido del contrato.
    if (ws.atelierRole === 'phone' || (!ws.atelierRole && message.type !== 'frame')) {
      const room = rooms.get('atelier-phone');
      if (!room || !room.host) {
        send(ws, { v: PROTOCOL, type: 'error', message: 'la PC no está conectada' });
        closeSocket(ws, 1013, 'host ausente');
        return;
      }
      if (!ws.atelierChannel) {
        if (room.phones.size >= MAX_PHONES_PER_ROOM) {
          send(ws, { v: PROTOCOL, type: 'error', message: 'demasiados teléfonos' });
          closeSocket(ws, 1013, 'sala llena');
          return;
        }
        room.seq += 1;
        ws.atelierChannel = `atelier-phone#${room.seq}`;
        ws.atelierRole = 'phone';
        ws.atelierRoom = 'atelier-phone';
        room.phones.set(ws.atelierChannel, ws);
        // El canal queda en cola hasta que la PC confirme que lo abrió: si el
        // primer frame se manda antes, el host no tiene a quién entregarlo y se
        // pierde el `hello` (el teléfono vería "código inválido" con un código
        // que sí es válido). La cola es por canal, no por socket.
        room.pending.set(ws.atelierChannel, []);
        clearTimeout(helloTimer);
        send(room.host, { v: PROTOCOL, type: 'phone-joined', channel: ws.atelierChannel });
        log('info', `sala atelier-phone: ${ws.atelierChannel} entró (${room.phones.size} teléfono/s)`);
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
