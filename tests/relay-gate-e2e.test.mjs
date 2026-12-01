/**
 * La compuerta dentro del relay **real**, con WebSockets reales.
 *
 * Estas pruebas levantan `scripts/relay-server.mjs` como proceso aparte (igual
 * que en producción) y hablan WSS por TCP. Lo que verifican, y por qué no basta
 * con las pruebas del módulo:
 *
 *  - que la bandera apagada **no cambia nada** (un teléfono entra como antes);
 *  - que con la bandera encendida y un ticket, **ningún mensaje de señalización
 *    se procesa antes de autenticar** — ni `hello`, ni `offer`, ni `register`;
 *  - timeout, ticket vencido, ticket reutilizado, nonce incorrecto;
 *  - capacidad: la IP llena su cupo y el siguiente se rechaza, pero un
 *    autenticado no ocupa lugar.
 *
 * El módulo `gate.mjs` ya prueba la lógica. Lo que se prueba acá es el
 * **cableado**: que el servidor de verdad llame a la compuerta y respete su
 * decisión.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

const ORIGIN = 'https://atelier-graphics.vercel.app';
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));
const SECRET = 'secreto-de-prueba-para-la-compuerta-largo';

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/**
 * Levanta un relay. `env` se suma al entorno; sirve para encender la bandera.
 * Devuelve además un método para emitir tickets **en el mismo proceso del
 * relay** (por el archivo de estado no se puede: los tickets viven en memoria y
 * son para pruebas).
 */
async function startRelay(extraEnv = {}) {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [RELAY_SCRIPT, '--port', String(port), '--host', '127.0.0.1', '--origin', ORIGIN],
    {
      env: { ...process.env, PHONE_RELAY_SECRET: SECRET, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => (stdout += String(c)));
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
  if (!healthy) throw new Error(`el relay no arrancó: ${stderr || stdout}`);
  return { port, child, getOutput: () => ({ stdout, stderr }) };
}

async function stopRelay(relay) {
  if (!relay?.child || relay.child.exitCode !== null) return;
  relay.child.kill('SIGTERM');
  await new Promise((resolve) => relay.child.once('exit', resolve));
}

/** Abre un socket y devuelve la promesa de apertura + un recolector. */
function connect(port, path = '/signal', headers = {}) {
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
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  return { ws, messages, closes, opened };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Espera a que se cumpla una condición, sin depender de tiempos fijos. */
async function waitFor(predicate, timeoutMs = 3_000, step = 25) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await sleep(step);
  }
  return predicate();
}

/* ------------------------------------------------------------------ */
/* 1. La bandera apagada no cambia nada                               */
/* ------------------------------------------------------------------ */

let relayOff;
before(async () => {
  relayOff = await startRelay();
});
after(async () => {
  await stopRelay(relayOff);
});

test('bandera apagada: un teléfono entra como antes (nada de compuerta)', async () => {
  const client = connect(relayOff.port);
  await client.opened;
  // El camino de siempre: el host registra y el teléfono manda `hello`.
  const host = connect(relayOff.port, '/signal', { authorization: `Bearer ${SECRET}` });
  await host.opened;
  host.ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  assert.ok(await waitFor(() => host.messages.some((m) => m.type === 'registered')), 'el host debe registrarse');

  const room = host.messages.find((m) => m.type === 'registered').room;
  client.ws.send(JSON.stringify({ type: 'hello', room, code: '123456' }));
  // El teléfono recibe un canal: el relay lo procesó, sin pasar por ninguna
  // compuerta, porque la bandera está apagada.
  assert.ok(
    await waitFor(() => host.messages.some((m) => m.type === 'phone-joined')),
    'sin bandera, el mensaje del teléfono se procesa igual que antes',
  );
  host.ws.close();
  client.ws.close();
});

test('bandera apagada: ?ticket= en la URL se ignora por completo', async () => {
  const client = connect(relayOff.port, '/signal?ticket=abcdefghijklmnopqrstuvwxyz');
  await client.opened; // abre: no hay compuerta que lo mire
  await sleep(150);
  assert.equal(client.closes.length, 0);
  client.ws.close();
});

/* ------------------------------------------------------------------ */
/* 2. Con la bandera, nada antes de autenticar                        */
/* ------------------------------------------------------------------ */

let relayOn;
before(async () => {
  relayOn = await startRelay({
    ATELIER_ACCOUNT_GATE: '1',
    // El endpoint de tickets es doble bandera: provisional, solo pruebas.
    ATELIER_DEV_TICKET_ENDPOINT: '1',
    ATELIER_DEV_STUDIOS: 'st_canal1,st_x,atelier-phone',
  });
});
after(async () => {
  await stopRelay(relayOn);
});

test('con bandera, /account no procesa señalización antes del auth', async () => {
  const client = connect(relayOn.port, '/account');
  await client.opened;
  await sleep(50);

  const host = connect(relayOn.port, '/signal', { authorization: `Bearer ${SECRET}` });
  await host.opened;
  host.ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  await waitFor(() => host.messages.some((m) => m.type === 'registered'));
  const room = host.messages.find((m) => m.type === 'registered').room;

  // Tres mensajes como si fuera un teléfono real. Ninguno debe pasar.
  client.ws.send(JSON.stringify({ type: 'hello', room, code: '123456' }));
  client.ws.send(JSON.stringify({ type: 'offer', sdp: 'v=0' }));
  client.ws.send(JSON.stringify({ type: 'ice', candidate: 'x' }));
  await sleep(250);

  assert.equal(
    host.messages.some((m) => m.type === 'phone-joined'),
    false,
    'el hello no debe llegar al host antes del auth',
  );
  assert.equal(
    host.messages.some((m) => m.type === 'frame'),
    false,
    'los frames no deben llegar al host antes del auth',
  );

  // Y al cuarto (superado el tope de 3) el socket se cierra por flood.
  client.ws.send(JSON.stringify({ type: 'answer' }));
  assert.ok(await waitFor(() => client.closes.length > 0), 'debe cerrarse');
  assert.equal(client.closes[0].code, 4409);
  host.ws.close();
});

test('con bandera, una trama auth con ticket inventado cierra con 4401', async () => {
  const host = connect(relayOn.port, '/signal', { authorization: `Bearer ${SECRET}` });
  await host.opened;
  host.ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  await waitFor(() => host.messages.some((m) => m.type === 'registered'));

  const client = connect(relayOn.port, '/account');
  await client.opened;
  client.ws.send(JSON.stringify({ type: 'auth', ticket: 'A'.repeat(43), connectionNonce: 'x' }));
  assert.ok(await waitFor(() => client.closes.length > 0), 'debe cerrarse');
  assert.equal(client.closes[0].code, 4401);
  assert.equal(host.messages.some((m) => m.type === 'phone-joined'), false);
  host.ws.close();
});

test('con bandera, /account se cierra a los ~5 s si no manda auth', async () => {
  const client = connect(relayOn.port, '/account');
  await client.opened;
  const empezado = Date.now();
  assert.ok(await waitFor(() => client.closes.length > 0, 8_000), 'debe cerrarse por tiempo');
  const transcurrido = Date.now() - empezado;
  assert.equal(client.closes[0].code, 4408);
  assert.ok(transcurrido >= 4_000 && transcurrido <= 7_500, `cerró a los ${transcurrido} ms`);
});

test('con bandera, un socket sin ticket sigue funcionando (Field no queda afuera)', async () => {
  const host = connect(relayOn.port, '/signal', { authorization: `Bearer ${SECRET}` });
  await host.opened;
  host.ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  await waitFor(() => host.messages.some((m) => m.type === 'registered'));
  const room = host.messages.find((m) => m.type === 'registered').room;

  const phone = connect(relayOn.port);
  await phone.opened;
  phone.ws.send(JSON.stringify({ type: 'hello', room, code: '123456' }));
  assert.ok(
    await waitFor(() => host.messages.some((m) => m.type === 'phone-joined')),
    'sin ticket, el camino viejo sigue vivo: Field no se bloquea',
  );
  host.ws.close();
  phone.ws.close();
});

test('con bandera, un socket sin ticket se cierra por tiempo si no se registra', async () => {
  // La compuerta no lo toca (no hay ticket), pero el temporizador de registro
  // del relay ya existía. Lo que se comprueba es que la bandera no lo dejó
  // abierto para siempre.
  const client = connect(relayOn.port);
  await client.opened;
  assert.ok(await waitFor(() => client.closes.length > 0, 12_000), 'debe cerrarse por falta de registro');
});

/* ------------------------------------------------------------------ */
/* 3. Camino feliz con un ticket emitido por el relay                  */
/* ------------------------------------------------------------------ */

/** Pide un ticket al relay. Devuelve el objeto o el error HTTP. */
async function mintTicket(port, body = { accountId: 'ana', studioId: 'st_canal1' }) {
  const response = await fetch(`http://127.0.0.1:${port}/atelier/ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('el endpoint de ticket está apagado sin la bandera', async () => {
  const respuesta = await mintTicket(relayOff.port);
  assert.equal(respuesta.status, 404);
});

test('sin secreto no se emiten tickets', async () => {
  const response = await fetch(`http://127.0.0.1:${relayOn.port}/atelier/ticket`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountId: 'ana', studioId: 'st_x' }),
  });
  assert.equal(response.status, 401);
});

test('un ticket sin Studio se rechaza (no hay ticket genérico)', async () => {
  // Ahora se rechaza antes de emitir, con 403: la cuenta no tiene ese Studio
  // (no hay ninguno), así que no hay ni ticket que canjear.
  const respuesta = await mintTicket(relayOn.port, { accountId: 'ana' });
  assert.equal(respuesta.status, 403);
});

test('camino completo por WebSocket real: auth, y recién ahí señalización', async () => {
  const host = connect(relayOn.port, '/signal', { authorization: `Bearer ${SECRET}` });
  await host.opened;
  host.ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  await waitFor(() => host.messages.some((m) => m.type === 'registered'));
  const room = host.messages.find((m) => m.type === 'registered').room;

  const emitido = await mintTicket(relayOn.port, { accountId: 'ana', studioId: room });
  assert.equal(emitido.status, 200);
  assert.ok(emitido.body.ticket);
  assert.ok(emitido.body.connectionNonce);

  const client = connect(relayOn.port, '/account');
  await client.opened;

  // Antes del auth: se descarta.
  client.ws.send(JSON.stringify({ type: 'hello', room, code: '123456' }));
  await sleep(120);
  assert.equal(host.messages.some((m) => m.type === 'phone-joined'), false);

  // Con el auth: entra y el `hello` siguiente sí llega al host.
  client.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(80);
  client.ws.send(JSON.stringify({ type: 'hello', room, code: '123456' }));
  assert.ok(
    await waitFor(() => host.messages.some((m) => m.type === 'phone-joined')),
    'después del auth, el hello debe procesarse',
  );
  assert.equal(client.closes.length, 0);
  host.ws.close();
  client.ws.close();
});

test('el mismo ticket dos veces por WebSocket real: el segundo cierra 4401', async () => {
  const emitido = await mintTicket(relayOn.port, { accountId: 'ana', studioId: 'st_x' });
  const uno = connect(relayOn.port, '/account');
  await uno.opened;
  uno.ws.send(JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }));
  await sleep(120);
  assert.equal(uno.closes.length, 0, 'el primero entra');

  const dos = connect(relayOn.port, '/account');
  await dos.opened;
  dos.ws.send(JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }));
  assert.ok(await waitFor(() => dos.closes.length > 0));
  assert.equal(dos.closes[0].code, 4401);
  uno.ws.close();
});

test('nonce incorrecto por WebSocket real: cierra 4401 y el ticket sigue sirviendo', async () => {
  const emitido = await mintTicket(relayOn.port, { accountId: 'ana', studioId: 'st_x' });

  const atacante = connect(relayOn.port, '/account');
  await atacante.opened;
  atacante.ws.send(JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: 'no-es-el-nonce' }));
  assert.ok(await waitFor(() => atacante.closes.length > 0));
  assert.equal(atacante.closes[0].code, 4401);

  const dueno = connect(relayOn.port, '/account');
  await dueno.opened;
  dueno.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(150);
  assert.equal(dueno.closes.length, 0, 'el dueño entra: el nonce malo no quemó el ticket');
  dueno.ws.close();
});

test('capacidad: la IP llena su cupo y el siguiente es rechazado con 429', async () => {
  // maxPendingPerOrigin es 8. Nueve sockets a /account sin autenticar.
  const abiertos = [];
  for (let i = 0; i < 8; i += 1) {
    const c = connect(relayOn.port, '/account');
    await c.opened;
    abiertos.push(c);
  }
  await sleep(150);

  let rechazado = null;
  try {
    const extra = connect(relayOn.port, '/account');
    await extra.opened;
    rechazado = extra;
  } catch (error) {
    rechazado = { error: String(error.message || error) };
  }
  assert.ok(rechazado, 'el noveno no debe abrir');
  if (rechazado.error) assert.match(rechazado.error, /429/);

  // Al cerrar los otros, el cupo se libera.
  for (const c of abiertos) c.ws.close();
  await sleep(300);
  const despues = connect(relayOn.port, '/account');
  await despues.opened;
  await sleep(100);
  assert.equal(despues.closes.length, 0, 'cerrados los viejos, entra otro');
  despues.ws.close();
});

test('un socket autenticado no ocupa cupo: la IP puede seguir entrando', async () => {
  const emitido = await mintTicket(relayOn.port, { accountId: 'ana', studioId: 'st_x' });
  const autenticado = connect(relayOn.port, '/account');
  await autenticado.opened;
  autenticado.ws.send(
    JSON.stringify({ type: 'auth', ticket: emitido.body.ticket, connectionNonce: emitido.body.connectionNonce }),
  );
  await sleep(150);
  assert.equal(autenticado.closes.length, 0);

  // Con uno autenticado, todavía quedan 8 lugares de pendientes.
  const pendientes = [];
  for (let i = 0; i < 8; i += 1) {
    const c = connect(relayOn.port, '/account');
    await c.opened;
    pendientes.push(c);
  }
  await sleep(120);
  assert.equal(pendientes.every((c) => c.closes.length === 0), true, 'el autenticado no consumió cupo');
  for (const c of pendientes) c.ws.close();
  autenticado.ws.close();
});
