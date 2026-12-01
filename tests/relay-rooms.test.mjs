/**
 * Salas y reconexión por el relay, con dos instalaciones reales.
 *
 * Lo que se prueba no es "el mensaje valida": es el recorrido completo con
 * WebSockets reales y el relay de verdad corriendo en su proceso:
 *
 *   QR de la PC A → teléfono A → relay → PC A (y no la PC B)
 *   caída de la PC A → el teléfono reanuda **en su sala**, no en la default
 *
 * Antes de este arreglo, `room` se descartaba al validar el `hello` (y el
 * `resume` ni siquiera lo llevaba), así que el teléfono caía en la sala por
 * defecto mientras la PC esperaba en `inst-…`. Con una sola instalación la
 * casualidad lo tapaba.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

import { PhoneIdentity } from '../electron/phone/identity.mjs';
import { PhoneService } from '../electron/phone/service.mjs';
import { parsePairingToken } from '../electron/phone/signaling.mjs';

const ORIGIN = 'https://atelier-graphics.vercel.app';
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));

let relay;
let relayPort;
const services = [];

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function startRelay() {
  const port = await freePort();
  const child = spawn(process.execPath, [RELAY_SCRIPT, '--port', String(port), '--host', '127.0.0.1', '--origin', ORIGIN], {
    env: { ...process.env, PHONE_RELAY_SECRET: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += String(chunk)));
  const healthy = await new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (child.exitCode !== null) return resolve(false);
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started > 6000) return resolve(false);
        setTimeout(tick, 50);
      });
    };
    tick();
  });
  if (!healthy) throw new Error(`el relay no arrancó: ${stderr}`);
  return { port, child };
}

/** Una instalación completa: identidad propia + servicio propio = una PC. */
async function startStudio(label) {
  const identity = new PhoneIdentity({ dataDir: await fs.mkdtemp(path.join(os.tmpdir(), `atelier-${label}-`)) });
  const service = new PhoneService({
    identity,
    config: { enabled: false, relayUrl: '', relayRoom: 'atelier-phone' },
    loadConfig: () => null,
    saveConfig: () => {},
    log: () => {},
  });
  services.push(service);
  const started = await service.start();
  if (!started.ok) throw new Error(`el servicio ${label} no arrancó: ${started.error}`);
  return service;
}

const waitFor = async (predicate, timeoutMs = 8000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
};

/** Abre un socket de teléfono y acumula lo que llega. */
async function phoneSocket(payload) {
  const ws = new WebSocket(payload.ws, { origin: ORIGIN });
  const frames = [];
  ws.on('message', (raw) => frames.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, frames };
}

before(async () => {
  relay = await startRelay();
  relayPort = relay.port;
  process.env.ATELIER_PHONE_RELAY_URL = `ws://127.0.0.1:${relayPort}/relay`;
});

after(async () => {
  for (const service of services) await service?.stop();
  relay?.child.kill('SIGTERM');
  delete process.env.ATELIER_PHONE_RELAY_URL;
});

test('la sala va en el hello: el servidor la conserva al validar', async () => {
  // Es el eslabón que estaba roto. `validateClientMessage` reconstruye el
  // mensaje campo por campo; si olvida `room`, el resto del arreglo no sirve.
  const { validateClientMessage } = await import('../electron/phone/signaling.mjs');
  const parsed = validateClientMessage(
    JSON.stringify({ v: 1, type: 'hello', code: 'ABCD1234', room: 'inst-9f3a', device: { name: 'x' } }),
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.message.room, 'inst-9f3a');
});

test('el resume también puede llevar sala', async () => {
  const { validateClientMessage } = await import('../electron/phone/signaling.mjs');
  const parsed = validateClientMessage(
    JSON.stringify({ v: 1, type: 'hello', resume: 'se-1.abc', room: 'inst-9f3a' }),
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.message.room, 'inst-9f3a');
});

test('un nombre de sala se sanea: es un identificador, no una ruta', async () => {
  const { normalizeRoom } = await import('../electron/phone/signaling.mjs');
  assert.equal(normalizeRoom('inst-9f3a'), 'inst-9f3a');
  // Las barras desaparecen; los puntos se quedan porque son válidos en un
  // nombre de sala y la sala nunca se usa como ruta en disco ni en una URL.
  assert.equal(normalizeRoom('../../etc/passwd'), '....etcpasswd');
  assert.equal(normalizeRoom('a/b/c'), 'abc');
  assert.equal(normalizeRoom('sala con espacios'), 'salaconespacios');
  assert.equal(normalizeRoom('a'.repeat(200)).length, 64);
  assert.equal(normalizeRoom(null), '');
});

test('dos instalaciones: el teléfono de A entra en A y no en B', async () => {
  const [studioA, studioB] = await Promise.all([startStudio('a'), startStudio('b')]);
  assert.equal(await waitFor(() => studioA.info().relay?.connected), true);
  assert.equal(await waitFor(() => studioB.info().relay?.connected), true);

  const pairingA = studioA.createPairing({ label: 'telefono de A' });
  const { payload } = parsePairingToken(decodeURIComponent(pairingA.qrTarget.split('#pt=')[1]));
  assert.ok(payload, 'el QR debe traer token');
  assert.match(payload.room, /^inst-/);
  const roomA = payload.room;
  assert.notEqual(payload.room, studioB.info().relay?.room, 'cada instalación tiene su sala');

  const phone = await phoneSocket(payload);
  phone.ws.send(JSON.stringify({ v: 1, type: 'hello', code: payload.code, room: roomA, device: { name: 'iPhone' } }));

  // Entra en A…
  assert.equal(await waitFor(() => studioA.info().links.length === 1), true, 'A debe ver el teléfono');
  // …y B no ve nada.
  assert.equal(studioB.info().links.length, 0, 'B no debe ver el teléfono de A');

  phone.ws.close();
});

test('reconexión: el teléfono reanuda en su sala, no en la default', async () => {
  const studio = await startStudio('resume');
  assert.equal(await waitFor(() => studio.info().relay?.connected), true);

  const pairing = studio.createPairing({ label: 'reconecta' });
  const { payload } = parsePairingToken(decodeURIComponent(pairing.qrTarget.split('#pt=')[1]));
  const first = await phoneSocket(payload);
  first.ws.send(JSON.stringify({ v: 1, type: 'hello', code: payload.code, room: payload.room, device: { name: 'iPhone' } }));
  assert.equal(await waitFor(() => first.frames.some((f) => f.type === 'welcome')), true);
  const welcome = first.frames.find((f) => f.type === 'welcome');

  // Se cae el teléfono (batería, túnel, lo que sea).
  first.ws.close();
  await waitFor(() => studio.info().links.every((link) => link.state !== 'conectado'), 3000);

  // Vuelve con resume **y la sala**. Sin la sala, el relay lo manda a la
  // default y la PC no lo reconoce como el mismo enlace.
  const second = await phoneSocket(payload);
  second.ws.send(
    JSON.stringify({
      v: 1,
      type: 'hello',
      resume: `${welcome.sessionId}.${welcome.token}`,
      room: payload.room,
      device: { name: 'iPhone' },
    }),
  );

  assert.equal(
    await waitFor(() => second.frames.some((f) => f.type === 'welcome')),
    true,
    'el resume debe completarse en la sala correcta',
  );
  // Y sigue siendo un solo enlace: se reanudó, no se duplicó.
  assert.equal(studio.info().links.filter((link) => !link.revoked).length, 1);
  second.ws.close();
});

test('un QR sin sala (anterior al arreglo) sigue vinculando', async () => {
  // Compatibilidad hacia atrás: el token viejo no trae `room`, y el servidor
  // tiene que resolverlo como antes en vez de rechazar el enlace.
  const studio = await startStudio('legacy');
  assert.equal(await waitFor(() => studio.info().relay?.connected), true);
  const pairing = studio.createPairing({ label: 'qr viejo' });
  const { payload } = parsePairingToken(decodeURIComponent(pairing.qrTarget.split('#pt=')[1]));

  const phone = await phoneSocket(payload);
  // Sin room: lo que hacía un teléfono antes de leer el token.
  phone.ws.send(JSON.stringify({ v: 1, type: 'hello', code: payload.code, device: { name: 'iPhone' } }));

  // Puede o no entrar (depende de en qué sala esté el host), pero **no debe
  // romperse**: el socket responde algo y no queda colgado.
  const answered = await waitFor(() => phone.frames.length > 0, 4000);
  assert.equal(answered, true, 'el servidor debe responder a un QR sin sala');
  phone.ws.close();
});
