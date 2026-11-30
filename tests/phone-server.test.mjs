/**
 * Pruebas de integración del servidor de señalización de Atelier Phone.
 *
 * Levantan el servidor real en 127.0.0.1 con un puerto libre y usan clientes
 * WebSocket reales (ws). Cubren vinculación, sesión, reconexión, revocación,
 * límites, tally y el contrato HTTP de la página del teléfono.
 *
 * No cubren el tramo WebRTC de medios (DTLS/SRTP + cámara): eso exige un
 * navegador real y está listado en docs/atelier-phone.md como pendiente de
 * prueba en dispositivos.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';

import { WebSocket } from 'ws';

import { PhoneSignalingServer } from '../electron/phone/server.mjs';

const logger = () => {};

/** Cliente de prueba con bandeja de mensajes y espera por tipo. */
class PhoneClient {
  constructor(port) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/signal`);
    this.inbox = [];
    this.waiters = [];
    this.closed = new Promise((resolve) => {
      this.ws.on('close', (code, reason) => resolve({ code, reason: String(reason) }));
    });
    this.ws.on('message', (data) => {
      const message = JSON.parse(String(data));
      this.inbox.push(message);
      for (const waiter of [...this.waiters]) waiter(message);
    });
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
  }

  waitFor(type, timeoutMs = 3000) {
    const existing = this.inbox.find((message) => message.type === type);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((fn) => fn !== check);
        reject(new Error(`timeout esperando ${type}; recibido: ${this.inbox.map((m) => m.type).join(',')}`));
      }, timeoutMs);
      const check = (message) => {
        if (message.type !== type) return;
        clearTimeout(timer);
        this.waiters = this.waiters.filter((fn) => fn !== check);
        resolve(message);
      };
      this.waiters.push(check);
    });
  }

  send(payload) {
    this.ws.send(typeof payload === 'string' ? payload : JSON.stringify({ v: 1, ...payload }));
  }

  /** Última respuesta de error del servidor, para diagnosticar fallos. */
  lastError() {
    const error = this.inbox.filter((message) => message.type === 'error').pop();
    return error ? `${error.code}: ${error.message}` : 'sin error';
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ya cerrado */
    }
  }
}

const settle = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

let server;
let events = [];

before(async () => {
  server = new PhoneSignalingServer({
    host: '127.0.0.1',
    port: 0,
    logger,
    heartbeat: false,
    onEvent: (event) => events.push(event),
  });
  const started = await server.start();
  assert.equal(started.ok, true);
});

after(async () => {
  await server.stop();
});

/**
 * Cada prueba trabaja con enlaces y clientes propios; se eliminan al terminar.
 * Los límites de intentos por IP y el cupo son del servidor: si un caso deja
 * un enlace vivo o un cliente abierto, el siguiente fallaría por cupo.
 */
const trackedClients = new Set();
const trackedLinks = new Set();

afterEach(async () => {
  for (const client of trackedClients) client.close();
  trackedClients.clear();
  await settle(80);
  for (const id of trackedLinks) await server.forget(id);
  trackedLinks.clear();
});

/**
 * Vincula un cliente con un código nuevo y devuelve { client, welcome }.
 * El servidor de prueba trabaja a host 127.0.0.1: todos los clientes comparten
 * la cuota por IP, así que el límite se aísla con un reloj propio.
 */
let pairClock = Date.now();
async function pair(deviceName = 'iPhone de prueba') {
  pairClock += 61_000;
  server.pairings.ipWindowMs = 1;
  server.pairings.ipMaxFailures = 1000;
  const pairing = server.createPairing({ label: deviceName });
  const client = new PhoneClient(server.port);
  trackedClients.add(client);
  await client.open();
  client.send({ type: 'hello', code: pairing.code, device: { name: deviceName, platform: 'iOS', app: 'test' } });
  let welcome;
  try {
    welcome = await client.waitFor('welcome');
  } catch (err) {
    throw new Error(`no se pudo vincular: ${client.lastError()} · ${err.message}`);
  }
  trackedLinks.add(welcome.linkId);
  return { client, welcome, pairing };
}

function linkOf(welcome) {
  return server.links.get(welcome.linkId);
}

/* ------------------------------------------------------------------ */
/* HTTP                                                              */
/* ------------------------------------------------------------------ */

test('la página del teléfono y el health responden sin secretos', async () => {
  const health = await fetch(`http://127.0.0.1:${server.port}/health`).then((response) => response.json());
  assert.equal(health.ok, true);
  assert.equal(health.service, 'atelier-phone');
  assert.equal(health.secure, false);

  const page = await fetch(`http://127.0.0.1:${server.port}/phone`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /ATELIER PHONE/);
  assert.match(html, /getUserMedia/);
  // La página de referencia no trae tokens ni claves del servicio.
  assert.doesNotMatch(html, /turnSecret|tlsKey/);
});

test('/api/pair valida el código sin consumirlo', async () => {
  const pairing = server.createPairing({ label: 'Prueba API' });
  const response = await fetch(`http://127.0.0.1:${server.port}/api/pair?c=${pairing.code}`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.code, pairing.code);
  assert.equal(body.ws, `ws://127.0.0.1:${server.port}/signal`);
  assert.equal(Array.isArray(body.iceServers), true);
  assert.equal(body.turn, false);

  const invalid = await fetch(`http://127.0.0.1:${server.port}/api/pair?c=ZZZZZZZZ`);
  assert.equal(invalid.status, 404);
  const shortCode = await fetch(`http://127.0.0.1:${server.port}/api/pair?c=ABC`);
  assert.equal(shortCode.status, 400);
});

/* ------------------------------------------------------------------ */
/* vinculación                                                       */
/* ------------------------------------------------------------------ */

test('vinculación: código → welcome → estado esperando', async () => {
  const { client, welcome } = await pair();
  assert.equal(welcome.type, 'welcome');
  assert.equal(welcome.v, 1);
  assert.ok(welcome.sessionId);
  assert.ok(welcome.token);
  assert.equal(welcome.pc.offerer, 'pc');
  assert.equal(linkOf(welcome).state, 'esperando');
  assert.equal(linkOf(welcome).peer.name, 'iPhone de prueba');
  client.close();
  await settle();
});

test('el código es de un solo uso', async () => {
  const { client, pairing } = await pair();
  const reuse = new PhoneClient(server.port);
  await reuse.open();
  reuse.send({ type: 'hello', code: pairing.code });
  const error = await reuse.waitFor('error');
  assert.equal(error.code, 'code_used');
  const closed = await reuse.closed;
  assert.equal(closed.code, 4401);
  client.close();
  await settle();
});

test('un código inexistente corta la conexión con 4401', async () => {
  const client = new PhoneClient(server.port);
  await client.open();
  client.send({ type: 'hello', code: 'ZZZZZZZZ' });
  const error = await client.waitFor('error');
  assert.equal(error.code, 'bad_code');
  assert.equal((await client.closed).code, 4401);
});

test('sin hello la conexión se cierra sola', async () => {
  const client = new PhoneClient(server.port);
  await client.open();
  client.send({ type: 'signal', kind: 'answer', pcId: 'pc-1', sdp: 'v=0' });
  assert.equal((await client.closed).code, 4401);
});

test('un mensaje que no es JSON se rechaza sin romper el servidor', async () => {
  const { client } = await pair();
  client.ws.send('esto no es json {');
  const error = await client.waitFor('error');
  assert.equal(error.code, 'protocol');
  const stillUp = await fetch(`http://127.0.0.1:${server.port}/health`).then((response) => response.ok);
  assert.equal(stillUp, true);
  client.close();
  await settle();
});

/* ------------------------------------------------------------------ */
/* señalización                                                      */
/* ------------------------------------------------------------------ */

test('la respuesta del teléfono llega al receptor de la PC', async () => {
  events = [];
  const { client, welcome } = await pair();
  client.send({ type: 'signal', kind: 'answer', pcId: 'pc-1', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0' });
  await settle();
  const answer = events.find((event) => event.type === 'answer');
  assert.ok(answer, 'el proceso principal recibió la respuesta');
  assert.equal(answer.linkId, welcome.linkId);
  assert.equal(answer.pcId, 'pc-1');
  assert.match(answer.sdp, /^v=0/);

  events = [];
  client.send({
    type: 'signal',
    kind: 'candidate',
    pcId: 'pc-1',
    candidate: { candidate: 'candidate:2 1 udp 1 192.168.0.10 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 },
  });
  await settle();
  const candidate = events.find((event) => event.type === 'candidate');
  assert.ok(candidate);
  assert.equal(candidate.candidate.sdpMLineIndex, 0);
  client.close();
  await settle();
});

test('el teléfono no puede mandar una oferta WebRTC', async () => {
  const { client } = await pair();
  client.send({ type: 'signal', kind: 'offer', pcId: 'pc-1', sdp: 'v=0' });
  const error = await client.waitFor('error');
  assert.equal(error.code, 'unsupported');
  client.close();
  await settle();
});

test('ping responde pong y las estadísticas del teléfono se guardan acotadas', async () => {
  const { client, welcome } = await pair();
  client.send({ type: 'ping', id: 77 });
  const pong = await client.waitFor('pong');
  assert.equal(pong.id, 77);

  client.send({ type: 'stats', data: { fps: 30, rttMs: 12, batteryPercent: 500, width: 1280, height: 720 } });
  await settle(200);
  const stats = linkOf(welcome).phoneStats;
  assert.equal(stats.fps, 30);
  assert.equal(stats.rttMs, 12);
  assert.equal(stats.width, 1280);
  assert.equal(stats.batteryPercent, undefined);
  client.close();
  await settle();
});

/* ------------------------------------------------------------------ */
/* estados                                                           */
/* ------------------------------------------------------------------ */

test('estados reales: conectando → conectado → reconectando → desconectado', async () => {
  const { client, welcome } = await pair();
  const link = linkOf(welcome);

  server.setPcState(welcome.linkId, 'conectado', 'video y audio');
  assert.equal(server.listLinks().find((item) => item.id === welcome.linkId).state, 'conectado');

  server.setMetrics(welcome.linkId, { rttMs: 45, fps: 29.97, lossPercent: 0.4, width: 1280, height: 720 });
  const withMetrics = server.listLinks().find((item) => item.id === welcome.linkId);
  assert.equal(withMetrics.metrics.rttMs, 45);
  assert.equal(withMetrics.metrics.lossPercent, 0.4);

  client.close();
  await settle(200);
  const reconnecting = server.listLinks().find((item) => item.id === welcome.linkId);
  assert.equal(reconnecting.state, 'reconectando');
  assert.ok(reconnecting.graceRemainingMs > 0);

  // Se simula el vencimiento de la ventana de gracia sin esperar 60s reales.
  link.graceUntil = Date.now() - 1;
  server.sweep();
  assert.equal(server.listLinks().find((item) => item.id === welcome.linkId).state, 'desconectado');
  await server.forget(welcome.linkId);
});

test('el servicio refleja si el enlace está en uso por una fuente', async () => {
  const { client, welcome } = await pair('En escena');
  assert.equal(linkOf(welcome).attached, false);
  assert.equal(server.attach(welcome.linkId, true), true);
  assert.equal(linkOf(welcome).attached, true);
  assert.equal(server.attach(welcome.linkId, false), true);
  assert.equal(linkOf(welcome).attached, false);
  assert.equal(server.attach('no-existe', true), false);
  client.close();
  await settle();
});

/* ------------------------------------------------------------------ */
/* seguridad del origen y del relay                                  */
/* ------------------------------------------------------------------ */

test('el WebSocket solo acepta el origen de la app del teléfono o el propio', async () => {
  const { PhoneSignalingServer } = await import('../electron/phone/server.mjs');
  const local = new PhoneSignalingServer({
    host: '127.0.0.1',
    port: 0,
    heartbeat: false,
    logger,
    extraOrigins: ['https://atelier-graphics.vercel.app'],
  });
  await local.start();
  const rejected = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${local.port}/signal`, {
      origin: 'https://sitio-ajeno.example.com',
    });
    socket.on('unexpected-response', (_req, response) => resolve(response.statusCode));
    socket.on('open', () => resolve(0));
    socket.on('error', () => resolve(0));
  });
  assert.equal(rejected, 403);

  const accepted = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${local.port}/signal`, {
      origin: 'https://atelier-graphics.vercel.app',
    });
    socket.on('open', () => resolve(true));
    socket.on('error', () => resolve(false));
  });
  assert.equal(accepted, true);
  await local.stop();
});

test('el origen de producción de Atelier Phone se acepta y uno parecido no', async () => {
  const { PhoneSignalingServer } = await import('../electron/phone/server.mjs');
  const local = new PhoneSignalingServer({
    host: '127.0.0.1',
    port: 0,
    heartbeat: false,
    logger,
    extraOrigins: ['https://atelier-graphics.vercel.app'],
  });
  await local.start();
  const attempt = (origin) =>
    new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${local.port}/signal`, { origin });
      socket.on('open', () => {
        socket.close();
        resolve('open');
      });
      socket.on('unexpected-response', (_req, response) => resolve(response.statusCode));
      socket.on('error', () => resolve('error'));
    });
  assert.equal(await attempt('https://atelier-graphics.vercel.app'), 'open');
  // Homógrafos y subdominios ajenos siguen fuera.
  assert.equal(await attempt('https://atelier-graphics.vercel.app.evil.example'), 403);
  assert.equal(await attempt('https://atelier-graphics.vercel.app:8443'), 403);
  assert.equal(await attempt('http://atelier-graphics.vercel.app'), 403);
  await local.stop();
});

test('sin trustProxy, x-forwarded-host no permite falsificar el origen propio', async () => {
  const { PhoneSignalingServer } = await import('../electron/phone/server.mjs');
  const local = new PhoneSignalingServer({ host: '127.0.0.1', port: 0, heartbeat: false, logger });
  await local.start();
  // Un atacante intenta que su origen parezca el propio declarando el host.
  const forged = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${local.port}/signal`, {
      origin: 'https://malo.example',
      headers: { 'x-forwarded-host': 'malo.example' },
    });
    socket.on('open', () => {
      socket.close();
      resolve('open');
    });
    socket.on('unexpected-response', (_req, response) => resolve(response.statusCode));
    socket.on('error', () => resolve('error'));
  });
  assert.equal(forged, 403);
  await local.stop();

  // Con trustProxy (detrás de un proxy real) el host reenviado sí se usa.
  const proxied = new PhoneSignalingServer({
    host: '127.0.0.1',
    port: 0,
    heartbeat: false,
    logger,
    trustProxy: true,
  });
  await proxied.start();
  const allowed = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${proxied.port}/signal`, {
      origin: 'https://malo.example',
      headers: { 'x-forwarded-host': 'malo.example', 'x-forwarded-proto': 'https' },
    });
    socket.on('open', () => {
      socket.close();
      resolve('open');
    });
    socket.on('unexpected-response', (_req, response) => resolve(response.statusCode));
    socket.on('error', () => resolve('error'));
  });
  assert.equal(allowed, 'open');
  await proxied.stop();
});

test('con secreto de relay, el WebSocket exige el token del proxy', async () => {
  const { PhoneSignalingServer } = await import('../electron/phone/server.mjs');
  const secret = 'relay-de-prueba-suficientemente-largo';
  const local = new PhoneSignalingServer({
    host: '127.0.0.1',
    port: 0,
    heartbeat: false,
    logger,
    relaySecret: secret,
  });
  await local.start();
  const withoutToken = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${local.port}/signal`);
    socket.on('unexpected-response', (_req, response) => resolve(response.statusCode));
    socket.on('open', () => resolve(0));
    socket.on('error', () => resolve(0));
  });
  assert.equal(withoutToken, 401);
  const withToken = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${local.port}/signal?rt=${secret}`);
    socket.on('open', () => resolve(true));
    socket.on('error', () => resolve(false));
  });
  assert.equal(withToken, true);
  // La página que sirve la propia PC comparte origen y no necesita el token.
  const localPage = await new Promise((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${local.port}/signal`, {
      origin: `http://127.0.0.1:${local.port}`,
    });
    socket.on('open', () => resolve(true));
    socket.on('error', () => resolve(false));
  });
  assert.equal(localPage, true);
  await local.stop();
});

/* ------------------------------------------------------------------ */
/* reconexión                                                        */
/* ------------------------------------------------------------------ */

test('reconexión: la sesión temporal vuelve a vincular sin código nuevo', async () => {
  const { client, welcome } = await pair('Android de prueba');
  server.setPcState(welcome.linkId, 'conectado', 'video y audio');
  client.close();
  await settle(200);

  const again = new PhoneClient(server.port);
  await again.open();
  events = [];
  again.send({ type: 'hello', resume: `${welcome.sessionId}.${welcome.token}`, device: { name: 'Android de prueba' } });
  const second = await again.waitFor('welcome');
  assert.equal(second.linkId, welcome.linkId);
  assert.equal(linkOf(welcome).ws, true);
  // El proceso principal recibe el aviso para ofertar otra vez y sabe que es
  // una reanudación (el renderer consulta antes el enlace de medios vivo).
  const resumed = events.find((event) => event.type === 'peer' && event.link.id === welcome.linkId);
  assert.ok(resumed);
  assert.equal(resumed.resumed, true);
  again.close();
  await settle();
  await server.forget(welcome.linkId);
});

test('al reanudar, el tally vigente se reaplica sin esperar al operador', async () => {
  const { client, welcome } = await pair('Tally resume');
  server.setPcState(welcome.linkId, 'conectado', 'video y audio');
  assert.equal(server.setPgm(welcome.linkId, true, 'CALLE'), true);
  assert.equal((await client.waitFor('pgm')).onAir, true);
  client.close();
  await settle(150);

  const again = new PhoneClient(server.port);
  await again.open();
  again.send({ type: 'hello', resume: `${welcome.sessionId}.${welcome.token}` });
  await again.waitFor('welcome');
  const tally = await again.waitFor('pgm', 3000);
  assert.equal(tally.onAir, true);
  assert.equal(tally.scene, 'CALLE');
  again.close();
  await settle();
  await server.forget(welcome.linkId);
});

test('una sesión con token inválido no puede reanudar', async () => {
  const { client, welcome } = await pair();
  const forged = new PhoneClient(server.port);
  await forged.open();
  forged.send({ type: 'hello', resume: `${welcome.sessionId}.token-invalido` });
  const error = await forged.waitFor('error');
  assert.equal(error.code, 'resume_failed');
  assert.equal((await forged.closed).code, 4404);
  client.close();
  await settle();
  await server.forget(welcome.linkId);
});

/* ------------------------------------------------------------------ */
/* desconexión                                                       */
/* ------------------------------------------------------------------ */

test('el operador desconecta: se corta el socket y la sesión deja de servir', async () => {
  const { client, welcome } = await pair();
  assert.equal(server.revoke(welcome.linkId), true);
  await settle(150);
  const snapshot = server.listLinks().find((item) => item.id === welcome.linkId);
  assert.equal(snapshot.state, 'desconectado');
  assert.equal(snapshot.revoked, true);

  const reconnect = new PhoneClient(server.port);
  await reconnect.open();
  reconnect.send({ type: 'hello', resume: `${welcome.sessionId}.${welcome.token}` });
  assert.equal((await reconnect.waitFor('error')).code, 'resume_failed');
  await server.forget(welcome.linkId);
});

test('el teléfono puede cerrar la sesión con bye', async () => {
  const { client, welcome } = await pair();
  client.send({ type: 'bye', reason: 'operador del teléfono' });
  await settle(150);
  const snapshot = server.listLinks().find((item) => item.id === welcome.linkId);
  assert.equal(snapshot.revoked, true);
  assert.equal(snapshot.state, 'desconectado');
  await server.forget(welcome.linkId);
});

test('al detener el servicio se liberan los teléfonos', async () => {
  const local = new PhoneSignalingServer({ host: '127.0.0.1', port: 0, logger });
  await local.start();
  const pairing = local.createPairing({ label: 'Temporal' });
  const client = new PhoneClient(local.port);
  await client.open();
  client.send({ type: 'hello', code: pairing.code });
  const welcome = await client.waitFor('welcome');
  await local.stop('fin de prueba');
  assert.equal((await client.closed).code, 1001);
  assert.equal(local.listLinks().find((item) => item.id === welcome.linkId).revoked, true);
});

/* ------------------------------------------------------------------ */
/* cupo y tally                                                      */
/* ------------------------------------------------------------------ */

test('se respeta el cupo de teléfonos configurado', async () => {
  const local = new PhoneSignalingServer({ host: '127.0.0.1', port: 0, logger, maxLinks: 1 });
  await local.start();
  const first = local.createPairing({ label: 'Uno' });
  const a = new PhoneClient(local.port);
  await a.open();
  a.send({ type: 'hello', code: first.code });
  await a.waitFor('welcome');

  const second = local.createPairing({ label: 'Dos' });
  const b = new PhoneClient(local.port);
  await b.open();
  b.send({ type: 'hello', code: second.code });
  const error = await b.waitFor('error');
  assert.equal(error.code, 'capacity');
  assert.equal((await b.closed).code, 4409);
  a.close();
  await local.stop();
});

test('el tally solo llega al teléfono si su fuente está al aire', async () => {
  const { client, welcome } = await pair();
  assert.equal(server.setPgm(welcome.linkId, true, 'EN VIVO'), true);
  const onAir = await client.waitFor('pgm');
  assert.equal(onAir.onAir, true);
  assert.equal(onAir.scene, 'EN VIVO');
  assert.equal(server.setPgm(welcome.linkId, false), true);
  const offAir = await new Promise((resolve) => {
    const timer = setInterval(() => {
      const last = client.inbox.filter((message) => message.type === 'pgm').pop();
      if (last && last.onAir === false) {
        clearInterval(timer);
        resolve(last);
      }
    }, 30);
    setTimeout(() => {
      clearInterval(timer);
      resolve(null);
    }, 2000);
  });
  assert.ok(offAir);
  assert.equal(offAir.onAir, false);
  client.close();
  await settle();
  await server.forget(welcome.linkId);
});

test('no se puede mandar PGM a un enlace sin socket', async () => {
  const { client, welcome } = await pair();
  client.close();
  await settle(150);
  assert.equal(server.setPgm(welcome.linkId, true, 'EN VIVO'), false);
  const snapshot = server.listLinks().find((item) => item.id === welcome.linkId);
  assert.equal(snapshot.pgm.onAir, false);
  // El servidor sigue ofreciendo el enlace para reconectar.
  assert.equal(snapshot.state, 'reconectando');
  await server.forget(welcome.linkId);
});
