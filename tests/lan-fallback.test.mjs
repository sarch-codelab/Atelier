/**
 * Respaldo por red local: lo que el navegador realmente permite.
 *
 * Esta prueba existe porque antes el respaldo LAN se daba por funcional sin
 * probarlo, y no lo era. Los dos bloqueos que se modelan acá son de navegador,
 * no de código propio, así que se reproducen con las mismas reglas:
 *
 *  1. Contenido mixto: una página HTTPS no puede abrir un WebSocket ws://.
 *     Sin aviso, sin override.
 *  2. Contexto seguro para cámara: sobre http:// de una IP de LAN, `isSecureContext`
 *     es falso y en iOS la API de cámara ni existe.
 *
 * Lo que se comprueba:
 *  - el diagnóstico marca ese camino como no disponible, con motivo claro;
 *  - la app NO lo anuncia como si funcionara;
 *  - el relay sigue siendo la única ruta que funciona fuera de la LAN.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  describePairingRoute,
  hasMixedContentRisk,
  isLanAddress,
  isLinkLocal,
} from '../electron/phone/signaling.mjs';

const APP = 'https://atelier-graphics.vercel.app/';

test('una página HTTPS no puede abrir un ws:// (contenido mixto)', () => {
  assert.equal(hasMixedContentRisk(APP, 'ws://192.168.1.20:8425/signal'), true);
  assert.equal(hasMixedContentRisk(APP, 'wss://192.168.1.20:8425/signal'), false);

  const route = describePairingRoute({ appUrl: APP, signalUrl: 'ws://192.168.1.20:8425/signal', kind: 'lan' });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'mixed-content');
  assert.match(route.reason, /HTTPS|bloquea/i);
});

test('una IP de LAN se reconoce como tal', () => {
  assert.equal(isLanAddress('ws://192.168.0.10:8425/signal'), true);
  assert.equal(isLanAddress('ws://10.1.2.3:8425/signal'), true);
  assert.equal(isLanAddress('ws://172.16.5.4:8425/signal'), true);
  assert.equal(isLanAddress('ws://127.0.0.1:8425/signal'), false);
  assert.equal(isLanAddress('wss://relay.atelier.tv/relay'), false);
  assert.equal(isLanAddress('http://mac-de-estudio.local/signal'), true);
});

test('una dirección link-local no alcanza a ningún teléfono', () => {
  assert.equal(isLinkLocal('ws://169.254.0.21:8425/signal'), true);
  assert.equal(isLinkLocal('ws://192.168.1.20:8425/signal'), false);
});

test('http:// de una IP no da cámara: el respaldo LAN no es usable', () => {
  // Aunque la página del teléfono estuviera en la PC (no en Vercel), sería
  // http://: sin contexto seguro no hay cámara, y en iOS ni la API.
  const route = describePairingRoute({
    appUrl: 'http://192.168.1.20:8425/phone',
    signalUrl: 'ws://192.168.1.20:8425/signal',
    kind: 'lan',
  });
  assert.equal(route.ok, false);
  // Sin app HTTPS no hay contenido mixto; el bloqueo es el contexto inseguro.
  assert.equal(route.code, 'insecure-origin');
  assert.match(route.reason, /cámara|insegur/i);
});

test('un respaldo LAN cifrado sí sería válido (requiere certificado válido en la IP)', () => {
  const route = describePairingRoute({
    appUrl: APP,
    signalUrl: 'wss://192.168.1.20:8425/signal',
    kind: 'lan',
  });
  assert.equal(route.ok, true, route.reason);
});

test('link-local se reporta como problema aparte', () => {
  const route = describePairingRoute({
    appUrl: 'http://169.254.0.21:8425/phone',
    signalUrl: 'ws://169.254.0.21:8425/signal',
    kind: 'lan',
  });
  assert.equal(route.ok, false);
  assert.equal(route.code, 'link-local');
  assert.match(route.reason, /169\.254|link-local|red del estudio/i);
});

test('el relay es válido solo con TLS', () => {
  assert.equal(describePairingRoute({ appUrl: APP, signalUrl: 'wss://relay.atelier.tv/relay', kind: 'relay' }).ok, true);
  const claro = describePairingRoute({ appUrl: APP, signalUrl: 'ws://relay.atelier.tv/relay', kind: 'relay' });
  assert.equal(claro.ok, false);
  assert.equal(claro.code, 'insecure-signaling');
});

test('el servicio reporta el camino LAN como no disponible (no lo esconde)', async () => {
  const { PhoneService } = await import('../electron/phone/service.mjs');
  const service = new PhoneService({ loadConfig: () => null, saveConfig: () => {}, log: () => {} });
  await service.start();
  try {
    const routes = service.info().routes;
    assert.ok(routes, 'el estado debe incluir el diagnóstico de caminos');
    assert.equal(routes.lan.ok, false, 'con la app en HTTPS el camino LAN no funciona');
    assert.ok(
      ['mixed-content', 'insecure-origin', 'link-local'].includes(routes.lan.code),
      `motivo inesperado: ${routes.lan.code}`,
    );
    // Y el QR no promete ese camino: apunta a la LAN solo porque no hay relay,
    // pero el aviso correspondiente aparece en las advertencias.
    const pairing = service.createPairing({ label: 'estudio' });
    assert.equal(pairing.ok, true);
    assert.ok(pairing.warnings.length > 0, 'debe haber advertencias cuando solo hay LAN');
  } finally {
    await service.stop();
  }
});
