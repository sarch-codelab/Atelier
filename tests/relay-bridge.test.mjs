/**
 * Pruebas del relay de Atelier Phone: puente saliente de la PC y servicio
 * público de relevo, con el mismo código que se despliega.
 *
 * Lo que se verifica y por qué importa:
 *  - que la PC se registre como host sin exponer su secreto;
 *  - que un teléfono en «otra red» (un socket que entra al relay, sin poder
 *    alcanzar la PC) complete la vinculación por el túnel;
 *  - que varios teléfonos simultáneos convivan, cada uno con su canal;
 *  - que el secreto del host sea obligatorio y que un origen ajeno se rechace;
 *  - que matar el relay no tumbe el servidor local.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

import { PROTOCOL_VERSION } from '../electron/phone/signaling.mjs';

const SECRET = 'secreto-de-prueba-para-el-relay-suficientemente-largo';
const ORIGIN = 'https://atelier-graphics.vercel.app';
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));

let PhoneSignalingServer;
let signaling;
let relay;
let relayPort;

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** Levanta el relay real como proceso aparte, igual que en producción. */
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

/** Espera a que el puente quede conectado (registro confirmado por el relay). */
async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** Teléfono simulado: habla el protocolo de señalización crudo por el relay. */
function openPhone() {
  const phone = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`, { origin: ORIGIN });
  const frames = [];
  const waiters = [];
  // El listener va antes de que abra: `welcome` puede llegar en el mismo tick.
  // El relay entrega los frames del host tal cual, así que el teléfono recibe
  // el JSON de señalización sin envoltorio, igual que en la LAN.
  phone.on('message', (raw) => {
    const data = String(raw);
    frames.push(data);
    const parsed = JSON.parse(data);
    for (const waiter of [...waiters]) {
      if (waiter.type === parsed.type) {
        waiters.splice(waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      }
    }
  });
  const waitForFrame = (type, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const found = frames.map((data) => JSON.parse(data)).find((item) => item.type === type);
      if (found) return resolve(found);
      const waiter = { type, resolve };
      waiter.timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`no llegó el frame ${type}`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  const ready = new Promise((resolve, reject) => {
    phone.once('open', resolve);
    phone.once('error', reject);
  });
  return { phone, frames, waitForFrame, ready };
}

before(async () => {
  ({ PhoneSignalingServer } = await import('../electron/phone/server.mjs'));
  relay = await startRelay();
  relayPort = relay.port;
  signaling = new PhoneSignalingServer({
    host: '127.0.0.1',
    port: 0,
    autoTick: false,
    // Cupo holgado: acá se prueban varios teléfonos a la vez.
    maxLinks: 12,

    relay: { url: `ws://127.0.0.1:${relayPort}/relay`, secret: SECRET },
  });
  await signaling.start();
});

after(async () => {
  await signaling?.stop();
  relay?.child.kill('SIGTERM');
});

test('la PC se registra en el relay sin exponer el secreto', async () => {
  const status = signaling.bridgeStatus();
  assert.equal(status.enabled, true);
  assert.equal(await waitFor(() => signaling.bridgeStatus().connected), true);
  assert.ok(!signaling.bridgeStatus().url.includes(SECRET));
  assert.equal(signaling.status().relay.secured, false); // ws:// en la prueba
});

test('un teléfono fuera de la LAN se vincula por el relay', async () => {
  await waitFor(() => signaling.bridgeStatus().connected);
  const pairing = signaling.createPairing({ label: 'móvil en exteriores' });
  const { phone, frames, waitForFrame, ready } = openPhone();
  await ready;
  phone.send(
    JSON.stringify({
      v: PROTOCOL_VERSION,
      type: 'hello',
      code: pairing.code,
      device: { name: 'iPhone de prueba', app: 'atelier-phone/1.0' },
    }),
  );

  const welcome = await waitForFrame('welcome');
  assert.equal(welcome.type, 'welcome');
  assert.ok(welcome.sessionId, 'el servidor debe entregar sessionId');
  // El vínculo aparece en la PC marcado como remoto y cuenta como conexión.
  assert.equal(signaling.status().links.length, 1);
  assert.equal(signaling.status().links[0].remote, true);
  assert.equal(signaling.connections.size, 1); // solo el teléfono: el túnel no cuenta
  phone.close();
});

test('varios teléfonos conviven, cada uno con su canal', async () => {
  await waitFor(() => signaling.bridgeStatus().connected);
  const devices = ['cámara 1', 'cámara 2', 'reportero'].map(() => openPhone());
  await Promise.all(devices.map((device) => device.ready));

  // El servidor mantiene un solo código vigente (crear otro cancela el
  // anterior): cada teléfono pide el suyo y entra antes del siguiente.
  for (const [index, device] of devices.entries()) {
    const pairing = signaling.createPairing({ label: `móvil ${index + 1}` });
    device.phone.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'hello',
        code: pairing.code,
        device: { name: `Teléfono ${index + 1}`, app: 'atelier-phone/1.0' },
      }),
    );
    const welcome = await device.waitForFrame('welcome');
    assert.equal(welcome.type, 'welcome');
  }
  const channels = new Set([...signaling.bridge.remotes.keys()]);
  assert.equal(channels.size >= 3, true);
  assert.ok([...channels].every((channel) => channel.includes('#')));
  assert.equal(signaling.status().links.length, 4); // el del test anterior + 3
  for (const device of devices) device.phone.close();
});

test('al caerse un teléfono, los demás siguen', async () => {
  await waitFor(() => signaling.bridgeStatus().connected);
  const [first, second] = ['a', 'b'].map(() => openPhone());
  await Promise.all([first.ready, second.ready]);
  for (const device of [first, second]) {
    const pairing = signaling.createPairing({});
    device.phone.send(
      JSON.stringify({ v: PROTOCOL_VERSION, type: 'hello', code: pairing.code, device: { name: 'x' } }),
    );
    await device.waitForFrame('welcome');
  }

  // Los dos están registrados como conexiones del servidor.
  assert.equal(signaling.connections.size, 2);
  const before = [...signaling.bridge.remotes.keys()].sort();
  assert.equal(before.length, 2);

  // Se cae el primero: el relay lo detecta y avisa al host.
  first.phone.terminate();
  const dropped = await waitFor(
    () => signaling.bridge.remotes.size === before.length - 1,
    6000,
  );
  assert.equal(dropped, true, `no se detectó la caída (canales: ${[...signaling.bridge.remotes.keys()]})`);
  assert.deepEqual([...signaling.bridge.remotes.keys()], [before[1]]);
  // El que queda sigue vinculado.
  assert.equal(signaling.connections.size, 1);
  second.phone.close();
});

test('el host sin secreto no puede registrarse', async () => {
  const intruder = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`);
  const closed = new Promise((resolve) => intruder.on('close', (code) => resolve(code)));
  await new Promise((resolve) => intruder.once('open', resolve));
  intruder.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  assert.equal(await closed, 1008);
});

test('un origen ajeno es rechazado por el relay', async () => {
  const evil = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`, { origin: 'https://sitio-ajeno.example' });
  const error = await new Promise((resolve) => evil.on('error', resolve));
  assert.match(String(error?.message || error), /403|Forbidden|unexpected/i);
});

test('cambiar la cuenta no reinicia el servidor ni pierde los vínculos', async () => {
  await waitFor(() => signaling.bridgeStatus().connected);
  const before = signaling.status().links.length;
  const status = signaling.setAccount({ accountId: 'cuenta-1', accountToken: 'token-1' });
  // El puerto sigue abierto y los teléfonos recordados siguen ahí: lo único
  // que cambia es el registro del túnel, que reconecta con la cuenta nueva.
  assert.equal(signaling.running, true);
  assert.equal(status.enabled, true);
  assert.equal(signaling.status().links.length, before);
  assert.equal(await waitFor(() => signaling.bridgeStatus().connected, 6000), true);
});

test('matar el relay no tumba el servidor local', async () => {
  relay.child.kill('SIGTERM');
  await new Promise((resolve) => relay.child.once('exit', resolve));
  relay = null;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(signaling.running, true);
  // La LAN sigue generando códigos.
  const pairing = signaling.createPairing({ label: 'local' });
  assert.match(pairing.code, /^[A-Z0-9]{8}$/);
  // Y el puente reintenta solo, sin tumbar nada.
  assert.equal(signaling.bridgeStatus().enabled, true);
});
