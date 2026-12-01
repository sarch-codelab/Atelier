/**
 * Cuentas de Atelier: Studio y Field se encuentran desde cualquier red.
 *
 * La prueba recorre el mismo camino que producción, sin simular piezas:
 *   relay real → registro de cuenta por HTTP → Studio se registra como host
 *   con su token → Field entra a la sala privada con `join` → hello por cuenta
 *   → welcome de Studio.
 *
 * Si esto pasa, un reportero en 4G entra a la sala de su estudio sin escribir
 * códigos, y ninguna otra cuenta puede entrar a esa sala.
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

import { PhoneService } from '../electron/phone/service.mjs';
import { createAccountStore } from '../scripts/relay-accounts.mjs';

const SECRET = 'secreto-de-pruebas-de-cuentas-atelier-123456';
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));

let relay;
let relayPort;
let dataDir;
let service;
let account;
let token;
let wsUrl;

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const waitFor = async (predicate, timeoutMs = 8000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
};

async function startRelay() {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [RELAY_SCRIPT, '--port', String(port), '--host', '127.0.0.1', '--data', path.join(dataDir, 'accounts.json')],
    {
      env: { ...process.env, PHONE_RELAY_SECRET: SECRET },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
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

const api = (pathname, { method = 'GET', body, bearer } = {}) =>
  fetch(`http://127.0.0.1:${relayPort}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }).then((response) => response.json().then((data) => ({ status: response.status, data })));

/** Abre un WebSocket y junta los frames que llegan. */
const openPhone = (url) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const frames = [];
    socket.on('message', (raw) => {
      try {
        frames.push(JSON.parse(String(raw)));
      } catch {
        /* frame ilegible */
      }
    });
    socket.once('open', () => resolve({ socket, frames }));
    socket.once('error', reject);
  });

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-accounts-'));
  relay = await startRelay();
  relayPort = relay.port;

  const created = await api('/api/accounts/register', {
    method: 'POST',
    body: { email: 'Estudio@Canal.tv', password: 'clave-segura-1', name: 'Canal 8' },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  token = created.data.token;
  account = created.data.account;
  wsUrl = `ws://127.0.0.1:${relayPort}/relay`;

  // Studio con la cuenta iniciada: se registra como host en su sala privada.
  service = new PhoneService({
    config: {
      enabled: true,
      accountApiUrl: `http://127.0.0.1:${relayPort}`,
      accountToken: token,
      accountEmail: account.email,
      accountName: account.name,
      accountId: account.id,
      relayUrl: wsUrl,
    },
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
  await fs.rm(dataDir, { recursive: true, force: true });
});

test('el registro valida el correo y no repite cuentas', async () => {
  const repeated = await api('/api/accounts/register', {
    method: 'POST',
    body: { email: 'estudio@canal.tv', password: 'otra-clave-1' },
  });
  assert.equal(repeated.status, 401);
  assert.match(repeated.data.error, /ya tiene una cuenta/i);

  const badEmail = await api('/api/accounts/register', {
    method: 'POST',
    body: { email: 'no-es-correo', password: 'clave-segura-1' },
  });
  assert.equal(badEmail.status, 401);

  const shortPassword = await api('/api/accounts/register', {
    method: 'POST',
    body: { email: 'otro@canal.tv', password: 'corta' },
  });
  assert.equal(shortPassword.status, 401);
  assert.match(shortPassword.data.error, /8 caracteres/);
});

test('sin sesión no se puede ver el estudio', async () => {
  const anonymous = await api('/api/studio');
  assert.equal(anonymous.status, 401);
});

test('Studio aparece en línea para su cuenta', async () => {
  assert.equal(await waitFor(() => service.info().relay?.connected === true), true);
  const studio = await api('/api/studio', { bearer: token });
  assert.equal(studio.status, 200);
  assert.equal(studio.data.online, true);
  assert.equal(studio.data.room, `acc:${account.id}`);
  assert.equal(studio.data.ws, wsUrl);
  assert.equal(studio.data.account.email, 'estudio@canal.tv');
});

test('Field entra a la sala de su cuenta y recibe welcome sin código', async () => {
  const { socket, frames } = await openPhone(wsUrl);
  try {
    socket.send(JSON.stringify({ v: 1, type: 'join', token }));
    assert.equal(await waitFor(() => frames.some((frame) => frame.type === 'joined')), true);

    socket.send(
      JSON.stringify({ v: 1, type: 'hello', account: account.id, device: { name: 'iPhone del reportero', app: 'atelier-field/1.0' } }),
    );
    assert.equal(await waitFor(() => frames.some((frame) => frame.type === 'welcome')), true);
    const welcome = frames.find((frame) => frame.type === 'welcome');
    assert.ok(welcome.sessionId);
    assert.ok(welcome.token);

    const info = service.info();
    const link = info.links.find((item) => item.label === 'iPhone del reportero');
    assert.ok(link, 'Studio debe ver el teléfono de la cuenta');
    assert.equal(link.remote, true);
  } finally {
    socket.close();
  }
});

test('otra cuenta no puede entrar a la sala ajena', async () => {
  const other = await api('/api/accounts/register', {
    method: 'POST',
    body: { email: 'ajeno@otro.tv', password: 'clave-segura-2' },
  });
  assert.equal(other.status, 200);

  const { socket, frames } = await openPhone(wsUrl);
  try {
    socket.send(JSON.stringify({ v: 1, type: 'join', token: other.data.token }));
    assert.equal(await waitFor(() => frames.some((frame) => frame.type === 'error')), true);
    const error = frames.find((frame) => frame.type === 'error');
    assert.match(error.message, /no está conectada/i);
  } finally {
    socket.close();
  }
});

test('un token vencido o manipulado no abre sala', async () => {
  const { socket, frames } = await openPhone(wsUrl);
  try {
    socket.send(JSON.stringify({ v: 1, type: 'join', token: `${token}x` }));
    assert.equal(await waitFor(() => frames.some((frame) => frame.type === 'error')), true);
  } finally {
    socket.close();
  }
});

test('el almacén de cuentas no guarda la contraseña y firma tokens', async () => {
  const file = path.join(dataDir, 'store.json');
  const store = createAccountStore({ file, secret: SECRET });
  const created = store.register({ email: 'persona@canal.tv', password: 'clave-larga-9', name: 'Persona' });
  assert.equal(created.ok, true);
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.ok(!JSON.stringify(raw).includes('clave-larga-9'));
  assert.ok(raw.accounts[0].hash.length > 64);

  assert.equal(store.verifyToken(created.token)?.id, created.account.id);
  assert.equal(store.verifyToken(`${created.token}0`), null);
  assert.equal(store.login({ email: 'persona@canal.tv', password: 'mala-clave' }).ok, false);
  assert.equal(store.login({ email: 'persona@canal.tv', password: 'clave-larga-9' }).ok, true);
});

test('revocar accesos invalida los tokens viejos de la cuenta', async () => {
  const created = await api('/api/accounts/register', {
    method: 'POST',
    body: { email: 'revoca@canal.tv', password: 'clave-segura-3' },
  });
  assert.equal(created.status, 200);
  const victim = created.data.token;

  const rotated = await api('/api/accounts/revoke', { method: 'POST', bearer: victim });
  assert.equal(rotated.status, 200, JSON.stringify(rotated.data));
  assert.ok(rotated.data.token && rotated.data.token !== victim);

  assert.equal((await api('/api/studio', { bearer: victim })).status, 401);
  assert.equal((await api('/api/studio', { bearer: rotated.data.token })).status, 200);
});

test('un canal del relay sin cuenta verificada no puede reclamar la cuenta del estudio', async () => {
  // Estado mixto: Studio tiene identidad de cuenta pero el túnel usa el
  // secreto compartido (modo anterior). El relay no verificó cuenta en ese
  // canal, así que el hello por cuenta debe rechazarse aunque el id coincida.
  const legacy = new PhoneService({
    config: {
      enabled: true,
      relayUrl: wsUrl,
      hostSecret: SECRET,
      relayRoom: 'atelier-phone',
      accountId: account.id,
      accountEmail: account.email,
      accountApiUrl: `http://127.0.0.1:${relayPort}`,
    },
    loadConfig: () => null,
    saveConfig: () => {},
    log: () => {},
  });
  try {
    const started = await legacy.start();
    assert.equal(started.ok, true, started.error);
    assert.equal(await waitFor(() => legacy.info().relay?.connected === true), true);

    const { socket, frames } = await openPhone(wsUrl);
    try {
      socket.send(JSON.stringify({ v: 1, type: 'hello', account: account.id, device: { name: 'intruso' } }));
      assert.equal(await waitFor(() => frames.some((frame) => frame.type === 'error')), true);
      const error = frames.find((frame) => frame.type === 'error');
      assert.match(error.message, /no pertenece/i);
      assert.equal(legacy.info().links.length, 0, 'no debe quedar ningún enlace');
    } finally {
      socket.close();
    }
  } finally {
    await legacy.stop();
  }
});

test('un archivo de cuentas corrupto no se pisa con una lista vacía', async () => {
  const file = path.join(dataDir, 'corrupto.json');
  await fs.writeFile(file, '{ esto no es json', 'utf8');
  assert.throws(() => createAccountStore({ file, secret: SECRET }), /corrupto/i);
});
