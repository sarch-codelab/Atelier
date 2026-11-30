/**
 * Validación de tokens en el relay: ID token ≠ access token.
 *
 * Estas pruebas son del **servidor**, no del cliente. Un ID token válido no
 * debe servir como credencial del relay aunque la firma sea perfecta.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';

import { decodeJwtPayload, verifyJwt } from '../relay/account/verify.mjs';

const ISSUER = 'https://id.infinihon.test';
const CLIENT_ID = 'atelier-studio-native';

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
function signJwt(payload, { key = privateKey, kid = KID, alg = 'RS256', typ = 'JWT' } = {}) {
  const header = base64url({ alg, typ, kid });
  const body = base64url(payload);
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${body}`), key);
  return `${header}.${body}.${signature.toString('base64url')}`;
}

test('un ID token no sirve para el relay: otra audiencia y otro tipo', async () => {
  const keyFor = () => publicKey;
  const exp = Math.floor(Date.now() / 1000) + 600;

  // El ID token que Field/Studio reciben del proveedor: aud = client_id.
  const idToken = signJwt({ iss: ISSUER, aud: CLIENT_ID, sub: 'user-ana', exp });
  // El relay exige aud = 'authenticated' (el rol de Postgres) y tipo access.
  const asRelay = await verifyJwt({ token: idToken, keyFor, issuer: ISSUER, audience: 'authenticated' });
  assert.equal(asRelay.ok, false);
  assert.equal(asRelay.error, 'audiencia');

  // Aunque alguien le pusiera la audiencia "correcta", sigue siendo un ID token
  // por `typ`: se rechaza igual, sin depender de quién armó el JWT.
  const idTyped = signJwt({ iss: ISSUER, aud: 'authenticated', sub: 'user-ana', exp, typ: 'JWT' });
  const byKind = await verifyJwt({
    token: idTyped,
    keyFor,
    issuer: ISSUER,
    audience: 'authenticated',
    kind: 'access',
  });
  assert.equal(byKind.ok, false);
  assert.match(byKind.error, /tipo/);

  // Y el access token sí pasa, pero solo como access token.
  const accessToken = signJwt(
    { iss: ISSUER, aud: 'authenticated', sub: 'user-ana', exp, client_id: CLIENT_ID },
    { typ: 'at+jwt' },
  );
  const ok = await verifyJwt({
    token: accessToken,
    keyFor,
    issuer: ISSUER,
    audience: 'authenticated',
    kind: 'access',
  });
  assert.equal(ok.ok, true);
  const asId = await verifyJwt({ token: accessToken, keyFor, issuer: ISSUER, audience: CLIENT_ID, kind: 'id' });
  assert.equal(asId.ok, false, 'un access token no debe valer como ID token');
});

test('un token sin vencimiento se rechaza', async () => {
  const token = signJwt({ iss: ISSUER, aud: 'authenticated', sub: 'user-ana' });
  const result = await verifyJwt({ token, keyFor: () => publicKey, issuer: ISSUER, audience: 'authenticated' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'sin vencimiento');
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

test('el JWKS real (JWK, no KeyObject) también verifica', async () => {
  // El camino que usa un JWKS de verdad: clave en formato JWK. Sin
  // `format: 'jwk'` en createPublicKey, toda firma fallaba.
  const token = signJwt({ iss: ISSUER, aud: 'authenticated', sub: 'ana', exp: Math.floor(Date.now() / 1000) + 600 });
  const result = await verifyJwt({
    token,
    keyFor: () => jwk,
    issuer: ISSUER,
    audience: 'authenticated',
  });
  assert.equal(result.ok, true, result.error);
});

test('un `kid` desconocido no encuentra clave', async () => {
  const token = signJwt({ iss: ISSUER, aud: 'authenticated', sub: 'ana', exp: Math.floor(Date.now() / 1000) + 600 }, { kid: 'otro' });
  const result = await verifyJwt({ token, keyFor: () => null, issuer: ISSUER, audience: 'authenticated' });
  assert.equal(result.error, 'clave desconocida');
});

test('decodeJwtPayload no valida nada: solo lee', () => {
  const token = signJwt({ sub: 'ana' });
  assert.equal(decodeJwtPayload(token).sub, 'ana');
  assert.equal(decodeJwtPayload('no-es-un-jwt'), null);
  assert.equal(decodeJwtPayload('a.b'), null);
});
