/**
 * Pruebas de las funciones puras del receptor WebRTC (Atelier Phone).
 * Se ejecutan con `npx tsx --test tests/retry.test.ts`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  describeStream,
  linkStateForPeer,
  metricsFromSamples,
  nextRetryDelay,
  streamHasVideo,
  type InboundSample,
} from '../src/phone/retry';

const sample = (patch: Partial<InboundSample> = {}): InboundSample => ({
  at: 1000,
  bytesReceived: 0,
  packetsReceived: 0,
  packetsLost: 0,
  framesDecoded: 0,
  framesDropped: null,
  jitterMs: null,
  rttMs: null,
  fps: null,
  width: null,
  height: null,
  freezeCount: null,
  freezeSeconds: null,
  audioLevel: null,
  codec: null,
  ...patch,
});

test('la espera de reconexión crece y tiene tope', () => {
  assert.equal(nextRetryDelay(0), RECONNECT_BASE_MS);
  assert.equal(nextRetryDelay(1), 3000);
  assert.equal(nextRetryDelay(2), 6000);
  assert.equal(nextRetryDelay(3), 12000);
  assert.equal(nextRetryDelay(4), RECONNECT_MAX_MS);
  assert.equal(nextRetryDelay(99), RECONNECT_MAX_MS);
  assert.equal(nextRetryDelay(-5), RECONNECT_BASE_MS);
  assert.equal(nextRetryDelay(Number.NaN), RECONNECT_BASE_MS);
});

test('estados WebRTC → estados públicos del enlace', () => {
  assert.equal(linkStateForPeer('new'), 'conectando');
  assert.equal(linkStateForPeer('connecting'), 'conectando');
  assert.equal(linkStateForPeer('connected'), 'conectado');
  assert.equal(linkStateForPeer('disconnected'), 'reconectando');
  assert.equal(linkStateForPeer('failed'), 'reconectando');
  assert.equal(linkStateForPeer('closed'), 'desconectado');
});

test('métricas: primera muestra solo trae valores instantáneos reales', () => {
  const metrics = metricsFromSamples(
    null,
    sample({ width: 1280, height: 720, rttMs: undefined, codec: 'H.264', packetsLost: 3 }),
  );
  assert.equal(metrics.width, 1280);
  assert.equal(metrics.height, 720);
  assert.equal(metrics.codec, 'H.264');
  assert.equal(metrics.packetsLost, 3);
  // Sin dos muestras no se puede calcular bitrate ni fps; no se inventan.
  assert.equal(metrics.bitrateKbps, undefined);
  assert.equal(metrics.fps, undefined);
  assert.equal(metrics.lossPercent, undefined);
});

test('métricas: se calculan fps, bitrate y pérdida entre dos muestras', () => {
  const previous = sample({ at: 1000, bytesReceived: 100_000, packetsReceived: 1000, packetsLost: 0, framesDecoded: 300 });
  const current = sample({
    at: 3000,
    bytesReceived: 350_000,
    packetsReceived: 1100,
    packetsLost: 10,
    framesDecoded: 360,
    framesDropped: 4,
    rttMs: 84.5,
    jitterMs: 3.2,
  });
  const metrics = metricsFromSamples(previous, current);
  assert.equal(metrics.fps, 30);
  assert.equal(metrics.bitrateKbps, 1000);
  assert.equal(metrics.packetsLost, 10);
  // 10 perdidos sobre 110 paquetes del intervalo = 9.09%.
  assert.equal(metrics.lossPercent, 9.09);
  assert.equal(metrics.rttMs, 85);
  assert.equal(metrics.jitterMs, 3.2);
  assert.equal(metrics.framesDropped, 4);
});

test('métricas: sin pérdida real se informa 0% y no un valor inventado', () => {
  const previous = sample({ at: 1000, packetsReceived: 1000, packetsLost: 2 });
  const current = sample({ at: 2000, packetsReceived: 1500, packetsLost: 2 });
  const metrics = metricsFromSamples(previous, current);
  assert.equal(metrics.lossPercent, 0);
});

test('métricas: un contador que retrocede no produce valores negativos', () => {
  const previous = sample({ at: 1000, bytesReceived: 900_000, framesDecoded: 900, packetsLost: 50 });
  const current = sample({ at: 2000, bytesReceived: 100, framesDecoded: 10, packetsLost: 0 });
  const metrics = metricsFromSamples(previous, current);
  assert.equal(metrics.bitrateKbps, undefined);
  assert.equal(metrics.fps, undefined);
  assert.equal(metrics.lossPercent, 0);
  assert.equal(metrics.packetsLost, 0);
});

test('métricas: lo que el navegador no reporta queda ausente (la UI muestra —)', () => {
  const metrics = metricsFromSamples(null, sample({ rttMs: null, jitterMs: null, audioLevel: null }));
  assert.equal('rttMs' in metrics, false);
  assert.equal('jitterMs' in metrics, false);
  assert.equal('audioLevel' in metrics, false);
  assert.equal('fps' in metrics, false);
});

test('describeStream resume video y audio del MediaStream', () => {
  assert.equal(describeStream(null), 'sin pistas');
  const empty = { getVideoTracks: () => [], getAudioTracks: () => [] } as unknown as MediaStream;
  assert.equal(describeStream(empty), 'sin pistas');
  const stream = {
    getVideoTracks: () => [{ getSettings: () => ({ width: 1280, height: 720 }), readyState: 'live' }],
    getAudioTracks: () => [{ readyState: 'live' }],
  } as unknown as MediaStream;
  assert.equal(describeStream(stream), 'video 1280×720 + audio');
  assert.equal(streamHasVideo(stream), true);
  const disconnected = {
    getVideoTracks: () => [{ readyState: 'ended' }],
    getAudioTracks: () => [],
  } as unknown as MediaStream;
  assert.equal(streamHasVideo(disconnected), false);
});

test('métricas: si framesDecoded no crece se usa framesPerSecond del navegador', () => {
  const previous = sample({ at: 1000, framesDecoded: 300, fps: undefined });
  const current = sample({ at: 3000, framesDecoded: 300, fps: 25 });
  const metrics = metricsFromSamples(previous, current);
  assert.equal(metrics.fps, 25, 'se informa el FPS que el navegador sí reporta');
});

test('métricas: un contador de paquetes que retrocede reinicia sin inventar pérdida', () => {
  const previous = sample({ at: 1000, bytesReceived: 500_000, packetsReceived: 5000, packetsLost: 40 });
  const current = sample({ at: 2000, bytesReceived: 900, packetsReceived: 10, packetsLost: 1 });
  const metrics = metricsFromSamples(previous, current);
  assert.equal(metrics.packetsLost, 0);
  assert.equal(metrics.lossPercent, 0, 'el flujo se reinició: no hay pérdida medible');
});
