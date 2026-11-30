/**
 * Política de correo verificado: falla **cerrado**.
 *
 * Es la parte que Field señaló como bloqueo. La prueba no comprueba que la
 * verificación de InfiniHon funcione (eso se demuestra contra su staging); 
 * comprueba que, si el relay no puede saberlo, **no hay sesión**.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkEmailVerified,
  EMAIL_REJECTIONS,
  emailPolicyResponse,
} from '../electron/account/policy.mjs';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const now = () => NOW;

const verified = (value) => async () => ({ ok: true, emailVerifiedAt: value });

test('una cuenta verificada pasa y devuelve la fecha normalizada', async () => {
  const decision = await checkEmailVerified({
    sub: 'user-ana',
    accountEmailVerifier: verified('2026-11-01T10:00:00Z'),
    now,
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.verifiedAt, '2026-11-01T10:00:00.000Z');
});

test('sin verificador configurado NO se permite: sin_politica', async () => {
  const decision = await checkEmailVerified({ sub: 'user-ana', now });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, EMAIL_REJECTIONS.NO_POLICY);
  assert.equal(decision.status, 403);
});

test('si la consulta falla o lanza, no hay sesión: sin_respuesta', async () => {
  const rotos = [
    async () => ({ ok: false, reason: 'http_500' }),
    async () => {
      throw new Error('socket hang up');
    },
    async () => null,
    async () => ({ ok: 'true', emailVerifiedAt: '2026-11-01' }), // ok no booleano
  ];
  for (const accountEmailVerifier of rotos) {
    const decision = await checkEmailVerified({ sub: 'user-ana', accountEmailVerifier, now });
    assert.equal(decision.ok, false, 'una consulta rota no puede abrir sesión');
    assert.equal(decision.code, EMAIL_REJECTIONS.NO_ANSWER);
  }
});

test('un campo ausente no se lee como "verificado"', async () => {
  const decision = await checkEmailVerified({
    sub: 'user-ana',
    accountEmailVerifier: async () => ({ ok: true }), // sin emailVerifiedAt
    now,
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, EMAIL_REJECTIONS.NO_ANSWER);
});

test('nulo, vacío, texto raro o fecha futura no verifican', async () => {
  const casos = [
    null,
    '',
    'sí',
    '2026-13-45T99:99:99Z',
    '2030-01-01T00:00:00Z', // años en el futuro
    new Date('2026-11-01T10:00:00Z'), // no es string
    0,
  ];
  for (const value of casos) {
    const decision = await checkEmailVerified({
      sub: 'user-ana',
      accountEmailVerifier: verified(value),
      now,
    });
    assert.equal(decision.ok, false, `no debe pasar: ${String(value)}`);
    assert.equal(decision.code, EMAIL_REJECTIONS.UNVERIFIED);
  }
});

test('una fecha del futuro cercano (deriva de reloj) sí pasa', async () => {
  // Dos minutos adelante: deriva razonable entre el proveedor y el relay.
  const decision = await checkEmailVerified({
    sub: 'user-ana',
    accountEmailVerifier: verified('2026-11-30T12:02:00Z'),
    now,
  });
  assert.equal(decision.ok, true);
});

test('una fecha del futuro lejano no pasa aunque el reloj esté mal', async () => {
  const decision = await checkEmailVerified({
    sub: 'user-ana',
    accountEmailVerifier: verified('2026-12-01T00:00:00Z'), // ~12 h
    now,
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, EMAIL_REJECTIONS.UNVERIFIED);
});

test('sin sub no se consulta nada', async () => {
  let called = false;
  const decision = await checkEmailVerified({
    sub: '',
    accountEmailVerifier: async () => {
      called = true;
      return { ok: true, emailVerifiedAt: '2026-11-01T10:00:00Z' };
    },
    now,
  });
  assert.equal(decision.ok, false);
  assert.equal(called, false);
});

test('emailPolicyResponse traduce el rechazo a HTTP sin inventar códigos', () => {
  assert.deepEqual(emailPolicyResponse({ ok: true }), { status: 200, body: null });
  assert.deepEqual(emailPolicyResponse({ ok: false, code: 'correo_sin_verificar', status: 403 }), {
    status: 403,
    body: { ok: false, code: 'correo_sin_verificar' },
  });
  // Una decisión basura no se convierte en 200.
  assert.equal(emailPolicyResponse(undefined).status, 403);
});
