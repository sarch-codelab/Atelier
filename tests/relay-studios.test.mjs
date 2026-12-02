/**
 * Camino por cuenta: el teléfono encuentra la PC sin QR.
 *
 * Lo que se prueba, con WebSockets reales y el relay en su propio proceso:
 *
 *   Studio (con cuenta) → relay: asocia su sala a la cuenta
 *   GET /studios         → responde dónde entrar (o que está fuera de línea)
 *   teléfono: join       → entra a la sala de su cuenta
 *   hello sin código     → la PC lo acepta **porque el relay lo autenticó**
 *
 * El token se firma acá con una clave ES256 de prueba y el relay lo valida
 * contra el JWKS en línea que se le pasa por entorno: no se salta la
 * verificación, se le da un emisor real (local) que firmar.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

import { PhoneIdentity } from '../electron/phone/identity.mjs';
import { PhoneService } from '../electron/phone/service.mjs';
import { validateClientMessage } from '../electron/phone/signaling.mjs';

const ORIGIN = 'https://atelier-graphics.vercel.app';
const ISSUER = 'https://id.test';
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const JWKS = {
  keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'ES256', use: 'sig' }],
};

const b64url = (value) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

/** Access token como el del emisor real: `at+jwt`, audiencia `authenticated`. */
function accessToken(sub, { seconds = 600 } = {}) {
  const header = b64url({ alg: 'ES256', typ: 'at+jwt', kid: 'k1' });
  const payload = b64url({
    iss: ISSUER,
    aud: 'authenticated',
    sub,
    email: `${sub}@test.dev`,
    exp: Math.floor(Date.now() / 1000) + seconds,
  });
  const data = `${header}.${payload}`;
  const signature = crypto
    .sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  return `${data}.${signature}`;
}

let relay;
let relayPort;
const services = [];
const remoteBridges = [];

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
  const child = spawn(
    process.execPath,
    [RELAY_SCRIPT, '--port', String(port), '--host', '127.0.0.1', '--origin', ORIGIN],
    {
      env: {
        ...process.env,
        PHONE_RELAY_SECRET: '',
        ATELIER_ACCOUNT_ISSUER: ISSUER,
        ATELIER_ACCOUNT_AUDIENCE: 'authenticated',
        ATELIER_ACCOUNT_JWKS: JSON.stringify(JWKS),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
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

/** Una PC con cuenta: identidad propia + servicio propio. */
async function startStudio({ accountId, token }) {
  const identity = new PhoneIdentity({
    dataDir: await fs.mkdtemp(path.join(os.tmpdir(), `atelier-cuenta-${accountId}-`)),
  });
  const service = new PhoneService({
    identity,
    account: { id: () => accountId, token: () => token },
    config: { enabled: false, relayUrl: '', relayRoom: 'atelier-phone' },
    loadConfig: () => null,
    saveConfig: () => {},
    log: () => {},
  });
  services.push(service);
  const started = await service.start();
  if (!started.ok) throw new Error(`el servicio no arrancó: ${started.error}`);
  return service;
}

const waitFor = async (predicate, timeoutMs = 8000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
};

const studios = async (token) => {
  const response = await fetch(`http://127.0.0.1:${relayPort}/studios`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
};

async function phoneSocket(url) {
  const ws = new WebSocket(url, { origin: ORIGIN });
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
  for (const bridge of remoteBridges) bridge?.stop('fin de la prueba');
  for (const service of services) await service?.stop();
  relay?.child.kill('SIGTERM');
  delete process.env.ATELIER_PHONE_RELAY_URL;
});

test('el hello sin código es válido en el protocolo (lo decide la PC)', async () => {
  const parsed = validateClientMessage(
    JSON.stringify({ v: 1, type: 'hello', account: 'acc-1', device: { name: 'iPhone' } }),
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.message.account, 'acc-1');
  assert.equal(parsed.message.code, undefined);
  // Sin código, sin resume y sin cuenta no hay forma de vincularse.
  const empty = validateClientMessage(JSON.stringify({ v: 1, type: 'hello', device: { name: 'x' } }));
  assert.equal(empty.ok, false);
});

test('la cuenta encuentra su Studio y el teléfono entra sin QR', async () => {
  const token = accessToken('acc-1');
  const service = await startStudio({ accountId: 'acc-1', token });
  assert.equal(await waitFor(() => service.info().relay?.connected), true);
  const room = service.info().relay?.room;
  assert.match(room, /^inst-/);

  // El directorio no promete nada hasta que el host presentó su token.
  const found = await waitFor(async () => {
    const result = await studios(token);
    return result.status === 200 && result.body?.online === true;
  });
  assert.equal(found, true, 'la cuenta debe ver su PC en línea');

  const listed = await studios(token);
  assert.equal(listed.body.room, room, 'la sala es la del host, no una elegida por el teléfono');
  assert.match(listed.body.ws, /\/relay$/);

  const phone = await phoneSocket(listed.body.ws);
  phone.ws.send(JSON.stringify({ v: 1, type: 'join', token }));
  assert.equal(await waitFor(() => phone.frames.some((frame) => frame.type === 'joined')), true);
  assert.equal(phone.frames.find((frame) => frame.type === 'joined').studio.room, room);

  // Hello sin código: la cuenta ya lo autorizó.
  phone.ws.send(JSON.stringify({ v: 1, type: 'hello', account: 'acc-1', device: { name: 'iPhone' } }));
  assert.equal(
    await waitFor(() => phone.frames.some((frame) => frame.type === 'welcome')),
    true,
    'el teléfono con cuenta debe vincularse sin código',
  );
  assert.equal(await waitFor(() => service.info().links.length === 1), true);
  const link = service.info().links[0];
  assert.match(link.label, /Cuenta/, 'el enlace se identifica como de cuenta');
  phone.ws.close();
});

test('otra cuenta no ve el Studio ajeno', async () => {
  const service = await startStudio({ accountId: 'acc-2', token: accessToken('acc-2') });
  assert.equal(await waitFor(() => service.info().relay?.connected), true);

  const other = await studios(accessToken('acc-3'));
  assert.equal(other.status, 200);
  assert.equal(other.body.online, false, 'cada cuenta ve solo sus Studios');
  assert.equal(other.body.ws, '');
});

test('el control remoto se abre por cuenta y recibe órdenes', async () => {
  const token = accessToken('acc-remote');
  const service = await startStudio({ accountId: 'acc-remote', token });
  assert.equal(await waitFor(() => service.info().relay?.connected), true);

  const { createRemoteBridge } = await import('../electron/remote/bridge.mjs');
  const seen = [];
  const bridge = createRemoteBridge({
    url: `ws://127.0.0.1:${relayPort}/relay`,
    relayToken: service.identity.token?.() || '',
    identity: service.identity,
    accountToken: token,
    accountId: 'acc-remote',
    currentState: () => ({ recording: false, scenes: [{ id: 's1', name: 'Estudio', onAir: true }] }),
    onCommand: (cmd) => seen.push(cmd),
  });
  remoteBridges.push(bridge);
  bridge.start();

  assert.equal(
    await waitFor(async () => (await studios(token)).body?.remoteOnline === true),
    true,
    'el relay debe ver el control remoto en línea',
  );
  const info = (await studios(token)).body;

  const phone = await phoneSocket(info.ws);
  phone.ws.send(JSON.stringify({ v: 1, type: 'join', token, kind: 'remote' }));
  assert.equal(await waitFor(() => phone.frames.some((frame) => frame.type === 'joined')), true);
  assert.equal(phone.frames.find((frame) => frame.type === 'joined').studio.kind, 'remote');

  // El estado sale de la PC, no se inventa en el teléfono.
  phone.ws.send(JSON.stringify({ v: 1, api: 'state' }));
  assert.equal(await waitFor(() => phone.frames.some((frame) => frame.type === 'remote-state')), true);
  const state = phone.frames.find((frame) => frame.type === 'remote-state').state;
  assert.equal(state.scenes[0].name, 'Estudio');

  phone.ws.send(JSON.stringify({ v: 1, api: 'cmd', cmd: ['record-start'] }));
  assert.equal(await waitFor(() => seen.some((cmd) => cmd[0] === 'record-start')), true);

  // Un comando fuera de la lista blanca no se ejecuta y se avisa.
  phone.ws.send(JSON.stringify({ v: 1, api: 'cmd', cmd: ['shell'] }));
  assert.equal(
    await waitFor(() => phone.frames.some((frame) => frame.type === 'remote-error')),
    true,
  );
  assert.equal(seen.some((cmd) => cmd[0] === 'shell'), false);
  phone.ws.close();
});

 test('un token inválido no entra ni consulta', async () => {
  const forged = await studios('no-es-un-token');
  assert.equal(forged.status, 401);

  // Token bien formado, firmado con otra clave: el relay lo rechaza.
  const header = b64url({ alg: 'ES256', typ: 'at+jwt', kid: 'k1' });
  const payload = b64url({ iss: ISSUER, aud: 'authenticated', sub: 'acc-1', exp: Math.floor(Date.now() / 1000) + 600 });
  const data = `${header}.${payload}`;
  const { privateKey: otherKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const signature = crypto
    .sign('sha256', Buffer.from(data), { key: otherKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');

  const listed = await studios(`${data}.${signature}`);
  assert.equal(listed.status, 401, 'una firma ajena no vale');

  const phone = await phoneSocket(`ws://127.0.0.1:${relayPort}/relay`);
  phone.ws.send(JSON.stringify({ v: 1, type: 'join', token: `${data}.${signature}` }));
  assert.equal(
    await waitFor(() => phone.frames.some((frame) => frame.type === 'error' && frame.code === 'account_required')),
    true,
  );
  phone.ws.close();
});
