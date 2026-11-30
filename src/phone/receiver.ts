/**
 * ATELIER PHONE — receptor WebRTC en el renderer.
 *
 * Mantiene un RTCPeerConnection por enlace vinculado, es el OFERENTE del
 * contrato (recvonly en video y audio) y publica el MediaStream recibido para
 * que el motor lo trate como una fuente más (video al lienzo, audio al master).
 *
 * Responsabilidades:
 *  - recibir ofertas de la PC y reenviar answers/candidatos del teléfono;
 *  - reconectar con espera creciente y pedir reinicio ICE al servidor;
 *  - medir con `getStats` (métricas reales, sin valores simulados);
 *  - aplicar mute local sin cortar la negociación (la señal al aire la
 *    decide siempre el operador: el teléfono no puede emitir video si la
 *    fuente está muteada cuando la traba el receptor).
 *
 * No toca la escena ni el store: eso lo hace `source.ts`.
 */

import type { PhoneLink, PhoneLinkState, PhoneMetrics } from '../types';
import {
  describeStream,
  linkStateForPeer,
  metricsFromSamples,
  nextRetryDelay,
  streamHasVideo,
  type InboundSample,
} from './retry';

interface LinkSession {
  link: PhoneLink;
  pc: RTCPeerConnection | null;
  pcId: string;
  stream: MediaStream | null;
  iceServers: RTCIceServer[];
  statsTimer: number;
  reconnectTimer: number;
  watchdog: number;
  attempts: number;
  lastSample: InboundSample | null;
  metrics: PhoneMetrics | null;
  offeredAt: number;
  restarts: number;
  muted: boolean;
}

export interface PhoneReceiverHost {
  /** Envía la oferta al teléfono (vía proceso principal). */
  offer: (linkId: string, pcId: string, sdp: string, options?: { iceRestart?: boolean }) => void;
  /** Envía un candidato ICE local al teléfono. */
  candidate: (linkId: string, pcId: string, candidate: RTCIceCandidateInit) => void;
  /** Informa al proceso principal el estado real del enlace. */
  state: (linkId: string, state: PhoneLinkState, detail: string) => void;
  /** Publica métricas reales del receptor. */
  metrics: (linkId: string, metrics: Record<string, unknown>) => void;
  /** Pide recibir una oferta nueva (cuando no hay oferta vigente). */
  requestOffer?: (linkId: string) => void;
  log?: (kind: 'info' | 'warn' | 'error', text: string) => void;
}

const pcIdFor = (linkId: string, generation: number) => `${linkId}-pc${generation}`;

export interface PhoneReceiverOptions {
  /** Cada cuánto se piden métricas a `getStats` (2000 ms en producción). */
  statsIntervalMs?: number;
  /** Cada cuánto se vigila una oferta sin respuesta (3000 ms). */
  watchdogMs?: number;
  /** Base de la espera creciente (1500 ms). */
  retryBaseMs?: number;
}

export class PhoneReceiver {
  private sessions = new Map<string, LinkSession>();
  private host: PhoneReceiverHost;
  private options: Required<PhoneReceiverOptions>;

  constructor(host: PhoneReceiverHost, options: PhoneReceiverOptions = {}) {
    this.host = host;
    this.options = {
      statsIntervalMs: options.statsIntervalMs ?? 2000,
      watchdogMs: options.watchdogMs ?? 3000,
      retryBaseMs: options.retryBaseMs ?? 1500,
    };
  }

  /** Configuración ICE que reparte el servicio (STUN/TURN). */
  applyIceServers(iceServers: RTCIceServer[]) {
    for (const session of this.sessions.values()) session.iceServers = iceServers;
  }

  /** Crea (o repara) la conexión de un enlace recién vinculado. */
  ensure(link: PhoneLink, iceServers: RTCIceServer[] = []) {
    let session = this.sessions.get(link.id);
    if (!session) {
      session = {
        link,
        pc: null,
        pcId: pcIdFor(link.id, 1),
        stream: new MediaStream(),
        iceServers,
        statsTimer: 0,
        reconnectTimer: 0,
        watchdog: 0,
        attempts: 0,
        lastSample: null,
        metrics: null,
        offeredAt: 0,
        restarts: 0,
        muted: false,
      };
      this.sessions.set(link.id, session);
    }
    session.link = link;
    if (iceServers.length) session.iceServers = iceServers;
    if (!session.stream) session.stream = new MediaStream();
    if (!session.pc) this.createPeer(session);
    this.startWatchdog(session);
    return session;
  }

  getStream(linkId: string): MediaStream | null {
    return this.sessions.get(linkId)?.stream || null;
  }

  metrics(linkId: string): PhoneMetrics | null {
    return this.sessions.get(linkId)?.metrics || null;
  }

  state(linkId: string): PhoneLinkState | null {
    const session = this.sessions.get(linkId);
    if (!session?.pc) return null;
    return linkStateForPeer(session.pc.connectionState);
  }

  /** Mutea la pista de audio (silenciar sin cortar la negociación). */
  setMuted(linkId: string, muted: boolean) {
    const session = this.sessions.get(linkId);
    if (!session) return;
    session.muted = !!muted;
    session.stream?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
  }

  remove(linkId: string) {
    const session = this.sessions.get(linkId);
    if (!session) return;
    this.teardown(session);
    this.sessions.delete(linkId);
  }

  destroyAll() {
    for (const session of [...this.sessions.values()]) {
      this.teardown(session);
    }
    this.sessions.clear();
  }

  /* ---------------------------------------------------------------- */
  /* ofertas y reconexión                                              */
  /* ---------------------------------------------------------------- */

  /** Pide una oferta nueva al teléfono (al vincular o cuando no hay PC). */
  offer(linkId: string, options: { iceRestart?: boolean } = {}) {
    const session = this.sessions.get(linkId);
    if (!session) return;
    if (!session.pc) this.createPeer(session);
    session.offeredAt = Date.now();
    this.negotiate(session, options.iceRestart === true);
  }

  /** El teléfono se reconectó o pidió reinicio: se rehace la conexión. */
  restart(linkId: string, reason = 'reconexión') {
    const session = this.sessions.get(linkId);
    if (!session) return;
    if (session.restarts >= 6) {
      this.host.state(linkId, 'reconectando', 'demasiados reinicios; probá desconectar y volver');
      return;
    }
    session.restarts += 1;
    this.host.log?.('info', `Atelier Phone: reinicio de conexión (${reason})`);
    // El contador ya se incrementó: `rebuild` no debe volver a incrementarlo o
    // el pcId no avanzaría y el teléfono seguiría con el anterior.
    this.rebuild(session, 'reconectando', 'renegociando enlace', false);
  }

  /** El socket del teléfono volvió: se da por reconectado al servicio. */
  markSignalRestored(linkId: string) {
    this.signalRestored(linkId);
  }

  /**
   * Consulta el estado real del enlace de medios. Devuelve `true` si ya está
   * conectado (no hace falta una oferta nueva) y publica el estado en ese caso.
   */
  signalRestored(linkId: string): boolean {
    const session = this.sessions.get(linkId);
    if (!session?.pc) return false;
    if (session.pc.connectionState === 'connected') {
      this.host.state(linkId, 'conectado', describeStream(session.stream));
      return true;
    }
    return false;
  }

  /**
   * Renueva la conexión completa conservando el MediaStream que usa el motor.
   * `countAttempt` es falso cuando quien llama ya incrementó `session.restarts`.
   */
  private rebuild(session: LinkSession, state: PhoneLinkState, detail: string, countAttempt = true) {
    if (countAttempt) session.restarts += 1;
    const keep = session.stream;
    this.closePeer(session);
    session.pcId = pcIdFor(session.link.id, session.restarts + 1);
    session.lastSample = null;
    session.stream = keep || new MediaStream();
    this.host.state(session.link.id, state, detail);
    this.createPeer(session);
    this.negotiate(session, true);
  }

  private createPeer(session: LinkSession) {
    const pc = new RTCPeerConnection({ iceServers: session.iceServers });
    session.pc = pc;
    if (!session.stream) session.stream = new MediaStream();

    // Receptor puro: el teléfono envía, la PC solo recibe audio y video.
    try {
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });
    } catch {
      pc.addTransceiver?.('video');
    }

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.host.candidate(session.link.id, session.pcId, event.candidate.toJSON());
    };

    pc.ontrack = (event) => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      const target = session.stream;
      if (!target) return;
      const existing = target.getTracks().find((track) => track.kind === event.track.kind);
      if (existing && existing !== event.track) {
        target.removeTrack(existing);
      }
      if (!target.getTracks().includes(event.track)) target.addTrack(event.track);
      if (event.track.kind === 'audio') event.track.enabled = !session.muted;
      this.host.state(session.link.id, linkStateForPeer(pc.connectionState), describeStream(target));

      event.track.onunmute = () => {
        this.host.state(session.link.id, linkStateForPeer(pc.connectionState), describeStream(target));
      };
      event.track.onended = () => {
        this.host.state(session.link.id, 'reconectando', 'el teléfono dejó de enviar imagen');
      };
    };

    pc.onconnectionstatechange = () => {
      const state = linkStateForPeer(pc.connectionState);
      if (state === 'conectado') {
        session.attempts = 0;
        session.restarts = 0;
        this.startStats(session);
        this.host.state(session.link.id, 'conectado', describeStream(session.stream));
        this.host.log?.('info', `Atelier Phone: video y audio conectados (${session.link.label})`);
      } else if (state === 'reconectando') {
        this.host.state(session.link.id, 'reconectando', 'se perdió el enlace de medios');
        this.scheduleReconnect(session);
      } else if (state === 'desconectado') {
        this.stopStats(session);
        this.host.state(session.link.id, 'desconectado', 'conexión cerrada');
        this.host.log?.('warn', `Atelier Phone: ${session.link.label} desconectado`);
      } else {
        this.host.state(session.link.id, 'conectando', 'negociando con el teléfono');
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        this.host.log?.('warn', 'Atelier Phone: ICE falló; se reintenta la conexión');
        this.scheduleReconnect(session, true);
      }
    };
  }

  private async negotiate(session: LinkSession, iceRestart: boolean) {
    const pc = session.pc;
    if (!pc) return;
    if (pc.signalingState !== 'stable') {
      // Hay una negociación en curso: se reintenta en breve.
      window.setTimeout(() => this.negotiate(session, iceRestart), 400);
      return;
    }
    // Una conexión recién creada no tiene credenciales ICE que reiniciar: pedir
    // `iceRestart` ahí es innecesario y en algunos motores deja la oferta sin
    // resolver. Solo se pide cuando ya hubo una descripción remota.
    const restart = iceRestart && !!pc.remoteDescription;
    try {
      const offer = await pc.createOffer(restart ? { iceRestart: true } : undefined);
      await pc.setLocalDescription(offer);
      this.host.offer(session.link.id, session.pcId, pc.localDescription?.sdp || offer.sdp || '', { iceRestart: restart });
    } catch (err) {
      this.host.log?.('error', `Atelier Phone: no se pudo crear la oferta (${String((err as Error)?.message || err)})`);
    }
  }

  /** Aplica la respuesta del teléfono (viene del proceso principal). */
  async applyAnswer(linkId: string, pcId: string, sdp: string) {
    const session = this.sessions.get(linkId);
    if (!session) return false;
    if (pcId && session.pcId !== pcId) return false;
    const pc = session.pc;
    if (!pc) return false;
    try {
      if (pc.signalingState === 'have-local-offer') {
        await pc.setRemoteDescription({ type: 'answer', sdp });
        return true;
      }
      // Answer tardía de una oferta anterior: no se rompe la sesión actual.
      return false;
    } catch (err) {
      this.host.log?.('warn', `Atelier Phone: answer rechazada (${String((err as Error)?.message || err)})`);
      return false;
    }
  }

  async addCandidate(linkId: string, pcId: string, candidate: RTCIceCandidateInit) {
    const session = this.sessions.get(linkId);
    if (!session?.pc) return false;
    if (pcId && session.pcId !== pcId) return false;
    try {
      await session.pc.addIceCandidate(candidate);
      return true;
    } catch {
      return false;
    }
  }

  /* ---------------------------------------------------------------- */
  /* recuperación                                                      */
  /* ---------------------------------------------------------------- */

  private scheduleReconnect(session: LinkSession, forceRestart = false) {
    if (session.reconnectTimer || !session.pc) return;
    session.attempts += 1;
    const delay = nextRetryDelay(session.attempts - 1, this.options.retryBaseMs);
    session.reconnectTimer = window.setTimeout(() => {
      session.reconnectTimer = 0;
      if (!this.sessions.has(session.link.id)) return;
      const pc = session.pc;
      if (!pc) return;
      if (pc.connectionState === 'connected') return;
      if (forceRestart || pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
        this.rebuild(session, 'reconectando', `reintento ${session.attempts}`);
        return;
      }
      // Reintento normal: ICE restart sobre la misma conexión.
      this.negotiate(session, true);
      this.host.state(session.link.id, 'reconectando', `reintento ${session.attempts}`);
    }, delay);
  }

  /**
   * Vigila ofertas que no llegan a respuesta (teléfono sin cámara, permisos
   * denegados o señalización caída) para no quedar en «conectando» para siempre.
   */
  private startWatchdog(session: LinkSession) {
    if (session.watchdog) window.clearInterval(session.watchdog);
    session.watchdog = window.setInterval(() => {
      if (!this.sessions.has(session.link.id)) return;
      const pc = session.pc;
      if (!pc) return;
      const stuck = pc.signalingState === 'have-local-offer' && Date.now() - session.offeredAt > 12_000;
      if (stuck) {
        session.offeredAt = Date.now();
        this.host.state(session.link.id, 'conectando', 'el teléfono no respondió la oferta');
        // Se vuelve a ofertar: si el teléfono aún no tiene cámara, reintentará.
        this.negotiate(session, false);
      }
      const dead =
        (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') &&
        !session.reconnectTimer;
      if (dead) this.scheduleReconnect(session, true);
    }, this.options.watchdogMs);
  }

  /* ---------------------------------------------------------------- */
  /* métricas                                                          */
  /* ---------------------------------------------------------------- */

  private startStats(session: LinkSession) {
    this.stopStats(session);
    let frozenSamples = 0;
    // Los paquetes que siguen entrando demuestran que el enlace no está congelado
    // aunque el navegador no informe `framesPerSecond` (algunos WebViews lo omiten).
    let lastPackets = -1;
    const collect = async () => {
      const pc = session.pc;
      if (!pc || pc.connectionState === 'closed') return;
      try {
        const stats = await pc.getStats();
        const sample = sampleFromStats(stats);
        if (!sample) return;
        const metrics = metricsFromSamples(session.lastSample, sample);
        session.lastSample = sample;
        session.metrics = metrics;
        this.host.metrics(session.link.id, { ...metrics });
        // Sin cuadros nuevos durante dos muestras y con el PC «conectado»:
        // el enlace está congelado. Se intenta un reinicio ICE, no un valor falso.
        // Si los paquetes siguen llegando, hay flujo: no se reconecta por un
        // `framesPerSecond` ausente.
        const packets = sample.packetsReceived ?? 0;
        const flowing = lastPackets >= 0 && packets > lastPackets;
        lastPackets = packets;
        const frozen = !flowing && (metrics.fps === 0 || metrics.fps == null);
        frozenSamples = frozen ? frozenSamples + 1 : 0;
        if (frozenSamples >= 2 && pc.connectionState === 'connected') {
          frozenSamples = 0;
          if (session.restarts >= 6) {
            this.host.state(session.link.id, 'reconectando', 'sin cuadros; el teléfono dejó de enviar');
            return;
          }
          this.host.log?.('warn', `Atelier Phone: ${session.link.label || session.link.id} dejó de recibir cuadros; se reconecta`);
          this.rebuild(session, 'reconectando', 'sin cuadros nuevos; reconectando');
        }
      } catch {
        /* el navegador cerró la conexión */
      }
    };
    void collect();
    session.statsTimer = window.setInterval(collect, this.options.statsIntervalMs);
  }

  private stopStats(session: LinkSession) {
    if (session.statsTimer) window.clearInterval(session.statsTimer);
    session.statsTimer = 0;
  }

  private closePeer(session: LinkSession) {
    this.stopStats(session);
    if (session.reconnectTimer) window.clearTimeout(session.reconnectTimer);
    session.reconnectTimer = 0;
    const pc = session.pc;
    session.pc = null;
    if (!pc) return;
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    try {
      pc.close();
    } catch {
      /* ya cerrada */
    }
  }

  private teardown(session: LinkSession) {
    this.closePeer(session);
    if (session.watchdog) window.clearInterval(session.watchdog);
    session.watchdog = 0;
    session.stream?.getTracks().forEach((track) => track.stop());
    session.stream = null;
  }
}

type StatRecord = Record<string, unknown>;

const statNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Normaliza un reporte de `getStats` del receptor a una muestra plana.
 * Solo lee campos que Chromium publica; lo que no existe queda en `null`.
 */
export function sampleFromStats(report: RTCStatsReport): InboundSample | null {
  let video: StatRecord | null = null;
  let audio: StatRecord | null = null;
  let remoteVideo: StatRecord = {};
  let remoteAudio: StatRecord = {};
  let codec: string | null = null;

  report.forEach((entry) => {
    const stat = entry as unknown as StatRecord;
    if (stat.type === 'inbound-rtp' && stat.kind === 'video') video = stat;
    if (stat.type === 'inbound-rtp' && stat.kind === 'audio') audio = stat as StatRecord;
    if (stat.type === 'remote-inbound-rtp' && stat.kind === 'video') remoteVideo = stat;
    if (stat.type === 'remote-inbound-rtp' && stat.kind === 'audio') remoteAudio = stat;
  });
  if (!video) return null;
  const inbound = video as StatRecord;

  if (inbound.codecId) {
    const codecStat = report.get(String(inbound.codecId)) as unknown as StatRecord | undefined;
    const mime = codecStat && typeof codecStat.mimeType === 'string' ? codecStat.mimeType : '';
    if (mime) {
      codec = mime.toLowerCase().includes('h264')
        ? 'H.264'
        : mime.split('/')[1]?.toUpperCase() || null;
    }
  }

  const rtt = statNumber(remoteVideo?.roundTripTime) ?? statNumber(remoteAudio?.roundTripTime);
  const audioStat = (audio || {}) as StatRecord;
  const audioLevel = statNumber(audioStat.audioLevel) ?? statNumber(audioStat.totalAudioEnergy);
  const jitter = statNumber(inbound.jitter);

  return {
    at: Date.now(),
    bytesReceived: statNumber(inbound.bytesReceived) ?? 0,
    packetsReceived: statNumber(inbound.packetsReceived) ?? 0,
    packetsLost: statNumber(inbound.packetsLost) ?? 0,
    framesDecoded: statNumber(inbound.framesDecoded) ?? statNumber(inbound.framesReceived) ?? 0,
    framesDropped: statNumber(inbound.framesDropped),
    jitterMs: jitter != null ? jitter * 1000 : null,
    rttMs: rtt != null ? rtt * 1000 : null,
    fps: statNumber(inbound.framesPerSecond),
    width: statNumber(inbound.frameWidth),
    height: statNumber(inbound.frameHeight),
    freezeCount: statNumber(inbound.freezeCount),
    freezeSeconds: statNumber(inbound.totalFreezesDuration),
    audioLevel: audioLevel != null && audioLevel <= 1 ? audioLevel : null,
    codec,
  };
}

export { streamHasVideo, describeStream };
