/**
 * ATELIER PHONE — servicio del proceso principal.
 *
 * Responsabilidades:
 *  - arrancar/detener el servidor de señalización solo cuando el operador lo usa;
 *  - generar códigos de vinculación, QR y enlaces (LAN y públicos);
 *  - resolver ICE (STUN/TURN) y credenciales TURN temporales si hay secreto;
 *  - servir de puente entre el servidor y el receptor WebRTC del renderer;
 *  - guardar la configuración dentro de atelier-config.json, sin tocar el resto.
 *
 * La lógica de seguridad y de estados vive en `signaling.mjs` para poder
 * probarla sin Electron. Este archivo solo la conecta con la aplicación.
 */

import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';

import { PhoneSignalingServer } from './server.mjs';
import { createTurnFetcher } from './turn-fetch.mjs';
import {
  PROTOCOL_VERSION,
  buildPairingUrl,
  defaultPhoneConfig,
  encodePairingToken,
  formatCode,
  describePairingRoute,
  hasMixedContentRisk,
  hasTurnServer,
  isLanAddress,
  normalizeAppUrl,
  normalizePublicSignalUrl,
  resolvePhoneConfig,
  sanitizeIceServers,
} from './signaling.mjs';

/** Credenciales TURN temporales estilo coturn REST API (HMAC-SHA1). */
export function createTurnCredentialProvider({ urls = [], secret = '', ttlSeconds = 3600, username = 'atelier' } = {}) {
  // Solo tiene sentido con TURN: un secreto para STUN no genera credenciales.
  const list = sanitizeIceServers(urls.map((url) => ({ urls: url }))).filter((server) =>
    /^turns?:/i.test(String(server.urls)),
  );
  if (!list.length || !secret) return null;
  return () => {
    const expiry = Math.floor(Date.now() / 1000) + Math.max(60, Math.min(86_400, Number(ttlSeconds) || 3600));
    const user = `${expiry}:${username}`;
    const credential = crypto.createHmac('sha1', secret).update(user).digest('base64');
    return list.map((server) => ({ ...server, username: user, credential }));
  };
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out.length ? out : ['127.0.0.1'];
}

/** Genera el QR como SVG (sin dependencias nativas). */
export function qrSvg(text) {
  if (!text) return '';
  try {
    // qrcode-generator es CommonJS: se carga de forma diferida.
    const qrcode = createRequire(import.meta.url)('qrcode-generator');
    const qr = qrcode(0, 'M');
    qr.addData(String(text));
    qr.make();
    return qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
  } catch {
    return '';
  }
}

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

export class PhoneService {
  /**
   * @param {object} options
   * @param {() => object|null} options.loadConfig lee la configuración completa
   * @param {(phone:object) => void} options.saveConfig guarda SOLO la sección phone
   * @param {object} [options.host] receptor WebRTC (renderer). Ver `RendererHost`.
   * @param {(level:string,text:string)=>void} [options.log]
   * @param {(entry:{kind:string,text:string}) => void} [options.asrun]
   * @param {object} [options.config] configuración inicial (para pruebas)
   */
  constructor(options = {}) {
    /**
     * Identidad de la instalación. La crea el proceso principal y se la pasa
     * al servicio; sin ella el relay no puede autenticar la PC.
     */
    this.identity = options.identity || null;
    /**
     * Cuenta del operador, como funciones para que se consulte al arrancar y
     * no quede pegada una sesión vieja: `{ id: () => sub, token: () => accessToken }`.
     * Sin sesión devuelve vacío y todo sigue como antes (QR y código).
     */
    this.account = options.account || null;
    /** Credenciales TURN temporales pedidas al relay (sin secretos locales). */
    this.turnFetcher = null;
    this.loadConfig = options.loadConfig || (() => null);
    this.saveConfig = options.saveConfig || (() => {});
    this.host = options.host || null;
    this.log = options.log || (() => {});
    this.asrun = typeof options.asrun === 'function' ? options.asrun : null;
    this.initialConfig = options.config || null;
    this.pairingToken = null;
    this.server = null;
    this.phase = 'idle';
    this.lastWarnings = [];
    this.tick = null;
  }

  /* ---------------------------------------------------------------- */
  /* configuración                                                     */
  /* ---------------------------------------------------------------- */

  /** `sub` de la cuenta abierta en esta PC (vacío si no hay sesión). */
  accountId() {
    try {
      return String(this.account?.id?.() || '').trim();
    } catch {
      return '';
    }
  }

  /** Access token de la cuenta, solo para el relay (nunca sale al teléfono). */
  accountToken() {
    try {
      return String(this.account?.token?.() || '').trim();
    } catch {
      return '';
    }
  }

  /** Hay al menos un teléfono recordado (aunque esté reconectando). */
  hasLinkedPhones() {
    if (!this.server) return false;
    return this.server.links.list().some((link) => !link.revoked);
  }

  /**
   * Cambia la cuenta en caliente, sin reiniciar el servidor: un login o logout
   * con teléfonos vinculados no debe cortar la señalización ni el video.
   */
  updateAccount({ accountId = '', accountToken = '' } = {}) {
    if (!this.server) return { ok: false, error: 'Atelier Field no está iniciado' };
    this.server.setAccount({ accountId, accountToken });
    return { ok: true, info: this.info() };
  }

  config() {
    const stored = this.initialConfig ?? (() => {
      try {
        const raw = this.loadConfig();
        return raw && typeof raw === 'object' ? raw.phone : null;
      } catch {
        return null;
      }
    })();
    return resolvePhoneConfig(stored);
  }

  setConfig(patch = {}) {
    const current = this.config();
    const next = resolvePhoneConfig({ ...current, ...patch });
    this.saveConfig({ ...next, savedAt: Date.now() });
    this.initialConfig = null;
    return next;
  }

  /** Crea (o reutiliza) el pedidor de credenciales TURN del relay actual. */
  ensureTurnFetcher(config) {
    if (!config.relayUrl || !this.identity) return null;
    if (this.turnFetcher) return this.turnFetcher;
    this.turnFetcher = createTurnFetcher({
      relayUrl: config.relayUrl,
      token: this.identity.token?.() || '',
      logger: this.log,
    });
    return this.turnFetcher;
  }

  effectiveIceServers() {
    const config = this.config();
    const provider = createTurnCredentialProvider({
      urls: config.turnUrls || [],
      secret: config.turnSecret || '',
      ttlSeconds: config.turnTtlSeconds,
      username: config.turnUsername,
    });
    const dynamic = provider
      ? sanitizeIceServers(provider())
      : sanitizeIceServers((this.turnCache || []).map((entry) => ({ ...entry })));
    // Un TURN sin credencial temporal no sirve: coturn lo rechaza. Se descarta
    // la entrada base para no dejarle al navegador una variante que falla.
    const base = config.iceServers.filter((server) => {
      const urls = String(server.urls);
      if (!/^turns?:/i.test(urls)) return true;
      if (!dynamic.length) return true;
      return !dynamic.some((entry) => String(entry.urls) === urls);
    });
    return [...base, ...dynamic];
  }

  /** Base para el servidor: usa ICE efectivo y permite TURN temporal. */
  serverOptions() {
    const config = this.config();
    return {
      host: '0.0.0.0',
      port: config.port || 0,
      iceServers: this.effectiveIceServers(),
      iceProvider: () => this.effectiveIceServers(),
      pairingTtlMs: config.pairingTtlMinutes * 60_000,
      graceMs: config.graceSeconds * 1000,
      logger: this.log,
      onEvent: (event) => this.onServerEvent(event),
      onOfferSent: (payload) => this.notifyOfferSent(payload),
      // La app del teléfono (Vercel) y el proxy público se autorizan en el WS.
      extraOrigins: normalizeAppUrl(config.appUrl)
        ? [normalizeAppUrl(config.appUrl), 'https://atelier-graphics.vercel.app']
        : ['https://atelier-graphics.vercel.app'],
      relaySecret: config.relaySecret,
      // Con cuenta, un teléfono que el relay autenticó contra la misma cuenta
      // entra sin código: es el camino sin QR.
      accountId: this.accountId(),
      // Túnel saliente: lo que permite que un teléfono en 4G vincule sin abrir
      // puertos. Viene configurado de fábrica dentro del paquete.
      // Sin secreto en el paquete: la PC se identifica con su propia clave.
      relay: config.relayUrl
        ? {
            url: config.relayUrl,
            identity: this.identity,
            token: this.identity?.token?.() || '',
            room: config.relayRoom,
            secret: config.relayLegacySecret || '',
            // El relay asocia esta sala a la cuenta para que el teléfono la
            // encuentre solo. El token no va al teléfono ni al QR.
            accountToken: this.accountToken(),
            onToken: (token, expiresAt) => this.identity?.setToken?.(token, expiresAt),
          }
        : null,
    };
  }

  /* ---------------------------------------------------------------- */
  /* ciclo de vida                                                     */
  /* ---------------------------------------------------------------- */

  async start() {
    if (this.server?.running) return { ok: true, info: this.info() };
    if (this.inFlightStart) await this.inFlightStart;
    if (this.server?.running) return { ok: true, info: this.info() };
    const config = this.config();
    this.phase = 'starting';
    const server = new PhoneSignalingServer({
      ...this.serverOptions(),
      tls: config.tlsCert && config.tlsKey ? { cert: config.tlsCert, key: config.tlsKey } : null,
    });
    this.inFlightStart = server.start();
    const started = await this.inFlightStart;
    this.inFlightStart = null;
    if (!started.ok) {
      this.phase = 'error';
      this.log('error', `Atelier Field no pudo iniciar: ${started.error}`);
      return { ok: false, error: started.error, info: this.info() };
    }
    this.server = server;
    this.phase = 'running';
    this.startTicker();
    this.log('ok', `Atelier Field disponible en el puerto ${server.port}`);
    if (this.asrun) this.asrun({ kind: 'info', text: `phone: servicio iniciado en el puerto ${server.port}` });
    return { ok: true, info: this.info() };
  }

  async stop() {
    this.stopTicker();
    const server = this.server;
    this.server = null;
    this.pairingToken = null;
    this.phase = 'idle';
    if (server) {
      const links = server.links.list().filter((link) => !link.revoked);
      await server.stop('servicio detenido');
      for (const link of links) this.host?.onClose?.(link.id, 'servicio detenido');
    }
    return { ok: true };
  }

  restart() {
    return this.stop().then(() => this.start());
  }

  /**
   * Pide credenciales TURN al relay y las guarda para repartirlas. Sin relay,
   * o si falla, se sigue con STUN: el canal de video queda en manos del NAT.
   */
  async refreshTurn() {
    const fetcher = this.ensureTurnFetcher(this.config());
    if (!fetcher) return null;
    const turn = await fetcher.get();
    this.turnCache = turn
      ? turn.urls.map((urls) => ({ urls, username: turn.username, credential: turn.credential }))
      : [];
    return turn;
  }

  startTicker() {
    this.stopTicker();
    // Primera carga sin bloquear el arranque.
    void this.refreshTurn();
    this.turnTimer = setInterval(() => {
      if (this.turnFetcher && !this.turnFetcher.cached()) void this.refreshTurn();
    }, 5 * 60_000);
    this.turnTimer.unref?.();
    this.tick = setInterval(() => {
      const server = this.server;
      if (!server) return;
      server.sweep();
      this.host?.onTick?.(this.status());
    }, 2000);
    this.tick.unref?.();
  }

  stopTicker() {
    if (this.tick) clearInterval(this.tick);
    if (this.turnTimer) clearInterval(this.turnTimer);
    this.tick = null;
    this.turnTimer = null;
  }

  /* ---------------------------------------------------------------- */
  /* vinculación                                                       */
  /* ---------------------------------------------------------------- */

  localUrls() {
    const server = this.server;
    if (!server) return [];
    const protocol = server.tls ? 'https' : 'http';
    return lanAddresses().map((address) => `${protocol}://${address}:${server.port}/phone`);
  }

  /**
   * URL que se escribe en el QR.
   *
   * Si el paquete trae relay, el teléfono entra por ahí siempre: funciona en la
   * LAN y también fuera de ella, con una sola experiencia y un solo QR. La LAN
   * directa queda como respaldo (`localUrls`) para redes sin internet.
   */
  signalUrlForPhone() {
    const config = this.config();
    const server = this.server;
    if (!server) return '';
    if (config.relayUrl && (this.identity || config.relayLegacySecret)) {
      // Con el relay caído, el QR al túnel no vincula a nadie (ni en la LAN).
      // Se cae a la señalización local mientras el puente reintenta.
      const bridge = server.bridgeStatus();
      if (bridge.connected !== false || !bridge.enabled) return config.relayUrl;
    }
    if (config.publicSignalUrl) {
      // El token de relay lo agrega el proxy, nunca la URL del QR: si viajara
      // al teléfono, cualquiera podría saltarse el proxy.
      try {
        const url = new URL(config.publicSignalUrl);
        url.searchParams.delete('rt');
        return url.toString().replace(/\/$/, '');
      } catch {
        return config.publicSignalUrl;
      }
    }
    const wsProtocol = server.tls ? 'wss' : 'ws';
    return `${wsProtocol}://${lanAddresses()[0]}:${server.port}/signal`;
  }

  /**
   * Diagnóstico honesto de los caminos disponibles.
   *
   * El respaldo por LAN solo funciona si la página del teléfono se sirve por
   * HTTPS y la PC tiene un certificado válido: en la práctica, casi nunca. Por
   * eso se informa en vez de ofrecerlo como si anduviera.
   */
  routes() {
    const config = this.config();
    const server = this.server;
    if (!server) return { relay: null, lan: null };
    const appUrl = normalizeAppUrl(config.appUrl);
    const signalUrl = this.signalUrlForPhone();
    const lanUrl = this.localUrls()[0] || '';
    return {
      relay: config.relayUrl
        ? describePairingRoute({ appUrl, signalUrl: config.relayUrl, kind: 'relay' })
        : null,
      lan: lanUrl
        ? describePairingRoute({ appUrl, signalUrl: lanUrl.replace(/^http/, 'ws').replace(/\/phone$/, '/signal'), kind: 'lan' })
        : describePairingRoute({ appUrl, signalUrl: signalUrl, kind: 'lan' }),
      lanUrl,
    };
  }

  /** Genera un código nuevo y el QR correspondiente. */
  createPairing({ label = '' } = {}) {
    const server = this.server;
    if (!server) return { ok: false, error: 'Atelier Field no está iniciado' };
    const config = this.config();
    const pairing = server.createPairing({ label });
    const wsUrl = this.signalUrlForPhone();

    const warnings = [];
    const appUrl = normalizeAppUrl(config.appUrl);
    if (hasMixedContentRisk(appUrl, wsUrl)) {
      warnings.push(
        'La app del teléfono está en HTTPS y la señalización es ws:// local: el navegador la bloqueará. Configurá un servicio de señalización con WSS (relé) o abrí la página /phone desde la PC por HTTPS.',
      );
    }
    if (config.relayUrl && (this.identity || config.relayLegacySecret)) {
      const bridge = server.bridgeStatus();
      if (bridge.connected === false && bridge.attempts > 0) {
        warnings.push(
          'El servicio de relay no responde: el QR usa la red local mientras se reintenta. Los teléfonos fuera de la LAN no van a poder vincularse hasta que vuelva.',
        );
      }
    }
    if (!config.publicSignalUrl && !(config.relayUrl && (this.identity || config.relayLegacySecret))) {
      warnings.push(
        'La señalización es local (LAN). Para reporteros fuera del estudio configurá un servicio público WSS y, si hace falta, TURN.',
      );
    }
    if (!this.effectiveIceServers().some((server) => /^stuns?:/i.test(String(server.urls)))) {
      warnings.push('No hay servidor STUN configurado: la conexión puede fallar fuera de la LAN.');
    }
    if (!hasTurnServer(this.effectiveIceServers())) {
      warnings.push('No hay TURN configurado: con NAT simétrico o redes móviles restrictivas el video puede no llegar.');
    }

    const token = encodePairingToken({
      ws: wsUrl,
      code: pairing.code,
      label: pairing.label,
      room: server.bridgeStatus().room || '',
    });
    const appLink = buildPairingUrl(appUrl, token);
    const localPage = this.localUrls()[0] || '';
    const localLink = localPage
      ? `${localPage}?c=${pairing.code}&ws=${encodeURIComponent(wsUrl)}#ws=${encodeURIComponent(wsUrl)}`
      : '';

    this.pairingToken = { code: pairing.code, wsUrl, token };
    const expiresInSec = Math.max(0, Math.round((pairing.expiresAt - Date.now()) / 1000));
    return {
      ok: true,
      code: pairing.code,
      displayCode: formatCode(pairing.code),
      label: pairing.label,
      expiresAt: pairing.expiresAt,
      expiresInSec,
      ttlMs: pairing.ttlMs,
      wsUrl,
      localLink,
      localUrls: this.localUrls(),
      appLink,
      appUrl,
      qrSvg: qrSvg(appLink || localLink || ''),
      qrTarget: appLink || localLink || '',
      turn: hasTurnServer(this.effectiveIceServers()),
      iceServers: this.effectiveIceServers(),
      warnings,
    };
  }

  cancelPairing(code) {
    const target = code || this.pairingToken?.code || '';
    this.pairingToken = null;
    return this.server ? this.server.cancelPairing(target) : false;
  }

  /* ---------------------------------------------------------------- */
  /* puente con el renderer                                           */
  /* ---------------------------------------------------------------- */

  /** Se reenvía al receptor cuando el servicio entrega una oferta al teléfono. */
  notifyOfferSent(payload) {
    if (!payload) return;
    this.host?.onOfferSent?.(payload.linkId, {
      pcId: payload.pcId,
      sdp: payload.sdp,
      iceRestart: payload.iceRestart === true,
    });
  }

  onServerEvent(event) {
    const host = this.host;
    if (!event || !event.type) return;
    switch (event.type) {
      case 'peer': {
        if (event.resumed) this.log('info', `Atelier Field: ${event.link.label} volvió a la señalización`);
        host?.onPeer?.(event.link, {
          iceServers: this.effectiveIceServers(),
          secure: !!this.server?.tls,
          resumed: event.resumed === true,
        });
        break;
      }
      case 'answer': {
        host?.onAnswer?.(event.linkId, event.pcId, event.sdp);
        break;
      }
      case 'candidate': {
        host?.onCandidate?.(event.linkId, event.pcId, event.candidate);
        break;
      }
      case 'restart-request': {
        host?.onRestart?.(event.linkId, event.pcId, event.reason);
        break;
      }
      case 'bye':
      case 'revoked': {
        host?.onClose?.(event.linkId, event.type === 'bye' ? 'el teléfono se desconectó' : 'operador');
        break;
      }
      case 'link': {
        host?.onLink?.(event.link);
        break;
      }
      case 'links': {
        host?.onLinks?.(event.links);
        break;
      }
      default:
        break;
    }
  }

  sendOffer(linkId, pcId, sdp, options) {
    return !!this.server?.sendOffer(linkId, pcId, sdp, options);
  }

  sendCandidate(linkId, pcId, candidate) {
    return !!this.server?.sendCandidate(linkId, pcId, candidate);
  }

  setPcState(linkId, state, detail) {
    return !!this.server?.setPcState(linkId, state, detail);
  }

  setMetrics(linkId, metrics) {
    return !!this.server?.setMetrics(linkId, metrics);
  }

  setTally(entries = []) {
    if (!this.server) return false;
    let changed = false;
    for (const entry of entries) {
      if (!entry || typeof entry.linkId !== 'string') continue;
      changed = this.server.setPgm(entry.linkId, entry.onAir === true, entry.scene || '') || changed;
    }
    return changed;
  }

  revoke(linkId) {
    const ok = !!this.server?.revoke(linkId, 'el operador desconectó el teléfono');
    if (ok) this.host?.onClose?.(linkId, 'el operador desconectó el teléfono');
    return { ok };
  }

  forget(linkId) {
    return { ok: !!this.server?.forget(linkId) };
  }

  attach(linkId, attached) {
    return !!this.server?.attach(linkId, attached);
  }

  links() {
    return this.server ? this.server.listLinks() : [];
  }

  /* ---------------------------------------------------------------- */
  /* estado                                                            */
  /* ---------------------------------------------------------------- */

  warnings() {
    const config = this.config();
    const server = this.server;
    if (!server) return [];
    const list = [];
    if (!server.tls && config.publicSignalUrl.startsWith('ws://')) {
      list.push('El servicio público de señalización no usa TLS (ws://): no lo expongas a internet.');
    }
    const ws = this.signalUrlForPhone();
    const appUrl = normalizeAppUrl(config.appUrl);
    if (hasMixedContentRisk(appUrl, ws)) {
      list.push(
        'Contenido mixto: la app del teléfono es HTTPS y la señalización sería ws:// local, que el navegador bloquea. Ese respaldo no funciona hoy; el camino válido es el relay.',
      );
    }
    if (!hasTurnServer(this.effectiveIceServers())) {
      list.push('Sin TURN: puede fallar desde redes móviles o NAT simétrico.');
    }
    if (/[?&]rt=/.test(config.publicSignalUrl)) {
      list.push('La URL pública no debe llevar ?rt=: el token de relay lo agrega el proxy. Se quitó del QR.');
    }
    if (config.relaySecret && !/[?&]rt=/.test(config.publicSignalUrl) && /vercel|proxy|relay/i.test(config.publicSignalUrl)) {
      list.push('Hay relaySecret configurado: el proxy debe agregar ?rt= a cada conexión.');
    }
    if (config.relaySecret && !server.tls) {
      list.push('El relay público exige WSS: configurá tlsCert/tlsKey antes de exponer el puerto.');
    }
    return list;
  }

  info() {
    const config = this.config();
    const server = this.server;
    const running = !!server?.running;
    return {
      v: PROTOCOL_VERSION,
      enabled: config.enabled,
      running,
      phase: this.phase,
      port: server?.port || null,
      secure: !!server?.tls,
      startedAt: server?.startedAt || 0,
      publicSignalUrl: config.publicSignalUrl,
      appUrl: normalizeAppUrl(config.appUrl),
      signalUrl: running ? this.signalUrlForPhone() : '',
      localUrls: this.localUrls(),
      pairing: this.pairingToken
        ? { code: this.pairingToken.code, displayCode: formatCode(this.pairingToken.code) }
        : null,
      links: this.links(),
      iceServers: this.effectiveIceServers().map((entry) => ({
        urls: entry.urls,
        turn: /^turns?:/i.test(String(entry.urls)),
        hasCredential: !!entry.credential,
      })),
      turn: hasTurnServer(this.effectiveIceServers()),
      // Estado del túnel público: lo que la interfaz muestra como «fuera de la
      // LAN listo». Nunca incluye el secreto del host.
      relay: server ? server.bridgeStatus() : { enabled: false },
      turnRelay: this.turnFetcher ? this.turnFetcher.status() : { configured: false, ready: false },
      /**
       * Qué caminos de vinculación existen de verdad. La interfaz usa esto para
       * no ofrecer un respaldo que el navegador va a bloquear.
       */
      routes: this.routes(),
      warnings: this.warnings(),
    };
  }

  status() {
    return this.info();
  }
}

export { defaultPhoneConfig, normalizePublicSignalUrl, normalizeAppUrl };
