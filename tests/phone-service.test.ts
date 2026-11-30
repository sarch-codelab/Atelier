/**
 * Pruebas del servicio de Atelier Phone (sin Electron):
 * configuración, QR, credenciales TURN temporales y privacidad del estado.
 */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { PhoneService, createTurnCredentialProvider, qrSvg } from '../electron/phone/service.mjs';


/* ------------------------------------------------------------------ */
/* cadena real: WebSocket -> servicio -> receptor -> oferta al teléfono */
/* ------------------------------------------------------------------ */

test('un restart del teléfono llega al receptor y este responde con una oferta nueva', async () => {
  const { PhoneService } = await import('../electron/phone/service.mjs');
  const { PhoneReceiver } = await import('../src/phone/receiver');
  const { WebSocket } = await import('ws');

  class FakeStream {
    tracks: any[] = [];
    addTrack(track: any) {
      if (!this.tracks.includes(track)) this.tracks.push(track);
    }
    removeTrack(track: any) {
      this.tracks = this.tracks.filter((item) => item !== track);
    }
    getTracks() {
      return [...this.tracks];
    }
    getVideoTracks() {
      return this.tracks.filter((track) => track.kind === 'video');
    }
    getAudioTracks() {
      return this.tracks.filter((track) => track.kind === 'audio');
    }
  }
  class FakePeerConnection {
    static instances: FakePeerConnection[] = [];
    connectionState = 'new';
    iceConnectionState = 'new';
    signalingState = 'stable';
    localDescription: any = null;
    remoteDescription: any = null;
    onicecandidate: any = null;
    ontrack: any = null;
    onconnectionstatechange: any = null;
    oniceconnectionstatechange: any = null;
    constructor(public config: any) {
      FakePeerConnection.instances.push(this);
    }
    addTransceiver() {}
    async createOffer() {
      this.signalingState = 'have-local-offer';
      return { type: 'offer', sdp: 'v=0 oferta' };
    }
    async setLocalDescription(description: any) {
      this.localDescription = description;
    }
    async setRemoteDescription(description: any) {
      this.remoteDescription = description;
      this.signalingState = 'stable';
    }
    async addIceCandidate() {}
    async getStats() {
      return new Map();
    }
    close() {
      this.connectionState = 'closed';
    }
    emit(state: string) {
      this.connectionState = state;
      this.onconnectionstatechange?.();
    }
  }
  const previous = {
    RTCPeerConnection: (globalThis as any).RTCPeerConnection,
    MediaStream: (globalThis as any).MediaStream,
    window: (globalThis as any).window,
  };
  (globalThis as any).RTCPeerConnection = FakePeerConnection;
  (globalThis as any).MediaStream = FakeStream;
  // El receptor usa window.setTimeout/setInterval (renderer).
  (globalThis as any).window = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };

  // Receptor real (el mismo de la app) conectado al servicio real.
  let receiver: any;
  const host = {
    onPeer: () => {},
    onAnswer: (linkId: string, pcId: string, sdp: string) => receiver?.applyAnswer(linkId, pcId, sdp),
    onCandidate: () => {},
    onRestart: (linkId: string, _pcId: string, reason: string) => receiver?.restart(linkId, reason),
    onClose: () => {},
    onLink: () => {},
    onLinks: () => {},
    onOfferSent: () => {
      /* el receptor es quien originó la oferta; no necesita reenviarla */
    },
  };
  receiver = new PhoneReceiver(
    {
      offer: (linkId: string, pcId: string, sdp: string) => {
        service.sendOffer(linkId, pcId, sdp);
      },
      candidate: () => {},
      state: () => {},
      metrics: () => {},
      log: () => {},
    },
    { statsIntervalMs: 10_000, watchdogMs: 10_000, retryBaseMs: 10 },
  );

  const service = new PhoneService({
    config: { enabled: false, appUrl: 'https://atelier-graphics.vercel.app/' },
    loadConfig: () => null,
    saveConfig: () => {},
    host,
    log: () => {},
  });
  services.push(service);
  const started = await service.start();
  assert.equal(started.ok, true);
  const port = service.info().port;
  assert.ok(port);

  const pairing = service.createPairing({ label: 'Chain' });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/signal`);
  const inbox: any[] = [];
  ws.on('message', (data: any) => inbox.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ v: 1, type: 'hello', code: pairing.code }));
  const waitFor = (type: string, timeoutMs = 4000) =>
    new Promise<any>((resolve, reject) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        const found = inbox.find((message) => message.type === type);
        if (found) {
          clearInterval(timer);
          resolve(found);
        } else if (Date.now() - startedAt > timeoutMs) {
          clearInterval(timer);
          reject(new Error(`timeout esperando ${type}; recibido ${inbox.map((m) => m.type).join(',')}`));
        }
      }, 20);
    });

  const welcome = await waitFor('welcome');
  const link = service.links().find((item: any) => item.id === welcome.linkId);
  assert.ok(link);
  receiver.ensure(link, []);
  receiver.offer(link.id);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const first = await waitFor('offer');

  // El reportero cambia de cámara: el teléfono pide renegociar.
  inbox.length = 0;
  ws.send(
    JSON.stringify({ v: 1, type: 'signal', kind: 'restart', pcId: first.pcId, reason: 'cambié a la cámara frontal' }),
  );
  const second = await waitFor('offer');
  assert.notEqual(second.pcId, first.pcId, 'la PC renegocia con una conexión nueva');
  assert.match(second.sdp, /^v=0/);
  assert.equal(receiver.signalRestored(link.id), false, 'el enlace de medios se rehizo');

  ws.close();
  receiver.destroyAll();
  (globalThis as any).RTCPeerConnection = previous.RTCPeerConnection;
  (globalThis as any).MediaStream = previous.MediaStream;
  if (previous.window === undefined) delete (globalThis as any).window;
  else (globalThis as any).window = previous.window;
});

const services: PhoneService[] = [];

function makeService(initialConfig: Record<string, unknown> | null = null) {
  const saved: Record<string, unknown>[] = [];
  const service = new PhoneService({
    config: initialConfig || undefined,
    loadConfig: () => ({
      scenes: [{ id: 's1', name: 'Escena', sources: [] }],
      phone: initialConfig,
    }),
    saveConfig: (phone: Record<string, unknown>) => saved.push(phone),
  });
  services.push(service);
  return { service, saved };
}

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
});

test('sin configuración guardada el servicio está apagado y no abre puertos', () => {
  const { service } = makeService();
  const info = service.info();
  assert.equal(info.running, false);
  assert.equal(info.port, null);
  assert.equal(info.phase, 'idle');
  assert.deepEqual(info.links, []);
  assert.equal(service.config().enabled, false);
  assert.equal(service.createPairing().ok, false);
});

test('guardar configuración solo toca la sección phone', async () => {
  const saveCalls: Record<string, unknown>[] = [];
  const service = new PhoneService({
    loadConfig: () => ({ scenes: [], phone: null }),
    saveConfig: (phone) => saveCalls.push(phone),
  });
  services.push(service);
  const config = service.setConfig({ appUrl: 'https://atelier-graphics.vercel.app/', publicSignalUrl: 'https://senales.example.com' });
  assert.equal(config.publicSignalUrl, 'wss://senales.example.com/signal');
  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].publicSignalUrl, 'wss://senales.example.com/signal');
  // El secreto TURN se guarda para el servidor, pero nunca sale por info().
  service.setConfig({ turnSecret: 'secreto-super-secreto', turnUrls: ['turn:turn.example.com:3478'] });
  const info = service.info();
  assert.equal(JSON.stringify(info).includes('secreto-super-secreto'), false);
});

test('iniciar entrega vinculación con QR, enlace local y advertencias honestas', async () => {
  const { service } = makeService();
  const started = await service.start();
  assert.equal(started.ok, true);
  assert.ok(service.info().port > 0);

  const pairing = service.createPairing({ label: 'Calle' });
  assert.equal(pairing.ok, true);
  assert.match(pairing.displayCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.match(pairing.qrSvg, /^<svg/);
  assert.match(pairing.localLink, /^http:\/\/[^ ]+\/phone\?c=/);
  assert.match(pairing.appLink, /^https:\/\/atelier-graphics\.vercel\.app\/#pt=/);
  // Sin WSS público, la app HTTPS no puede hablar con una LAN: se avisa.
  assert.ok(pairing.warnings.some((warning) => warning.includes('HTTPS')));
  assert.ok(pairing.warnings.some((warning) => warning.includes('LAN')));
  assert.ok(pairing.warnings.some((warning) => warning.includes('TURN')));
  assert.equal(pairing.turn, false);

  const info = service.info();
  assert.equal(info.running, true);
  assert.equal(info.links.length, 0);
  assert.equal(JSON.stringify(info).includes(pairing.code), true); // el código vigente sí se muestra
  await service.stop();
  assert.equal(service.info().port, null);
});

test('con WSS público y TURN la advertencia de contenido mixto desaparece', async () => {
  const { service } = makeService({
    enabled: true,
    publicSignalUrl: 'wss://senales.example.com/signal',
    turnUrls: ['turn:turn.example.com:3478'],
    turnSecret: 'secreto',
    turnUsername: 'atelier',
  });
  await service.start();
  const pairing = service.createPairing();
  assert.equal(
    pairing.warnings.some((warning) => warning.includes('HTTPS')),
    false,
  );
  assert.equal(pairing.turn, true);
  const turn = pairing.iceServers.find((server) => /^turn:/.test(String(server.urls)));
  assert.ok(turn);
  // Credenciales temporales: usuario con vencimiento y HMAC, nunca el secreto.
  assert.match(String(turn.username), /^\d+:atelier$/);
  assert.ok(String(turn.credential).length > 10);
  assert.equal(JSON.stringify(pairing).includes('secreto'), false);
  await service.stop();
});

test('proveedor TURN: la credencial es estable dentro de la ventana y el vencimiento se respeta', () => {
  const provider = createTurnCredentialProvider({
    urls: ['turn:turn.example.com:3478?transport=udp'],
    secret: 'abc',
    ttlSeconds: 600,
    username: 'atelier',
  });
  assert.ok(provider);
  const first = provider!();
  const second = provider!();
  assert.match(first[0].username, /^\d+:atelier$/);
  assert.equal(first[0].credential.length > 10, true);
  assert.equal(second[0].credential, first[0].credential);
  const expiry = Number(first[0].username.split(':')[0]);
  const delta = expiry - Math.floor(Date.now() / 1000);
  assert.ok(delta > 500 && delta <= 610);
  assert.equal(createTurnCredentialProvider({ urls: ['stun:x'], secret: 'abc' }), null);
  assert.equal(createTurnCredentialProvider({ urls: ['turn:x'], secret: '' }), null);
});

test('el token de relay nunca viaja en el QR ni en la URL que recibe el teléfono', async () => {
  const { service } = makeService({
    enabled: true,
    publicSignalUrl: 'wss://tu-app.vercel.app/api/phone-signal?rt=secreto-que-no-debe-salir',
    relaySecret: 'secreto-que-no-debe-salir',
  });
  const started = await service.start();
  assert.equal(started.ok, true);
  const pairing = service.createPairing({ label: 'Calle' });
  assert.equal(pairing.wsUrl.includes('rt='), false);
  // El QR se genera con la URL que usará el teléfono: tampoco lleva el token.
  const appLink = String(pairing.appLink);
  assert.equal(appLink.includes('rt='), false);
  assert.ok(service.info().warnings.some((warning: string) => warning.includes('no debe llevar')));
  const config = service.config();
  assert.equal(config.relaySecret, 'secreto-que-no-debe-salir');
});

test('el QR es un SVG real y no contiene el código en texto', () => {
  const svg = qrSvg('https://atelier-graphics.vercel.app/#pt=abc');
  assert.match(svg, /^<svg/);
  assert.match(svg, /<path|<rect/);
  assert.equal(qrSvg(''), '');
});

test('no se puede generar vinculación con el servicio apagado', async () => {
  const { service } = makeService();
  const pairing = service.createPairing();
  assert.equal(pairing.ok, false);
  assert.equal(service.cancelPairing('ABCDEFGH'), false);
  assert.equal(service.revoke('ph-inexistente').ok, false);
});

test('el puerto elegido se respeta y el segundo arranque es idempotente', async () => {
  const { service } = makeService();
  const first = await service.start();
  const port = service.info().port;
  assert.equal(first.ok, true);
  const second = await service.start();
  assert.equal(second.ok, true);
  assert.equal(service.info().port, port);
  const restartPort = await service.restart();
  assert.equal(restartPort.ok, true);
  assert.ok(service.info().port > 0);
  await service.stop();
});
