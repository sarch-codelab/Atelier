/**
 * Cliente OIDC nativo: PKCE, state y validación de JWT.
 *
 * El proveedor real de InfiniHon todavía no existe, así que se prueba contra un
 * **proveedor de referencia** escrito acá: implementa lo que el estándar exige
 * (discovery, authorization_endpoint, token_endpoint con PKCE S256, JWKS) y
 * rechaza lo que debe rechazar. Eso valida el cliente, no la integración: la
 * integración se prueba cuando el proveedor real esté.
 *
 * Lo que se comprueba, y por qué:
 *  - un `code_verifier` que no corresponde al desafío no obtiene token;
 *  - un `state` distinto al enviado aborta el login;
 *  - un JWT con firma inválida, emisor ajeno o vencido se rechaza;
 *  - el cliente no guarda ni envía `client_secret` en ningún momento.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, beforeEach, test } from 'node:test';

import {
  createCodeChallenge,
  createCodeVerifier,
  createNativeOidcClient,
  decodeJwtPayload,
  verifyJwt,
} from '../electron/phone/oidc.mjs';

const ISSUER = 'https://id.infinihon.test';
const CLIENT_ID = 'atelier-studio-native';

/* ------------------------------------------------------------------ */
/* Proveedor OIDC de referencia                                        */
/* ------------------------------------------------------------------ */

function base64url(value) {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';

const jwk = {
  ...publicKey.export({ format: 'jwk' }),
  kid: KID,
  alg: 'RS256',
  use: 'sig',
};

/** Firma un JWT RS256 como lo haría el proveedor. */
function signJwt(payload, { key = privateKey, kid = KID, alg = 'RS256' } = {}) {
  const header = base64url({ alg, typ: 'JWT', kid });
  const body = base64url(payload);
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${body}`), key);
  return `${header}.${body}.${signature.toString('base64url')}`;
}

/**
 * Estado del proveedor. Se reinicia antes de cada prueba: `node --test` corre
 * los tests de un mismo archivo en serie, y un código reusado entre pruebas
 * daría un `invalid_grant` engañoso.
 */
let issuedCodes = new Map();
let tokenEndpointCalls = [];
let receivedSecrets = [];

beforeEach(() => {
  issuedCodes = new Map();
  tokenEndpointCalls = [];
  receivedSecrets = [];
});

function startProvider({ tokenStatus = 200, omitPkceCheck = false } = {}) {
  return new Promise((resolve) => {
    // El issuer se resuelve al arrancar: el proveedor se anuncia a sí mismo.
    let self = '';
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === '/.well-known/openid-configuration') {
        return json(200, {
          issuer: self,
          authorization_endpoint: `${self}/authorize`,
          token_endpoint: `${self}/token`,
          jwks_uri: `${self}/jwks.json`,
          code_challenge_methods_supported: ['S256'],
          scopes_supported: ['openid', 'profile', 'email'],
        });
      }
      if (url.pathname === '/jwks.json') return json(200, { keys: [jwk] });

      if (url.pathname === '/token') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          const params = new URLSearchParams(body);
          tokenEndpointCalls.push(Object.fromEntries(params));
          if (params.get('client_secret')) receivedSecrets.push(params.get('client_secret'));
          const code = params.get('code');
          const record = issuedCodes.get(code);
          if (!record) return json(400, { error: 'invalid_grant' });
          if (record.used) return json(400, { error: 'invalid_grant', detail: 'code reusado' });
          if (!omitPkceCheck) {
            const challenge = createCodeChallenge(params.get('code_verifier') || '');
            if (challenge !== record.challenge) return json(400, { error: 'invalid_grant', detail: 'pkce' });
          }
          if (params.get('redirect_uri') !== record.redirectUri) return json(400, { error: 'invalid_grant', detail: 'redirect' });
          record.used = true;
          if (tokenStatus !== 200) return json(tokenStatus, { error: 'server_error' });
          const accessToken = signJwt({
            iss: self,
            aud: CLIENT_ID,
            sub: 'user-ana',
            exp: Math.floor(Date.now() / 1000) + 3600,
            studios: ['st_canal1'],
          });
          return json(200, { access_token: accessToken, token_type: 'Bearer', expires_in: 3600, id_token: accessToken });
        });
        return undefined;
      }
      return json(404, { error: 'not_found' });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      self = `http://127.0.0.1:${port}`;
      resolve({ server, port, issuer: self });
    });
  });
}

/**
 * Simula el navegador: recibe la URL de autorización, "autentica" al usuario y
 * hace el redirect con el código, presentando el mismo desafío PKCE.
 */
function fakeBrowser({ tamperState = false, challengeOverride = '' } = {}) {
  return async (authorizationUrl) => {
    const url = new URL(authorizationUrl);
    const redirect = url.searchParams.get('redirect_uri');
    const state = url.searchParams.get('state');
    const challenge = url.searchParams.get('code_challenge');
    const code = crypto.randomBytes(12).toString('base64url');
    issuedCodes.set(code, {
      challenge: challengeOverride || challenge,
      redirectUri: redirect,
      used: false,
    });
    const target = new URL(redirect);
    target.searchParams.set('code', code);
    target.searchParams.set('state', tamperState ? 'estado-adulterado' : state);
    await fetch(target.toString());
  };
}

let provider;
let providerPort;
let providerIssuer;

before(async () => {
  provider = await startProvider();
  providerPort = provider.port;
  providerIssuer = provider.issuer;
});

after(() => {
  provider?.server.close();
});

/** Proveedor local con URLs del propio test. */
function makeClient(openExternal, options = {}) {
  return createNativeOidcClient({
    // El test simula un emisor accesible en local; en producción es el del
    // proveedor y sale del discovery, no de acá.
    issuer: providerIssuer,
    clientId: CLIENT_ID,
    openExternal,
    logger: () => {},
    ...options,
  });
}

/* ------------------------------------------------------------------ */
/* Pruebas                                                             */
/* ------------------------------------------------------------------ */

test('PKCE: el verificador y el desafío cumplen RFC 7636', () => {
  const verifier = createCodeVerifier();
  assert.ok(verifier.length >= 43 && verifier.length <= 128, `largo: ${verifier.length}`);
  assert.match(verifier, /^[A-Za-z0-9_-]+$/);
  const challenge = createCodeChallenge(verifier);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  // Determinista: mismo verificador, mismo desafío.
  assert.equal(createCodeChallenge(verifier), challenge);
  assert.notEqual(createCodeChallenge(createCodeVerifier()), challenge);
});

test('sin emisor configurado no se inventa un login', async () => {
  const client = createNativeOidcClient({ issuer: '', clientId: '', openExternal: async () => {} });
  const result = await client.login();
  assert.equal(result.ok, false);
  assert.match(result.error, /emisor|client_id/);
});

test('login completo: PKCE, state y token', async () => {
  const client = makeClient(fakeBrowser());
  const result = await client.login();
  assert.equal(result.ok, true, result.error);
  const payload = decodeJwtPayload(result.tokens.access_token);
  assert.equal(payload.sub, 'user-ana');
  assert.deepEqual(payload.studios, ['st_canal1']);
  // Nunca se envió un client_secret: es un cliente público.
  assert.deepEqual(receivedSecrets, []);
  assert.ok(tokenEndpointCalls.every((call) => !('client_secret' in call)));
});

test('un state adulterado aborta el login', async () => {
  const client = makeClient(fakeBrowser({ tamperState: true }));
  const result = await client.login();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'state');
});

test('un verificador que no corresponde no obtiene token', async () => {
  const client = makeClient(fakeBrowser({ challengeOverride: createCodeChallenge('otro-verificador-ajeno') }));
  const result = await client.login();
  assert.equal(result.ok, false);
  assert.equal(result.error, 'token');
});

test('sin PKCE S256 el cliente se niega a seguir', async () => {
  const own = await new Promise((resolve) => {
    let issuer = '';
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          // El único método anunciado es `plain`: el cliente no debe aceptarlo.
          code_challenge_methods_supported: ['plain'],
        }),
      );
    });
    server.once('error', (error) => resolve({ error }));
    server.listen(0, '127.0.0.1', () => {
      issuer = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, issuer });
    });
  });
  assert.ok(own.server, `no se pudo levantar el proveedor: ${own.error}`);
  const client = createNativeOidcClient({
    issuer: own.issuer,
    clientId: CLIENT_ID,
    openExternal: async () => {
      throw new Error('no debe abrirse el navegador');
    },
  });
  try {
    const result = await client.login();
    assert.equal(result.ok, false);
    assert.match(result.error, /PKCE/);
  } finally {
    await new Promise((resolve) => own.server.close(resolve));
    own.server.closeAllConnections?.();
  }
});

test('un JWT con firma inválida se rechaza', async () => {
  const token = signJwt({ iss: ISSUER, aud: CLIENT_ID, sub: 'x', exp: Math.floor(Date.now() / 1000) + 600 });
  const [h, p, s] = token.split('.');
  const tampered = `${h}.${base64url({ iss: ISSUER, aud: CLIENT_ID, sub: 'otro', exp: Math.floor(Date.now() / 1000) + 600 })}.${s}`;
  const result = await verifyJwt({
    token: tampered,
    keyFor: () => publicKey,
    issuer: ISSUER,
    audience: CLIENT_ID,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'firma');
});

test('emisor ajeno y token vencido se rechazan aunque la firma sea buena', async () => {
  const keyFor = () => publicKey;
  const ajeno = signJwt({ iss: 'https://otro.example', aud: CLIENT_ID, sub: 'x', exp: Math.floor(Date.now() / 1000) + 600 });
  const r1 = await verifyJwt({ token: ajeno, keyFor, issuer: ISSUER, audience: CLIENT_ID });
  assert.equal(r1.error, 'emisor');

  const vencido = signJwt({ iss: ISSUER, aud: CLIENT_ID, sub: 'x', exp: Math.floor(Date.now() / 1000) - 10 });
  const r2 = await verifyJwt({ token: vencido, keyFor, issuer: ISSUER, audience: CLIENT_ID });
  assert.equal(r2.error, 'vencido');

  const otraAudiencia = signJwt({ iss: ISSUER, aud: 'otra-app', sub: 'x', exp: Math.floor(Date.now() / 1000) + 600 });
  const r3 = await verifyJwt({ token: otraAudiencia, keyFor, issuer: ISSUER, audience: CLIENT_ID });
  assert.equal(r3.error, 'audiencia');
});

test('un token válido pasa todas las comprobaciones', async () => {
  const token = signJwt({ iss: ISSUER, aud: [CLIENT_ID], sub: 'user-ana', exp: Math.floor(Date.now() / 1000) + 600 });
  const result = await verifyJwt({ token, keyFor: () => publicKey, issuer: ISSUER, audience: CLIENT_ID });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.payload.sub, 'user-ana');
});

test('alg none no se acepta', async () => {
  const header = base64url({ alg: 'none', typ: 'JWT' });
  const body = base64url({ iss: ISSUER, aud: CLIENT_ID, sub: 'x', exp: Math.floor(Date.now() / 1000) + 600 });
  const result = await verifyJwt({ token: `${header}.${body}.`, keyFor: () => publicKey, issuer: ISSUER, audience: CLIENT_ID });
  assert.equal(result.ok, false);
  assert.match(result.error, /algoritmo/);
});
