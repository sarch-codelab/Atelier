/**
 * La confirmación `authenticated`, contra el relay real.
 *
 * Lo que se prueba, y por qué cada cosa:
 *   1. tras un canje válido llega **una sola** respuesta, y es la confirmación;
 *   2. con ticket inventado, nonce incorrecto o reuso **no llega ninguna**;
 *   3. la respuesta **no lleva secretos**: ni ticket, ni nonce, ni sessionId,
 *      ni expiresIn, ni el token del llamador;
 *   4. con la bandera apagada no llega nada (el comportamiento sigue igual).
 *
 * El punto 3 es el que motivó esta ronda: el endpoint provisional acepta un
 * `sessionId` del cliente sin demostrar que exista una sesión; devolverlo haría
 * que un dato del cliente pareciera confirmado por el servidor.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

const ORIGIN = 'https://atelier-graphics.vercel.app';
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));
const SECRET = 'secreto-de-prueba-para-la-respuesta-largo';
const STUDIO = 'st_respuesta';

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
        ATELIER_DEV_STUDIOS: STUDIO,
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

function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/account`, { origin: ORIGIN });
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

async function mint(port, body = { studioId: STUDIO }) {
  const response = await fetch(`http://127.0.0.1:${port}/atelier/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

let conRespuesta;
let sinRespuesta;

before(async () => {
  conRespuesta = await startRelay({ ATELIER_AUTH_RESPONSE: '1' });
  sinRespuesta = await startRelay({});
});
after(() => {
  conRespuesta?.child?.kill('SIGTERM');
  sinRespuesta?.child?.kill('SIGTERM');
});

test('tras un canje válido llega exactamente una confirmación', async () => {
  const emitido = await mint(conRespuesta.port);
  const client = connect(conRespuesta.port);
  await client.opened;
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(200);

  assert.equal(client.messages.length, 1, 'debe llegar una sola respuesta');
  assert.deepEqual(client.messages[0], { v: 2, type: 'authenticated' });
  assert.equal(client.closes.length, 0, 'la conexión sigue abierta');
  client.ws.close();
});

test('la confirmación no lleva secretos ni datos inventados', async () => {
  const emitido = await mint(conRespuesta.port);
  const client = connect(conRespuesta.port);
  await client.opened;
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(200);

  const respuesta = client.messages[0];
  const texto = JSON.stringify(respuesta);
  // Ni un solo campo además de v y type: si aparece algo, es un dato que no
  // podemos sostener.
  assert.deepEqual(Object.keys(respuesta).sort(), ['type', 'v']);
  for (const prohibido of ['sessionId', 'expiresIn', 'ticket', 'connectionNonce', 'token', 'accountId', 'studioId']) {
    assert.equal(prohibido in respuesta, false, `no debe viajar ${prohibido}`);
  }
  // Y el valor del ticket tampoco puede aparecer por ninguna vía.
  assert.equal(texto.includes(emitido.body.ticket), false);
  assert.equal(texto.includes(emitido.body.connectionNonce), false);
  // Ni el secreto del relay.
  assert.equal(texto.includes(SECRET), false);
  client.ws.close();
});

test('con ticket inventado no llega ninguna confirmación', async () => {
  const client = connect(conRespuesta.port);
  await client.opened;
  client.ws.send(JSON.stringify({ type: 'auth', ticket: 'A'.repeat(43), connectionNonce: 'x'.repeat(32) }));
  await sleep(250);
  assert.equal(client.messages.length, 0);
  assert.equal(client.closes[0]?.code, 4401);
});

test('con nonce incorrecto no llega confirmación, y el ticket sobrevive', async () => {
  const emitido = await mint(conRespuesta.port);
  const atacante = connect(conRespuesta.port);
  await atacante.opened;
  atacante.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: 'n'.repeat(32) }),
  );
  await sleep(250);
  assert.equal(atacante.messages.length, 0, 'el nonce malo no confirma nada');

  // El dueño sí entra, y recibe su confirmación.
  const dueno = connect(conRespuesta.port);
  await dueno.opened;
  dueno.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(200);
  assert.equal(dueno.messages[0]?.type, 'authenticated');
  dueno.ws.close();
});

test('un ticket reutilizado no confirma', async () => {
  const emitido = await mint(conRespuesta.port);
  const uno = connect(conRespuesta.port);
  await uno.opened;
  uno.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(200);
  assert.equal(uno.messages.length, 1);

  const dos = connect(conRespuesta.port);
  await dos.opened;
  dos.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(250);
  assert.equal(dos.messages.length, 0, 'el segundo no recibe confirmación');
  assert.equal(dos.closes[0]?.code, 4401);
  uno.ws.close();
});

test('sin la bandera no llega confirmación: el comportamiento sigue igual', async () => {
  const emitido = await mint(sinRespuesta.port);
  const client = connect(sinRespuesta.port);
  await client.opened;
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(250);
  assert.equal(client.messages.length, 0, 'sin bandera, el relay autentica en silencio como antes');
  assert.equal(client.closes.length, 0, 'pero el socket queda autenticado');
  client.ws.close();
});

test('la confirmación llega antes que cualquier otro mensaje', async () => {
  const emitido = await mint(conRespuesta.port);
  const client = connect(conRespuesta.port);
  await client.opened;
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(120);
  // Después del auth, un hello: la confirmación tiene que seguir siendo la
  // primera, y el hello no se mezcla con ella.
  client.ws.send(JSON.stringify({ type: 'hello', code: '12345678' }));
  await sleep(200);
  assert.equal(client.messages[0].type, 'authenticated', 'la confirmación va primero');
  client.ws.close();
});
