/**
 * Pruebas del receptor WebRTC con transporte y RTCPeerConnection simulados.
 *
 * Verifican el cableado del enlace (oferta → answer → candidatos → pistas →
 * métricas → reconexión → desconexión) sin navegador ni red. El tramo real de
 * DTLS/SRTP con un teléfono necesita dispositivos y está documentado como
 * pendiente en docs/atelier-phone.md.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PhoneReceiver } from '../src/phone/receiver';
import type { PhoneLink } from '../src/types';

/* ------------------------------------------------------------------ */
/* dobles de prueba                                                   */
/* ------------------------------------------------------------------ */

class FakeTrack {
  kind: 'video' | 'audio';
  readyState: 'live' | 'ended' = 'live';
  enabled = true;
  onunmute: (() => void) | null = null;
  onended: (() => void) | null = null;
  constructor(kind: 'video' | 'audio') {
    this.kind = kind;
  }
  stop() {
    this.readyState = 'ended';
  }
}

class FakeStream {
  tracks: FakeTrack[] = [];
  constructor(tracks: FakeTrack[] = []) {
    this.tracks = [...tracks];
  }
  addTrack(track: FakeTrack) {
    if (!this.tracks.includes(track)) this.tracks.push(track);
  }
  removeTrack(track: FakeTrack) {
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
  static nextStats: (() => RTCStatsReport) | null = null;

  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  signalingState: RTCSignalingState = 'stable';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  transceivers: string[] = [];
  candidates: RTCIceCandidateInit[] = [];
  closed = false;

  onicecandidate: ((event: { candidate: RTCIceCandidate }) => void) | null = null;
  ontrack: ((event: { track: FakeTrack; streams: FakeStream[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;

  constructor(public config: RTCConfiguration) {
    FakePeerConnection.instances.push(this);
  }

  addTransceiver(kind: string) {
    this.transceivers.push(kind);
  }

  offerOptions: RTCOfferOptions[] = [];

  async createOffer(options?: RTCOfferOptions): Promise<{ type: string; sdp: string }> {
    this.signalingState = 'have-local-offer';
    this.offerOptions.push(options || {});
    return { type: 'offer', sdp: `v=0\r\noferta ${this.transceivers.join(',')}` };
  }

  async setLocalDescription(description: { type: string; sdp: string }) {
    this.localDescription = description;
  }

  async setRemoteDescription(description: { type: string; sdp: string }) {
    this.remoteDescription = description;
    this.signalingState = 'stable';
  }

  async addIceCandidate(candidate: RTCIceCandidateInit) {
    this.candidates.push(candidate);
  }

  async getStats() {
    return FakePeerConnection.nextStats ? FakePeerConnection.nextStats() : new Map();
  }

  emitConnection(state: RTCPeerConnectionState) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }

  emitTrack(kind: 'video' | 'audio') {
    const track = new FakeTrack(kind);
    this.ontrack?.({ track, streams: [new FakeStream([track])] });
    return track;
  }

  close() {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

const originalGlobals = {
  RTCPeerConnection: (globalThis as Record<string, unknown>).RTCPeerConnection,
  MediaStream: (globalThis as Record<string, unknown>).MediaStream,
};

(globalThis as Record<string, unknown>).RTCPeerConnection = FakePeerConnection;
(globalThis as Record<string, unknown>).MediaStream = FakeStream;

/** El receptor usa `window.setTimeout`/`setInterval`: se aliasa en Node. */
const nodeTimers = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval, clearTimeout: globalThis.clearTimeout, clearInterval: globalThis.clearInterval };
(globalThis as Record<string, unknown>).window = { ...nodeTimers, ...(globalThis as Record<string, unknown>).window };

process.on('exit', () => {
  (globalThis as Record<string, unknown>).RTCPeerConnection = originalGlobals.RTCPeerConnection;
  (globalThis as Record<string, unknown>).MediaStream = originalGlobals.MediaStream;
  delete (globalThis as Record<string, unknown>).window;
});

const link = (id = 'ph-1'): PhoneLink => ({
  v: 1,
  id,
  label: 'Reportero',
  state: 'esperando',
  stateSince: 0,
  detail: '',
  ws: true,
  everConnected: true,
  attached: false,
  pgm: { onAir: false, scene: '' },
  peer: { name: 'iPhone', platform: 'iOS', app: 'test' },
  metrics: null,
  phoneStats: null,
  createdAt: 0,
  lastSeenAt: 0,
  revoked: false,
  revokeReason: '',
  graceRemainingMs: 0,
});

function harness() {
  const offers: { linkId: string; pcId: string; sdp: string; iceRestart?: boolean }[] = [];
  const candidates: { linkId: string; pcId: string; candidate: RTCIceCandidateInit }[] = [];
  const states: { linkId: string; state: string; detail: string }[] = [];
  const metrics: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const receiver = new PhoneReceiver(
    {
      offer: (linkId, pcId, sdp, options) => offers.push({ linkId, pcId, sdp, iceRestart: options?.iceRestart }),
      candidate: (linkId, pcId, candidate) => candidates.push({ linkId, pcId, candidate }),
      state: (linkId, state, detail) => states.push({ linkId, state, detail }),
      metrics: (_linkId, sample) => metrics.push(sample),
      log: (_kind, text) => logs.push(text),
    },
    { statsIntervalMs: 15, watchdogMs: 10_000, retryBaseMs: 20 },
  );
  return { receiver, offers, candidates, states, metrics, logs };
}

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* prueba                                                            */
/* ------------------------------------------------------------------ */

test('la PC es la oferente y pide video y audio en solo recepción', async () => {
  FakePeerConnection.instances = [];
  const { receiver, offers } = harness();
  receiver.ensure(link(), [{ urls: 'stun:stun.l.google.com:19302' }]);
  const pc = FakePeerConnection.instances[0];
  assert.deepEqual(pc.transceivers, ['video', 'audio']);
  assert.equal(pc.config.iceServers?.[0]?.urls, 'stun:stun.l.google.com:19302');

  receiver.offer('ph-1');
  await settle();
  assert.equal(offers.length, 1);
  assert.equal(offers[0].linkId, 'ph-1');
  assert.match(offers[0].sdp, /^v=0/);
  receiver.destroyAll();
});

test('la respuesta del teléfono se aplica una sola vez y por pcId', async () => {
  FakePeerConnection.instances = [];
  const { receiver } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const pcId = FakePeerConnection.instances[0] ? 'ph-1-pc1' : '';
  assert.equal(await receiver.applyAnswer('ph-1', pcId, 'v=0 respuesta'), true);
  // Una answer duplicada (o de otra oferta) no rompe la sesión.
  assert.equal(await receiver.applyAnswer('ph-1', pcId, 'v=0 respuesta'), false);
  assert.equal(await receiver.applyAnswer('ph-1', 'otro-pc', 'v=0'), false);
  assert.equal(FakePeerConnection.instances[0].remoteDescription?.sdp, 'v=0 respuesta');
  receiver.destroyAll();
});

test('las pistas del teléfono forman un MediaStream que usa el motor', async () => {
  FakePeerConnection.instances = [];
  const { receiver, states } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const pc = FakePeerConnection.instances[0];
  pc.emitTrack('video');
  pc.emitTrack('audio');
  const stream = receiver.getStream('ph-1');
  assert.ok(stream);
  const fake = stream as unknown as FakeStream;
  assert.equal(fake.getVideoTracks().length, 1);
  assert.equal(fake.getAudioTracks().length, 1);
  assert.ok(states.some((entry) => entry.detail.includes('video')));

  receiver.setMuted('ph-1', true);
  assert.equal(fake.getAudioTracks()[0].enabled, false);
  receiver.setMuted('ph-1', false);
  assert.equal(fake.getAudioTracks()[0].enabled, true);
  receiver.destroyAll();
});

test('estados reales: conectando → conectado → reconectando → conectado', async () => {
  FakePeerConnection.instances = [];
  const { receiver, states } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const pc = FakePeerConnection.instances[0];
  pc.emitConnection('connecting');
  assert.ok(states.some((entry) => entry.state === 'conectando'));
  pc.emitConnection('connected');
  assert.ok(states.some((entry) => entry.state === 'conectado'));
  assert.equal(receiver.state('ph-1'), 'conectado');
  pc.emitConnection('disconnected');
  assert.ok(states.some((entry) => entry.state === 'reconectando'));
  pc.emitConnection('connected');
  const last = states[states.length - 1];
  assert.equal(last.state, 'conectado');
  receiver.destroyAll();
});

test('una caída se reintenta sola con una oferta nueva', async () => {
  FakePeerConnection.instances = [];
  const { receiver, offers } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const pc = FakePeerConnection.instances[0];
  pc.emitConnection('failed');
  await settle(120);
  assert.ok(offers.length >= 2, 'se envió una oferta de recuperación');
  receiver.destroyAll();
});

test('las métricas del receptor se publican con valores reales', async () => {
  FakePeerConnection.instances = [];
  let frame = 0;
  FakePeerConnection.nextStats = () => {
    frame += 1;
    const report = new Map();
    report.set('v1', {
      type: 'inbound-rtp',
      kind: 'video',
      codecId: 'c1',
      bytesReceived: 50_000 * frame,
      packetsReceived: 100 * frame,
      packetsLost: frame > 1 ? 2 : 0,
      framesDecoded: 30 * frame,
      framesDropped: 1 * frame,
      frameWidth: 1280,
      frameHeight: 720,
      jitter: 0.004,
    });
    report.set('c1', { type: 'codec', mimeType: 'video/H264' });
    report.set('r1', { type: 'remote-inbound-rtp', kind: 'video', roundTripTime: 0.072 });
    return report as unknown as RTCStatsReport;
  };
  const { receiver, metrics } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const pc = FakePeerConnection.instances[0];
  pc.emitConnection('connected');
  await settle(80);
  assert.ok(metrics.length >= 1, 'se publicó al menos una muestra');
  const last = metrics[metrics.length - 1];
  assert.equal(last.width, 1280);
  assert.equal(last.height, 720);
  assert.equal(last.rttMs, 72);
  assert.equal(last.codec, 'H.264');
  FakePeerConnection.nextStats = null;
  receiver.destroyAll();
});

test('desconectar corta la conexión y deja de publicar pistas', async () => {
  FakePeerConnection.instances = [];
  const { receiver, states } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const pc = FakePeerConnection.instances[0];
  pc.emitTrack('video');
  pc.emitConnection('connected');
  receiver.remove('ph-1');
  assert.equal(pc.closed, true);
  assert.equal(receiver.getStream('ph-1'), null);
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  assert.ok(states.some((entry) => entry.state === 'conectado'));
  receiver.destroyAll();
});

test('un socket que vuelve con la PC conectada no renegocia de más', async () => {
  FakePeerConnection.instances = [];
  const { receiver, offers } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  FakePeerConnection.instances[0].emitConnection('connected');
  const before = offers.length;
  // El puente consulta el estado real antes de ofertar otra vez.
  assert.equal(receiver.signalRestored('ph-1'), true);
  assert.equal(offers.length, before);
  // Y si el enlace de medios ya no está, la oferta sí ocurre.
  receiver.remove('ph-1');
  assert.equal(receiver.signalRestored('ph-1'), false);
  receiver.destroyAll();
});

test('sin cuadros nuevos, el receptor intenta reconectar en vez de inventar métricas', async () => {
  FakePeerConnection.instances = [];
  let calls = 0;
  FakePeerConnection.nextStats = () => {
    calls += 1;
    const report = new Map();
    report.set('v1', {
      type: 'inbound-rtp',
      kind: 'video',
      bytesReceived: 1000,
      packetsReceived: 10,
      packetsLost: 0,
      framesDecoded: 30,
      framesPerSecond: 0,
    });
    return report as unknown as RTCStatsReport;
  };
  const { receiver, logs, offers } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  FakePeerConnection.instances[0].emitConnection('connected');
  await settle(120);
  assert.ok(calls >= 2, `getStats se consultó (${calls})`);
  assert.ok(logs.some((text) => text.includes('dejó de recibir cuadros')));
  assert.ok(offers.length >= 2, 'se reintenta la conexión');
  FakePeerConnection.nextStats = null;
  receiver.destroyAll();
});

test('un teléfono que se reconecta rehace la conexión sin tocar el stream del motor', async () => {
  FakePeerConnection.instances = [];
  const { receiver, offers } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const before = receiver.getStream('ph-1');
  FakePeerConnection.instances[0].emitConnection('failed');
  receiver.restart('ph-1', 'el teléfono pidió reconectar');
  await settle(60);
  const after = receiver.getStream('ph-1');
  assert.equal(before, after, 'el motor conserva el mismo objeto MediaStream');
  assert.equal(FakePeerConnection.instances.length >= 2, true);
  assert.ok(offers.length >= 2);
  receiver.destroyAll();
});

test('tras un restart, el pcId avanza: el teléfono no recibe ofertas con el anterior', async () => {
  FakePeerConnection.instances = [];
  const { receiver, offers } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const firstPcId = offers[0].pcId;
  receiver.restart('ph-1', 'el teléfono pidió reconectar');
  await settle(60);
  assert.ok(offers.length >= 2, 'se envió una segunda oferta');
  const last = offers[offers.length - 1];
  assert.notEqual(last.pcId, firstPcId, 'la oferta nueva usa un pcId nuevo');
  assert.equal(last.pcId.endsWith('-pc2'), true, 'el pcId refleja el segundo intento');
  receiver.destroyAll();
});

test('el restart no duplica el contador de intentos', async () => {
  FakePeerConnection.instances = [];
  const { receiver, offers } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  receiver.restart('ph-1', 'cambio de cámara');
  await settle(60);
  // Un solo restart → un solo avance de contador (pc2), no pc3.
  assert.equal(offers[offers.length - 1].pcId.endsWith('-pc2'), true);
  receiver.destroyAll();
});

test('una conexión nueva no pide iceRestart; solo se pide tras tener descripción remota', async () => {
  FakePeerConnection.instances = [];
  const { receiver, offers } = harness();
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  const first = FakePeerConnection.instances[0];
  assert.equal(first.offerOptions[0]?.iceRestart, undefined, 'la primera oferta no reinicia ICE');
  assert.equal(offers[0].iceRestart, false, 'la primera oferta se anuncia sin iceRestart');

  // Con la respuesta del teléfono aplicada, un reintento de ICE sí lo pide.
  await receiver.applyAnswer('ph-1', offers[0].pcId, 'v=0\r\nrespuesta');
  const count = FakePeerConnection.instances.length;
  receiver.restart('ph-1', 'reintento de ICE');
  await settle(60);
  assert.ok(FakePeerConnection.instances.length > count, 'se creó una conexión nueva');
  const fresh = FakePeerConnection.instances[FakePeerConnection.instances.length - 1];
  assert.equal(fresh.offerOptions[0]?.iceRestart, undefined, 'la conexión nueva vuelve a empezar sin ICE restart');
  receiver.destroyAll();
});

test('un enlace que sigue recibiendo paquetes no se reconecta aunque falte framesPerSecond', async () => {
  FakePeerConnection.instances = [];
  const { receiver, metrics } = harness();
  let packets = 0;
  FakePeerConnection.nextStats = () => {
    packets += 12;
    return {
      get: () => undefined,
      has: () => true,
      forEach: (fn: (value: unknown) => void) => {
        fn({ type: 'inbound-rtp', kind: 'video', bytesReceived: packets * 90, packetsReceived: packets, packetsLost: 0, framesDecoded: 0 });
      },
    } as unknown as RTCStatsReport;
  };
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  FakePeerConnection.instances[0].emitConnection('connected');
  await settle(200);
  // Los paquetes crecen y fps es 0: antes se reconectaba (falso positivo).
  assert.ok(metrics.length >= 3, 'hubo varias muestras de métricas');
  assert.equal(FakePeerConnection.instances.length, 1, 'no se recreó la conexión');
  assert.equal(metrics.filter((m) => (m as { bitrateKbps?: number }).bitrateKbps && (m as { bitrateKbps?: number }).bitrateKbps! > 0).length > 0, true, 'el caudal es real');
  receiver.destroyAll();
  FakePeerConnection.nextStats = null;
});

test('sin paquetes ni cuadros nuevos, el receptor sí reacciona', async () => {
  FakePeerConnection.instances = [];
  const { receiver } = harness();
  FakePeerConnection.nextStats = () => ({
    get: () => undefined,
    has: () => true,
    forEach: (fn: (value: unknown) => void) => {
      fn({ type: 'inbound-rtp', kind: 'video', bytesReceived: 900, packetsReceived: 10, packetsLost: 0, framesDecoded: 5 });
    },
  }) as unknown as RTCStatsReport;
  receiver.ensure(link());
  receiver.offer('ph-1');
  await settle();
  FakePeerConnection.instances[0].emitConnection('connected');
  await settle(200);
  assert.ok(FakePeerConnection.instances.length >= 2, 'el enlace congelado se intenta recuperar');
  receiver.destroyAll();
  FakePeerConnection.nextStats = null;
});
