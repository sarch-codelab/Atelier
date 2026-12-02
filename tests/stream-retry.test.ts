import assert from 'node:assert/strict';
import { test } from 'node:test';

import { StreamRetryController, STREAM_RETRY_MAX } from '../src/engine/stream-retry';

test('start marca wanted y attempt 0', () => {
  const c = new StreamRetryController();
  c.start();
  assert.equal(c.wanted, true);
  assert.equal(c.attempt, 0);
});

test('cancel limpia wanted, attempt y timer', () => {
  const timers: { cb: () => void; delay: number }[] = [];
  const c = new StreamRetryController((cb, d) => {
    timers.push({ cb, delay: d });
    return timers.length;
  }, () => {});
  c.start();
  c.onLost(() => false, () => {});
  assert.equal(timers.length, 1);
  c.cancel();
  assert.equal(c.wanted, false);
  assert.equal(c.attempt, 0);
});

test('onLost no reintenta si wanted es false', () => {
  const c = new StreamRetryController();
  const out = c.onLost(() => false, () => {});
  assert.equal(out.retry, false);
  assert.equal(out.exhausted, false);
  assert.equal(c.attempt, 0);
});

test('onLost programa hasta 3 reintentos con backoff', () => {
  const delays: number[] = [];
  const c = new StreamRetryController((cb, d) => {
    delays.push(d);
    return delays.length;
  }, () => {});
  c.start();
  const r1 = c.onLost(() => false, () => {});
  const r2 = c.onLost(() => false, () => {});
  const r3 = c.onLost(() => false, () => {});
  assert.equal(r1.retry, true);
  assert.equal(r2.retry, true);
  assert.equal(r3.retry, true);
  assert.deepEqual(delays, [3000, 6000, 12000]);
  assert.equal(c.attempt, 3);
});

test('el cuarto intento agota y desactiva wanted', () => {
  const c = new StreamRetryController(() => 1, () => {});
  c.start();
  c.onLost(() => false, () => {});
  c.onLost(() => false, () => {});
  c.onLost(() => false, () => {});
  const r4 = c.onLost(() => false, () => {});
  assert.equal(r4.retry, false);
  assert.equal(r4.exhausted, true);
  assert.equal(c.wanted, false);
});

test('onSuccess reinicia el contador de intentos', () => {
  const c = new StreamRetryController(() => 1, () => {});
  c.start();
  c.onLost(() => false, () => {});
  c.onLost(() => false, () => {});
  assert.equal(c.attempt, 2);
  c.onSuccess();
  assert.equal(c.attempt, 0);
});

test('el timer no reintenta si wanted se cancela mientras espera', () => {
  let scheduled: (() => void) | null = null;
  const c = new StreamRetryController((cb) => {
    scheduled = cb;
    return 1;
  }, () => {});
  c.start();
  let retried = false;
  c.onLost(() => false, () => {
    retried = true;
  });
  c.cancel();
  assert.ok(scheduled);
  scheduled!();
  assert.equal(retried, false);
});

test('el timer no reintenta si ya se está transmitiendo', () => {
  let scheduled: (() => void) | null = null;
  const c = new StreamRetryController((cb) => {
    scheduled = cb;
    return 1;
  }, () => {});
  c.start();
  let retried = false;
  c.onLost(() => true, () => {
    retried = true;
  });
  assert.ok(scheduled);
  scheduled!();
  assert.equal(retried, false);
});

test('STREAM_RETRY_MAX es 3', () => {
  assert.equal(STREAM_RETRY_MAX, 3);
});
