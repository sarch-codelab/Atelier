/**
 * Prueba de extremo a extremo del camino real del noticiero:
 *
 *   paquete con relay embebido → servicio de la PC → QR → teléfono en otra red.
 *
 * No se simula ninguna pieza de producción: se levanta `scripts/relay-server.mjs`
 * como proceso aparte, el `PhoneService` con su configuración de fábrica, se
 * lee el QR que el operador ve en pantalla y un socket hace de teléfono en 4G.
 * Si esto pasa, el `.exe` puede vincular fuera de la LAN sin configurar nada.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

import { PhoneService } from '../electron/phone/service.mjs';
import { parsePairingToken } from '../electron/phone/signaling.mjs';

const SECRET = 'secreto-de-host-embebido-en-el-paquete-123456';
const ORIGIN = 'https://atelier-graphics.vercel.app';
// En Windows `URL.pathname` devuelve `/C:/…` y `spawn` lo interpreta como
// `C:\C:\…`. `fileURLToPath` es la forma portable de pasar una ruta nativa.
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));

let relay;
let relayPort;
let service;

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
    env: { ...process.env, PHONE_RELAY_SECRET: SECRET },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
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

before(async () => {
  relay = await startRelay();
  relayPort = relay.port;
  // Igual que el .exe: la configuración de fábrica ya trae el relay.
  process.env.ATELIER_PHONE_RELAY_URL = `ws://127.0.0.1:${relayPort}/relay`;
  process.env.ATELIER_PHONE_RELAY_SECRET = SECRET;
  service = new PhoneService({
    config: { enabled: false, relayUrl: '', hostSecret: '', relayRoom: 'atelier-phone' },
    loadConfig: () => null,
    saveConfig: () => {},
    log: () => {},
  });
  const started = await service.start();
  if (!started.ok) throw new Error(`el servicio no arrancó: ${started.error}`);
});

after(async () => {
  await service?.stop();
  relay?.child.kill('SIGTERM');
  delete process.env.ATELIER_PHONE_RELAY_URL;
  delete process.env.ATELIER_PHONE_RELAY_SECRET;
});

const waitFor = async (predicate, timeoutMs = 5000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
};

test('el QR del operador apunta al relay, no a la LAN', async () => {
  // El QR al túnel se usa en cuanto el puente confirma (ver `signalUrlForPhone`).
  assert.equal(await waitFor(() => service.info().relay?.connected === true), true);
  const pairing = service.createPairing({ label: 'exteriores' });
  assert.equal(pairing.ok, true);
  assert.equal(service.info().signalUrl, `ws://127.0.0.1:${relayPort}/relay`);
  // El QR apunta al relay, no a la LAN.
  assert.equal(pairing.localUrls.every((url) => url.includes(':') && !url.includes('/relay')), true);

  // Lo que se codifica en el QR es lo que el teléfono va a abrir.
  const token = pairing.qrTarget.split('#pt=')[1];
  const parsed = parsePairingToken(decodeURIComponent(token));
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.payload.ws, `ws://127.0.0.1:${relayPort}/relay`);
  assert.equal(parsed.payload.code, pairing.code);
  // El secreto del host no se filtra al QR ni al enlace.
  assert.ok(!pairing.qrTarget.includes(SECRET));
  assert.ok(!JSON.stringify(pairing).includes(SECRET));

  service.cancelPairing(pairing.code);
});

test('un teléfono en otra red se vincula leyendo el QR', async () => {
  assert.equal(await waitFor(() => service.info().relay?.connected), true);
  const pairing = service.createPairing({ label: 'reportero en exteriores' });
  const token = decodeURIComponent(pairing.qrTarget.split('#pt=')[1]);
  const { payload } = parsePairingToken(token);
  assert.ok(payload, 'el QR debe contener un token válido');

  // El teléfono solo conoce lo que hay en el QR: URL y código.
  const phone = new WebSocket(payload.ws, { origin: ORIGIN });
  const frames = [];
  phone.on('message', (raw) => frames.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    phone.once('open', resolve);
    phone.once('error', reject);
  });
  phone.send(
    JSON.stringify({
      v: 1,
      type: 'hello',
      code: payload.code,
      device: { name: 'iPhone del reportero', app: 'atelier-phone/1.0' },
    }),
  );

  assert.equal(await waitFor(() => frames.some((frame) => frame.type === 'welcome')), true);
  const welcome = frames.find((frame) => frame.type === 'welcome');
  assert.ok(welcome.sessionId);
  assert.ok(welcome.token);

  // El operador lo ve como remoto, con su nombre.
  const links = service.info().links;
  assert.equal(links.length, 1);
  assert.equal(links[0].label, 'reportero en exteriores');
  assert.equal(links[0].remote, true);

  phone.close();
});

test('el estado muestra el relay conectado y cuenta los teléfonos', async () => {
  const info = service.info();
  assert.equal(info.relay.enabled, true);
  assert.equal(info.relay.connected, true);
  assert.equal(typeof info.relay.phones, 'number');
  // Nunca se expone el secreto del host en el estado que ve la interfaz.
  assert.ok(!JSON.stringify(info).includes(SECRET));
});

test('sin relay, el servicio sigue generando QR de LAN', async () => {
  // Una compilación sin relay debe seguir funcionando como antes.
  const lanOnly = new PhoneService({
    config: { enabled: false, relayUrl: '', hostSecret: '', relayRoom: 'atelier-phone' },
    loadConfig: () => ({
      phone: {
        version: 1,
        enabled: false,
        relayUrl: '',
        hostSecret: '',
        appUrl: ORIGIN,
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      },
    }),
    saveConfig: () => {},
    log: () => {},
  });
  // El entorno de esta prueba define el relay: se quita para simularlo.
  delete process.env.ATELIER_PHONE_RELAY_URL;
  delete process.env.ATELIER_PHONE_RELAY_SECRET;
  try {
    const started = await lanOnly.start();
    assert.equal(started.ok, true);
    const pairing = lanOnly.createPairing({ label: 'mesa de control' });
    // Sin relay, el QR vuelve a la LAN: un ws:// hacia una IP de red local.
    assert.match(service.info().signalUrl, /^ws:\/\/(\d{1,3}\.){3}\d{1,3}:\d+\/signal$/);
    assert.equal(pairing.localUrls.length > 0, true);
  } finally {
    await lanOnly.stop();
    process.env.ATELIER_PHONE_RELAY_URL = `ws://127.0.0.1:${relayPort}/relay`;
    process.env.ATELIER_PHONE_RELAY_SECRET = SECRET;
  }
});

test('si el relay no responde, el QR vuelve a la LAN y avisa', async () => {
  // Un paquete con un relay que no existe (servidor caído o DNS malo).
  const caido = new PhoneService({
    config: {
      enabled: false,
      relayUrl: 'wss://relay-que-no-existe.invalid/relay',
      hostSecret: 'secreto-de-prueba-con-largo-suficiente',
      relayRoom: 'atelier-phone',
    },
    loadConfig: () => null,
    saveConfig: () => {},
    log: () => {},
  });
  try {
    await caido.start();
    // Se espera al primer reintento: ahí ya consta que no conectó.
    const fallo = await waitFor(() => {
      const relay = caido.info().relay;
      return relay.enabled && relay.connected === false && relay.attempts > 0;
    }, 8000);
    assert.equal(fallo, true, 'el puente debe reintentar sin romper nada');

    // La LAN sigue operativa y el QR no apunta a un servicio muerto.
    assert.equal(caido.info().running, true);
    assert.doesNotMatch(caido.info().signalUrl, /invalid/);
    const pairing = caido.createPairing({ label: 'sala de control' });
    assert.equal(pairing.ok, true);
    assert.ok(
      pairing.warnings.some((warning) => warning.includes('relay no responde')),
      `faltó el aviso: ${pairing.warnings.join(' | ')}`,
    );
  } finally {
    await caido.stop();
  }
});
