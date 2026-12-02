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
 * Autenticación (sin secretos en el .exe):
 *  1. Cada instalación pide un token al relay con un desafío firmado:
 *       register.challenge → relay verifica la firma de la clave pública del
 *       producto y devuelve un token de esa instalación (sala propia).
 *     El .exe solo lleva la CLAVE PÚBLICA: no sirve para suplantar a nadie.
 *  2. Ese token se guarda en la máquina y se presenta en cada conexión
 *     (`authorization: Bearer`). No viaja al teléfono ni puede extraerse del
 *     instalador.
 *  3. Cada instalación tiene su propia sala (`inst-<hash>`): dos noticieros
 *     nunca se cruzan, y un host no puede entrar a la sala de otro.
 *  4. Los teléfonos no se autentican en el relay: su acceso lo decide la PC,
 *     que es la dueña de la sesión y del código de un solo uso.
 *  El antiguo secreto compartido (`PHONE_RELAY_SECRET`) sigue aceptándose solo
 *  para desarrollo y pruebas.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

import { WebSocket, WebSocketServer } from 'ws';

import { createIdentitySurface, readGateFlags } from '../relay/relay/identity.mjs';
import { createAccountVerifier } from '../relay/account/tokens.mjs';

const PROTOCOL = 1;
const MAX_FRAME_BYTES = 256 * 1024;
const IDLE_TIMEOUT_MS = 120_000;
const HELLO_TIMEOUT_MS = 10_000;
/** Tope de teléfonos simultáneos por host. */
const MAX_PHONES_PER_ROOM = 12;
/** Vida del token de una instalación (se renueva sola sin intervención). */
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Un desafío sin usar se descarta a los 2 minutos. */
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
/** Tope de tokens en memoria (más allá, se limpian los vencidos). */
const MAX_TOKENS = 5000;
/** Evita que con el desafío en la mano se pueda firmar en bucle. */
const CHALLENGE_GLOBAL_PER_MIN = 120;
const CHALLENGE_PER_IP_PER_MIN = 20;
/** Alto de la sala pública de desarrollo (modo secreto compartido). */
const DEFAULT_ROOM = 'atelier-phone';
/** Códigos de cierre de la compuerta, para no duplicar números. */
const CLOSE_GATE_UNAUTHORIZED = 4401;
const CLOSE_GATE_VIOLATION = 1008;

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const port = Number(value('port', process.env.PHONE_RELAY_PORT || process.env.PORT || '8787')) || 8787;
const host = value('host', '0.0.0.0');
const tlsCert = value('tls-cert', '');
const tlsKey = value('tls-key', '');
const verbose = flag('verbose');
const STATE_FILE = value('state-file', process.env.PHONE_RELAY_STATE || '');
/**
 * TURN de la infraestructura. Sus credenciales NO viajan en el instalador:
 * la PC las pide acá y el relay las firma con el secreto compartido de coturn,
 * que nunca sale del servidor. El teléfono recibe usuario+contraseña de vida
 * corta, como corresponde.
 */
const TURN_URLS = String(process.env.PHONE_TURN_URLS || value('turn-urls', ''))
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
const TURN_SECRET = String(process.env.PHONE_TURN_SECRET || value('turn-secret', ''));
const TURN_TTL_SECONDS = Math.min(86_400, Math.max(60, Number(value('turn-ttl', '3600')) || 3600));
const originList = String(
  value('origin', process.env.PHONE_ALLOWED_ORIGINS || 'https://atelier-graphics.vercel.app'),
)
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

/** El secreto se compara en tiempo constante y nunca se registra en logs. */
/**
 * Secreto compartido SOLO para desarrollo y pruebas. En producción no existe:
 * las instalaciones se autentican con su propio token. Si está definido y es
 * corto, es un error de configuración; si no está, el relay funciona con el
 * registro por clave pública.
 */
const secret = String(process.env.PHONE_RELAY_SECRET || value('secret', ''));

if (secret && secret.length < 24) {
  console.error('PHONE_RELAY_SECRET debe tener al menos 24 caracteres.');
  process.exit(1);
}

/**
 * Instalaciones registradas y desafíos pendientes.
 *
 * Un token se guarda como hash: si alguien lee el archivo de estado del relay
 * no obtiene credenciales usables. `installId` sale de la clave pública de la
 * instalación, así que no identifica a la persona: es un id opaco y estable.
 */
const tokens = new Map(); // sha256(token) → { installId, expiresAt, createdAt }
const challenges = new Map(); // nonce → { at, used }
let challengeLog = []; // timestamps de desafíos emitidos (límite global)

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

const pruneTokens = (at = Date.now()) => {
  for (const [hash, record] of tokens) {
    if (record.expiresAt <= at) tokens.delete(hash);
  }
  // Si igual crece demasiado, se van los más viejos.
  if (tokens.size > MAX_TOKENS) {
    const ordered = [...tokens.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [hash] of ordered.slice(0, tokens.size - MAX_TOKENS)) tokens.delete(hash);
  }
};

const loadTokens = () => {
  if (!STATE_FILE) return;
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const at = Date.now();
    for (const [hash, record] of Object.entries(raw.tokens || {})) {
      if (record && record.expiresAt > at && typeof record.installId === 'string') {
        tokens.set(hash, record);
      }
    }
    log('info', `estado cargado: ${tokens.size} instalación/es`);
  } catch (error) {
    if (error?.code !== 'ENOENT') log('warn', `no se pudo leer el estado: ${error?.message || error}`);
  }
};

const saveTokens = () => {
  if (!STATE_FILE) return;
  try {
    pruneTokens();
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const out = { v: 1, tokens: Object.fromEntries(tokens) };
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch (error) {
    log('warn', `no se pudo guardar el estado: ${error?.message || error}`);
  }
};

/**
 * Verifica que quien pide el token posee la clave privada de la instalación.
 *
 * Por qué esto y no un secreto de producto dentro del .exe: cualquier secreto
 * que viaje en el instalador se puede extraer, y uno compartido sirve para
 * suplantar a TODOS los clientes. En cambio, la clave privada de la instalación
 * se genera en la máquina y nunca sale de ella. El relay comprueba la firma del
 * desafío y emite un token atado a esa clave.
 *
 * Lo que esto garantiza: robar el .exe no da acceso, robar un token no permite
 * renovarlo, y la sala de cada uno sale de su clave pública (nadie entra a la
 * sala de otro). Lo que NO garantiza: que la instalación sea legítima. Por eso
 * hay límites de registro por IP; el abuso posible es ocupar ancho de banda.
 *
 * Formato: { type:'register', role:'host', v:1,
 *            installKey: <32 bytes b64>, challenge: <nonce>,
 *            signature: <Ed25519(nonce)> }
 */
const verifyInstallation = ({ installKey, challenge, signature }) => {
  let installPublic;
  let challengeBytes;
  let sig;
  try {
    installPublic = Buffer.from(String(installKey || ''), 'base64');
    challengeBytes = Buffer.from(String(challenge || ''), 'base64url');
    sig = Buffer.from(String(signature || ''), 'base64');
  } catch {
    return { ok: false, code: 'bad-encoding' };
  }
  if (installPublic.length !== 32 || !challengeBytes.length || sig.length !== 64) {
    return { ok: false, code: 'bad-key' };
  }

  // ¿El desafío es uno que emitió este relay y todavía no se usó?
  const pending = challenges.get(String(challenge || ''));
  if (!pending || pending.used || Date.now() - pending.at > CHALLENGE_TTL_MS) {
    return { ok: false, code: 'bad-challenge' };
  }
  pending.used = true;
  challenges.delete(String(challenge));

  // ¿Lo firmó la clave privada que corresponde a esa clave pública?
  let valid = false;
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), installPublic]),
      format: 'der',
      type: 'spki',
    });
    valid = crypto.verify(null, challengeBytes, key, sig);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, code: 'bad-signature' };

  // Id estable y opaco: sale de la clave pública, no de la persona.
  const installId = `inst-${crypto.createHash('sha256').update(installPublic).digest('hex').slice(0, 24)}`;
  return { ok: true, installId };
};

const issueChallenge = (ip) => {
  const at = Date.now();
  challengeLog = challengeLog.filter((when) => at - when < 60_000);
  if (challengeLog.length >= CHALLENGE_GLOBAL_PER_MIN) return null;
  const perIp = challengeLog.filter((entry) => entry.ip === ip).length;
  if (perIp >= CHALLENGE_PER_IP_PER_MIN) return null;
  const nonce = crypto.randomBytes(24).toString('base64url');
  challenges.set(nonce, { at, used: false });
  challengeLog.push({ at, ip });
  // Limpieza de desafíos viejos.
  for (const [key, record] of challenges) {
    if (at - record.at > CHALLENGE_TTL_MS) challenges.delete(key);
  }
  return nonce;
};

const issueToken = (installId) => {
  const token = crypto.randomBytes(32).toString('base64url');
  const record = { installId, createdAt: Date.now(), expiresAt: Date.now() + TOKEN_TTL_MS };
  tokens.set(hashToken(token), record);
  pruneTokens();
  saveTokens();
  return { token, expiresAt: record.expiresAt };
};

/** Resuelve el `authorization: Bearer …` a una instalación (o al modo dev). */
const authenticateHost = (presented) => {
  const value = String(presented || '').replace(/^Bearer\s+/i, '');
  if (!value) return { ok: false, code: 'no-token' };
  // Modo desarrollo/pruebas: secreto compartido.
  if (secret && secretMatches(value)) return { ok: true, installId: DEFAULT_ROOM, dev: true };
  const record = tokens.get(hashToken(value));
  if (!record) return { ok: false, code: 'bad-token' };
  if (record.expiresAt <= Date.now()) {
    tokens.delete(hashToken(value));
    saveTokens();
    return { ok: false, code: 'expired' };
  }
  return { ok: true, installId: record.installId, dev: false };
};

const log = (level, message) => {
  if (level !== 'info' || verbose) console.log(`[relay] ${message}`);
};

/**
 * El código con el que la compuerta cerró el socket. La compuerta guarda el
 * motivo, no el código; para no exponer su estado interno, se deriva del
 * motivo. Un socket que llegó hasta acá está cerrado por ticket o por flood.
 */
const lastGateCode = (gate) => (/flood/i.test(gate.closedReason || '') ? 4409 : CLOSE_GATE_UNAUTHORIZED);

const safeOrigin = (raw) => {
  try {
    return new URL(raw).origin;
  } catch {
    return '';
  }
};

const allowedOrigins = new Set(originList.map(safeOrigin).filter(Boolean));

/**
 * Compuerta de cuentas (Atelier Studio). **Apagada por defecto.**
 *
 * Con la bandera apagada, `identity.enabled` es `false` y este módulo no
 * interviene en nada: el relay se comporta como antes de existir el archivo.
 * Con ella encendida, los sockets que **presentan ticket** pasan por la
 * compuerta; los que no, siguen el camino de siempre (Field todavía no manda
 * la trama `auth`, y no debe quedar bloqueado por encender una bandera).
 *
 * Ver `relay/relay/identity.mjs` para la política completa.
 */
/**
 * Sockets vivos por id, para que la compuerta pueda cerrar el **socket real**
 * cuando vence el plazo o detecta abuso. La compuerta vive en un módulo sin
 * sockets; esta tabla es el puente, y se limpia en `close`.
 */
const liveSockets = new Map(); // socketId → ws

const gateFlags = readGateFlags({ env: process.env, args });
const identity = createIdentitySurface({
  enabled: gateFlags.enabled,
  urlTicket: gateFlags.urlTicket,
  devTicketEndpoint: gateFlags.devTicketEndpoint,
  devAllowedStudios: gateFlags.devAllowedStudios,
  authResponse: gateFlags.authResponse,
  trustedProxies: gateFlags.trustedProxies,
  log,
  onKick: (socketId, code, reason) => {
    const ws = liveSockets.get(socketId);
    if (!ws) return;
    closeSocket(ws, code, reason);
  },
});
if (gateFlags.enabled) {
  log(
    'info',
    `compuerta de cuentas activa${gateFlags.urlTicket ? ' (ticket por URL: SÍ, solo depuración)' : ' (solo primera trama)'}`,
  );
}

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
  forgetStudio(ws);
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

/**
 * Cuentas: qué Studio está en línea para cada cuenta.
 *
 * `accountId → { room, ws, name, at }`. La sala la fija el relay (sale de la
 * identidad de la instalación); la cuenta sólo dice **a quién** hay que mandar
 * el teléfono. Se borra al caerse el host: sin PC conectada no hay nada que
 * ofrecer, y no se guarda nada en disco.
 */
const studiosByAccount = new Map();

/** Emisor de las cuentas. Vacío = camino por cuenta apagado. */
const ACCOUNT_ISSUER = String(process.env.ATELIER_ACCOUNT_ISSUER || value('account-issuer', '')).replace(/\/+$/, '');
const ACCOUNT_AUDIENCE = String(process.env.ATELIER_ACCOUNT_AUDIENCE || value('account-audience', 'authenticated'));
/** JWKS en línea (JSON) o ruta a un archivo con el JSON. Ausente = discovery. */
const ACCOUNT_JWKS = String(process.env.ATELIER_ACCOUNT_JWKS || value('account-jwks', ''));
/** URL pública del relay, para la respuesta de `/studios`. */
const PUBLIC_RELAY_URL = String(process.env.ATELIER_PUBLIC_RELAY_URL || value('public-url', ''));

const readAccountJwks = () => {
  if (!ACCOUNT_JWKS) return null;
  try {
    return JSON.parse(ACCOUNT_JWKS);
  } catch {
    try {
      return JSON.parse(fs.readFileSync(ACCOUNT_JWKS, 'utf8'));
    } catch {
      log('warn', 'cuentas: el JWKS configurado no se pudo leer');
      return null;
    }
  }
};

const accountVerifier = createAccountVerifier({
  issuer: ACCOUNT_ISSUER,
  audience: ACCOUNT_AUDIENCE,
  jwks: readAccountJwks(),
  log,
});

if (accountVerifier.enabled) {
  log(
    'info',
    `cuentas activas: ${accountVerifier.issuer} (audiencia ${accountVerifier.audience.join(', ') || '—'})`,
  );
}

/** URL del relay que se le ofrece al teléfono (sin credenciales). */
const relayUrlFor = (req) => {
  if (PUBLIC_RELAY_URL) return PUBLIC_RELAY_URL;
  const hostHeader = String(req.headers.host || '');
  if (!hostHeader) return '';
  return `${tlsCert && tlsKey ? 'wss' : 'ws'}://${hostHeader}/relay`;
};

/**
 * Saca de la lista el host que se va. El Studio tiene dos hosts: el de las
 * cámaras y el del control remoto, en salas distintas. La cuenta desaparece
 * solo cuando no queda ninguno.
 */
const forgetStudio = (ws) => {
  for (const [accountId, studio] of studiosByAccount) {
    if (studio.ws === ws) studio.ws = null;
    if (studio.remoteWs === ws) studio.remoteWs = null;
    if (!studio.ws && !studio.remoteWs) {
      studiosByAccount.delete(accountId);
      log('info', `cuenta: Studio fuera de línea (sala ${studio.room})`);
    }
  }
};

const createServer = () => {
  const handler = (req, res) => {
    // Endpoint de salud para el balanceador/monitor.
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, turn: !!(TURN_SECRET && TURN_URLS.length) }));
      return;
    }
    // `/turn` y `/atelier/ticket` los resuelve `handleHttp`, que es quien
    // conoce las banderas y la autenticación.
    if (
      req.url === '/turn' ||
      req.url?.startsWith('/turn?') ||
      req.url === '/atelier/ticket' ||
      req.url?.startsWith('/atelier/ticket?') ||
      req.url === '/studios' ||
      req.url?.startsWith('/studios?')
    ) {
      server.emit('relayHttp', req, res);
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
let socketSeq = 0;

/**
 * Credenciales TURN temporales (coturn REST: usuario `<vence>:<nombre>` firmado
 * con HMAC-SHA1). Solo se entregan a un host autenticado, y viven una hora: si
 * alguien las captura, no sirven para siempre ni para otro.
 */
const turnCredentials = (installId) => {
  if (!TURN_SECRET || !TURN_URLS.length) return null;
  const expiry = Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS;
  const username = `${expiry}:${installId}`;
  const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
  return {
    v: 1,
    expiresAt: expiry * 1000,
    urls: TURN_URLS,
    username,
    credential,
  };
};

const handleHttp = async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');

  /**
   * `GET /studios`: el teléfono pregunta, con el access token de su cuenta, si
   * el Studio de esa cuenta está en línea y dónde entrar. Es lo que reemplaza
   * el QR: la cuenta ya lo autoriza y el relay resuelve la sala.
   *
   * La sala **no** se elige acá: sale del host que presentó el mismo token al
   * registrarse. Si el token no valida, no hay lista.
   */
  if (url.pathname === '/studios') {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization');
    res.setHeader('cache-control', 'no-store');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (!accountVerifier.enabled) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'cuentas no configuradas' }));
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'método no permitido' }));
      return;
    }
    const verified = await accountVerifier.verify(req.headers.authorization);
    if (!verified.ok) {
      log('warn', `consulta de studios rechazada (${verified.error})`);
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'cuenta no válida' }));
      return;
    }
    const studio = studiosByAccount.get(verified.accountId);
    const online = !!studio && studio.ws && studio.ws.readyState === WebSocket.OPEN;
    const remoteOnline = !!studio && !!studio.remoteWs && studio.remoteWs.readyState === WebSocket.OPEN;
    const room = studio ? studio.room : '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        online,
        ws: online || remoteOnline ? relayUrlFor(req) : '',
        room,
        remoteOnline,
        phones: online ? rooms.get(room)?.phones.size || 0 : 0,
        account: { id: verified.accountId, email: verified.email || '' },
      }),
    );
    return;
  }
  if (url.pathname === '/turn') {
    // El token va en la cabecera, nunca en la URL (no queda en registros).
    const auth = authenticateHost(req.headers.authorization);
    if (!auth.ok) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: auth.code }));
      return;
    }
    const turn = turnCredentials(auth.installId);
    if (!turn) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'turn no configurado' }));
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization',
    });
    res.end(JSON.stringify({ ok: true, turn }));
    log('info', `credenciales TURN emitidas (${auth.installId})`);
    return;
  }
  /**
   * `POST /atelier/ticket`: emite un ticket de cuentas.
   *
   * **Estado: provisional.** Hoy se autentica con el secreto de desarrollo
   * (`PHONE_RELAY_SECRET`), que este relay ya acepta como acceso total en modo
   * desarrollo. No es una vía nueva de privilegio: es el mismo secreto, en la
   * misma superficie. Cuando exista la integración con InfiniHon, el cuerpo de
   * este handler cambia `authenticateHost()` por la validación del access token
   * con `relay/account/verify.mjs` y la consulta de correo con
   * `relay/account/policy.mjs`. **No** está hecho, y no se presenta como hecho.
   *
   * Responde `{ticket, connectionNonce, expiresIn}`. El nonce es obligatorio:
   * lo genera el relay y el cliente debe devolverlo en la primera trama, o el
   * ticket no le sirve a nadie que solo haya leído la URL del handshake.
   */
  if (url.pathname === '/atelier/ticket' && req.method === 'POST') {
    // Doble bandera a propósito: la compuerta encendida no basta. Este endpoint
    // es provisional (secreto de desarrollo, no access token) y no debe existir
    // en producción por olvido.
    if (!gateFlags.enabled || !gateFlags.devTicketEndpoint) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'endpoint provisional apagado' }));
      return;
    }
    const auth = authenticateHost(req.headers.authorization);
    if (!auth.ok) {
      res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: auth.code }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4_096) req.destroy();
    });
    req.on('end', () => {
      let payload = {};
      try {
        payload = body ? JSON.parse(body) : {};
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'JSON inválido' }));
        return;
      }
      try {
        // La cuenta **no** la elige el cliente: sale de quien se autenticó. En
        // modo desarrollo es la cuenta del secreto; un `accountId` en el cuerpo
        // se ignora a propósito.
        const accountId = auth.dev ? 'dev' : auth.installId;
        const studioId = String(payload.studioId || '');
        if (!identity.canUseStudio(accountId, studioId)) {
          res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'studio no autorizado para esta cuenta' }));
          log('warn', 'ticket rechazado: studio no autorizado');
          return;
        }
        const issued = identity.mintTicket({
          accountId,
          studioId,
          deviceId: String(payload.deviceId || ''),
          sessionId: String(payload.sessionId || ''),
        });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ...issued }));
        log('info', 'ticket de cuentas emitido (modo desarrollo)');
      } catch (error) {
        // El almacén rechaza un ticket sin Studio, y nunca sin nonce.
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(error.message || error) }));
      }
    });
    return;
  }

  server.emit('relayHttp', req, res);
};

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    socket.destroy();
    return;
  }
  const isAccountPath = url.pathname === '/account';
  // `/account` solo existe con la compuerta encendida. Apagada, la ruta no
  // está: menos superficie, y nada nuevo que pueda romperse sin querer.
  if (isAccountPath && !identity.enabled) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!isAccountPath && url.pathname !== '/relay' && url.pathname !== '/signal') {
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
  // Compuerta de cuentas: solo si la bandera está encendida **y** el socket
  // trae ticket. Sin ticket, camino de siempre.
  let admitted = null;
  if (identity.enabled) {
    const socketId = `s${++socketSeq}`;
    req.atelierSocketId = socketId;
    admitted = identity.admit(req, socketId);
    if (admitted?.reject) {
      log('warn', `compuerta rechazó el socket (${admitted.reason})`);
      socket.write(`HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (admitted?.gate) ws.atelierGate = admitted.gate;
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws, req) => {
  // Compuerta de cuentas (si la bandera estaba encendida y hubo ticket). A
  // partir de acá, **todo** mensaje pasa por ella antes de tocar el relay: si
  // el socket no está autenticado, la compuerta descarta el mensaje y cuenta;
  // no hay señalización, ni `register`, ni `hello` antes del canje.
  ws.atelierGate = ws.atelierGate || null;
  ws.atelierSocketId = req.atelierSocketId || '';
  if (ws.atelierSocketId) liveSockets.set(ws.atelierSocketId, ws);
  // Se guarda para el registro del host; nunca se registra en logs.
  ws.atelierAuth = req.headers.authorization || '';
  ws.atelierIp = String(req.socket?.remoteAddress || '');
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

  ws.on('message', async (raw, isBinary) => {
    ws.atelierAlive = true;
    // Con compuerta: nada se procesa sin identidad. El mensaje se descarta o
    // se cierra el socket según la compuerta; nunca llega al resto.
    if (ws.atelierGate) {
      if (isBinary) {
        ws.atelierGate.close(CLOSE_GATE_VIOLATION, 'binario antes de autenticar');
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        ws.atelierGate.close(CLOSE_GATE_VIOLATION, 'JSON inválido antes de autenticar');
        return;
      }
      const decision = ws.atelierGate.handle(parsed);
      if (!decision.ok) {
        // 'autenticado' = la trama `auth` hizo su trabajo; el resto se
        // descarta (no se reenvía) y los mensajes siguientes ya pasan.
        if (decision.reason === 'autenticado') {
          ws.atelierAccount = ws.atelierGate.identity;
          // Una sola confirmación, y solo si la bandera la pide. No viaja ni el
          // ticket ni el nonce ni nada que el cliente haya podido elegir.
          if (identity.authResponse) send(ws, identity.authenticatedMessage());
          return;
        }
        if (decision.reason === 'cerrado' || decision.reason === 'flood' || decision.reason === 'ticket') {
          const code = ws.atelierGate.closed ? lastGateCode(ws.atelierGate) : CLOSE_GATE_UNAUTHORIZED;
          closeSocket(ws, code, 'compuerta: ' + decision.reason);
        }
        return;
      }
      raw = JSON.stringify(decision.message);
    }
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

    /* ---------------- instalaciones: desafío y token ---------------- */
    //
    // El .exe no lleva secretos: pide un desafío, lo firma con la clave que
    // sembró al instalarse y recibe un token propio. El relay no guarda el
    // token, solo su hash.
    if (message.type === 'register' && message.role === 'challenge') {
      const nonce = issueChallenge(ws.atelierIp || '');
      if (!nonce) {
        send(ws, { v: PROTOCOL, type: 'error', message: 'demasiados registros; esperá un momento' });
        closeSocket(ws, 1008, 'límite de registros');
        return;
      }
      send(ws, { v: PROTOCOL, type: 'challenge', nonce });
      return;
    }

    /* ---------------- teléfono: entrar con la cuenta ---------------- */
    //
    // Field manda `{v:1, type:'join', token}` con el access token de su cuenta.
    // El relay lo verifica contra el emisor y lo manda a la sala del Studio de
    // esa cuenta: es el camino sin QR. Después sigue el protocolo de siempre
    // (`hello`), que atiende la PC.
    //
    // La sala **no** la pide el teléfono: sale del host que presentó el mismo
    // token. Un `room` en el mensaje se ignora.
    if (message.type === 'join') {
      if (!accountVerifier.enabled) {
        send(ws, {
          v: PROTOCOL,
          type: 'error',
          code: 'accounts_off',
          message: 'el relay no tiene cuentas configuradas',
        });
        closeSocket(ws, 1008, 'cuentas apagadas');
        return;
      }
      const account = await accountVerifier.verify(String(message.token || ''));
      if (!account.ok) {
        log('warn', `join rechazado (${account.error})`);
        send(ws, {
          v: PROTOCOL,
          type: 'error',
          code: 'account_required',
          message: 'tu sesión venció: volvé a entrar con tu cuenta',
        });
        closeSocket(ws, 4401, 'cuenta no válida');
        return;
      }
      // `kind: 'remote'` entra a la sala de control de la misma instalación.
      // Son dos salas separadas a propósito: el host de las cámaras y el del
      // control remoto viven en conexiones distintas.
      const kind = message.kind === 'remote' ? 'remote' : 'phone';
      const studio = studiosByAccount.get(account.accountId);
      const targetWs = kind === 'remote' ? studio?.remoteWs : studio?.ws;
      const targetRoom = kind === 'remote' ? (studio?.room ? `${studio.room}~remote` : '') : studio?.room || '';
      if (!studio || !targetWs || targetWs.readyState !== WebSocket.OPEN || !targetRoom) {
        send(ws, {
          v: PROTOCOL,
          type: 'error',
          code: kind === 'remote' ? 'remote_offline' : 'studio_offline',
          message:
            kind === 'remote'
              ? 'el control remoto de la PC no está encendido'
              : 'la PC no está conectada',
        });
        closeSocket(ws, 1013, 'host ausente');
        return;
      }
      ws.atelierAccount = { accountId: account.accountId, studioId: targetRoom, verified: true, kind };
      send(ws, {
        v: PROTOCOL,
        type: 'joined',
        studio: { room: targetRoom, name: studio.name || '', kind },
      });
      log('info', `sala ${targetRoom}: teléfono entró con cuenta (${kind})`);
      return;
    }

    /* ---------------- host: registro con token ---------------- */
    if (message.type === 'register') {
      // Un socket de cuentas no es un host: la autorización la dio el ticket,
      // no un token de instalación. Aceptar `register` acá lo dejaría elegir la
      // sala con `auth.installId`, que es justo el escape que se cerró arriba.
      if (ws.atelierAccount) {
        send(ws, { v: PROTOCOL, type: 'error', code: 'role_forbidden', message: 'socket de cuentas' });
        closeSocket(ws, 4403, 'rol no permitido');
        return;
      }
      if (ws.atelierRole) {
        send(ws, { v: PROTOCOL, type: 'error', message: 'ya registrado' });
        return;
      }
      const role = message.role === 'host' ? 'host' : 'phone';
      if (role !== 'host') {
        closeSocket(ws, 1008, 'los teléfonos no se registran: envían hello');
        return;
      }

      // Camino nuevo: el host firma el desafío y recibe su token.
      let auth = authenticateHost(ws.atelierAuth);
      if (!auth.ok && message.installKey && message.challenge && message.signature) {
        const verified = verifyInstallation(message);
        if (verified.ok) {
          const issued = issueToken(verified.installId);
          send(ws, {
            v: PROTOCOL,
            type: 'token',
            token: issued.token,
            expiresAt: issued.expiresAt,
          });
          auth = { ok: true, installId: verified.installId, dev: false };
        } else {
          log('warn', `registro de host: firma rechazada (${verified.code})`);
        }
      }
      if (!auth.ok) {
        log('warn', `registro de host rechazado: ${auth.code}`);
        send(ws, { v: PROTOCOL, type: 'error', code: auth.code, message: 'token inválido o vencido' });
        closeSocket(ws, 1008, auth.code);
        return;
      }

      // La sala es de la instalación: dos noticieros nunca comparten sala y un
      // host no puede meterse en la de otro.
      // El control remoto usa una sala aparte para no chocar con el host de
      // las cámaras: los dos salen de la misma instalación, pero son dos
      // conexiones y dos hosts.
      const roomId = message.remote === true ? `${auth.installId}~remote` : auth.installId;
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
      send(ws, { v: PROTOCOL, type: 'registered', role, room: roomId, dev: auth.dev === true });
      log('info', `sala ${roomId}: host conectado${auth.dev ? ' (modo desarrollo)' : ''}`);
      // Cuenta del operador: el Studio presenta su access token y el relay
      // asocia esta sala a esa cuenta. Es lo que permite que el teléfono la
      // encuentre sin QR. Un token vencido no tumba el host: el camino por QR
      // sigue funcionando igual.
      if (accountVerifier.enabled && message.accountToken) {
        const account = await accountVerifier.verify(String(message.accountToken));
        if (account.ok) {
          const baseRoom = roomId.replace(/~remote$/, '');
          const entry = studiosByAccount.get(account.accountId) || {
            room: baseRoom,
            ws: null,
            remoteWs: null,
            name: '',
            at: Date.now(),
          };
          entry.room = baseRoom;
          entry.at = Date.now();
          const studioName = String(message.studioName || '').trim();
          if (studioName) entry.name = studioName.slice(0, 60);
          if (message.remote === true) entry.remoteWs = ws;
          else entry.ws = ws;
          studiosByAccount.set(account.accountId, entry);
          log('info', `sala ${roomId}: asociada a una cuenta`);
        } else {
          log('warn', `token de cuenta rechazado (${account.error})`);
          send(ws, { v: PROTOCOL, type: 'account-rejected', code: account.error || 'invalid' });
        }
      }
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
      // **Un socket con identidad solo entra a la sala de su ticket.** La sala
      // del `hello` se ignora por completo: si se aceptara, una cuenta
      // autenticada podría pedir la sala de otra y mirar su señalización. La
      // sala es dato del ticket (lo decidió el relay al emitirlo), no una
      // petición del cliente.
      let roomId;
      if (ws.atelierAccount) {
        const permitida = String(ws.atelierAccount.studioId || '');
        const pedida = String(message.room || '').trim().slice(0, 64);
        if (pedida && pedida !== permitida) {
          log('warn', `sala no autorizada: pidió otra distinta de la del ticket`);
          send(ws, { v: PROTOCOL, type: 'error', code: 'room_forbidden', message: 'sala no autorizada' });
          closeSocket(ws, 4403, 'sala no autorizada');
          return;
        }
        if (!permitida) {
          send(ws, { v: PROTOCOL, type: 'error', code: 'room_missing', message: 'el ticket no tiene sala' });
          closeSocket(ws, 4403, 'ticket sin sala');
          return;
        }
        roomId = permitida;
      } else {
        // Camino de siempre (sin cuentas): la sala sale del `hello`, escrito en
        // el QR por la PC. El teléfono no conoce ningún secreto de host.
        const wanted = String(message.room || ws.atelierRoomHint || DEFAULT_ROOM)
          .trim()
          .slice(0, 64);
        if (!ws.atelierRole && wanted) ws.atelierRoomHint = wanted;
        roomId = ws.atelierRoom || ws.atelierRoomHint || DEFAULT_ROOM;
      }
      const room = rooms.get(roomId);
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
        ws.atelierChannel = `${roomId}#${room.seq}`;
        ws.atelierRole = 'phone';
        ws.atelierRoom = roomId;
        room.phones.set(ws.atelierChannel, ws);
        // El canal queda en cola hasta que la PC confirme que lo abrió: si el
        // primer frame se manda antes, el host no tiene a quién entregarlo y se
        // pierde el `hello` (el teléfono vería "código inválido" con un código
        // que sí es válido). La cola es por canal, no por socket.
        room.pending.set(ws.atelierChannel, []);
        clearTimeout(helloTimer);
        send(room.host, { v: PROTOCOL, type: 'phone-joined', channel: ws.atelierChannel });
        // Si este canal entró con la cuenta, la PC lo sabe: puede aceptar el
        // `hello` sin código, porque la cuenta ya la validó el relay.
        if (ws.atelierAccount?.accountId) {
          send(room.host, {
            v: PROTOCOL,
            type: 'phone-account',
            channel: ws.atelierChannel,
            accountId: ws.atelierAccount.accountId,
          });
        }
        log('info', `sala ${roomId}: ${ws.atelierChannel} entró (${room.phones.size} teléfono/s)`);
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
    // La compuerta no se queda con el cupo de un socket que ya murió: sin esto,
    // 8 sockets cerrados de una IP bloquearían a esa IP para siempre.
    if (ws.atelierSocketId) {
      liveSockets.delete(ws.atelierSocketId);
      identity.release(ws.atelierSocketId);
    }
  });
  ws.on('error', () => {
    clearTimeout(helloTimer);
    clearInterval(idleTimer);
    detach(ws);
  });
});

loadTokens();

server.on('relayHttp', handleHttp);

server.listen(port, host, () => {
  const secure = tlsCert && tlsKey;
  log('info', `relay escuchando en ${secure ? 'wss' : 'ws'}://${host}:${port}/relay`);
  log('info', `autenticación: token por instalación${secret ? ' + secreto de desarrollo' : ''}`);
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
