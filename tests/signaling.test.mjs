import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CODE_ALPHABET,
  CODE_LENGTH,
  buildPairingUrl,
  createLinkRegistry,
  createPairingRegistry,
  defaultPhoneConfig,
  describeLink,
  encodePairingToken,
  formatCode,
  generateCode,
  hasMixedContentRisk,
  hasTurnServer,
  maskCode,
  normalizeCode,
  normalizePublicSignalUrl,
  parsePairingToken,
  parsePairingUrl,
  resolveLinkState,
  resolvePhoneConfig,
  sanitizeIceServers,
  sanitizeMetrics,
  sanitizeStats,
  shouldForwardPgm,
  validateClientMessage,
} from '../electron/phone/signaling.mjs';

/* ------------------------------------------------------------------ */
/* códigos y tokens                                                    */
/* ------------------------------------------------------------------ */

test('el código usa 8 símbolos del alfabeto sin ambigüedades', () => {
  assert.equal(CODE_ALPHABET.length, 32);
  assert.ok(!/[IO01]/.test(CODE_ALPHABET));
  const code = generateCode();
  assert.equal(code.length, CODE_LENGTH);
  assert.ok([...code].every((char) => CODE_ALPHABET.includes(char)));
  // Los bytes 0 y 31 se mapean al primero y al último símbolo (sin sesgo).
  const custom = generateCode(() => Buffer.from([0, 31, 0, 31, 0, 31, 0, 31]), 8);
  assert.equal(custom, 'ABCDEFGH'.replace('ABCDEFGH', `${CODE_ALPHABET[0]}${CODE_ALPHABET[31]}`.repeat(4)));
});

test('normalizar, formatear y enmascarar códigos', () => {
  assert.equal(normalizeCode(' abcd-efgh '), 'ABCDEFGH');
  assert.equal(normalizeCode('ab.cd_ef gh'), 'ABCDEFGH');
  assert.equal(formatCode('ABCDEFGH'), 'ABCD-EFGH');
  assert.equal(formatCode('abc'), 'ABC');
  assert.equal(maskCode('ABCDEFGH'), 'ABCD••••');
  assert.equal(maskCode('AB'), '••••');
});

test('el token del QR viaja y vuelve con ws, código y etiqueta', () => {
  const token = encodePairingToken({
    ws: 'wss://atelier.example.com/signal',
    code: 'abcd-efgh',
    label: 'Reportero',
  });
  const parsed = parsePairingToken(token);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.payload.code, 'ABCDEFGH');
  assert.equal(parsed.payload.ws, 'wss://atelier.example.com/signal');
  assert.equal(parsed.payload.label, 'Reportero');
  assert.equal(parsed.payload.v, 1);
});

test('un token manipulado o con esquema inválido se rechaza', () => {
  assert.equal(parsePairingToken('no-es-base64').ok, false);
  assert.equal(parsePairingToken('').ok, false);
  const bad = Buffer.from(JSON.stringify({ v: 1, ws: 'http://evil', code: 'ABCDEFGH' })).toString('base64url');
  assert.equal(parsePairingToken(bad).ok, false);
  const oldVersion = Buffer.from(JSON.stringify({ v: 2, ws: 'wss://x/signal', code: 'ABCDEFGH' })).toString('base64url');
  assert.equal(parsePairingToken(oldVersion).ok, false);
  const shortCode = Buffer.from(JSON.stringify({ v: 1, ws: 'wss://x/signal', code: 'ABC' })).toString('base64url');
  assert.equal(parsePairingToken(shortCode).ok, false);
});

test('el enlace profundo del QR apunta a la app con #pt=', () => {
  const token = encodePairingToken({ ws: 'wss://x/signal', code: 'ABCDEFGH' });
  const url = buildPairingUrl('https://atelier-graphics.vercel.app/', token);
  assert.equal(url, `https://atelier-graphics.vercel.app/#pt=${token}`);
  const parsed = parsePairingUrl(url);
  assert.equal(parsed.code, 'ABCDEFGH');
  assert.equal(parsePairingUrl('https://atelier-graphics.vercel.app/'), null);
  assert.equal(parsePairingUrl('https://atelier-graphics.vercel.app/#pt=@@@'), null);
});

test('la URL pública del servicio se normaliza a wss y ruta /signal', () => {
  assert.equal(normalizePublicSignalUrl('https://senales.example.com'), 'wss://senales.example.com/signal');
  assert.equal(normalizePublicSignalUrl('https://senales.example.com/relay'), 'wss://senales.example.com/relay');
  assert.equal(normalizePublicSignalUrl('wss://senales.example.com/signal'), 'wss://senales.example.com/signal');
  assert.equal(normalizePublicSignalUrl('ftp://x'), '');
  assert.equal(normalizePublicSignalUrl('no es url'), '');
  // El token del proxy es parte de la URL del WebSocket: no se pierde.
  assert.equal(
    normalizePublicSignalUrl('https://tu-app.vercel.app/api/phone-signal?rt=secreto'),
    'wss://tu-app.vercel.app/api/phone-signal?rt=secreto',
  );
});

test('se detecta contenido mixto entre app HTTPS y señalización ws:// local', () => {
  assert.equal(hasMixedContentRisk('https://atelier-graphics.vercel.app', 'ws://192.168.0.5:8425/signal'), true);
  assert.equal(hasMixedContentRisk('https://atelier-graphics.vercel.app', 'wss://senales.example.com/signal'), false);
  assert.equal(hasMixedContentRisk('http://192.168.0.5/phone', 'ws://192.168.0.5/signal'), false);
});

/* ------------------------------------------------------------------ */
/* ICE                                                                 */
/* ------------------------------------------------------------------ */

test('solo pasan servidores STUN/TURN y se conservan credenciales', () => {
  const servers = sanitizeIceServers([
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: ['turn:turn.example.com:3478?transport=udp'], username: 'u', credential: 'c' },
    { urls: 'http://evil.example.com' },
    { urls: 'ftp://x' },
    { nope: true },
    'texto suelto',
  ]);
  assert.equal(servers.length, 2);
  assert.equal(servers[0].urls, 'stun:stun.l.google.com:19302');
  assert.equal(servers[1].username, 'u');
  assert.equal(servers[1].credential, 'c');
  assert.equal(hasTurnServer(servers), true);
  assert.equal(hasTurnServer([{ urls: 'stun:x' }]), false);
});

test('el proveedor de ICE temporal de TURN se puede inyectar sin secretos', () => {
  const servers = sanitizeIceServers([{ urls: 'turns:turn.example.com:5349', username: 'x', credential: 'y' }]);
  assert.equal(servers[0].urls, 'turns:turn.example.com:5349');
  assert.deepEqual(sanitizeIceServers('no-array'), []);
});

test('la configuración por defecto no abre el servicio ni inventa URLs', () => {
  const config = defaultPhoneConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.autoStart, true);
  assert.equal(config.publicSignalUrl, '');
  assert.equal(config.port, null);
  assert.equal(config.pairingTtlMinutes, 5);
  assert.equal(hasTurnServer(config.iceServers), false);
  const stored = resolvePhoneConfig({
    enabled: true,
    publicSignalUrl: 'https://senales.example.com',
    appUrl: 'https://atelier-graphics.vercel.app/',
    pairingTtlMinutes: 99,
    graceSeconds: 1,
    iceServers: [{ urls: 'ws://no' }],
  });
  assert.equal(stored.enabled, true);
  assert.equal(stored.autoStart, true);
  assert.equal(resolvePhoneConfig({ autoStart: false }).autoStart, false);
  assert.equal(stored.publicSignalUrl, 'wss://senales.example.com/signal');
  assert.equal(stored.pairingTtlMinutes, 30);
  assert.equal(stored.graceSeconds, 10);
  assert.deepEqual(stored.iceServers, defaultPhoneConfig().iceServers);
});

/* ------------------------------------------------------------------ */
/* validación de mensajes                                             */
/* ------------------------------------------------------------------ */

test('hello válido con código y con resume', () => {
  const byCode = validateClientMessage(JSON.stringify({ v: 1, type: 'hello', code: 'abcd-efgh' }));
  assert.equal(byCode.ok, true);
  assert.equal(byCode.message.code, 'abcd-efgh');
  const byResume = validateClientMessage(JSON.stringify({ v: 1, type: 'hello', resume: 'se-1.token' }));
  assert.equal(byResume.ok, true);
  assert.equal(byResume.message.resume, 'se-1.token');
  assert.equal(validateClientMessage(JSON.stringify({ v: 1, type: 'hello' })).error.code, 'protocol');
  assert.equal(validateClientMessage(JSON.stringify({ v: 1, type: 'hello', code: 'x', resume: 'y' })).error.code, 'protocol');
});

test('se rechazan versiones viejas, JSON roto y tipos desconocidos', () => {
  assert.equal(validateClientMessage('{').error.code, 'protocol');
  assert.equal(validateClientMessage(JSON.stringify({ v: 0, type: 'hello', code: 'X' })).error.code, 'protocol');
  assert.equal(validateClientMessage(JSON.stringify({ v: 1, type: 'loquesea' })).error.code, 'protocol');
  assert.equal(validateClientMessage(JSON.stringify({ v: 1, type: 'hello', code: 'x'.repeat(300000) })).error.code, 'protocol');
  assert.equal(validateClientMessage(12345).ok, false);
});

test('el teléfono puede pedir un reinicio (cambio de cámara o red) sin crear ofertas', () => {
  // Regresión: la solicitud `restart` es válida y la PC es quien renegocia.
  const restart = validateClientMessage(
    JSON.stringify({ v: 1, type: 'signal', kind: 'restart', pcId: 'pc-1', reason: 'cambié de cámara' }),
  );
  assert.equal(restart.ok, true);
  assert.equal(restart.message.kind, 'restart');
  assert.equal(restart.message.pcId, 'pc-1');
  assert.equal(restart.message.reason, 'cambié de cámara');

  // Sin motivo también es válido y el motivo se acota.
  const bare = validateClientMessage(JSON.stringify({ v: 1, type: 'signal', kind: 'restart', pcId: 'pc-1' }));
  assert.equal(bare.ok, true);
  const longReason = validateClientMessage(
    JSON.stringify({ v: 1, type: 'signal', kind: 'restart', pcId: 'pc-1', reason: 'x'.repeat(500) }),
  );
  assert.equal(longReason.ok, true);
  assert.ok(longReason.message.reason.length <= 120);

  // Sigue sin poder ofertar y un restart sin pcId se rechaza.
  assert.equal(
    validateClientMessage(JSON.stringify({ v: 1, type: 'signal', kind: 'offer', pcId: 'p' })).ok,
    false,
  );
  assert.equal(validateClientMessage(JSON.stringify({ v: 1, type: 'signal', kind: 'restart' })).ok, false);
  const unknown = validateClientMessage(JSON.stringify({ v: 1, type: 'signal', kind: 'teleport', pcId: 'p' }));
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'unsupported');
});

test('el teléfono no puede ofertar: solo answer, candidate y restart', () => {
  const offer = validateClientMessage(JSON.stringify({ v: 1, type: 'signal', kind: 'offer', pcId: 'p', sdp: 'v=0' }));
  assert.equal(offer.ok, false);
  assert.equal(offer.error.code, 'unsupported');
  const answer = validateClientMessage(
    JSON.stringify({ v: 1, type: 'signal', kind: 'answer', pcId: 'pc-1', sdp: 'v=0\r\nm=video' }),
  );
  assert.equal(answer.ok, true);
  assert.equal(answer.message.kind, 'answer');
  const candidate = validateClientMessage(
    JSON.stringify({
      v: 1,
      type: 'signal',
      kind: 'candidate',
      pcId: 'pc-1',
      candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    }),
  );
  assert.equal(candidate.ok, true);
  assert.equal(candidate.message.candidate.sdpMid, '0');
});

test('las métricas del teléfono se acotan y lo inválido se descarta', () => {
  const stats = sanitizeStats({ fps: 30, rttMs: 42, lossPercent: 140, batteryPercent: 55, width: '9000', codec: 'H.264' });
  assert.equal(stats.fps, 30);
  assert.equal(stats.rttMs, 42);
  assert.equal(stats.lossPercent, undefined);
  assert.equal(stats.width, undefined);
  assert.equal(stats.batteryPercent, 55);
  assert.equal(stats.codec, 'H.264');
  assert.equal(sanitizeStats({ soloTexto: 'x' }), null);
  assert.equal(sanitizeStats(null), null);
  const metrics = sanitizeMetrics({ rttMs: 130, lossPercent: 0.5, framesDropped: 12, fps: -1, at: 1700 });
  assert.equal(metrics.rttMs, 130);
  assert.equal(metrics.lossPercent, 0.5);
  assert.equal(metrics.fps, undefined);
  assert.equal(metrics.at, 1700);
});

/* ------------------------------------------------------------------ */
/* registro de códigos                                               */
/* ------------------------------------------------------------------ */

function clock(start = 0) {
  let value = start;
  return { now: () => value, advance: (ms) => (value += ms) };
}

test('un código se usa una sola vez', () => {
  const registry = createPairingRegistry();
  const pairing = registry.create({ label: 'Calle' });
  const first = registry.attempt(pairing.code, '10.0.0.1');
  assert.equal(first.ok, true);
  const second = registry.attempt(pairing.code, '10.0.0.2');
  assert.equal(second.ok, false);
  assert.equal(second.error, 'code_used');
});

test('el código vence a los 5 minutos', () => {
  const time = clock(1000);
  const registry = createPairingRegistry({ now: time.now, ttlMs: 5 * 60_000 });
  const pairing = registry.create();
  time.advance(5 * 60_000 - 1);
  assert.equal(registry.attempt(pairing.code).ok, true);
  const expired = registry.create();
  time.advance(5 * 60_000 + 1);
  const result = registry.attempt(expired.code);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'code_expired');
});

test('crear un código nuevo anula el anterior', () => {
  const time = clock();
  const registry = createPairingRegistry({ now: time.now });
  const first = registry.create();
  time.advance(100);
  const second = registry.create();
  assert.equal(registry.attempt(first.code).ok, false);
  assert.equal(registry.attempt(second.code).ok, true);
});

test('un código de 8 caracteres inexistente no bloquea ni coincidencia parcial', () => {
  const registry = createPairingRegistry();
  registry.create();
  assert.equal(registry.attempt('ZZZZZZZZ', 'ip-1').error, 'bad_code');
  assert.equal(registry.attempt('ABC', 'ip-1').error, 'bad_code');
  // Otro IP sigue teniendo intentos.
  assert.equal(registry.attempt('ZZZZZZZZ', 'ip-2').error, 'bad_code');
});

test('el límite por IP frena el ataque por fuerza bruta', () => {
  const time = clock();
  const registry = createPairingRegistry({ now: time.now, ipMaxFailures: 3, ipWindowMs: 60_000 });
  registry.create();
  assert.equal(registry.attempt('ZZZZZZZZ', '1.2.3.4').error, 'bad_code');
  assert.equal(registry.attempt('ZZZZZZZZ', '1.2.3.4').error, 'bad_code');
  assert.equal(registry.attempt('ZZZZZZZZ', '1.2.3.4').error, 'bad_code');
  const blocked = registry.attempt('ZZZZZZZZ', '1.2.3.4');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'rate_limited');
  assert.ok(blocked.retryAfterMs > 0);
  time.advance(61_000);
  assert.equal(registry.attempt('ZZZZZZZZ', '1.2.3.4').error, 'bad_code');
});

test('cancelar un código impide vincular con él', () => {
  const registry = createPairingRegistry();
  const pairing = registry.create();
  assert.equal(registry.cancel(pairing.code), true);
  assert.equal(registry.attempt(pairing.code).ok, false);
  assert.equal(registry.cancel('NOEXISTE'), false);
});

/* ------------------------------------------------------------------ */
/* enlaces y estados                                                 */
/* ------------------------------------------------------------------ */

test('los estados reflejan socket, WebRTC y la ventana de gracia', () => {
  const time = clock(1000);
  const links = createLinkRegistry({ now: time.now, graceMs: 30_000, randomBytes: () => Buffer.alloc(8, 7) });
  const link = links.create({ label: 'Reportero' });
  assert.equal(link.state, 'desconectado');
  // randomBytes de prueba son 8 bytes: el token real usa 24.
  assert.equal(link.session.token.length > 0, true);

  links.markWs(link, true);
  assert.equal(link.state, 'esperando');

  links.setPcState(link, 'conectando');
  assert.equal(link.state, 'conectando');
  links.setPcState(link, 'conectado', 'video y audio');
  assert.equal(link.state, 'conectado');
  assert.equal(link.everConnected, true);

  links.markWs(link, false);
  assert.equal(link.state, 'reconectando');
  time.advance(30_001);
  assert.equal(resolveLinkState(link, time.now()), 'desconectado');

  const publicSnapshot = links.public(link, time.now());
  assert.equal(publicSnapshot.token, undefined);
  assert.equal(publicSnapshot.state, 'desconectado');
});

test('si el socket se cae antes del video, queda reconectando y luego desconectado', () => {
  const time = clock();
  const links = createLinkRegistry({ now: time.now, graceMs: 10_000 });
  const link = links.create({});
  links.markWs(link, true);
  links.markWs(link, false);
  assert.equal(link.state, 'reconectando');
  time.advance(10_001);
  assert.equal(resolveLinkState(link, time.now()), 'desconectado');
});

test('la sesión se valida con token constante y se revoca para siempre', () => {
  const links = createLinkRegistry();
  const link = links.create({});
  const { id, token } = link.session;
  assert.equal(links.verifySession(id, token)?.id, link.id);
  assert.equal(links.verifySession(id, 'token-falso'), null);
  assert.equal(links.verifySession(id, `${token}x`), null);
  assert.equal(links.verifySession('', token), null);

  links.markWs(link, true);
  links.revoke(link, 'operador');
  assert.equal(link.state, 'desconectado');
  assert.equal(links.verifySession(id, token), null);
  assert.equal(links.public(link).revoked, true);
  assert.equal(links.activeCount(), 0);
});

test('el tally solo se reenvía cuando el enlace está vivo', () => {
  const links = createLinkRegistry();
  const link = links.create({});
  assert.equal(shouldForwardPgm(link, true, false), false);
  links.markWs(link, true);
  assert.equal(shouldForwardPgm(link, true, true), true);
  assert.equal(shouldForwardPgm(link, false, false), true);
  links.revoke(link, 'x');
  assert.equal(shouldForwardPgm(link, true, true), false);
  assert.equal(shouldForwardPgm(link, true, true), false);
});

test('describeLink habla el idioma del operador', () => {
  assert.equal(describeLink(null).state, 'desconectado');
  assert.equal(
    describeLink({ state: 'reconectando', detail: 'se cayó la señalización' }).label,
    'Reconectando',
  );
});
