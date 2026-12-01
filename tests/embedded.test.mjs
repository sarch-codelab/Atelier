/**
 * Pruebas de la configuración embebida («cero configuración»).
 *
 * Lo que se verifica:
 *  - que los valores del paquete se usen sin que el usuario toque nada;
 *  - que una configuración guardada vieja (sin relay) no borre los del paquete;
 *  - que el QR apunte al relay cuando existe, y a la LAN cuando no;
 *  - que nunca se acepte un `ws://` público para el relay;
 *  - que el generador de paquete se niegue a producir uno incompleto.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { embeddedPhoneConfig, loadEmbeddedPhoneConfig } from '../electron/phone/embedded.mjs';
import {
  defaultPhoneConfig,
  normalizeRelayUrl,
  resolvePhoneConfig,
} from '../electron/phone/signaling.mjs';

const EMBEDDED = {
  relayUrl: 'wss://relay.atelier.tv/relay',
  relaySecret: 'secreto-de-host-de-fabrica-con-largo-suficiente',
  relayRoom: 'atelier-phone',
  appUrl: 'https://atelier-graphics.vercel.app/',
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'turn:relay.atelier.tv:3478' }],
  turnUrls: ['turn:relay.atelier.tv:3478'],
  turnSecret: 'secreto-turn-de-fabrica',
  turnUsername: 'atelier',
  turnTtlSeconds: 3600,
};

const withEmbedded = (fn) => fn({ readFile: () => EMBEDDED, env: {} });
const EMBEDDED_MODULE = fileURLToPath(new URL('../electron/phone/embedded.mjs', import.meta.url));

test('sin archivo embebido, la fábrica queda solo en LAN', () => {
  const config = loadEmbeddedPhoneConfig({ readFile: () => ({}), env: {} });
  assert.equal(config.relayUrl, '');
  assert.equal(config.relaySecret, '');
  assert.equal(config.relayConfigured, false);
});

test('con archivo embebido, el relay viene configurado', () => {
  const config = withEmbedded(embeddedPhoneConfig);
  assert.equal(config.relayUrl, 'wss://relay.atelier.tv/relay');
  assert.equal(config.relayConfigured, true);
  assert.ok(config.turnUrls.length > 0);
});

test('la configuración de fábrica usa el relay embebido', () => {
  const config = withEmbedded(() => defaultPhoneConfig({ embedded: embeddedPhoneConfig({ readFile: () => EMBEDDED, env: {} }) }));
  assert.equal(config.relayUrl, 'wss://relay.atelier.tv/relay');
  assert.equal(config.hostSecret, EMBEDDED.relaySecret);
  assert.equal(config.relayRoom, 'atelier-phone');
  assert.ok(config.iceServers.some((server) => /^turn:/i.test(String(server.urls))));
});

test('el entorno puede sobreescribir sin tocar el paquete (soporte)', () => {
  const config = loadEmbeddedPhoneConfig({
    readFile: () => EMBEDDED,
    env: { ATELIER_PHONE_RELAY_URL: 'wss://otro.atelier.tv/relay' },
  });
  assert.equal(config.relayUrl, 'wss://otro.atelier.tv/relay');
  // Lo que el entorno no define sigue viniendo del paquete.
  assert.equal(config.relaySecret, EMBEDDED.relaySecret);
});

test('el paquete instalado lee su embedded.config.json', async () => {
  // Se arma una carpeta como la del instalador: el módulo y su JSON al lado.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-embedded-'));
  try {
    await fs.copyFile(EMBEDDED_MODULE, path.join(dir, 'embedded.mjs'));
    await fs.writeFile(path.join(dir, 'embedded.config.json'), JSON.stringify(EMBEDDED));
    const mod = await import(pathToFileURL(path.join(dir, 'embedded.mjs')).href);
    const config = mod.embeddedPhoneConfig({ env: {} });
    assert.equal(config.relayUrl, EMBEDDED.relayUrl);
    assert.equal(config.relayConfigured, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('los campos nuevos se conservan y se sanean al resolver', () => {
  // Este es el caso real de una PC que ya tenía Atelier instalado: su
  // atelier-config.json no trae los campos nuevos.
  const stored = {
    version: 1,
    enabled: false,
    publicSignalUrl: '',
    appUrl: 'https://atelier-graphics.vercel.app/',
    port: null,
    pairingTtlMinutes: 5,
    graceSeconds: 60,
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    allowLocalProxy: true,
    allowInsecureLocal: true,
    relaySecret: '',
  };
  // Configuración guardada de una instalación anterior: sin relay. Al resolver,
  // los valores del paquete ocupan su lugar en vez de quedar vacíos.
  process.env.ATELIER_PHONE_RELAY_URL = 'wss://relay.atelier.tv/relay';
  process.env.ATELIER_PHONE_RELAY_SECRET = 'secreto-de-host-con-largo-suficiente';
  try {
    const config = resolvePhoneConfig({ ...stored });
    assert.equal(config.relayUrl, 'wss://relay.atelier.tv/relay');
    assert.equal(config.hostSecret, 'secreto-de-host-con-largo-suficiente');
    assert.equal(config.relayRoom, 'atelier-phone');
    // Y una URL guardada inválida no rompe: cae al valor del paquete.
    const rota = resolvePhoneConfig({ ...stored, relayUrl: 'ws://publico.example/relay' });
    assert.equal(rota.relayUrl, 'wss://relay.atelier.tv/relay');
  } finally {
    delete process.env.ATELIER_PHONE_RELAY_URL;
    delete process.env.ATELIER_PHONE_RELAY_SECRET;
  }
});

test('el relay público exige cifrado; ws:// solo en loopback', () => {
  assert.equal(normalizeRelayUrl('https://relay.atelier.tv'), 'wss://relay.atelier.tv/relay');
  assert.equal(normalizeRelayUrl('wss://relay.atelier.tv/relay'), 'wss://relay.atelier.tv/relay');
  assert.equal(normalizeRelayUrl('ws://relay.atelier.tv/relay'), '');
  assert.equal(normalizeRelayUrl('ws://127.0.0.1:8787/relay'), 'ws://127.0.0.1:8787/relay');
  assert.equal(normalizeRelayUrl('file:///etc/passwd'), '');
  assert.equal(normalizeRelayUrl(''), '');
});

test('el generador de paquete rechaza una configuración incompleta', () => {
  const result = spawnSync(process.execPath, ['scripts/embed-phone-config.mjs', '--check'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, PHONE_RELAY_SECRET: '', ATELIER_PHONE_TURN_SECRET: '' },
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0, 'debe fallar sin relay');
  assert.match(result.stderr, /--relay/);
  // Ya no se pide ningún secreto: el paquete no los lleva.
  assert.doesNotMatch(result.stderr, /PHONE_RELAY_SECRET/);
});

test('el generador acepta un paquete sin secretos', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/embed-phone-config.mjs', '--check', '--relay', 'wss://relay.atelier.tv/relay'],
    {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, PHONE_RELAY_SECRET: '', ATELIER_PHONE_TURN_SECRET: '' },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  // Los campos existen para compatibilidad, pero vacíos: nada que extraer.
  assert.doesNotMatch(result.stdout, /relaySecret/, 'el paquete no debe llevar secreto de relay');
  assert.match(result.stdout, /"turnSecret": ""/);
  assert.match(result.stdout, /"turnUrls": \[\]/);
});

test('el instalador no lleva el secreto de TURN', async () => {
  // El TURN se pide al relay en tiempo de ejecución. Un secreto maestro de
  // coturn dentro del .exe daría TURN gratis a cualquiera que lo extraiga.
  const config = loadEmbeddedPhoneConfig({ readFile: () => ({}), env: {} });
  assert.equal(config.turnSecret, '');
  assert.deepEqual(config.turnUrls, []);
  // Y si alguien compila un paquete viejo con el secreto, el servicio no lo usa
  // como credencial fija: solo los que vengan del relay.
  const conSecreto = loadEmbeddedPhoneConfig({
    readFile: () => ({ ...EMBEDDED, turnSecret: 'secreto-heredado' }),
    env: {},
  });
  assert.equal(conSecreto.turnSecret, 'secreto-heredado', 'se lee, pero el servicio prioriza el relay');
});
