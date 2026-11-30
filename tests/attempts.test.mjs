/**
 * Pruebas del límite de intentos de vinculación.
 *
 * Lo que verifican: que el costo de adivinar un código crece, que un extraño
 * no puede dejar sin vincular a los demás, y que un error normal del usuario
 * (código mal escrito, QR vencido) **no** termina en un socket cerrado en
 * bucle.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CODE_FAILURE_WINDOW_MS,
  CODE_MAX_FAILURES,
  CONNECTION_MAX_FAILURES,
  createAttemptLimiter,
  shouldCloseAfter,
} from '../electron/phone/attempts.mjs';

function clock(start = 1_000_000) {
  let at = start;
  return { now: () => at, advance: (ms) => (at += ms) };
}

test('un código se quema tras cinco fallos, aunque sean de teléfonos distintos', () => {
  const limit = createAttemptLimiter();
  for (let i = 0; i < CODE_MAX_FAILURES; i++) {
    const conn = `c${i}`;
    assert.equal(limit.check('ABCD1234', conn).ok, true, `intento ${i + 1} debe pasar`);
    limit.fail('ABCD1234', conn);
  }
  // El sexto, desde un teléfono nuevo, se rechaza sin tocar el código.
  const blocked = limit.check('ABCD1234', 'c-nuevo');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'code_locked');
  assert.ok(blocked.retryAfterMs > 0);
});

test('un código quemado se libera solo al vencer la ventana', () => {
  const c = clock();
  const limit = createAttemptLimiter({ now: c.now });
  for (let i = 0; i < CODE_MAX_FAILURES; i++) limit.fail('ABCD1234', `c${i}`);
  assert.equal(limit.check('ABCD1234', 'otro').ok, false);
  c.advance(CODE_FAILURE_WINDOW_MS + 1);
  assert.equal(limit.check('ABCD1234', 'otro').ok, true);
});

test('una conexión que prueba y prueba se corta a los ocho fallos', () => {
  const limit = createAttemptLimiter();
  for (let i = 0; i < CONNECTION_MAX_FAILURES; i++) {
    const code = `CODE${String(i).padStart(4, '0')}`;
    assert.equal(limit.check(code, 'mismo-telefono').ok, true, `intento ${i + 1}`);
    limit.fail(code, 'mismo-telefono');
  }
  const blocked = limit.check('OTROCOD1', 'mismo-telefono');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'connection_locked');
});

test('el límite por conexión no corta un intento antes de saber si era bueno', () => {
  // Con 7 fallos, el octavo intento todavía se acepta: podría ser el código
  // correcto. Se corta el noveno, no el que llega justo al número.
  const limit = createAttemptLimiter();
  for (let i = 0; i < CONNECTION_MAX_FAILURES - 1; i++) limit.fail(`CODE${String(i).padStart(4, '0')}`, 't1');
  assert.equal(limit.check('BUENO123', 't1').ok, true);
});

test('un extraño no puede bloquear la vinculación de los demás', () => {
  // Este es el fallo que tenía el límite por IP del relay: todos los teléfonos
  // del mundo compartían la clave 'relay', así que ocho fallos ajenos dejaban
  // a todo el mundo afuera durante un minuto.
  const limit = createAttemptLimiter();
  const atacante = 'atacante-1';
  for (let i = 0; i < 10; i++) limit.fail(`GUESS${String(i).padStart(4, '0')}`, atacante);

  // El teléfono legítimo, desde otra conexión y con el código bueno, entra.
  const legitimo = limit.check('BUENO123', 'telefono-legitimo');
  assert.equal(legitimo.ok, true);
  // Y que el atacante esté bloqueado es correcto:
  const atacanteBloqueado = limit.check('OTROCODE', atacante);
  assert.equal(atacanteBloqueado.ok, false);
});

test('un acierto libera la conexión y el código', () => {
  const limit = createAttemptLimiter();
  limit.fail('MALO0000', 't1');
  limit.check('BUENO123', 't1');
  limit.succeed('BUENO123', 't1');
  // Después de acertar, la conexión arranca limpia.
  for (let i = 0; i < CODE_MAX_FAILURES; i++) limit.fail('MALO0000', 't1');
  assert.equal(limit.check('BUENO123', 't1').ok, true);
});

test('solo se cierra el socket cuando hay insistencia', () => {
  // Un código vencido o usado no es un ataque: cerrar ahí produce el bucle
  // que el teléfono tenía (reconectar → resume_failed → reconectar).
  assert.equal(shouldCloseAfter('code_locked'), false);
  assert.equal(shouldCloseAfter('bad_code'), false);
  assert.equal(shouldCloseAfter('code_expired'), false);
  assert.equal(shouldCloseAfter('code_used'), false);
  assert.equal(shouldCloseAfter('rate_limited'), false);
  assert.equal(shouldCloseAfter('connection_locked'), true);
});

test('forget no deja crecer la memoria', () => {
  const limit = createAttemptLimiter();
  limit.fail('X0000000', 'c1');
  assert.equal(limit.size().connections, 1);
  limit.forget('c1');
  assert.equal(limit.size().connections, 0);
});
