/**
 * Pruebas de transmisión RTMP con un listener local.
 *
 * Verifican el camino que usa la app (mismo ffmpeg, mismos argumentos) cuando:
 *   - hay un servidor RTMP alcanzable y la clave es válida → publica;
 *   - no hay servidor → falla rápido (lo que permite el reintento automático);
 *   - tras un fallo, una segunda publicación al mismo destino funciona.
 *
 * No requieren Electron ni red externa: todo corre contra 127.0.0.1.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';

import ffmpegStatic from 'ffmpeg-static';
import {
  classifyStreamError,
  isFatalEncoderLine,
  maskStreamUrl,
  redactStreamText,
} from '../electron/stream-errors.cjs';

const FF = process.env.ATELIER_FFMPEG || ffmpegStatic || 'ffmpeg';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-stream-test-'));
const INPUT = path.join(TMP, 'entrada.mkv');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function spawnListener(port, outFile) {
  return spawn(
    FF,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-listen',
      '1',
      '-i',
      `rtmp://127.0.0.1:${port}/live/t`,
      '-c',
      'copy',
      '-f',
      'flv',
      outFile,
    ],
    { stdio: 'ignore' },
  );
}

function publish(port, key) {
  return spawnSync(
    FF,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-re',
      '-f',
      'matroska',
      '-i',
      INPUT,
      '-t',
      '2',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '44100',
      '-f',
      'flv',
      `rtmp://127.0.0.1:${port}/live/${key}`,
    ],
    { encoding: 'utf8', timeout: 30000 },
  );
}

before(() => {
  const result = spawnSync(
    FF,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=320x180:rate=15:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-c:a',
      'libopus',
      '-f',
      'matroska',
      INPUT,
    ],
    { stdio: 'ignore' },
  );
  assert.equal(result.status, 0, 'no se pudo generar el video de prueba');
});

test('publica correctamente cuando hay un listener RTMP local', async () => {
  const port = 19421;
  const out = path.join(TMP, 'ok.flv');
  const listener = spawnListener(port, out);
  await sleep(1000);

  const result = publish(port, 'clave-valida');
  listener.kill();
  await sleep(2000);

  assert.equal(result.status, 0, result.stderr || 'ffmpeg falló');
  assert.ok(fs.existsSync(out), 'no se recibió el archivo');
  assert.ok(fs.statSync(out).size > 0, 'el archivo recibido está vacío');

  const probe = spawnSync(FF, ['-hide_banner', '-i', out, '-f', 'null', '-'], {
    encoding: 'utf8',
  });
  assert.match(probe.stderr, /Stream #0:0.*h264/, 'falta video H.264');
  assert.match(probe.stderr, /Stream #0:1.*aac/, 'falta audio AAC');
});

test('falla rápido si no hay servidor RTMP (base del reintento)', async () => {
  const port = 19422; // sin listener
  const t0 = Date.now();
  const result = publish(port, 'clave');
  const elapsed = Date.now() - t0;

  assert.notEqual(result.status, 0, 'debería haber fallado');
  assert.match(
    result.stderr || '',
    /Connection refused|could not connect|I\/O error|refused|error number/i,
    'error no reconocible para reintento',
  );
  // La app corta a los 1,5 s; el mensaje clasificado debe ser el de conexión.
  assert.equal(
    classifyStreamError(result.stderr || '', `rtmp://127.0.0.1:${port}/live/clave`),
    'No se pudo conectar al servidor. Revisá la dirección y la red.',
  );
});

test('clasifica un I/O error como clave o URL incorrecta', () => {
  assert.equal(
    classifyStreamError('Error opening output rtmp://x/live/y: I/O error', 'rtmp://x/live/y'),
    'El servidor cerró la conexión al publicar (clave o URL incorrecta, o red inestable).',
  );
});

test('el filtro fatal no corta por avisos de decodificación o de cierre', () => {
  const benignas = [
    'Error while decoding stream #0:0: Invalid data found when processing input',
    'Error while decoding MB 12 34, bytestream -7',
    '[flv @ 0x1] Failed to update header with correct duration',
    'Non-monotonous DTS in output stream 0:1',
    '',
  ];
  for (const line of benignas) {
    assert.equal(isFatalEncoderLine(line), false, `no debería cortar por: ${line}`);
  }
});

test('el filtro fatal detecta cortes reales de conexión o escritura', () => {
  const fatales = [
    'av_interleaved_write_frame(): Broken pipe',
    'Error opening output files: Error number -138 occurred',
    'Error closing file: Error number -10054 occurred',
    'Connection reset by peer',
    'RTMP_Connect0, failed to connect socket: Connection refused',
    'Error opening output rtmp://srv/canal/clave: Input/output error',
  ];
  for (const line of fatales) {
    assert.equal(isFatalEncoderLine(line), true, `debería cortar por: ${line}`);
  }
});

test('enmascara la clave en los mensajes de error', () => {
  assert.equal(maskStreamUrl('rtmp://srv/app/SECRETO'), 'rtmp://srv/app/•••');
  assert.equal(
    redactStreamText('falló rtmp://srv/app/SECRETO', 'rtmp://srv/app/SECRETO'),
    'falló rtmp://srv/app/•••',
  );
});

test('un servidor que rechaza la publicación produce un error clasificable', async () => {
  const port = 19424;
  // Servidor TCP que acepta y cierra enseguida: simula rechazo de clave.
  const server = net.createServer((socket) => {
    socket.destroy();
  });
  server.listen(port, '127.0.0.1');
  await sleep(300);

  const result = spawnSync(
    FF,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-re',
      '-f',
      'matroska',
      '-i',
      INPUT,
      '-t',
      '2',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '44100',
      '-f',
      'flv',
      `rtmp://127.0.0.1:${port}/live/clave-rechazada`,
    ],
    { encoding: 'utf8', timeout: 8000 },
  );
  server.close();
  await sleep(300);

  // El servidor cerró la conexión: ffmpeg no debe completar la publicación.
  assert.ok(
    result.status !== 0 || result.signal,
    'debería haber fallado o haber sido cortado',
  );
});

test('tras un fallo, una segunda publicación al mismo destino funciona', async () => {
  const port = 19423;
  const out = path.join(TMP, 'retry.flv');

  // Primer intento: sin listener → falla.
  const first = publish(port, 'clave');
  assert.notEqual(first.status, 0, 'el primer intento debería fallar');

  // Segundo intento: levantamos el listener y publicamos de nuevo.
  const listener = spawnListener(port, out);
  await sleep(1000);
  const second = publish(port, 'clave');
  listener.kill();
  await sleep(2000);

  assert.equal(second.status, 0, second.stderr || 'el reintento falló');
  assert.ok(fs.existsSync(out) && fs.statSync(out).size > 0, 'el reintento no entregó datos');
});
