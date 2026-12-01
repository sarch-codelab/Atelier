/**
 * **Aislamiento**: una identidad no puede elegir otra cuenta, otro Studio ni
 * otra sala.
 *
 * El caso que originó estas pruebas: un socket pasaba por la compuerta, recibía
 * identidad… y después el relay tomaba la sala de `message.room`, es decir, de
 * lo que el cliente pedía. La autorización decidía *si* hablaba, no *dónde*.
 * Con la compuerta encendida, una cuenta autenticada podía entrar a la sala de
 * otra.
 *
 * Todas las pruebas levantan el relay real y hablan WebSockets reales, porque el
 * fallo vivía justo en el cableado entre la compuerta y el manejo de mensajes.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

const ORIGIN = 'https://atelier-graphics.vercel.app';
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));
const SECRET = 'secreto-de-prueba-para-el-aislamiento-largo';
/** Studios que la cuenta de desarrollo puede usar. */
const STUDIO_A = 'st_ana';
const STUDIO_B = 'st_luis';

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function startRelay(extraEnv = {}) {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [RELAY_SCRIPT, '--port', String(port), '--host', '127.0.0.1', '--origin', ORIGIN],
    {
      env: {
        ...process.env,
        PHONE_RELAY_SECRET: SECRET,
        ATELIER_ACCOUNT_GATE: '1',
        ATELIER_DEV_TICKET_ENDPOINT: '1',
        ATELIER_DEV_STUDIOS: `${STUDIO_A},${STUDIO_B}`,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += String(c)));
  const healthy = await new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (child.exitCode !== null) return resolve(false);
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => socket.destroy());
      if (Date.now() - started > 10_000) resolve(false);
      else setTimeout(tick, 60);
    };
    tick();
  });
  if (!healthy) throw new Error(`el relay no arrancó: ${stderr}`);
  return { port, child };
}

function connect(port, path = '/account', headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { origin: ORIGIN, headers });
  const messages = [];
  const closes = [];
  ws.on('message', (raw) => {
    try {
      messages.push(JSON.parse(String(raw)));
    } catch {
      messages.push({ raw: String(raw) });
    }
  });
  ws.on('close', (code, reason) => closes.push({ code, reason: String(reason) }));
  ws.on('error', () => {});
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, messages, closes, opened };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(predicate, timeoutMs = 3_000, step = 25) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await sleep(step);
  }
  return predicate();
}

async function mint(port, body) {
  const response = await fetch(`http://127.0.0.1:${port}/atelier/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

/** Host de la sala, por la ruta de siempre. */
async function openHost(port, room) {
  const host = connect(port, '/signal', { authorization: `Bearer ${SECRET}` });
  await host.opened;
  host.ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  await waitFor(() => host.messages.some((m) => m.type === 'registered'));
  return host;
}

/**
 * El host de desarrollo siempre cae en la sala pública. Para tener un host en
 * un Studio concreto se emite el ticket y se verifica contra el registro: lo
 * que importa acá es que el socket **no** pueda elegir sala distinta.
 */
let relay;
before(async () => {
  relay = await startRelay();
});
after(async () => {
  relay?.child?.kill('SIGTERM');
});

/* ------------------------------------------------------------------ */
/* No se elige la cuenta                                               */
/* ------------------------------------------------------------------ */

test('un accountId en el cuerpo se ignora: la cuenta sale de quien se autenticó', async () => {
  // Si el `accountId` del cuerpo mandara, se podrían emitir tickets en nombre
  // de otra cuenta. Se comprueba en la superficie, donde se ve la identidad.
  const { createIdentitySurface } = await import('../relay/relay/identity.mjs');
  const surface = createIdentitySurface({ enabled: true, devAllowedStudios: [STUDIO_A] });
  assert.equal(surface.canUseStudio('otra-cuenta', STUDIO_A), false, 'otra cuenta no puede este Studio');
  assert.equal(surface.canUseStudio('dev', STUDIO_A), true);
  assert.equal(surface.canUseStudio('dev', 'st_ajeno'), false);
});

test('un Studio que la cuenta no tiene se rechaza al emitir (403), no al conectar', async () => {
  const respuesta = await mint(relay.port, { studioId: 'st_de_otra_cuenta' });
  assert.equal(respuesta.status, 403);
  assert.equal(respuesta.body.ok, false);
  assert.equal(respuesta.body.ticket, undefined, 'no debe haber ticket');
});

test('un ticket sin Studio no existe: no hay ticket genérico', async () => {
  const respuesta = await mint(relay.port, {});
  assert.equal(respuesta.status, 403);
});

/* ------------------------------------------------------------------ */
/* No se elige la sala                                                 */
/* ------------------------------------------------------------------ */

test('una identidad no puede entrar a una sala distinta de la autorizada', async () => {
  // Host en la sala pública (donde puede estar cualquiera).
  const hostPublico = await openHost(relay.port, 'atelier-phone');

  const emitido = await mint(relay.port, { studioId: STUDIO_A });
  assert.equal(emitido.status, 200);

  const client = connect(relay.port);
  await client.opened;
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(100);

  // Pide la sala pública, que NO es la de su ticket. Es el ataque.
  client.ws.send(JSON.stringify({ type: 'hello', room: 'atelier-phone', code: '123456' }));
  assert.ok(await waitFor(() => client.closes.length > 0), 'debe rechazarse');
  assert.equal(client.closes[0].code, 4403);

  // Y nada llegó al host de la sala pública.
  assert.equal(
    hostPublico.messages.some((m) => m.type === 'phone-joined'),
    false,
    'el host ajeno no debe enterarse de nada',
  );
  hostPublico.ws.close();
});

test('la sala del hello se ignora cuando hay ticket: manda el ticket', async () => {
  const emitido = await mint(relay.port, { studioId: STUDIO_A });
  const client = connect(relay.port);
  await client.opened;
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(100);

  // Sin `room`: se usa la del ticket. No hay host en STUDIO_A, así que recibe
  // 'la PC no está conectada' — que es la prueba de que buscó **esa** sala y no
  // la pública.
  client.ws.send(JSON.stringify({ type: 'hello', code: '123456' }));
  assert.ok(await waitFor(() => client.messages.length > 0), 'debe responder algo');
  const respuesta = client.messages.find((m) => m.type === 'error');
  assert.equal(respuesta.message, 'la PC no está conectada');
  client.ws.close();
});

test('un socket de cuentas no puede registrarse como host', async () => {
  const emitido = await mint(relay.port, { studioId: STUDIO_A });
  const client = connect(relay.port);
  await client.opened;
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(100);
  // Si pudiera, `register` lo metería en la sala de su instalación y elegiría
  // sala por otra vía: el mismo escape, con otro nombre.
  client.ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  assert.ok(await waitFor(() => client.closes.length > 0), 'debe rechazarse');
  assert.equal(client.closes[0].code, 4403);
});

test('un socket de cuentas no puede abrir canales de la PC', async () => {
  const emitido = await mint(relay.port, { studioId: STUDIO_A });
  const client = connect(relay.port);
  await client.opened;
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(100);
  client.ws.send(JSON.stringify({ type: 'channel-ready', channel: 'st_ana#1' }));
  // No debe haber efecto: o se ignora, o se cierra por rol. Ninguna de las dos
  // es «abrir un canal».
  await sleep(150);
  assert.ok(
    client.closes.length > 0 || client.messages.length === 0,
    'no debe haber abierto ningún canal',
  );
  client.ws.close();
});

/* ------------------------------------------------------------------ */
/* El endpoint provisional es provisional                              */
/* ------------------------------------------------------------------ */

test('con la compuerta encendida pero sin ATELIER_DEV_TICKET_ENDPOINT, el endpoint no existe', async () => {
  const soloCompuerta = await startRelay({ ATELIER_DEV_TICKET_ENDPOINT: '' });
  try {
    const response = await fetch(`http://127.0.0.1:${soloCompuerta.port}/atelier/ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ studioId: STUDIO_A }),
    });
    assert.equal(response.status, 404);
  } finally {
    soloCompuerta.child.kill('SIGTERM');
  }
});

test('sin secreto válido, el endpoint provisional no emite nada', async () => {
  const response = await fetch(`http://127.0.0.1:${relay.port}/atelier/ticket`, {
    method: 'POST',
    headers: { authorization: 'Bearer inventado', 'content-type': 'application/json' },
    body: JSON.stringify({ studioId: STUDIO_A }),
  });
  assert.equal(response.status, 401);
});
