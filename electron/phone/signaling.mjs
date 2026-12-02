/**
 * ATELIER · ATELIER PHONE — núcleo del protocolo de vinculación y señalización.
 *
 * Este módulo es puro a propósito: no abre puertos, no toca Electron y no usa
 * temporizadores reales salvo que se los inyecten. Así las reglas de seguridad
 * (códigos de un solo uso, TTL, límites de intentos, sesiones y estados) se
 * pueden probar con `node --test` sin levantar la aplicación.
 *
 * El servidor (`server.mjs`) y la app de escritorio son solo transporte.
 * El contrato público está documentado en `docs/atelier-phone.md`.
 */

import crypto from 'node:crypto';

import { embeddedPhoneConfig } from './embedded.mjs';

export const PROTOCOL_VERSION = 1;

/** Estados públicos del enlace. Son los mismos que ve Atelier Field. */
export const LINK_STATES = Object.freeze([
  'esperando',
  'conectando',
  'conectado',
  'reconectando',
  'desconectado',
]);

/**
 * Alfabeto sin caracteres ambiguos (I, O, 0, 1) y con exactamente 32 símbolos:
 * cada byte aleatorio aporta 5 bits sin sesgo de módulo.
 */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 8;

/** Tope de un mensaje de señalización (un SDP completo entra de sobra). */
export const MAX_MESSAGE_BYTES = 256 * 1024;
const MAX_SDP_CHARS = 160 * 1024;
const MAX_CANDIDATE_CHARS = 4096;

export const CLIENT_MESSAGE_TYPES = Object.freeze(['hello', 'signal', 'stats', 'bye', 'ping']);
export const HOST_MESSAGE_TYPES = Object.freeze(['offer', 'candidate', 'state', 'pgm', 'restart', 'error']);

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const clampString = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** Quita espacios, guiones y pasa a mayúsculas. `ab12-cd34` → `AB12CD34`. */
export function normalizeCode(input) {
  if (typeof input !== 'string') return '';
  return input.replace(/[\s\-_.]/g, '').toUpperCase();
}

/** Código legible para pantalla: `ABCD-EFGH`. */
export function formatCode(code) {
  const clean = normalizeCode(code);
  if (clean.length !== CODE_LENGTH) return clean;
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

/**
 * Sanea un nombre de sala.
 *
 * El cliente propone, el servidor dispone: aquí solo se acota el texto. Con
 * cuentas, la sala la fija el ticket y este valor se ignora.
 */
export function normalizeRoom(value, max = 64) {
  if (typeof value !== 'string') return '';
  // Sin espacios, sin controles y sin barras: una sala es un identificador,
  // no una ruta ni una frase.
  return value
    .trim()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, max);
}

/** Enmascara un código para registros: `ABCD••••`. */
export function maskCode(code) {
  const clean = normalizeCode(code);
  return clean.length > 4 ? `${clean.slice(0, 4)}${'•'.repeat(clean.length - 4)}` : '••••';
}

/** Genera un código uniforme usando 5 bits por símbolo (32 símbolos). */
export function generateCode(randomBytes = crypto.randomBytes, length = CODE_LENGTH) {
  const size = Math.max(1, Math.min(64, Number(length) || CODE_LENGTH));
  const bytes = randomBytes(size);
  let out = '';
  for (let index = 0; index < size; index += 1) {
    out += CODE_ALPHABET[(bytes[index] ?? 0) & 31];
  }
  return out;
}

export function isLinkState(value) {
  return typeof value === 'string' && LINK_STATES.includes(value);
}

export function milliseconds(value, fallback, min, max) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/* ------------------------------------------------------------------ */
/* ICE                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Acepta solo servidores ICE válidos para el navegador. Se descarta cualquier
 * cosa que no sea STUN/TURN: nunca se reenvía una URL http(s) al teléfono.
 */
export function sanitizeIceServers(input, options = {}) {
  const maxServers = options.maxServers ?? 8;
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const entry of input.slice(0, maxServers)) {
    if (!isPlainObject(entry)) continue;
    const rawUrls = Array.isArray(entry.urls) ? entry.urls : typeof entry.urls === 'string' ? [entry.urls] : [];
    const urls = rawUrls
      .filter((url) => typeof url === 'string')
      .map((url) => url.trim())
      .filter((url) => /^(stuns?|turns?):[^\s]+$/i.test(url))
      .slice(0, 8);
    if (!urls.length) continue;
    const server = { urls: urls.length === 1 ? urls[0] : urls };
    const username = clampString(entry.username, 512);
    const credential = clampString(entry.credential, 512);
    if (username) server.username = username;
    if (credential) server.credential = credential;
    out.push(server);
  }
  return out;
}

export function hasTurnServer(iceServers) {
  return (Array.isArray(iceServers) ? iceServers : []).some((server) => {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    return urls.some((url) => typeof url === 'string' && /^turns?:/i.test(url));
  });
}

/* ------------------------------------------------------------------ */
/* Validación de mensajes entrantes del teléfono                      */
/* ------------------------------------------------------------------ */

function invalid(code, message) {
  return { ok: false, error: { code, message } };
}

function sanitizeDevice(device) {
  if (!isPlainObject(device)) return null;
  const out = {
    name: clampString(device.name, 80),
    platform: clampString(device.platform, 60),
    app: clampString(device.app, 60),
  };
  return out.name || out.platform || out.app ? out : null;
}

function parseCandidate(input) {
  if (!isPlainObject(input)) return null;
  const candidate = typeof input.candidate === 'string' ? input.candidate.trim().slice(0, MAX_CANDIDATE_CHARS) : '';
  const sdpMid = input.sdpMid === null || input.sdpMid === undefined ? null : clampString(input.sdpMid, 64) || null;
  const rawIndex = input.sdpMLineIndex;
  const sdpMLineIndex = isFiniteNumber(rawIndex) && rawIndex >= 0 && rawIndex <= 64 ? Math.round(rawIndex) : null;
  const usernameFragment =
    input.usernameFragment === null || input.usernameFragment === undefined
      ? null
      : clampString(input.usernameFragment, 256) || null;
  return { candidate, sdpMid, sdpMLineIndex, usernameFragment };
}

/**
 * Valida y normaliza un mensaje del teléfono. Nunca lanza.
 * @returns {{ok:true, message:object}|{ok:false, error:{code:string,message:string}}}
 */
export function validateClientMessage(raw) {
  if (typeof raw !== 'string') return invalid('protocol', 'El mensaje debe llegar como texto');
  if (Buffer.byteLength(raw, 'utf8') > MAX_MESSAGE_BYTES) return invalid('protocol', 'Mensaje demasiado grande');
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return invalid('protocol', 'JSON inválido');
  }
  if (!isPlainObject(data)) return invalid('protocol', 'El mensaje debe ser un objeto');
  if (data.v !== PROTOCOL_VERSION) {
    return invalid('protocol', `Se requiere protocolo v${PROTOCOL_VERSION}`);
  }
  const type = typeof data.type === 'string' ? data.type : '';

  if (type === 'hello') {
    const hasCode = typeof data.code === 'string' && normalizeCode(data.code).length > 0;
    const hasResume = typeof data.resume === 'string' && data.resume.trim().length > 0;
    const hasAccount = typeof data.account === 'string' && data.account.trim().length > 0;
    // Con cuenta (`account`) el relay ya autenticó el canal, así que el `hello`
    // viaja sin código. Es el único caso sin code ni resume; el servidor lo
    // acepta solo si el canal remoto trae la marca de esa cuenta.
    if (hasCode === hasResume && !(hasAccount && !hasCode && !hasResume)) {
      return invalid('protocol', 'hello requiere "code" o "resume", no ambos');
    }
    // `room` viaja en el hello (y en el resume): es la sala que el QR escribe
    // en la PC. Sin esto, el teléfono entraba a la sala por defecto y la PC no
    // lo veía. Se acota y se sanea como cualquier dato del cliente; el servidor
    // decide si la acepta (con ticket de cuenta, la sala es del ticket).
    const room = normalizeRoom(data.room);
    return {
      ok: true,
      message: {
        type: 'hello',
        code: hasCode ? clampString(data.code, 64) : undefined,
        resume: hasResume ? clampString(data.resume, 200) : undefined,
        account: hasAccount ? clampString(data.account, 64) : undefined,
        room: room || undefined,
        device: sanitizeDevice(data.device),
      },
    };
  }

  if (type === 'signal') {
    const pcId = clampString(data.pcId, 64);
    if (!pcId) return invalid('protocol', 'signal requiere pcId');
    if (data.kind === 'answer') {
      const sdp = typeof data.sdp === 'string' ? data.sdp : '';
      if (!sdp.trim() || sdp.length > MAX_SDP_CHARS) return invalid('protocol', 'SDP inválido');
      return { ok: true, message: { type: 'signal', pcId, kind: 'answer', sdp } };
    }
    if (data.kind === 'candidate') {
      const candidate = parseCandidate(data.candidate);
      if (!candidate) return invalid('protocol', 'Candidate inválido');
      return { ok: true, message: { type: 'signal', pcId, kind: 'candidate', candidate } };
    }
    // Cambio de cámara, permiso recuperado o red nueva: el teléfono pide una
    // renegociación y la PC vuelve a ofertar. No crea ofertas por su cuenta.
    if (data.kind === 'restart') {
      return {
        ok: true,
        message: { type: 'signal', pcId, kind: 'restart', reason: clampString(data.reason, 120) },
      };
    }
    // El PC siempre es el oferente: el teléfono solo responde y aporta candidatos.
    return invalid('unsupported', 'El teléfono solo puede enviar answer/candidate/restart');
  }

  if (type === 'stats') {
    const stats = sanitizeStats(data.data);
    if (!stats) return invalid('protocol', 'stats sin datos numéricos válidos');
    return { ok: true, message: { type: 'stats', data: stats } };
  }

  if (type === 'bye') {
    return { ok: true, message: { type: 'bye', reason: clampString(data.reason, 80) } };
  }

  if (type === 'ping') {
    const id = isFiniteNumber(data.id) ? Math.round(data.id) : null;
    return { ok: true, message: { type: 'ping', id } };
  }

  return invalid('protocol', `Tipo de mensaje desconocido: ${type || '(vacío)'}`);
}

const STAT_RANGES = Object.freeze({
  fps: [0, 240],
  bitrateKbps: [0, 200000],
  rttMs: [0, 120000],
  jitterMs: [0, 120000],
  width: [0, 16384],
  height: [0, 16384],
  framesSent: [0, 1e12],
  framesDropped: [0, 1e12],
  packetsSent: [0, 1e12],
  packetsLost: [0, 1e12],
  lossPercent: [0, 100],
  batteryPercent: [0, 100],
  audioLevel: [0, 1],
});

function sanitizeNumbers(input, keys) {
  const out = {};
  for (const key of keys) {
    const range = STAT_RANGES[key];
    const value = input[key];
    if (!range || !isFiniteNumber(value)) continue;
    if (value < range[0] || value > range[1]) continue;
    out[key] = Math.round(value * 1000) / 1000;
  }
  return out;
}

const STAT_KEYS = Object.keys(STAT_RANGES);

/** Métricas que reporta el propio teléfono (lado emisor). */
export function sanitizeStats(input) {
  if (!isPlainObject(input)) return null;
  const out = sanitizeNumbers(input, STAT_KEYS);
  const codec = clampString(input.codec, 32);
  if (codec && /^[a-z0-9.+\-]+$/i.test(codec)) out.codec = codec;
  return Object.keys(out).length ? out : null;
}

/** Métricas del receptor (PC). Se muestran en la interfaz, nunca al teléfono. */
export function sanitizeMetrics(input) {
  if (!isPlainObject(input)) return null;
  const out = sanitizeNumbers(input, STAT_KEYS);
  const codec = clampString(input.codec, 32);
  if (codec && /^[a-z0-9.+\-]+$/i.test(codec)) out.codec = codec;
  if (isFiniteNumber(input.at) && input.at > 0) out.at = Math.round(input.at);
  return Object.keys(out).length ? out : null;
}

/* ------------------------------------------------------------------ */
/* Estados del enlace                                                 */
/* ------------------------------------------------------------------ */

/**
 * Estado público del enlace combinando señalización y WebRTC.
 *
 * - Sin WebSocket no hay forma de mandarle el tally al teléfono: mientras la
 *   sesión se pueda reanudar (ventana de gracia) el estado es `reconectando`.
 * - Con WebSocket vivo, manda lo que reporta el receptor WebRTC de la PC.
 */
export function resolveLinkState(link, at = Date.now()) {
  if (!link) return 'desconectado';
  if (link.revoked) return 'desconectado';
  if (!link.ws) {
    return link.everConnected && link.graceUntil && at < link.graceUntil ? 'reconectando' : 'desconectado';
  }
  if (isLinkState(link.pcState)) return link.pcState;
  return 'esperando';
}

/* ------------------------------------------------------------------ */
/* Registro de códigos de vinculación                                 */
/* ------------------------------------------------------------------ */

export function createPairingRegistry(options = {}) {
  const now = options.now || (() => Date.now());
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  const maxAttempts = options.maxAttempts ?? 10;
  const ipWindowMs = options.ipWindowMs ?? 60_000;
  const ipMaxFailures = options.ipMaxFailures ?? 8;
  const maxPairings = options.maxPairings ?? 4;
  const randomBytes = options.randomBytes || crypto.randomBytes;

  /** @type {Map<string, object>} */
  const codes = new Map();
  /** @type {Map<string, {count:number, resetAt:number}>} */
  const failures = new Map();

  function prune() {
    const at = now();
    for (const [code, pairing] of codes) {
      const finished = pairing.usedAt || pairing.cancelledAt;
      // Un código usado o cancelado permanece un rato para poder informar
      // «ya se usó» en vez de «no existe»; luego se descarta.
      if (finished && at - finished.at > ipWindowMs) codes.delete(code);
      else if (!finished && at > pairing.expiresAt + ipWindowMs) codes.delete(code);
    }
    for (const [ip, record] of failures) {
      if (at > record.resetAt) failures.delete(ip);
    }
  }

  function ipStatus(ip) {
    if (!ip) return { count: 0, resetAt: 0 };
    const record = failures.get(ip);
    if (!record) return { count: 0, resetAt: 0 };
    if (now() > record.resetAt) {
      failures.delete(ip);
      return { count: 0, resetAt: 0 };
    }
    return record;
  }

  function recordFailure(ip) {
    if (!ip) return;
    const at = now();
    let record = failures.get(ip);
    if (!record || at > record.resetAt) {
      record = { count: 0, resetAt: at + ipWindowMs };
      failures.set(ip, record);
    }
    record.count += 1;
  }

  return {
    /** Invalida los códigos pendientes: solo puede haber uno vigente a la vez. */
    create({ label = '' } = {}) {
      prune();
      for (const pairing of codes.values()) {
        if (!pairing.usedAt) pairing.cancelledAt = { at: now() };
      }
      const at = now();
      let code = generateCode(randomBytes);
      let guard = 0;
      while (codes.has(code) && guard < 16) {
        code = generateCode(randomBytes);
        guard += 1;
      }
      const pairing = {
        code,
        label: clampString(label, 60),
        createdAt: at,
        expiresAt: at + ttlMs,
        usedAt: null,
        cancelledAt: null,
        attempts: 0,
      };
      codes.set(code, pairing);
      // Techo defensivo por si alguien crea códigos en bucle.
      if (codes.size > maxPairings * 4) {
        const oldest = [...codes.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
        if (oldest) codes.delete(oldest.code);
      }
      return { ...pairing };
    },

    /**
     * Intenta consumir un código. Un código válido se usa una sola vez, aunque
     * el teléfono se caiga después (para volver se usa `resume`).
     */
    attempt(rawCode, ip = '') {
      prune();
      const at = now();
      const status = ipStatus(ip);
      if (status.count >= ipMaxFailures) {
        return {
          ok: false,
          error: 'rate_limited',
          retryAfterMs: Math.max(0, status.resetAt - at),
          message: 'Demasiados intentos fallidos. Espera unos segundos.',
        };
      }
      const code = normalizeCode(rawCode);
      if (code.length !== CODE_LENGTH) {
        recordFailure(ip);
        return { ok: false, error: 'bad_code', message: 'Código inválido' };
      }
      const pairing = codes.get(code);
      if (!pairing || pairing.cancelledAt) {
        recordFailure(ip);
        return { ok: false, error: 'bad_code', message: 'Código inválido o vencido' };
      }
      if (pairing.usedAt) {
        return { ok: false, error: 'code_used', message: 'Ese código ya se usó' };
      }
      if (at > pairing.expiresAt) {
        recordFailure(ip);
        return { ok: false, error: 'code_expired', message: 'El código venció; genera uno nuevo' };
      }
      if (pairing.attempts >= maxAttempts) {
        return { ok: false, error: 'code_locked', message: 'El código superó los intentos permitidos' };
      }
      pairing.attempts += 1;
      pairing.usedAt = { at };
      if (ip) failures.delete(ip);
      return { ok: true, pairing: { ...pairing } };
    },

    cancel(rawCode) {
      const pairing = codes.get(normalizeCode(rawCode));
      if (!pairing || pairing.usedAt) return false;
      pairing.cancelledAt = { at: now() };
      return true;
    },

    peek(rawCode) {
      const pairing = codes.get(normalizeCode(rawCode));
      return pairing ? { ...pairing } : null;
    },

    size() {
      prune();
      return codes.size;
    },

    ipStatus,
  };
}

/* ------------------------------------------------------------------ */
/* Registro de enlaces                                                */
/* ------------------------------------------------------------------ */

const randomId = (prefix, randomBytes, bytes) => `${prefix}${randomBytes(bytes).toString('hex')}`;

export function createLinkRegistry(options = {}) {
  const now = options.now || (() => Date.now());
  const graceMs = options.graceMs ?? 60_000;
  const randomBytes = options.randomBytes || crypto.randomBytes;
  const maxLinks = options.maxLinks ?? 4;
  /** @type {Map<string, object>} */
  const links = new Map();

  function refresh(link, at = now()) {
    const state = resolveLinkState(link, at);
    if (state !== link.state) {
      link.state = state;
      link.stateSince = at;
    }
    return link.state;
  }

  return {
    create({ label = '', peer = null, pairingCode = '', room = '' } = {}) {
      const at = now();
      const link = {
        id: randomId('ph-', randomBytes, 6),
        // Sala de la instalación a la que pertenece este enlace. Vacía en los
        // enlaces creados antes de que existiera el concepto: el `resume` de
        // esos teléfonos no trae sala y no hay nada que comparar.
        room: normalizeRoom(room),
        label: clampString(label, 60) || clampString(peer?.name, 60) || 'Teléfono',
        peer: peer && typeof peer === 'object' ? { ...peer } : null,
        pairingCode: clampString(pairingCode, 16),
        session: {
          id: randomId('se-', randomBytes, 12),
          token: randomBytes(24).toString('base64url'),
        },
        createdAt: at,
        lastSeenAt: at,
        ws: false,
        everConnected: false,
        pcState: 'esperando',
        detail: '',
        revoked: false,
        revokeReason: '',
        graceUntil: 0,
        attached: false,
        pgm: { onAir: false, scene: '' },
        metrics: null,
        phoneStats: null,
        state: 'desconectado',
        stateSince: at,
      };
      link.state = resolveLinkState(link, at);
      links.set(link.id, link);
      if (links.size > maxLinks * 4) {
        const oldest = [...links.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
        if (oldest) links.delete(oldest.id);
      }
      return link;
    },

    get(id) {
      return links.get(id) || null;
    },

    list() {
      return [...links.values()].sort((a, b) => a.createdAt - b.createdAt);
    },

    size() {
      return links.size;
    },

    /** Cuenta solo enlaces vivos (no revocados). */
    activeCount() {
      let count = 0;
      for (const link of links.values()) if (!link.revoked) count += 1;
      return count;
    },

    verifySession(sessionId, token) {
      if (typeof sessionId !== 'string' || typeof token !== 'string' || !sessionId || !token) return null;
      for (const link of links.values()) {
        if (link.session.id !== sessionId) continue;
        if (link.revoked) return null;
        const expected = Buffer.from(link.session.token, 'utf8');
        const given = Buffer.from(token, 'utf8');
        if (expected.length !== given.length) return null;
        if (!crypto.timingSafeEqual(expected, given)) return null;
        return link;
      }
      return null;
    },

    refresh,

    markWs(link, connected) {
      const at = now();
      link.ws = !!connected;
      link.lastSeenAt = at;
      if (connected) {
        // El teléfono ya apareció al menos una vez: si se cae el socket se le
        // da la ventana de gracia para reconectar antes de darlo por perdido.
        link.everConnected = true;
        link.graceUntil = 0;
      } else if (!link.revoked) {
        link.graceUntil = at + graceMs;
      }
      return refresh(link, at);
    },

    setPcState(link, state, detail = '') {
      const at = now();
      if (!isLinkState(state)) return refresh(link, at);
      if (state !== link.pcState) {
        link.pcState = state;
        link.stateSince = at;
      }
      link.detail = clampString(detail, 200);
      if (state === 'conectado') {
        link.everConnected = true;
        link.graceUntil = 0;
      }
      return refresh(link, at);
    },

    setAttached(link, attached) {
      link.attached = !!attached;
      return refresh(link);
    },

    setPgm(link, onAir, scene = '') {
      link.pgm = { onAir: onAir === true, scene: onAir === true ? clampString(scene, 80) : '' };
      return link.pgm;
    },

    setMetrics(link, metrics) {
      link.metrics = sanitizeMetrics(metrics);
      return link.metrics;
    },

    setPhoneStats(link, stats) {
      link.phoneStats = sanitizeStats(stats);
      return link.phoneStats;
    },

    revoke(link, reason = 'operador') {
      link.revoked = true;
      link.revokeReason = clampString(reason, 80) || 'operador';
      link.ws = false;
      link.graceUntil = 0;
      link.pgm = { onAir: false, scene: '' };
      link.pcState = 'desconectado';
      link.state = 'desconectado';
      link.stateSince = now();
      return link;
    },

    forget(link) {
      return links.delete(link.id);
    },

    public: publicLink,
  };
}

/** Snapshot del enlace sin token de sesión, listo para IPC e interfaz. */
export function publicLink(link, at = Date.now()) {
  if (!link) return null;
  const state = resolveLinkState(link, at);
  link.state = state;
  return {
    v: PROTOCOL_VERSION,
    id: link.id,
    label: link.label,
    state,
    stateSince: link.stateSince,
    detail: link.detail || '',
    ws: !!link.ws,
    everConnected: !!link.everConnected,
    attached: !!link.attached,
    // `remote`: llegó por el relay (fuera de la LAN); `null` si es local.
    remote: link.remote === true,
    pgm: { onAir: link.pgm.onAir === true, scene: link.pgm.scene || '' },
    peer: link.peer ? { ...link.peer } : null,
    metrics: link.metrics ? { ...link.metrics } : null,
    phoneStats: link.phoneStats ? { ...link.phoneStats } : null,
    createdAt: link.createdAt,
    lastSeenAt: link.lastSeenAt,
    revoked: !!link.revoked,
    revokeReason: link.revokeReason || '',
    graceRemainingMs: link.ws || !link.graceUntil ? 0 : Math.max(0, link.graceUntil - at),
  };
}

/* ------------------------------------------------------------------ */
/* Código de vinculación (QR / enlace profundo)                       */
/* ------------------------------------------------------------------ */

/**
 * Formato estable para el QR:
 *   `<appUrl>/#pt=<base64url(JSON)>`
 * El JSON es `{v, ws, code, label}`. `ws` es la URL exacta del WebSocket.
 */
export function encodePairingToken({ ws, code, label = '', room = '', version = PROTOCOL_VERSION }) {
  const payload = {
    v: version,
    ws: String(ws || ''),
    code: normalizeCode(code),
    label: clampString(label, 60),
  };
  // En el relay cada instalación tiene su sala. Va en el QR (que es secreto de
  // facto: solo lo ve quien lo escanea) para que el teléfono sepa a dónde
  // entrar sin adivinar nada.
  const cleanRoom = clampString(room, 64);
  if (cleanRoom) payload.room = cleanRoom;
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function parsePairingToken(token) {
  if (typeof token !== 'string' || !token.trim()) {
    return { ok: false, error: 'Token vacío' };
  }
  let json;
  try {
    json = Buffer.from(token.trim(), 'base64url').toString('utf8');
  } catch {
    return { ok: false, error: 'Token ilegible' };
  }
  let payload;
  try {
    payload = JSON.parse(json);
  } catch {
    return { ok: false, error: 'El token no contiene JSON' };
  }
  if (!isPlainObject(payload)) return { ok: false, error: 'El token no es un objeto' };
  if (payload.v !== PROTOCOL_VERSION) return { ok: false, error: `Protocolo no soportado: ${String(payload.v)}` };
  const ws = typeof payload.ws === 'string' ? payload.ws.trim() : '';
  if (!/^wss?:\/\/[^\s]+$/i.test(ws)) return { ok: false, error: 'URL de señalización inválida' };
  const code = normalizeCode(payload.code);
  if (code.length !== CODE_LENGTH) return { ok: false, error: 'Código inválido' };
  return {
    ok: true,
    payload: {
      v: PROTOCOL_VERSION,
      ws,
      code,
      label: clampString(payload.label, 60),
      room: clampString(payload.room, 64),
    },
  };
}

export function buildPairingUrl(appUrl, token) {
  const base = typeof appUrl === 'string' ? appUrl.trim().replace(/\/+$/, '') : '';
  if (!/^https?:\/\/[^\s]+$/i.test(base)) return null;
  return `${base}/#pt=${token}`;
}

/** Acepta una URL completa o un hash `#pt=...`. */
export function parsePairingUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const match = input.match(/[#?]pt=([A-Za-z0-9_-]+)/);
  if (!match) return null;
  const parsed = parsePairingToken(match[1]);
  return parsed.ok ? parsed.payload : null;
}

/** Normaliza la URL pública del servicio a una URL wss://…/signal. */
export function normalizePublicSignalUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return '';
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    return '';
  }
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return '';
  if (!url.pathname || url.pathname === '/') url.pathname = '/signal';
  url.hash = '';
  // El query del proxy se conserva: `?rt=…` es parte de la URL del WS.
  return url.toString().replace(/\/$/, '');
}

/**
 * Normaliza la URL del relay (`wss://host/relay`). Acepta `https://` como
 * atajo, garantiza la ruta `/relay` y exige TLS si la URL es pública: el
 * secreto del host viaja en una cabecera y no debe salir en claro.
 */
export function normalizeRelayUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return '';
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    return '';
  }
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return '';
  // `ws://` solo se tolera en loopback (desarrollo y pruebas).
  if (url.protocol === 'ws:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(url.hostname)) return '';
  if (!url.pathname || url.pathname === '/') url.pathname = '/relay';
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/$/, '');
}

export function normalizeAppUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return '';
  try {
    const url = new URL(input.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    url.hash = '';
    url.search = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

/** ¿La app HTTPS va a bloquear este WebSocket por contenido mixto? */
export function hasMixedContentRisk(appUrl, signalUrl) {
  return /^https:/i.test(appUrl || '') && /^ws:\/\//i.test(signalUrl || '');
}

/**
 * ¿Es una dirección de red local, no enrutable desde internet?
 * `169.254.x` es link-local: tampoco sirve entre dispositivos de la misma red.
 */
export function isLanAddress(url) {
  let host = '';
  try {
    host = new URL(String(url || '')).hostname;
  } catch {
    return false;
  }
  if (!host || host === 'localhost') return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    if (host.startsWith('127.')) return false;
    return true;
  }
  return /\.local$/i.test(host);
}

/** `169.254.x.x` no lo alcanza ningún otro equipo. */
export function isLinkLocal(url) {
  try {
    return /^169\.254\./.test(new URL(String(url || '')).hostname);
  } catch {
    return false;
  }
}

/** ¿La app del teléfono se sirve por HTTPS? */
export function isSecureApp(appUrl) {
  return /^https:/i.test(String(appUrl || ''));
}

/**
 * Diagnóstico de un camino de vinculación: si funciona, por qué no, y qué
 * haría falta. Esto evita el peor caso real: que el operador vea «No
 * vinculado» y no tenga forma de saber si es la app, la red o el servidor.
 *
 * `kind`:
 *  - `relay`  PC→relay saliente. La única ruta que funciona fuera de la LAN.
 *  - `lan`    teléfono→PC directo. Solo sirve si la página del teléfono NO es
 *             HTTPS (contenido mixto) y el navegador tiene contexto seguro
 *             cámara: `https://` o, en iOS, tampoco alcanza el `http://` local.
 *  - `proxy`  servicio público de señalización (Vercel u otro).
 *
 * @returns {{ok:boolean, kind:string, reason:string, code:string}}
 */
export function describePairingRoute({ appUrl = '', signalUrl = '', kind = 'lan' } = {}) {
  const secureApp = isSecureApp(appUrl);
  const wsInsecure = /^ws:\/\//i.test(String(signalUrl || ''));
  const linkLocal = isLinkLocal(signalUrl);

  if (kind === 'lan') {
    if (secureApp && wsInsecure) {
      return {
        ok: false,
        kind,
        code: 'mixed-content',
        reason:
          'La app del teléfono está en HTTPS y la señalización sería ws:// local: el navegador la bloquea (contenido mixto).',
      };
    }
    if (linkLocal) {
      return {
        ok: false,
        kind,
        code: 'link-local',
        reason:
          'La PC solo tiene una dirección link-local (169.254.x): ningún teléfono la alcanza. Conectá la PC a la red del estudio.',
      };
    }
    if (wsInsecure) {
      // `http://` de una IP no es contexto seguro: en iOS `navigator.mediaDevices`
      // ni existe, y el permiso de cámara se bloquea en todos los navegadores.
      return {
        ok: false,
        kind,
        code: 'insecure-origin',
        reason:
          'La página del teléfono iría por http:// y el navegador no da cámara en conexiones inseguras (en iPhone, la cámara ni aparece). No es un respaldo usable.',
      };
    }
    return { ok: true, kind, code: 'ok', reason: 'Red local cifrada.' };
  }

  if (kind === 'proxy') {
    if (wsInsecure) {
      return {
        ok: false,
        kind,
        code: 'insecure-signaling',
        reason: 'El servicio de señalización no usa TLS (ws://): no sirve en internet.',
      };
    }
    return { ok: true, kind, code: 'ok', reason: 'Página HTTPS con señalización WSS.' };
  }

  // relay
  if (!signalUrl) {
    return { ok: false, kind: 'relay', code: 'no-relay', reason: 'No hay relay configurado en el paquete.' };
  }
  if (wsInsecure) {
    return {
      ok: false,
      kind: 'relay',
      code: 'insecure-signaling',
      reason: 'El relay debe ser wss://: por ws:// el secreto y la señalización viajan en claro.',
    };
  }
  return { ok: true, kind: 'relay', code: 'ok', reason: 'Túnel cifrado hacia el relay.' };
}

/**
 * Decisión de seguridad para el tally: el teléfono solo puede recibir
 * `pgm:true` si el operador lo marcó como realmente al aire y hay socket.
 */
export function shouldForwardPgm(link, requestedOnAir, wsOpen) {
  if (!link || link.revoked) return false;
  if (typeof requestedOnAir !== 'boolean') return false;
  if (requestedOnAir === false) return true;
  return !!wsOpen && link.state !== 'desconectado';
}

/* ------------------------------------------------------------------ */
/* Prueba de extremo a extremo del protocolo (sin WebRTC)             */
/* ------------------------------------------------------------------ */

/**
 * Configuración por defecto. El servicio de señalización NO se inventa:
 * `enabled: false` deja la fuente en estado «esperando» con instrucciones.
 */
export function defaultPhoneConfig(options = {}) {
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  // Si el paquete trae relay embebido, el valor de fábrica ya lo incluye: el
  // usuario no configura nada y el QR remoto funciona desde el primer arranque.
  const embedded = options.embedded ?? embeddedPhoneConfig();
  return {
    version: 1,
    enabled: false,
    /**
     * Con la cuenta abierta, Field y el control remoto se abren solos al
     * iniciar sesión y al arrancar ATELIER. Se puede apagar en Ajustes.
     */
    autoStart: true,
    /**
     * URL pública del relay (`wss://host/relay`). Es el túnel que usan los
     * teléfonos que están fuera de la LAN. Con `relaySecret` configurado, la
     * PC abre la conexión saliente sola.
     */
    relayUrl: embedded.relayUrl || '',
    /** Secreto de host del relay. Viaja solo en la cabecera de la PC. */
    hostSecret: embedded.relaySecret || '',
    /** Sala fija del relay: el teléfono no necesita conocerla. */
    relayRoom: embedded.relayRoom || 'atelier-phone',
    /** URL pública del servicio de señalización (wss://host/signal). */
    publicSignalUrl: '',
    /** URL de la aplicación web del teléfono, para el QR y el enlace. */
    appUrl: embedded.appUrl || 'https://atelier-graphics.vercel.app/',
    /** Puerto del servidor local. null = elegir automáticamente. */
    port: null,
    /** Códigos sin usar vencen a los 5 minutos. */
    pairingTtlMinutes: Math.round(ttlMs / 60_000),
    /** Segundos que un teléfono ya vinculado puede estar desconectado. */
    graceSeconds: 60,
    /** Servidores ICE repartidos al teléfono (STUN público + TURN propio). */
    iceServers: Array.isArray(embedded.iceServers) && embedded.iceServers.length
      ? sanitizeIceServers(embedded.iceServers, { maxServers: 8 })
      : [{ urls: 'stun:stun.l.google.com:19302' }],
    /**
     * TURN embebido: URL(s) y secreto compartido. Sin el secreto no hay
     * credenciales temporales y coturn rechazaría cada teléfono fuera de la LAN.
     */
    turnUrls: Array.isArray(embedded.turnUrls) ? embedded.turnUrls : [],
    turnSecret: embedded.turnSecret || '',
    turnUsername: embedded.turnUsername || 'atelier',
    turnTtlSeconds: Number(embedded.turnTtlSeconds) || 3600,
    /** Deja pasar la señalización local por el proxy si la app está en Vercel. */
    allowLocalProxy: true,
    /** Secreto que el proxy público debe presentar en ?rt= (vacío = sin relay). */
    relaySecret: '',
    /** Permite WebSocket texto sin TLS solo en loopback LAN (nunca en internet). */
    allowInsecureLocal: true,
  };
}

/** Configuración efectiva: defaults + lo guardado, con valores saneados. */
export function resolvePhoneConfig(stored) {
  const defaults = defaultPhoneConfig();
  if (!isPlainObject(stored)) return defaults;
  return {
    version: 1,
    enabled: stored.enabled === true,
    autoStart: stored.autoStart !== false,
    publicSignalUrl: normalizePublicSignalUrl(stored.publicSignalUrl),
    appUrl: normalizeAppUrl(stored.appUrl) || defaults.appUrl,
    port:
      isFiniteNumber(stored.port) && stored.port >= 1024 && stored.port <= 65535 ? Math.round(stored.port) : null,
    pairingTtlMinutes: Math.min(30, Math.max(1, Math.round(Number(stored.pairingTtlMinutes) || 5))),
    graceSeconds: Math.min(600, Math.max(10, Math.round(Number(stored.graceSeconds) || 60))),
    iceServers: sanitizeIceServers(stored.iceServers, { maxServers: 8 }).length
      ? sanitizeIceServers(stored.iceServers, { maxServers: 8 })
      : defaults.iceServers,
    // Campos propios del TURN que no viajan al teléfono (solo al servidor).
    // Los del paquete ocupan su lugar cuando no hay valores guardados usables.
    turnUrls:
      Array.isArray(stored.turnUrls) && stored.turnUrls.filter((url) => typeof url === 'string').length
        ? stored.turnUrls.filter((url) => typeof url === 'string')
        : defaults.turnUrls,
    // Cualquier secreto no vacío cuenta: el largo lo exige el generador del
    // paquete, no el servidor (coturn acepta secretos cortos en pruebas).
    turnSecret:
      typeof stored.turnSecret === 'string' && stored.turnSecret
        ? stored.turnSecret
        : defaults.turnSecret,
    turnTtlSeconds: Math.min(
      86_400,
      Math.max(60, Math.round(Number(stored.turnTtlSeconds) || defaults.turnTtlSeconds || 3600)),
    ),
    turnUsername:
      typeof stored.turnUsername === 'string' && stored.turnUsername
        ? stored.turnUsername.slice(0, 64)
        : defaults.turnUsername,
    tlsCert: typeof stored.tlsCert === 'string' ? stored.tlsCert : '',
    tlsKey: typeof stored.tlsKey === 'string' ? stored.tlsKey : '',
    allowLocalProxy: stored.allowLocalProxy !== false,
    allowInsecureLocal: stored.allowInsecureLocal !== false,
    relaySecret: typeof stored.relaySecret === 'string' ? stored.relaySecret.slice(0, 128) : '',
    // Relay embebido. Un valor guardado solo gana si es usable: una URL vieja,
    // inválida o vacía cae al valor del paquete (y lo mismo el secreto, que si
    // se guardó vacío significaría "no configurado", no "sin relay").
    relayUrl: normalizeRelayUrl(stored.relayUrl) || defaults.relayUrl,
    hostSecret:
      typeof stored.hostSecret === 'string' && stored.hostSecret.length >= 24
        ? stored.hostSecret.slice(0, 256)
        : defaults.hostSecret,
    relayRoom:
      typeof stored.relayRoom === 'string' && stored.relayRoom.trim()
        ? stored.relayRoom.trim().slice(0, 64)
        : defaults.relayRoom,
  };
}

export function describeLink(link) {
  if (!link) return { state: 'desconectado', label: 'Desconectado', detail: 'Sin teléfono vinculado' };
  const labels = {
    esperando: 'En espera',
    conectando: 'Conectando',
    conectado: 'Conectado',
    reconectando: 'Reconectando',
    desconectado: 'Desconectado',
  };
  return { state: link.state, label: labels[link.state] || link.state, detail: link.detail || '' };
}

