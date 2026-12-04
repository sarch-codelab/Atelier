/**
 * Configuración del acceso con InfiniHon.
 *
 * Cubre lo que antes era un sondeo manual: guardar el emisor y el client_id
 * nativo, validarlos, persistirlos entre arranques y cerrar la sesión cuando
 * cambia el cliente (los tokens abiertos son de otro cliente).
 *
 * Se usa el servicio real contra un directorio temporal, con un almacén de
 * cifrado de mentira: DPAPI no existe fuera de Electron y lo que importa acá
 * es qué se guarda, qué se borra y cuándo.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { createAccountService, DEFAULT_CLIENT_ID } from '../electron/account/service.mjs';

const REDIRECT = 'http://127.0.0.1:45871/callback';

let dir = '';
let logs = [];

/** Cifrado reversible: suficiente para probar el formato de la sesión. */
const store = {
  encrypt: (value) => Buffer.from(value, 'utf8').toString('base64'),
  decrypt: (payload) => Buffer.from(payload, 'base64').toString('utf8'),
};

function service(options = {}) {
  return createAccountService({
    dataDir: dir,
    safeStorage: store,
    logger: (level, text) => logs.push(`${level}:${text}`),
    env: {},
    ...options,
  });
}

const configFile = () => path.join(dir, 'atelier-account-config.json');
const sessionFile = () => path.join(dir, 'atelier-account.json');

/** Sesión ya cifrada, como la dejaría un login anterior. */
function writeSession() {
  fs.writeFileSync(
    sessionFile(),
    JSON.stringify({
      format: 'atelier-account',
      payload: store.encrypt(
        JSON.stringify({
          accessToken: 'token-de-prueba',
          profile: { sub: 'user-ana', email: 'ana@infinihon.test', name: 'Ana' },
        }),
      ),
    }),
  );
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-account-'));
  logs = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test('de fábrica ya queda listo para entrar con InfiniHon', () => {
  const account = service();
  const status = account.status();

  // Emisor y cliente público vienen cargados: el botón existe sin configurar nada.
  assert.equal(status.configured, true);
  assert.equal(status.issuer, 'https://jcizfmpagprxyhvzuymx.supabase.co/auth/v1');
  assert.equal(status.clientId, DEFAULT_CLIENT_ID);
  assert.equal(status.signedIn, false);
  // El redirect es el mismo que el login va a mandar al proveedor.
  assert.equal(status.redirectUri, REDIRECT);
  assert.equal(fs.existsSync(configFile()), false, 'no debe escribir configuración sin datos');
});

test('si el proveedor no responde, el fallo nombra al emisor', async () => {
  const account = service({
    fetchImpl: async () => {
      throw new Error('sin red');
    },
  });

  const login = await account.login();
  assert.equal(login.ok, false);
  assert.match(login.error, /no se pudo contactar al proveedor/);
});

test('rechaza configuraciones incompletas o inválidas sin tocar el archivo', () => {
  const account = service();

  const partial = account.setConfig({ issuer: 'https://id.infinihon.test' });
  assert.equal(partial.ok, false);
  assert.match(partial.error, /los dos/);

  const invalid = account.setConfig({ issuer: 'no-es-una-url', clientId: 'atelier-studio' });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /dirección válida/);

  const insecure = account.setConfig({ issuer: 'http://id.infinihon.test', clientId: 'atelier-studio' });
  assert.equal(insecure.ok, false);
  assert.match(insecure.error, /https/);

  // Sin campos no se borra nada: vaciar el acceso tiene que ser explícito.
  const empty = account.setConfig({});
  assert.equal(empty.ok, false);
  assert.match(empty.error, /Faltan/);

  assert.equal(fs.existsSync(configFile()), false);
  // Un intento inválido no pisa el cliente de fábrica.
  assert.equal(account.status().clientId, DEFAULT_CLIENT_ID);
});

test('acepta http solo en loopback, para pruebas locales', () => {
  const account = service();
  const saved = account.setConfig({ issuer: 'http://127.0.0.1:54321', clientId: 'atelier-studio' });

  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.status?.configured, true);
  assert.equal(saved.status?.issuer, 'http://127.0.0.1:54321');
});

test('guarda normalizando espacios y barras finales', () => {
  const account = service();
  const saved = account.setConfig({ issuer: '  https://id.infinihon.test///  ', clientId: ' atelier-studio ' });

  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.status?.issuer, 'https://id.infinihon.test');
  assert.equal(saved.status?.clientId, 'atelier-studio');
  assert.equal(saved.status?.redirectUri, REDIRECT);
  assert.equal(saved.status?.configured, true);

  const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  assert.deepEqual(onDisk, { issuer: 'https://id.infinihon.test', clientId: 'atelier-studio' });
});

test('la configuración sobrevive a reabrir la app', () => {
  service().setConfig({ issuer: 'https://id.infinihon.test', clientId: 'atelier-studio' });

  // Otra instancia del servicio, como en un arranque nuevo: lee del disco.
  const restarted = service();
  const status = restarted.status();
  assert.equal(status.configured, true);
  assert.equal(status.issuer, 'https://id.infinihon.test');
  assert.equal(status.clientId, 'atelier-studio');
});

test('cambiar el client_id cierra la sesión abierta y borra sus tokens', () => {
  service().setConfig({ issuer: 'https://id.infinihon.test', clientId: 'atelier-studio' });
  writeSession();

  const account = service();
  assert.equal(account.status().signedIn, true);

  const changed = account.setConfig({ issuer: 'https://id.infinihon.test', clientId: 'otro-cliente' });
  assert.equal(changed.ok, true, changed.error);
  assert.equal(changed.status?.signedIn, false);
  assert.equal(changed.status?.profile, null);
  assert.equal(fs.existsSync(sessionFile()), false, 'los tokens del cliente anterior no se reusan');

  const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  assert.equal(onDisk.clientId, 'otro-cliente');
});

test('cambiar el emisor también cierra la sesión', () => {
  service().setConfig({ issuer: 'https://id.infinihon.test', clientId: 'atelier-studio' });
  writeSession();

  const account = service();
  const changed = account.setConfig({ issuer: 'https://otro.infinihon.test', clientId: 'atelier-studio' });

  assert.equal(changed.ok, true, changed.error);
  assert.equal(changed.status?.signedIn, false);
  assert.equal(fs.existsSync(sessionFile()), false);
});

test('guardar los mismos datos no cierra una sesión válida', () => {
  service().setConfig({ issuer: 'https://id.infinihon.test', clientId: 'atelier-studio' });
  writeSession();

  const account = service();
  const same = account.setConfig({ issuer: 'https://id.infinihon.test', clientId: 'atelier-studio' });

  assert.equal(same.ok, true, same.error);
  assert.equal(same.status?.signedIn, true);
  assert.equal(fs.existsSync(sessionFile()), true);
});

test('borrar el acceso desde Ajustes elimina el archivo y vuelve al cliente de fábrica', () => {
  service().setConfig({ issuer: 'https://id.infinihon.test', clientId: 'atelier-studio' });
  writeSession();

  const account = service();
  const cleared = account.setConfig({ issuer: '', clientId: '' });

  assert.equal(cleared.ok, true, cleared.error);
  assert.equal(cleared.status?.configured, true);
  assert.equal(cleared.status?.clientId, DEFAULT_CLIENT_ID);
  assert.equal(cleared.status?.signedIn, false);
  assert.equal(fs.existsSync(configFile()), false);
  assert.equal(fs.existsSync(sessionFile()), false);
  assert.ok(logs.some((line) => line.includes('desconfigurado')), `faltó el registro: ${logs.join(' | ')}`);
});

test('la sesión se renueva sola antes de vencer y guarda el token nuevo', async () => {
  const http = await import('node:http');
  let refreshed = 0;
  let port = 0;
  const provider = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/.well-known/openid-configuration') {
      res.end(
        JSON.stringify({
          issuer: `http://127.0.0.1:${port}`,
          authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
          token_endpoint: `http://127.0.0.1:${port}/token`,
          jwks_uri: `http://127.0.0.1:${port}/jwks`,
          code_challenge_methods_supported: ['S256'],
        }),
      );
      return;
    }
    if (url.pathname === '/token') {
      refreshed += 1;
      res.end(JSON.stringify({ access_token: 'token-nuevo', refresh_token: 'refresh-2', expires_in: 3600 }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  port = provider.address().port;
  try {
    fs.writeFileSync(configFile(), JSON.stringify({ issuer: `http://127.0.0.1:${port}`, clientId: 'studio' }));
    fs.writeFileSync(
      sessionFile(),
      JSON.stringify({
        format: 'atelier-account',
        payload: store.encrypt(
          JSON.stringify({
            accessToken: 'token-viejo',
            refreshToken: 'refresh-1',
            // Vence en 30 s: la renovación se adelanta un minuto y cae en el
            // mínimo de 5 s, sin esperar una hora en la prueba.
            expiresAt: Date.now() + 30_000,
            profile: { sub: 'user-ana', email: 'ana@infinihon.test', name: 'Ana' },
          }),
        ),
      }),
    );

    const account = service();
    assert.equal(account.status().signedIn, true);
    const started = Date.now();
    while (refreshed === 0 && Date.now() - started < 8000) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(refreshed, 1, 'el proveedor debe recibir la renovación');

    const onDisk = JSON.parse(fs.readFileSync(sessionFile(), 'utf8'));
    const saved = JSON.parse(store.decrypt(onDisk.payload));
    assert.equal(saved.accessToken, 'token-nuevo');
    assert.equal(saved.refreshToken, 'refresh-2');
    assert.equal(account.status().signedIn, true);
    assert.equal(account.relaySession().accessToken, 'token-nuevo');
  } finally {
    await new Promise((resolve) => provider.close(resolve));
  }
});

test('el entorno solo completa lo que la app no tiene guardado', () => {
  const fromEnv = service({
    env: { ATELIER_OIDC_ISSUER: 'https://env.infinihon.test', ATELIER_OIDC_CLIENT_ID: 'env-cliente' },
  });
  assert.equal(fromEnv.status().configured, true);
  assert.equal(fromEnv.status().issuer, 'https://env.infinihon.test');

  // Lo cargado desde Ajustes manda sobre el entorno.
  const saved = fromEnv.setConfig({ issuer: 'https://id.infinihon.test', clientId: 'atelier-studio' });
  assert.equal(saved.status?.issuer, 'https://id.infinihon.test');
  assert.equal(saved.status?.clientId, 'atelier-studio');

  // Sin variables ni archivo manda el cliente de fábrica de Atelier.
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-sin-env-'));
  try {
    const nowhere = service({ dataDir: clean });
    assert.equal(nowhere.status().configured, true);
    assert.equal(nowhere.status().clientId, DEFAULT_CLIENT_ID);
  } finally {
    fs.rmSync(clean, { recursive: true, force: true });
  }
});
