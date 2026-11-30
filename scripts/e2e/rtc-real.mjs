/**
 * Prueba de punta a punta REAL de Atelier Phone, sin navegador ni dobles.
 *
 *   node scripts/e2e/rtc-real.mjs
 *
 * Qué hace:
 *   1. compila el receptor real (`src/phone/receiver.ts`) con esbuild;
 *   2. levanta el servidor de señalización real (`electron/phone/server.mjs`)
 *      sobre `ws://127.0.0.1`;
 *   3. crea un código de vinculación y se conecta un «teléfono» con
 *      RTCPeerConnection real (werift: DTLS + SRTP), que responde el protocolo
 *      v1 y envía video VP8 de verdad;
 *   4. comprueba: enlace `conectado`, pistas vivas, tally (pgm), métricas
 *      calculadas de `getStats`, y que un `signal/restart` del teléfono
 *      renegocia a un `pcId` nuevo y vuelve a conectar.
 *
 * `werift` es solo herramienta de prueba (no entra en la app): se instala aparte
 * con `npm i --no-save werift`.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const out = mkdtempSync(join(tmpdir(), 'atelier-e2e-'));

let werift;
try {
  werift = await import('werift');
} catch {
  console.error('Falta werift. Instalalo con: npm i --no-save werift');
  process.exit(2);
}

const { installPolyfill } = await import('werift/polyfill/dom');
// El sandbox solo expone una IP link-local; en una LAN normal no hace falta.
installPolyfill({ mediaRegister: [], peerConnectionConfig: { iceUseLinkLocalAddress: true } });

const { RtpPacket, RtpHeader } = werift;

execFileSync(
  join(root, 'node_modules/.bin/esbuild'),
  [join(root, 'src/phone/receiver.ts'), '--bundle', '--format=esm', '--platform=node', `--outfile=${join(out, 'receiver.mjs')}`, '--log-level=error'],
  { stdio: 'inherit' },
);

const { PhoneSignalingServer } = await import(join(root, 'electron/phone/server.mjs'));
const { PhoneReceiver } = await import(join(out, 'receiver.mjs'));
const WS = await import(join(root, 'node_modules/ws/index.js'));
const WebSocket = WS.WebSocket ?? WS.default;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const say = (text) => console.log(text);
let failures = 0;
const check = (condition, label, detail = '') => {
  if (condition) say(`  ✔ ${label}`);
  else {
    failures += 1;
    say(`  ✘ ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

/* ------------------------------------------------------------------ */
/* servidor y receptor reales                                          */
/* ------------------------------------------------------------------ */

const server = new PhoneSignalingServer({ host: '127.0.0.1', port: 0, logger: () => {}, autoTick: false });
const started = await server.start();
if (!started.ok) {
  console.error('No se pudo iniciar el servidor:', started.error);
  process.exit(1);
}

const states = [];
let phoneWs = null;
const tally = [];

const receiver = new PhoneReceiver(
  {
    offer: (linkId, pcId, sdp, options) => server.sendOffer(linkId, pcId, sdp, options),
    candidate: (linkId, pcId, candidate) => server.sendCandidate(linkId, pcId, candidate),
    state: (linkId, state, detail) => {
      states.push(state);
      server.setPcState(linkId, state, detail);
    },
    metrics: () => {},
    log: (kind, text) => {
      if (kind === 'error') say(`  · ${text}`);
    },
  },
  { statsIntervalMs: 400, watchdogMs: 2000, retryBaseMs: 300 },
);

/* ------------------------------------------------------------------ */
/* «teléfono» real                                                     */
/* ------------------------------------------------------------------ */

const phone = { pc: null, local: null, pcId: '', pump: null, iceServers: [], answered: 0 };

async function answerOffer(message) {
  if (!phone.pc || phone.pcId !== message.pcId) {
    if (phone.pump) clearInterval(phone.pump);
    phone.pump = null;
    phone.pc?.close();
    const pc = new RTCPeerConnection({ iceServers: phone.iceServers, iceUseLinkLocalAddress: true });
    phone.pc = pc;
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        phoneWs.send(JSON.stringify({ v: 1, type: 'signal', kind: 'candidate', pcId: message.pcId, candidate: event.candidate }));
      }
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState !== 'connected' || phone.pump) return;
      // Video VP8 real: werift no tiene codificador, pero el RTP atraviesa
      // DTLS/SRTP igual que el de un teléfono y el receptor lo cuenta.
      const track = phone.local.getVideoTracks()[0];
      const vp8 = Buffer.from([0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0x00, 0x9d, 0x01]);
      let sequence = 0;
      let clock = 0;
      phone.pump = setInterval(() => {
        try {
          track.writeRtp(
            new RtpPacket(
              new RtpHeader({ payloadType: 96, sequenceNumber: sequence++ & 0xffff, timestamp: (clock += 3000) >>> 0, ssrc: 7777 }),
              vp8,
            ),
          );
        } catch {
          /* la pista se cerró */
        }
      }, 33);
    };
    for (const track of phone.local.getTracks()) pc.addTrack(track, phone.local);
  }
  phone.pcId = message.pcId;
  await phone.pc.setRemoteDescription({ type: 'offer', sdp: message.sdp });
  await phone.pc.setLocalDescription(await phone.pc.createAnswer());
  phone.answered += 1;
  phoneWs.send(JSON.stringify({ v: 1, type: 'signal', kind: 'answer', pcId: message.pcId, sdp: phone.pc.localDescription.sdp }));
}

const pairing = server.createPairing({ label: 'E2E real' });
phoneWs = new WebSocket(`ws://127.0.0.1:${server.port}/signal`);
phoneWs.on('message', (raw) => {
  const message = JSON.parse(String(raw));
  void (async () => {
    if (message.type === 'welcome') {
      phone.iceServers = Array.isArray(message.iceServers) ? message.iceServers : [];
      phone.local = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    }
    if (message.type === 'offer') await answerOffer(message);
    if (message.type === 'candidate' && phone.pc) {
      await phone.pc.addIceCandidate(message.candidate).catch(() => {});
    }
    if (message.type === 'pgm') tally.push(message.onAir);
  })().catch((error) => say(`  · teléfono: ${error.message}`));
});
await new Promise((resolveOpen, rejectOpen) => {
  phoneWs.once('open', resolveOpen);
  phoneWs.once('error', rejectOpen);
});
phoneWs.send(JSON.stringify({ v: 1, type: 'hello', code: pairing.code, device: { name: 'werift', platform: 'node', app: 'e2e' } }));

// El receptor se engancha a los eventos como `bridge.ts` en la app real.
server.onEvent = ((original) => (event) => {
  original(event);
  if (event.type === 'peer') {
    receiver.ensure(event.link, []);
    receiver.offer(event.link.id);
  }
  if (event.type === 'answer') receiver.applyAnswer(event.linkId, event.pcId, event.sdp);
  if (event.type === 'candidate') receiver.addCandidate(event.linkId, event.pcId, event.candidate);
  if (event.type === 'restart-request') receiver.restart(event.linkId, event.reason);
})(server.onEvent);

const link = () => server.listLinks()[0];

const waitFor = async (predicate, ms = 30_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (predicate()) return true;
    await sleep(250);
  }
  return false;
};

/* ------------------------------------------------------------------ */
/* comprobaciones                                                      */
/* ------------------------------------------------------------------ */

say('1) Vinculación y handshake WebRTC real');
const mediaConnected = await waitFor(() => link()?.state === 'conectado');
check(mediaConnected, 'el enlace llega a «conectado» con DTLS/SRTP real', `estado: ${link()?.state}`);
check(phone.pc?.connectionState === 'connected', 'el teléfono ve la conexión conectada', String(phone.pc?.connectionState));
const stream = receiver.getStream(link()?.id);
check(stream?.getVideoTracks().length === 1 && stream?.getAudioTracks().length === 1, 'el motor recibe pista de video y audio');

say('2) Medios reales y métricas de getStats');
const flowing = await waitFor(() => {
  const metrics = receiver.metrics(link().id);
  return (metrics?.bitrateKbps ?? 0) > 0;
}, 15_000);
const metrics = receiver.metrics(link().id);
check(flowing, 'el receptor mide bitrate real > 0', JSON.stringify(metrics));
check((metrics?.codec || '').length > 0, 'códec negociado informado', String(metrics?.codec));

say('3) Tally (pgm) llega al teléfono');
server.setPgm(link().id, true, 'EN VIVO');
await sleep(400);
server.setPgm(link().id, false, '');
await sleep(400);
check(tally.includes(true), 'el teléfono recibe onAir=true');
check(tally[tally.length - 1] === false, 'el teléfono recibe onAir=false');

say('4) Cambio de cámara: signal/restart renegocia');
const beforePcId = phone.pcId;
phoneWs.send(JSON.stringify({ v: 1, type: 'signal', kind: 'restart', pcId: beforePcId, reason: 'cambio de cámara' }));
const renegotiated = await waitFor(() => phone.pcId !== beforePcId, 20_000);
check(renegotiated, 'el teléfono recibe una oferta con pcId nuevo', `${beforePcId} → ${phone.pcId}`);
const reconnected = await waitFor(() => link()?.state === 'conectado' && phone.pc?.connectionState === 'connected', 30_000);
check(reconnected, 'tras el restart vuelve a «conectado»', `enlace: ${link()?.state}`);
check(phone.answered >= 2, 'el teléfono respondió las dos ofertas', String(phone.answered));

say('5) Cierre ordenado');
const bytes = [];
(await phone.pc.getStats()).forEach((stat) => {
  if (stat.type === 'outbound-rtp' && stat.kind === 'video') bytes.push(stat.bytesSent || 0);
});
check(bytes.some((n) => n > 0), 'el teléfono envió video por SRTP', `bytes: ${bytes.join(',')}`);

if (phone.pump) clearInterval(phone.pump);
phoneWs.close();
receiver.destroyAll();
await server.stop();
rmSync(out, { recursive: true, force: true });

say('');
if (failures > 0) {
  console.error(`E2E real: ${failures} comprobación(es) fallaron`);
  process.exit(1);
}
say('E2E real: todas las comprobaciones pasaron');
process.exit(0);
