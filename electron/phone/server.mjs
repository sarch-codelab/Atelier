/**
 * ATELIER PHONE — servidor de señalización y vinculación.
 *
 * Se ejecuta en el proceso principal de ATELIER (Electron) y solo mientras el
 * operador usa Atelier Field: no es un servicio permanente. Sirve:
 *
 *   GET  /phone          página de referencia para el teléfono (HTTPS/HTTP)
 *   GET  /health         estado del servicio (sin secretos)
 *   GET  /api/pair?c=…   valida un código y devuelve ICE/TURN de la sesión
 *   WS   /signal         señalización WebRTC (el teléfono solo envía hello,
 *                        answer, candidate, stats, ping y bye)
 *
 * El equipo de PC siempre es el oferente WebRTC: el teléfono no crea ofertas.
 * La seguridad vive en los códigos de un solo uso y en la sesión con token;
 * no se reutiliza el token del control remoto ni se expone ninguna otra API.
 *
 * Este módulo no depende de Electron para poder probarlo con `node --test`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

import { WebSocket, WebSocketServer } from 'ws';

import { createAttemptLimiter, shouldCloseAfter } from './attempts.mjs';
import { createRelayBridge } from './relay-bridge.mjs';
import {
  PROTOCOL_VERSION,
  buildPairingUrl,
  createLinkRegistry,
  createPairingRegistry,
  encodePairingToken,
  formatCode,
  maskCode,
  normalizeCode,
  normalizePublicSignalUrl,
  normalizeRoom,
  publicLink,
  resolveLinkState,
  hasTurnServer,
  sanitizeIceServers,
  shouldForwardPgm,
  validateClientMessage,
} from './signaling.mjs';

export const SIGNAL_PATH = '/signal';
export const CLOSE = Object.freeze({
  PROTOCOL: 4400,
  UNAUTHORIZED: 4401,
  EXPIRED: 4403,
  RESUME_FAILED: 4404,
  CAPACITY: 4409,
  REPLACED: 4410,
  SLOW: 4412,
  SHUTDOWN: 1001,
});

const CLOSE_CODES_SAFE = new Set(Object.values(CLOSE));
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
const close = (ws, code, reason) => {
  try {
    ws.close(CLOSE_CODES_SAFE.has(code) ? code : 1000, String(reason || '').slice(0, 100));
  } catch {
    try {
      ws.terminate();
    } catch {
      /* ya cerrado */
    }
  }
};

const safeOrigin = (value) => {
  if (typeof value !== 'string' || !value) return '';
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
};

/**
 * @param {object} options
 * @param {string} [options.host] interfaz de escucha; 0.0.0.0 por defecto
 * @param {number} [options.port] 0 = elegir un puerto libre
 * @param {Array<{url:string}>} [options.iceServers] STUN/TURN base
 * @param {() => Array<object>} [options.iceProvider] ICE con credenciales TURN frescas
 * @param {string[]} [options.extraOrigins] orígenes permitidos además del propio
 * @param {{cert:string,key:string}} [options.tls] PEM para HTTPS/WSS
 * @param {number} [options.pairingTtlMs]
 * @param {number} [options.graceMs]
 * @param {number} [options.maxLinks]
 * @param {(level:string, text:string) => void} [options.logger]
 * @param {(event:object) => void} [options.onEvent]
 * @param {() => number} [options.now]
 */
export class PhoneSignalingServer {
  constructor(options = {}) {
    this.host = options.host || '0.0.0.0';
    this.requestedPort = Number.isFinite(options.port) ? Number(options.port) : 0;
    this.now = options.now || (() => Date.now());
    this.logger = options.logger || (() => {});
    this.onEvent = options.onEvent || (() => {});
    /** Aviso de que se envió una oferta nueva (para integrar con el receptor). */
    this.onOfferSent = typeof options.onOfferSent === 'function' ? options.onOfferSent : null;
    this.tls = options.tls || null;
    /** Si está definido, el WebSocket exige ?rt=<secreto> (proxy público). */
    this.relaySecret = typeof options.relaySecret === 'string' ? options.relaySecret : '';
    /**
     * Detrás de un reverse proxy (nginx, Caddy, túnel) las cabeceras
     * `x-forwarded-*` las escribe el proxy y se pueden confiar. Expuesto
     * directamente, las escribe el cliente: confiarlas permitiría falsificar
     * el host (y con él el origen propio y la IP de los límites).
     */
    this.trustProxy = options.trustProxy === true;
    /** Host canónico para el chequeo de origen (lo usa el despliegue público). */
    this.publicHost = typeof options.publicHost === 'string' ? options.publicHost.trim() : '';
    /**
     * Cuenta de esta PC (`sub` de InfiniHon). Con cuenta, un teléfono que el
     * relay autenticó contra la misma cuenta entra sin código: la cuenta ya
     * lo autorizó y el QR deja de ser el único camino. Vacío = solo código.
     */
    this.accountId = typeof options.accountId === 'string' ? options.accountId.trim() : '';
    this.extraOrigins = new Set(
      (options.extraOrigins || []).map(safeOrigin).filter(Boolean),
    );
    this.pairingTtlMs = options.pairingTtlMs ?? 5 * 60_000;
    this.graceMs = options.graceMs ?? 60_000;
    // Cupo de teléfonos simultáneos por PC. Doce cubre un noticiero con varias
    // cámaras y móviles; el límite real es el ancho de banda de subida.
    this.maxLinks = options.maxLinks ?? 12;
    this.iceServers = Array.isArray(options.iceServers) ? sanitizeIceServers(options.iceServers) : [];
    this.iceProvider = typeof options.iceProvider === 'function' ? options.iceProvider : null;
    this.autoRevokeMs = Math.max(5 * 60_000, this.graceMs * 5);
    this.sweepIntervalMs = options.sweepIntervalMs ?? 2000;
    this.autoTick = options.autoTick !== false;
    /**
     * Relay público opcional. Si viene configurado, la PC abre una conexión
     * saliente y los teléfonos pueden vincularse desde cualquier red (4G, otra
     * WiFi) sin abrir puertos. La señalización viaja por ahí; el video sigue
     * siendo WebRTC (P2P o TURN). Sin esto, todo funciona solo en la LAN.
     */
    // La autenticación del relay es por identidad de instalación (token), no
    // por un secreto dentro del paquete. `secret` queda para desarrollo.
    this.relay =
      options.relay && options.relay.url && (options.relay.identity || options.relay.token || options.relay.secret)
        ? options.relay
        : null;
    this.bridge = null;

    this.httpServer = null;
    this.wss = null;
    this.connections = new Set();
    this.sweeper = null;
    this.heartbeat = null;
    this.startedAt = 0;
    this.port = 0;

    this.pairings = createPairingRegistry({
      now: this.now,
      ttlMs: this.pairingTtlMs,
      maxAttempts: 10,
      ipMaxFailures: 8,
      ipWindowMs: 60_000,
    });
    // Límite por código y por conexión. Ver el encabezado de attempts.mjs:
    // el límite por IP que ya existe no protege por el relay, porque ahí todos
    // los teléfonos comparten la IP del puente.
    this.attempts = createAttemptLimiter({ now: this.now });
    this.connSeq = 0;
    this.links = createLinkRegistry({
      now: this.now,
      graceMs: this.graceMs,
      maxLinks: this.maxLinks,
    });
  }

  /* ---------------------------------------------------------------- */
  /* ciclo de vida                                                     */
  /* ---------------------------------------------------------------- */

  get running() {
    return !!this.httpServer;
  }

  start() {
    if (this.httpServer) {
      return Promise.resolve({ ok: true, port: this.port, secure: !!this.tls });
    }
    return new Promise((resolve) => {
      let server;
      try {
        if (this.tls) {
          const cert = fs.readFileSync(this.tls.cert);
          const key = fs.readFileSync(this.tls.key);
          server = https.createServer({ cert, key }, (req, res) => this.handleHttp(req, res));
        } else {
          server = http.createServer((req, res) => this.handleHttp(req, res));
        }
      } catch (err) {
        const error = `No se pudo leer el certificado TLS: ${String(err.message || err)}`;
        this.logger('error', error);
        return resolve({ ok: false, error });
      }

      const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, clientTracking: false });
      this.wss = wss;

      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
      server.on('error', (err) => {
        this.logger('error', `Servidor Atelier Field: ${String(err.message || err)}`);
      });

      const onListenError = (err) => {
        server.removeListener('listening', onListening);
        this.httpServer = null;
        this.wss = null;
        resolve({ ok: false, error: `No se pudo abrir el puerto: ${String(err.message || err)}` });
      };
      const onListening = () => {
        server.removeListener('error', onListenError);
        this.httpServer = server;
        this.port = server.address().port;
        this.startedAt = this.now();
        if (this.autoTick) {
          this.sweeper = setInterval(() => this.sweep(), this.sweepIntervalMs);
          this.sweeper.unref?.();
          this.heartbeat = setInterval(() => this.checkHeartbeat(), 10_000);
          this.heartbeat.unref?.();
        }
        this.logger('info', `Atelier Field escuchando en el puerto ${this.port}${this.tls ? ' (WSS)' : ''}`);
        this.startBridge();
        resolve({ ok: true, port: this.port, secure: !!this.tls });
      };
      server.once('error', onListenError);
      server.once('listening', onListening);
      try {
        server.listen(this.requestedPort, this.host);
      } catch (err) {
        server.removeListener('listening', onListening);
        this.httpServer = null;
        this.wss = null;
        resolve({ ok: false, error: `No se pudo abrir el puerto: ${String(err.message || err)}` });
      }
    });
  }

  /** Cierra todo: teléfonos, códigos, relay y puerto. */
  async stop(reason = 'servicio detenido') {
    this.stopBridge(reason);
    if (this.sweeper) clearInterval(this.sweeper);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.sweeper = null;
    this.heartbeat = null;
    for (const conn of [...this.connections]) close(conn.ws, CLOSE.SHUTDOWN, reason);
    this.connections.clear();
    for (const link of this.links.list()) {
      if (!link.revoked) this.links.revoke(link, reason);
    }
    const server = this.httpServer;
    this.httpServer = null;
    this.wss?.close();
    this.wss = null;
    if (server) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
        setTimeout(resolve, 1500);
      });
    }
    this.port = 0;
    this.logger('info', 'Atelier Field detenido');
    return { ok: true };
  }

  /* ---------------------------------------------------------------- */
  /* HTTP                                                              */
  /* ---------------------------------------------------------------- */

  isSecureRequest(req) {
    if (this.tls) return true;
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return proto === 'https';
  }

  requestBase(req) {
    const secure = this.isSecureRequest(req);
    if (this.publicHost) return `${secure ? 'https' : 'http'}://${this.publicHost}`;
    const forwarded = this.trustProxy ? req.headers['x-forwarded-host'] : '';
    const host = String(forwarded || req.headers.host || `127.0.0.1:${this.port}`)
      .split(',')[0]
      .trim();
    return `${secure ? 'https' : 'http'}://${host}`;
  }

  signalUrlFor(req) {
    return `${this.requestBase(req).replace(/^http/i, 'ws')}${SIGNAL_PATH}`;
  }

  cors(res, extra = {}) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type');
    res.setHeader('Cache-Control', 'no-store');
    for (const [key, value] of Object.entries(extra)) res.setHeader(key, value);
  }

  sendJson(res, status, body) {
    this.cors(res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.statusCode = status;
    res.end(JSON.stringify(body));
  }

  effectiveIceServers() {
    try {
      if (this.iceProvider) {
        const list = sanitizeIceServers(this.iceProvider());
        if (list.length) return list;
      }
    } catch (err) {
      this.logger('warn', `No se pudieron preparar servidores ICE: ${String(err)}`);
    }
    return this.iceServers;
  }

  handleHttp(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      this.sendJson(res, 400, { ok: false, error: 'Petición inválida' });
      return;
    }
    if (req.method === 'OPTIONS') {
      this.cors(res);
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      this.sendJson(res, 405, { ok: false, error: 'Método no permitido' });
      return;
    }

    if (url.pathname === '/') {
      res.statusCode = 302;
      res.setHeader('Location', '/phone');
      res.end();
      return;
    }

    if (url.pathname === '/health') {
      this.sendJson(res, 200, {
        ok: true,
        service: 'atelier-phone',
        v: PROTOCOL_VERSION,
        secure: this.isSecureRequest(req),
        links: this.links.size(),
        since: this.startedAt,
      });
      return;
    }

    if (url.pathname === '/api/pair') {
      this.handlePairApi(req, res, url);
      return;
    }

    if (url.pathname === '/phone' || url.pathname === '/phone/' || url.pathname === '/phone/index.html') {
      // La página se genera con el cliente de referencia incluido.
      import('./page.mjs')
        .then(({ phonePageHtml }) => {
          this.cors(res);
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Referrer-Policy', 'no-referrer');
          res.statusCode = 200;
          res.end(phonePageHtml());
        })
        .catch((err) => this.sendJson(res, 500, { ok: false, error: `Página no disponible: ${String(err)}` }));
      return;
    }

    this.sendJson(res, 404, { ok: false, error: 'No encontrado' });
  }

  clientIp(req) {
    const forwarded = this.trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
    return forwarded || req.socket?.remoteAddress || '';
  }

  handlePairApi(req, res, url) {
    const ip = this.clientIp(req);
    const status = this.lookupLimiter(ip);
    if (!status.ok) {
      this.sendJson(res, 429, { ok: false, error: 'rate_limited', message: status.message });
      return;
    }
    const code = normalizeCode(url.searchParams.get('c') || '');
    if (code.length !== 8) {
      this.sendJson(res, 400, { ok: false, error: 'bad_code', message: 'Código inválido' });
      return;
    }
    const pairing = this.pairings.peek(code);
    const at = this.now();
    if (!pairing || pairing.cancelledAt || pairing.usedAt || at > pairing.expiresAt) {
      this.sendJson(res, 404, { ok: false, error: 'bad_code', message: 'Código inválido o vencido' });
      return;
    }
    const iceServers = this.effectiveIceServers();
    this.sendJson(res, 200, {
      ok: true,
      v: PROTOCOL_VERSION,
      ws: this.signalUrlFor(req),
      code,
      label: pairing.label,
      expiresAt: pairing.expiresAt,
      iceServers,
      turn: hasTurnServer(iceServers),
    });
  }

  lookupLimiter(ip) {
    if (!ip) return { ok: true };
    const at = this.now();
    if (!this.lookups) this.lookups = new Map();
    let record = this.lookups.get(ip);
    if (!record || at > record.resetAt) {
      record = { count: 0, resetAt: at + 60_000 };
      this.lookups.set(ip, record);
    }
    record.count += 1;
    if (record.count > 40) return { ok: false, message: 'Demasiadas consultas. Espera un minuto.' };
    return { ok: true };
  }

  /* ---------------------------------------------------------------- */
  /* WebSocket                                                         */
  /* ---------------------------------------------------------------- */

  originAllowed(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // clientes nativos y pruebas
    // La app empacada carga desde `file://` y Chromium manda ese origen tal
    // cual (no `null`) en varias versiones. Sin esto, el propio panel de
    // telefonos no podia vincularse consigo mismo en la version instalada.
    if (origin === 'null' || origin === 'file://') return true; // file:// y WebViews locales
    const allowed = safeOrigin(origin);
    if (!allowed) return false;
    const self = safeOrigin(this.requestBase(req));
    if (allowed === self) return true;
    // La app del teléfono (Vercel) y el proxy público se autorizan aparte:
    // nunca se abre a cualquier origen.
    return this.extraOrigins.has(allowed);
  }

  handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== SIGNAL_PATH) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!this.originAllowed(req)) {
      this.logger('warn', `Vinculación rechazada: origen no permitido (${req.headers.origin})`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // El token de relay solo protege la puerta pública (proxy/origen ajeno).
    // La página /phone que sirve esta misma PC entra sin token: comparte
    // origen y la autenticación real sigue siendo el código de un solo uso.
    const selfOrigin = safeOrigin(this.requestBase(req));
    const localOrigin = !!selfOrigin && safeOrigin(req.headers.origin) === selfOrigin;
    if (this.relaySecret && !localOrigin && !safeEqual(url.searchParams.get('rt') || '', this.relaySecret)) {
      this.logger('warn', 'Vinculación rechazada: falta el token de relay');
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, req));
  }

  onConnection(ws, req) {
    const conn = {
      ws,
      id: `c${++this.connSeq}`,
      ip: this.clientIp(req),
      secure: this.isSecureRequest(req),
      linkId: null,
      hello: false,
      alive: true,
      connectedAt: this.now(),
      helloTimer: setTimeout(() => {
        if (!conn.hello) close(ws, CLOSE.UNAUTHORIZED, 'sin hello');
      }, 10_000),
    };
    conn.helloTimer.unref?.();
    this.connections.add(conn);

    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('message', (raw, isBinary) => {
      conn.alive = true;
      if (isBinary) {
        close(ws, CLOSE.PROTOCOL, 'solo JSON de texto');
        return;
      }
      this.handleMessage(conn, raw);
    });
    ws.on('close', () => this.handleClose(conn));
    ws.on('error', () => this.handleClose(conn));
  }

  handleMessage(conn, raw) {
    const parsed = validateClientMessage(String(raw));
    if (!parsed.ok) {
      this.send(conn, { v: PROTOCOL_VERSION, type: 'error', code: parsed.error.code, message: parsed.error.message });
      if (!conn.linkId) close(conn.ws, CLOSE.PROTOCOL, parsed.error.message);
      return;
    }
    const message = parsed.message;

    if (!conn.linkId) {
      if (message.type !== 'hello') {
        close(conn.ws, CLOSE.UNAUTHORIZED, 'primero hello');
        return;
      }
      this.handleHello(conn, message);
      return;
    }

    const link = this.links.get(conn.linkId);
    if (!link || link.revoked) {
      close(conn.ws, CLOSE.RESUME_FAILED, 'sesión cerrada');
      return;
    }
    link.lastSeenAt = this.now();

    switch (message.type) {
      case 'signal': {
        if (message.kind === 'answer') {
          this.onEvent({ type: 'answer', linkId: link.id, pcId: message.pcId, sdp: message.sdp });
          return;
        }
        if (message.kind === 'candidate') {
          this.onEvent({ type: 'candidate', linkId: link.id, pcId: message.pcId, candidate: message.candidate });
          return;
        }
        if (message.kind === 'restart') {
          this.logger('info', `${link.label}: el teléfono pidió reiniciar la conexión`);
          this.onEvent({ type: 'restart-request', linkId: link.id, pcId: message.pcId, reason: message.reason || '' });
          return;
        }
        return;
      }
      case 'stats': {
        this.links.setPhoneStats(link, message.data);
        this.emitLink(link);
        return;
      }
      case 'bye': {
        this.logger('info', `${link.label}: el teléfono cerró la sesión (${message.reason || 'bye'})`);
        this.onEvent({ type: 'bye', linkId: link.id, reason: message.reason || 'bye' });
        this.links.revoke(link, 'el teléfono cerró la sesión');
        this.emitRevoked(link);
        close(conn.ws, 1000, 'bye');
        return;
      }
      case 'ping': {
        this.send(conn, { v: PROTOCOL_VERSION, type: 'pong', id: message.id });
        return;
      }
      default:
        return;
    }
  }

  handleHello(conn, hello) {
    const at = this.now();
    let link = null;

    // La sala que el teléfono trae en el hello (la escribió el QR). Se guarda
    // en la conexión para que el puente del relay sepa si el canal pertenece a
    // esta instalación. Vacía es normal: los QR anteriores no la traían.
    const room = normalizeRoom(hello.room || '');
    if (room) conn.room = room;
    let resumed = false;
    if (hello.resume) {
      const [sessionId, token] = String(hello.resume).split('.');
      link = this.links.verifySession(sessionId || '', token || '');
      if (!link) {
        this.send(conn, {
          v: PROTOCOL_VERSION,
          type: 'error',
          code: 'resume_failed',
          message: 'La sesión venció; vinculá el teléfono otra vez',
        });
        close(conn.ws, CLOSE.RESUME_FAILED, 'sesión vencida');
        return;
      }
      // La sesión ya quedó probada (trae su token), así que esta comprobación
      // no protege el `resume` en sí. Protege otra cosa: que un teléfono con
      // una sesión válida no se reconecte pidiendo **otra** sala. Sería la
      // forma más simple de salir de la sala de tu instalación teniendo ya una
      // credencial. Si el hello no trae sala (QR viejo), no hay nada que
      // comprobar.
      if (room && link.room && room !== link.room) {
        this.send(conn, {
          v: PROTOCOL_VERSION,
          type: 'error',
          code: 'room_mismatch',
          message: 'Ese enlace pertenece a otra sala',
        });
        close(conn.ws, CLOSE.UNAUTHORIZED, 'sala distinta');
        return;
      }
      const occupied = this.links.list().filter((item) => item.id !== link.id && item.ws && !item.revoked);
      if (occupied.length >= this.maxLinks) {
        this.send(conn, {
          v: PROTOCOL_VERSION,
          type: 'error',
          code: 'capacity',
          message: 'ATELIER ya tiene el número máximo de teléfonos',
        });
        close(conn.ws, CLOSE.CAPACITY, 'sin cupo');
        return;
      }
      resumed = true;
      this.logger('info', `${link.label}: reconectado por sesión`);
    } else {
      // Camino de cuenta: el relay verificó el token y avisó por
      // `phone-account`. Se acepta sin código **solo** si el canal lo autenticó
      // el relay para esta misma cuenta; un teléfono que llegue directo por la
      // LAN no tiene esa marca y sigue necesitando el código.
      const verifiedAccount = String(conn.accountRef?.accountVerified || '').trim();
      const byAccount =
        !normalizeCode(hello.code) &&
        !!verifiedAccount &&
        !!this.accountId &&
        verifiedAccount === this.accountId;
      if (byAccount) {
        const active = this.links
          .list()
          .filter((item) => !item.revoked && (item.ws || item.everConnected));
        if (active.length >= this.maxLinks) {
          this.send(conn, {
            v: PROTOCOL_VERSION,
            type: 'error',
            code: 'capacity',
            message: 'ATELIER ya tiene el número máximo de teléfonos',
          });
          close(conn.ws, CLOSE.CAPACITY, 'sin cupo');
          return;
        }
        link = this.links.create({
          label: hello.device?.name ? `Cuenta · ${hello.device.name}` : 'Cuenta',
          peer: hello.device,
          pairingCode: '',
          room,
        });
        link.remote = true;
        link.account = verifiedAccount;
        this.logger(
          'ok',
          `Teléfono vinculado con la cuenta${hello.device?.name ? ` · ${hello.device.name}` : ''}`,
        );
      } else {
      const code = normalizeCode(hello.code);
      const connId = conn.id || 'sin-id';
      // Primero el límite por código y por conexión; después el registro de
      // códigos. Se consulta sin consumir: `fail` cuenta solo los rechazos.
      const permit = this.attempts.check(code, connId);
      if (!permit.ok) {
        this.send(conn, {
          v: PROTOCOL_VERSION,
          type: 'error',
          code: permit.error,
          message: permit.message,
          retryAfterMs: permit.retryAfterMs || 0,
        });
        this.logger('warn', `Vinculación rechazada (${permit.error})`);
        // Un bloqueo por insistencia cierra el socket; un error del usuario no
        // (cerrarlo produce el bucle reconectar-fallar-reconectar).
        if (shouldCloseAfter(permit.error)) close(conn.ws, CLOSE.SLOW, permit.message);
        return;
      }
      const attempt = this.pairings.attempt(hello.code, conn.ip);
      if (!attempt.ok) {
        // Solo se cuentan como fallo los códigos que de verdad no valen. Un
        // código vencido o ya usado es un error del usuario, pero también se
        // cuenta: probar códigos vencidos no debe ser barato.
        if (attempt.error === 'bad_code' || attempt.error === 'code_expired') {
          this.attempts.fail(code, connId);
        }
        this.send(conn, {
          v: PROTOCOL_VERSION,
          type: 'error',
          code: attempt.error,
          message: attempt.message,
          retryAfterMs: attempt.retryAfterMs || 0,
        });
        this.logger('warn', `Vinculación rechazada (${attempt.error})`);
        if (shouldCloseAfter(attempt.error)) close(conn.ws, CLOSE.SLOW, attempt.message);
        return;
      }
      this.attempts.succeed(code, connId);
      const active = this.links
        .list()
        .filter((item) => !item.revoked && (item.ws || item.everConnected));
      if (active.length >= this.maxLinks) {
        this.send(conn, {
          v: PROTOCOL_VERSION,
          type: 'error',
          code: 'capacity',
          message: 'ATELIER ya tiene el número máximo de teléfonos',
        });
        close(conn.ws, CLOSE.CAPACITY, 'sin cupo');
        return;
      }
      link = this.links.create({
        label: attempt.pairing.label || hello.device?.name || 'Teléfono',
        peer: hello.device,
        pairingCode: attempt.pairing.code,
        // Se guarda la sala del hello para poder comprobarla en el resume. Si
        // el QR no traía sala (enlaces anteriores), queda vacía y la
        // comprobación se salta: el enlace sigue funcionando como siempre.
        room,
      });
      // Se recuerda el camino: el operador ve si el teléfono está fuera de la LAN.
      link.remote = !!conn.remote;
      this.logger(
        'ok',
        `Teléfono vinculado con el código ${maskCode(attempt.pairing.code)}${hello.device?.name ? ` · ${hello.device.name}` : ''}`,
      );
      }
    }

    conn.linkId = link.id;
    conn.hello = true;
    clearTimeout(conn.helloTimer);
    this.links.markWs(link, true);
    // Vinculado por señalización: todavía no hay video. El receptor de la PC
    // pasa a «conectando» cuando envía la oferta WebRTC y a «conectado» cuando
    // el RTCPeerConnection lo reporta.
    this.links.setPcState(link, 'esperando', 'vinculado; esperando cámara y micrófono');
    this.send(conn, {
      v: PROTOCOL_VERSION,
      type: 'welcome',
      linkId: link.id,
      sessionId: link.session.id,
      token: link.session.token,
      label: link.label,
      secure: conn.secure,
      iceServers: this.effectiveIceServers(),
      pc: { offerer: 'pc', restart: 'pc', bitrateKbps: 2500, codec: 'h264' },
    });
    this.onEvent({ type: 'peer', link: publicLink(link, at), resumed });
    // El tally no se pierde al reanudar: si la fuente seguía al aire, el
    // teléfono lo vuelve a saber al instante.
    if (resumed && link.pgm.onAir) {
      this.send(conn, {
        v: PROTOCOL_VERSION,
        type: 'pgm',
        onAir: true,
        scene: link.pgm.scene,
        at,
      });
    }
    this.emitLink(link);
  }

  handleClose(conn) {
    if (!conn || conn.closed) return;
    conn.closed = true;
    clearTimeout(conn.helloTimer);
    this.connections.delete(conn);
    if (conn.id && !conn.hello) this.attempts.forget(conn.id);
    if (!conn.linkId) return;
    const link = this.links.get(conn.linkId);
    if (!link || link.revoked) return;
    this.links.markWs(link, false);
    this.links.setPcState(link, 'reconectando', 'se cayó la señalización del teléfono');
    this.logger(
      'warn',
      `${link.label}: se perdió la señalización; se espera ${Math.round(this.graceMs / 1000)}s antes de darlo por desconectado`,
    );
    this.emitLink(link);
  }

  /* ---------------------------------------------------------------- */
  /* API para el proceso principal                                     */
  /* ---------------------------------------------------------------- */

  createPairing({ label = '' } = {}) {
    const pairing = this.pairings.create({ label });
    return {
      code: pairing.code,
      displayCode: formatCode(pairing.code),
      label: pairing.label,
      expiresAt: pairing.expiresAt,
      ttlMs: this.pairingTtlMs,
    };
  }

  cancelPairing(code) {
    return this.pairings.cancel(code);
  }

  /** Token del QR/enlace para un código vigente. */
  pairingToken({ code, label = '', signalUrl = '', appUrl = '' } = {}) {
    const token = encodePairingToken({ ws: signalUrl, code, label });
    return { token, url: buildPairingUrl(appUrl, token) };
  }

  listLinks() {
    const at = this.now();
    return this.links.list().map((link) => {
      resolveLinkState(link, at);
      return publicLink(link, at);
    });
  }

  revoke(linkId, reason = 'el operador desconectó el teléfono') {
    const link = this.links.get(String(linkId));
    if (!link || link.revoked) return false;
    this.links.revoke(link, reason);
    for (const conn of this.connections) {
      if (conn.linkId === link.id) close(conn.ws, 1000, 'desconectado por el operador');
    }
    this.logger('info', `${link.label}: ${reason}`);
    this.emitRevoked(link);
    return true;
  }

  forget(linkId) {
    const link = this.links.get(String(linkId));
    if (!link) return false;
    if (!link.revoked) this.revoke(linkId, 'enlace eliminado');
    this.links.forget(link);
    this.emitLinks();
    return true;
  }

  attach(linkId, attached) {
    const link = this.links.get(String(linkId));
    if (!link) return false;
    this.links.setAttached(link, attached);
    this.emitLink(link);
    return true;
  }

  setPgm(linkId, onAir, scene = '') {
    const link = this.links.get(String(linkId));
    if (!link || link.revoked) return false;
    const conn = [...this.connections].find((item) => item.linkId === link.id);
    const allowed = shouldForwardPgm(link, onAir === true, !!conn && link.ws);
    this.links.setPgm(link, allowed && onAir === true, scene);
    if (conn && link.ws) {
      this.send(conn, {
        v: PROTOCOL_VERSION,
        type: 'pgm',
        onAir: allowed && onAir === true,
        scene: allowed && onAir === true ? String(scene || '').slice(0, 80) : '',
        at: this.now(),
      });
    }
    this.emitLink(link);
    return allowed;
  }

  sendOffer(linkId, pcId, sdp, options = {}) {
    const conn = this.connectionFor(linkId);
    if (!conn) return false;
    const sent = this.send(conn, {
      v: PROTOCOL_VERSION,
      type: 'offer',
      pcId,
      sdp,
      iceRestart: options.iceRestart === true,
      at: this.now(),
    });
    if (sent) {
      this.links.setPcState(this.links.get(linkId), 'conectando', 'oferta WebRTC enviada');
      this.onOfferSent?.({ linkId, pcId, sdp, iceRestart: options.iceRestart === true });
    }
    return sent;
  }

  sendCandidate(linkId, pcId, candidate) {
    const conn = this.connectionFor(linkId);
    if (!conn) return false;
    return this.send(conn, { v: PROTOCOL_VERSION, type: 'candidate', pcId, candidate, at: this.now() });
  }

  requestRestart(linkId, reason = 'reconexión') {
    const conn = this.connectionFor(linkId);
    if (!conn) return false;
    return this.send(conn, { v: PROTOCOL_VERSION, type: 'restart', reason, at: this.now() });
  }

  setPcState(linkId, state, detail = '') {
    const link = this.links.get(String(linkId));
    if (!link) return false;
    this.links.setPcState(link, state, detail);
    this.emitLink(link);
    return true;
  }

  setMetrics(linkId, metrics) {
    const link = this.links.get(String(linkId));
    if (!link) return false;
    this.links.setMetrics(link, metrics);
    this.emitLink(link);
    return true;
  }

  sweep() {
    const at = this.now();
    for (const link of this.links.list()) {
      const before = link.state;
      const state = resolveLinkState(link, at);
      if (state !== before) {
        link.state = state;
        link.stateSince = at;
        this.emitLink(link);
      }
      if (link.revoked) continue;
      const stale = !link.ws && link.everConnected && at - link.lastSeenAt > this.autoRevokeMs;
      if (stale) {
        this.logger('warn', `${link.label}: se desconectó hace demasiado; se libera el cupo`);
        this.links.revoke(link, 'sin respuesta del teléfono');
        this.emitRevoked(link);
      }
    }
  }

  checkHeartbeat() {
    for (const conn of [...this.connections]) {
      if (!conn.alive) {
        try {
          conn.ws.terminate();
        } catch {
          /* ya cerrado */
        }
        this.handleClose(conn);
        continue;
      }
      conn.alive = false;
      try {
        conn.ws.ping();
      } catch {
        /* se cerrará solo */
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* utilidades                                                        */
  /* ---------------------------------------------------------------- */

  connectionFor(linkId) {
    for (const conn of this.connections) {
      if (conn.linkId === String(linkId)) return conn;
    }
    return null;
  }

  send(conn, payload) {
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    try {
      conn.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  emitLink(link) {
    if (!link) return;
    const at = this.now();
    resolveLinkState(link, at);
    this.onEvent({ type: 'link', link: publicLink(link, at) });
  }

  emitLinks() {
    this.onEvent({ type: 'links', links: this.listLinks() });
  }

  emitRevoked(link) {
    this.onEvent({ type: 'revoked', linkId: link.id, link: publicLink(link, this.now()) });
    this.emitLinks();
  }

  /* ---------------------------------------------------------------- */
  /* Relay público (teléfonos fuera de la LAN)                         */
  /* ---------------------------------------------------------------- */

  /**
   * Abre el túnel saliente hacia el relay. Es lo que permite que un teléfono
   * en 4G vincule sin abrir puertos. Si falla, la LAN sigue funcionando.
   */
  /**
   * Cambia la cuenta sin reiniciar el servidor.
   *
   * Se usa al iniciar o cerrar sesión con teléfonos ya vinculados: reiniciar
   * para que el relay viera la cuenta nueva cortaría la señalización y el
   * video de quien está en vivo. Acá solo cambia la marca que autoriza el
   * `hello` sin código y se rehace el registro del túnel.
   */
  setAccount({ accountId = '', accountToken = '' } = {}) {
    this.accountId = String(accountId || '').trim();
    if (!this.relay) return this.bridgeStatus();
    this.relay.accountToken = String(accountToken || '');
    this.bridge?.setAccountToken?.(this.relay.accountToken);
    return this.bridgeStatus();
  }

  startBridge() {
    if (this.bridge || !this.relay) return this.bridgeStatus();
    this.bridge = createRelayBridge({
      url: this.relay.url,
      token: this.relay.token || '',
      identity: this.relay.identity || null,
      secret: this.relay.secret || '',
      room: this.relay.room,
      logger: this.logger,
      // El token de la instalación se persiste en la identidad; así el próximo
      // arranque no pide otro y no depende de que el relay esté disponible.
      onToken: (issued, expiresAt) => this.relay.identity?.setToken?.(issued, expiresAt),
      // Cuenta del operador: el relay la valida y asocia la sala a ella, para
      // que el teléfono encuentre esta PC sin QR. Sin sesión queda vacío.
      // Función, no valor: el login puede cambiar la cuenta sin reiniciar.
      accountToken: () => this.relay?.accountToken || '',
      studioName: this.relay.studioName || '',
      onRemoteOpen: (remote) => this.attachRemote(remote),
    });
    this.bridge.start();
    return this.bridgeStatus();
  }

  stopBridge(reason = 'servicio detenido') {
    if (!this.bridge) return;
    this.bridge.stop(reason);
    this.bridge = null;
  }

  /**
   * Registra un teléfono que llegó por el relay como una conexión más.
   *
   * El `RelaySocket` ya se comporta como un WebSocket (emite `message` y
   * `close`), así que acá solo se replica el envoltorio de `onConnection`:
   * mismo temporizador de hello, mismo manejo de mensajes y de cierre. Nada del
   * resto del servidor distingue una conexión remota de una local, y eso
   * incluye los límites por IP y el cierre por inactividad.
   */
  attachRemote(remote) {
    // Cada conexión remota llega por un canal del relay. La PC ya validó que
    // ese canal sea de su sala (el relay lo asigna por instalación), así que
    // un teléfono de otro cliente nunca llega hasta acá.
    const conn = {
      ws: remote.ws,
      id: `c${++this.connSeq}`,
      // Sin IP real: todos los remotos comparten la puerta del relay. Por eso
      // el límite por IP no sirve en este camino (ver attempts.mjs); lo que
      // limita son el código y la conexión.
      ip: remote.ip || 'relay',
      secure: true,
      linkId: null,
      hello: false,
      alive: true,
      connectedAt: this.now(),
      remote: true,
      channel: remote.channel || '',
      // Se lee en vivo: el relay puede avisar la cuenta después de abrir el
      // canal, y el `hello` llega justo después de ese aviso.
      accountRef: remote,
      helloTimer: setTimeout(() => {
        if (!conn.hello) close(remote.ws, CLOSE.UNAUTHORIZED, 'sin hello');
      }, 10_000),
    };
    conn.helloTimer.unref?.();
    this.connections.add(conn);

    remote.ws.on('message', (data) => {
      conn.alive = true;
      this.handleMessage(conn, data);
    });
    remote.ws.on('close', () => this.handleClose(conn));
    remote.ws.on('error', () => this.handleClose(conn));
    this.logger('info', 'Atelier Field: teléfono remoto listo para vincularse');
    return conn;
  }

  /** Estado del túnel, para la interfaz (sin exponer el secreto). */
  bridgeStatus() {
    if (!this.relay) return { enabled: false };
    if (!this.bridge) return { enabled: false, url: this.relay.url };
    return this.bridge.status();
  }

  /** Estado completo para la interfaz (sin tokens). */
  status() {
    return {
      running: this.running,
      port: this.port || null,
      secure: !!this.tls,
      host: this.host,
      startedAt: this.startedAt,
      links: this.listLinks(),
      pairings: this.pairings.size(),
      origin: this.extraOrigins.size ? [...this.extraOrigins] : [],
      relay: this.bridgeStatus(),
    };
  }
}

export { normalizePublicSignalUrl };
