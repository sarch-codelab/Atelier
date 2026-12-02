import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildRtmpUrl, streamRetryDelay } from '../src/engine/media';

test('buildRtmpUrl agrega la clave como segmento de ruta', () => {
  assert.equal(buildRtmpUrl('rtmp://srv/app', 'KEY'), 'rtmp://srv/app/KEY');
});

test('buildRtmpUrl no agrega clave a SRT ni UDP', () => {
  assert.equal(buildRtmpUrl('srt://host:9000?streamid=x', 'KEY'), 'srt://host:9000?streamid=x');
  assert.equal(buildRtmpUrl('udp://host:1234', 'KEY'), 'udp://host:1234');
});

test('buildRtmpUrl respeta una query existente', () => {
  assert.equal(
    buildRtmpUrl('rtmp://srv/app?token=T', 'KEY'),
    'rtmp://srv/app/KEY?token=T',
  );
});

test('buildRtmpUrl no duplica la clave si ya viene vacía', () => {
  assert.equal(buildRtmpUrl('rtmp://srv/app/', ''), 'rtmp://srv/app');
});

test('streamRetryDelay crece con backoff exponencial y tiene tope', () => {
  assert.equal(streamRetryDelay(1), 3000);
  assert.equal(streamRetryDelay(2), 6000);
  assert.equal(streamRetryDelay(3), 12000);
  assert.equal(streamRetryDelay(10), 30000);
  assert.equal(streamRetryDelay(0), 3000);
  assert.equal(streamRetryDelay(NaN), 3000);
});
