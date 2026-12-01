import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(ROOT, 'scripts', 'verify-relay.mjs');
const RELAY = path.join(ROOT, 'scripts', 'relay-server.mjs');
const SECRET = '0123456789abcdef0123456789abcdef';
const ORIGIN = 'https://verificacion.test';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, tries = 80) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (response.ok) return;
    } catch {
      /* todavía no escucha */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('el relay de prueba no arrancó');
}

/** Levanta un relay aislado y lo baja al terminar, pase lo que pase. */
async function withRelay(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'atelier-verify-'));
  const port = await freePort();
  const relay = spawn(
    process.execPath,
    [RELAY, '--port', String(port), '--data', path.join(dir, 'accounts.json'), '--origin', ORIGIN],
    { cwd: ROOT, env: { ...process.env, PHONE_RELAY_SECRET: SECRET }, stdio: 'ignore' },
  );
  try {
    await waitForHealth(port);
    return await run(port);
  } finally {
    relay.kill();
    await rm(dir, { recursive: true, force: true });
  }
}

function verify(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 90_000,
  });
  return { status: result.status, output: `${result.stdout || ''}\n${result.stderr || ''}` };
}

test('un relay desplegado pasa los 8 pasos', async () => {
  await withRelay(async (port) => {
    const { status, output } = verify([
      '--url', `http://127.0.0.1:${port}`,
      '--origin', ORIGIN,
      '--timeout', '5000',
    ]);

    assert.equal(status, 0, output);
    for (const title of [
      'Salud del relay',
      'Alta de cuenta',
      'Inicio de sesión',
      'Sala privada de la cuenta',
      'Studio registrado como host',
      'El relay ve el Studio en línea',
      'Field entra a la sala',
      'Field recibe el welcome',
    ]) {
      assert.match(output, new RegExp(title));
    }
    assert.match(output, /8\/8 pasos OK/);
  });
});

test('un origen de Field no permitido falla en el paso 7 y lo explica', async () => {
  await withRelay(async (port) => {
    const { status, output } = verify([
      '--url', `http://127.0.0.1:${port}`,
      '--origin', 'https://otro-origen.test',
      '--timeout', '5000',
    ]);

    assert.equal(status, 1, output);
    assert.match(output, /paso 7 de 8/);
    assert.match(output, /HTTP 403/);
    assert.match(output, /PHONE_ALLOWED_ORIGINS/);
  });
});

test('un error de configuración se explica sin número de paso', () => {
  const { status, output } = verify(['--email', 'sin-url@atelier.test']);

  assert.equal(status, 1, output);
  assert.match(output, /Falta --url/);
  assert.doesNotMatch(output, /Falló el paso/);
});

test('sin relay, el script nombra el paso 1 y no sigue', async () => {
  const port = await freePort();
  const { status, output } = verify([
    '--url', `http://127.0.0.1:${port}`,
    '--timeout', '1500',
  ]);

  assert.equal(status, 1, output);
  assert.match(output, /paso 1 de 8/);
  assert.doesNotMatch(output, /paso 2 de 8/);
});
