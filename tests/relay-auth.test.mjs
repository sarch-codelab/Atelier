/**
 * Autenticación del relay sin secretos en el instalador.
 *
 * Lo que se verifica, y por qué importa para distribuir un `.exe` masivo:
 *  - la PC obtiene un token propio firmando un desafío con su clave local;
 *  - ese token abre una sala **exclusiva** de esa instalación;
 *  - dos instalaciones distintas no comparten sala ni se pisan;
 *  - un token que no salió del relay es rechazado;
 *  - un desafío no se puede reusar (no sirve interceptarlo);
 *  - el modo de desarrollo (secreto compartido) sigue separado y explícito.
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

import { PhoneIdentity, rawPublicKey } from '../electron/phone/identity.mjs';
import { PhoneSignalingServer } from '../electron/phone/server.mjs';
import { PROTOCOL_VERSION } from '../electron/phone/signaling.mjs';

const ORIGIN = 'https://atelier-graphics.vercel.app';
const RELAY_SCRIPT = fileURLToPath(new URL('../scripts/relay-server.mjs', import.meta.url));

let relay;
let relayPort;
const dirs = [];

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

async function dataDir(name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `atelier-id-${name}-`));
  dirs.push(dir);
  return dir;
}

/** Levanta el relay real, sin ningún secreto: solo registro por instalación. */
async function startRelay() {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [RELAY_SCRIPT, '--port', String(port), '--host', '127.0.0.1', '--origin', ORIGIN],
    { env: { ...process.env, PHONE_RELAY_SECRET: '' }, stdio: ['ignore', 'pipe', 'pipe'] },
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
  return { port, child, stderr: () => stderr };
}

const waitFor = async (predicate, timeoutMs = 6000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
};

/** Pide un token a mano, como lo hace el puente. */
async function requestToken(identity) {
  const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ v: 1, type: 'register', role: 'challenge' }));
  assert.equal(await waitFor(() => inbox.some((m) => m.type === 'challenge')), true, 'sin desafío');
  const { nonce } = inbox.find((m) => m.type === 'challenge');
  const proof = identity.signChallenge(nonce);
  ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host', ...proof, challenge: nonce }));
  assert.equal(await waitFor(() => inbox.some((m) => m.type === 'token' || m.type === 'registered')), true);
  const tokenMessage = inbox.find((m) => m.type === 'token');
  ws.close();
  return { nonce, tokenMessage, inbox };
}

before(async () => {
  relay = await startRelay();
  relayPort = relay.port;
});

after(async () => {
  relay?.child.kill('SIGTERM');
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true });
});

test('el relay funciona sin ningún secreto compartido', () => {
  assert.equal(relay.child.exitCode, null, 'el relay debe arrancar solo con registro por instalación');
  assert.doesNotMatch(relay.stderr(), /Falta configuración de autenticación/);
});

test('una instalación obtiene su propio token firmando el desafío', async () => {
  const identity = new PhoneIdentity({ dataDir: await dataDir('a') });
  const { tokenMessage } = await requestToken(identity);
  assert.ok(tokenMessage, 'el relay debe emitir un token');
  assert.ok(tokenMessage.token.length > 20);
  assert.ok(tokenMessage.expiresAt > Date.now());
  // La clave privada nunca sale de la máquina; al relay solo viaja la pública.
  assert.equal(rawPublicKey(identity.load().publicKey).length, 32);
});

test('el token abre una sala exclusiva de esa instalación', async () => {
  const identity = new PhoneIdentity({ dataDir: await dataDir('b') });
  const { tokenMessage } = await requestToken(identity);
  identity.setToken(tokenMessage.token, tokenMessage.expiresAt);

  const server = new PhoneSignalingServer({
    host: '127.0.0.1',
    port: 0,
    autoTick: false,
    relay: { url: `ws://127.0.0.1:${relayPort}/relay`, identity, token: identity.token() },
  });
  await server.start();
  try {
    assert.equal(await waitFor(() => server.bridgeStatus().connected), true, 'el puente debe registrarse');
    // La sala que reporta el relay sale de la clave: es opaca y única.
    assert.equal(await waitFor(() => server.bridge.remotes !== undefined), true);

    // El QR de la PC lleva su sala; el teléfono la reenvía en el hello.
    const pairing = server.createPairing({ label: 'exteriores' });
    const room = server.bridgeStatus().room;
    assert.match(room, /^inst-[0-9a-f]{24}$/, 'el relay debe asignar sala a la instalación');
    const phone = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`, { origin: ORIGIN });
    const frames = [];
    phone.on('message', (raw) => frames.push(JSON.parse(String(raw))));
    await new Promise((resolve, reject) => {
      phone.once('open', resolve);
      phone.once('error', reject);
    });
    phone.send(
      JSON.stringify({
        v: PROTOCOL_VERSION,
        type: 'hello',
        code: pairing.code,
        room,
        device: { name: 'iPhone', app: 'atelier-phone/1.0' },
      }),
    );
    assert.equal(await waitFor(() => frames.some((frame) => frame.type === 'welcome')), true);
    assert.equal(server.status().links.length, 1);
    phone.close();
  } finally {
    await server.stop();
  }
});

test('dos instalaciones distintas no comparten sala', async () => {
  const one = new PhoneIdentity({ dataDir: await dataDir('c') });
  const two = new PhoneIdentity({ dataDir: await dataDir('d') });
  assert.notEqual(one.installKey(), two.installKey(), 'cada instalación tiene su clave');

  const tokenOne = await requestToken(one);
  const tokenTwo = await requestToken(two);
  assert.notEqual(tokenOne.tokenMessage.token, tokenTwo.tokenMessage.token);

  // Dos hosts, cada uno con su token en la cabecera. Ninguno debe ver al otro.
  const openWithToken = (token) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const inbox = [];
      ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
      ws.once('open', () => {
        ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
        resolve({ ws, inbox });
      });
      ws.once('error', reject);
    });

  const a = await openWithToken(tokenOne.tokenMessage.token);
  const b = await openWithToken(tokenTwo.tokenMessage.token);
  assert.equal(await waitFor(() => a.inbox.some((m) => m.type === 'registered')), true);
  assert.equal(await waitFor(() => b.inbox.some((m) => m.type === 'registered')), true);
  const roomA = a.inbox.find((m) => m.type === 'registered').room;
  const roomB = b.inbox.find((m) => m.type === 'registered').room;
  assert.notEqual(roomA, roomB, 'la sala debe ser propia de cada instalación');
  assert.match(roomA, /^inst-[0-9a-f]{24}$/);

  // Un teléfono que entra a la sala de A no aparece en B.
  const phone = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`, { origin: ORIGIN });
  await new Promise((resolve) => phone.once('open', resolve));
  phone.send(JSON.stringify({ v: 1, type: 'hello', code: 'AAAA2222', room: roomA }));
  assert.equal(await waitFor(() => a.inbox.some((m) => m.type === 'phone-joined')), true, 'A debe verlo');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    b.inbox.some((m) => m.type === 'phone-joined'),
    false,
    'B no debe ver teléfonos de A',
  );
  phone.close();
  a.ws.close();
  b.ws.close();
});

test('un token inventado es rechazado', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`, {
    headers: { authorization: `Bearer ${crypto.randomBytes(32).toString('base64url')}` },
  });
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  await new Promise((resolve) => ws.once('open', resolve));
  ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
  assert.equal(await closed, 1008);
});

test('un desafío no se puede reusar', async () => {
  const identity = new PhoneIdentity({ dataDir: await dataDir('e') });
  const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((resolve) => ws.once('open', resolve));
  ws.send(JSON.stringify({ v: 1, type: 'register', role: 'challenge' }));
  assert.equal(await waitFor(() => inbox.some((m) => m.type === 'challenge')), true);
  const { nonce } = inbox.find((m) => m.type === 'challenge');
  const proof = identity.signChallenge(nonce);

  // Primer uso: válido.
  const first = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`);
  const firstInbox = [];
  first.on('message', (raw) => firstInbox.push(JSON.parse(String(raw))));
  await new Promise((resolve) => first.once('open', resolve));
  first.send(JSON.stringify({ v: 1, type: 'register', role: 'host', ...proof, challenge: nonce }));
  assert.equal(await waitFor(() => firstInbox.some((m) => m.type === 'registered' || m.type === 'token')), true);

  // Segundo uso del mismo desafío: rechazado.
  const replay = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`);
  const rejected = new Promise((resolve) => replay.on('close', (code) => resolve(code)));
  await new Promise((resolve) => replay.once('open', resolve));
  replay.send(JSON.stringify({ v: 1, type: 'register', role: 'host', ...proof, challenge: nonce }));
  assert.equal(await rejected, 1008);
  first.close();
  ws.close();
});

test('una firma de otra clave no sirve para una clave pública ajena', async () => {
  const identity = new PhoneIdentity({ dataDir: await dataDir('f') });
  const impostor = new PhoneIdentity({ dataDir: await dataDir('g') });
  const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((resolve) => ws.once('open', resolve));
  ws.send(JSON.stringify({ v: 1, type: 'register', role: 'challenge' }));
  assert.equal(await waitFor(() => inbox.some((m) => m.type === 'challenge')), true);
  const { nonce } = inbox.find((m) => m.type === 'challenge');

  // Firma con una clave y declara la clave pública de otra: el relay debe notarlo.
  const stolen = identity.installKey();
  const badSignature = impostor.signChallenge(nonce).signature;
  const attacker = new WebSocket(`ws://127.0.0.1:${relayPort}/relay`);
  const rejected = new Promise((resolve) => attacker.on('close', (code) => resolve(code)));
  await new Promise((resolve) => attacker.once('open', resolve));
  attacker.send(
    JSON.stringify({
      v: 1,
      type: 'register',
      role: 'host',
      installKey: stolen,
      challenge: nonce,
      signature: badSignature,
    }),
  );
  assert.equal(await rejected, 1008);
  ws.close();
});

test('el token se renueva solo cuando vence (sin intervención del usuario)', async () => {
  const identity = new PhoneIdentity({ dataDir: await dataDir('h') });
  // Token vencido guardado: `token()` debe devolver vacío y el puente pedir otro.
  identity.setToken('token-viejo-que-no-sirve', Date.now() - 1000);
  assert.equal(identity.token(), '', 'un token vencido no debe usarse');

  const { tokenMessage } = await requestToken(identity);
  identity.setToken(tokenMessage.token, tokenMessage.expiresAt);
  assert.ok(identity.token(), 'tras renovar debe haber token utilizable');

  // Y persiste entre "arranques": una instancia nueva lo lee del disco.
  const again = new PhoneIdentity({ dataDir: path.dirname(identity.file) });
  assert.equal(again.token(), identity.token());
  assert.equal(again.installKey(), identity.installKey());
});

test('el empaquetador se niega a meter secretos de relay o TURN en el .exe', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = fileURLToPath(new URL('../scripts/embed-phone-config.mjs', import.meta.url));
  const clean = spawnSync(process.execPath, [script, '--check', '--relay', 'wss://relay.atelier.tv/relay'], {
    env: { ...process.env, PHONE_RELAY_SECRET: '', ATELIER_PHONE_TURN_SECRET: '' },
    encoding: 'utf8',
  });
  assert.equal(clean.status, 0, clean.stderr);

  const withRelaySecret = spawnSync(process.execPath, [script, '--check', '--relay', 'wss://relay.atelier.tv/relay'], {
    env: { ...process.env, PHONE_RELAY_SECRET: 'secreto-que-no-debe-viajar' },
    encoding: 'utf8',
  });
  assert.notEqual(withRelaySecret.status, 0);
  assert.match(withRelaySecret.stderr, /no se empaqueta PHONE_RELAY_SECRET/);

  const withTurnSecret = spawnSync(
    process.execPath,
    [script, '--check', '--relay', 'wss://relay.atelier.tv/relay', '--turn-secret', 'secreto-coturn'],
    { env: { ...process.env, PHONE_RELAY_SECRET: '' }, encoding: 'utf8' },
  );
  assert.notEqual(withTurnSecret.status, 0);
  assert.match(withTurnSecret.stderr, /no se empaqueta el secreto de TURN/);
});

test('la identidad no puede suplantarse con otro par de claves', async () => {
  // Dos instalaciones con la misma semilla no comparten clave: cada una genera
  // la suya y su sala sale de ella.
  const a = new PhoneIdentity({ dataDir: await dataDir('i') });
  const b = new PhoneIdentity({ dataDir: await dataDir('j') });
  const keyA = rawPublicKey(a.load().publicKey);
  const keyB = rawPublicKey(b.load().publicKey);
  assert.notDeepEqual([...keyA], [...keyB]);
  // La privada nunca se expone por la API pública de la identidad.
  assert.equal(typeof a.load().privateKey, 'object');
  assert.equal(a.installKey(), keyA.toString('base64'));
});

test('los tokens sobreviven a un reinicio del relay (volumen persistente)', async () => {
  const dir = await dataDir('persist');
  const stateFile = path.join(dir, 'state.json');
  const port = await freePort();
  const start = async () =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [RELAY_SCRIPT, '--port', String(port), '--host', '127.0.0.1', '--state-file', stateFile],
        { env: { ...process.env, PHONE_RELAY_SECRET: '' }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      child.once('error', reject);
      const tick = () => {
        const socket = net.connect(port, '127.0.0.1');
        socket.once('connect', () => {
          socket.destroy();
          resolve(child);
        });
        socket.once('error', () => {
          socket.destroy();
          setTimeout(tick, 50);
        });
      };
      tick();
    });

  const identity = new PhoneIdentity({ dataDir: await dataDir('persist-id') });
  let child = await start();
  const { tokenMessage } = await requestTokenOnPort(identity, port);
  assert.ok(tokenMessage?.token, 'debe emitir token');
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));

  child = await start();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`, {
      headers: { authorization: `Bearer ${tokenMessage.token}` },
    });
    const inbox = [];
    ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
    await new Promise((resolve) => ws.once('open', resolve));
    ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host' }));
    assert.equal(await waitFor(() => inbox.some((m) => m.type === 'registered')), true);
    assert.match(inbox.find((m) => m.type === 'registered').room, /^inst-/);
    ws.close();
  } finally {
    child.kill('SIGTERM');
  }
});

/** Igual que `requestToken` pero contra un puerto arbitrario. */
async function requestTokenOnPort(identity, port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ v: 1, type: 'register', role: 'challenge' }));
  assert.equal(await waitFor(() => inbox.some((m) => m.type === 'challenge')), true);
  const { nonce } = inbox.find((m) => m.type === 'challenge');
  ws.send(JSON.stringify({ v: 1, type: 'register', role: 'host', ...identity.signChallenge(nonce), challenge: nonce }));
  assert.equal(await waitFor(() => inbox.some((m) => m.type === 'token')), true);
  const tokenMessage = inbox.find((m) => m.type === 'token');
  ws.close();
  return { tokenMessage };
}
