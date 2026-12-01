/**
 * Funciones puras del receptor WebRTC de Atelier Field.
 *
 * Viven aparte del receptor para poder probarlas con `node --test` sin
 * navegador: cálculos de métricas, mapeo de estados y espera creciente de
 * reconexión. El receptor (`receiver.ts`) solo las aplica.
 */

import type { PhoneLinkState, PhoneMetrics } from '../types';

export const RECONNECT_BASE_MS = 1500;
export const RECONNECT_MAX_MS = 15_000;

/** Espera creciente: 1.5s, 3s, 6s, 12s y tope de 15s. */
export function nextRetryDelay(attempt: number, base = RECONNECT_BASE_MS, max = RECONNECT_MAX_MS): number {
  const safe = Math.max(0, Math.floor(Number.isFinite(attempt) ? attempt : 0));
  return Math.min(max, Math.round(base * Math.pow(2, Math.min(safe, 6))));
}

/** Estado público del enlace según el estado del RTCPeerConnection. */
export function linkStateForPeer(connectionState: RTCPeerConnectionState | string): PhoneLinkState {
  switch (connectionState) {
    case 'connected':
      return 'conectado';
    case 'disconnected':
    case 'failed':
      return 'reconectando';
    case 'closed':
      return 'desconectado';
    default:
      return 'conectando';
  }
}

export interface InboundSample {
  at: number;
  bytesReceived: number;
  packetsReceived: number;
  packetsLost: number;
  framesDecoded: number;
  framesDropped: number | null;
  jitterMs: number | null;
  rttMs: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  freezeCount: number | null;
  freezeSeconds: number | null;
  audioLevel: number | null;
  codec: string | null;
}

const round = (value: number, decimals = 0) => {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
};

/**
 * Métricas reales del receptor a partir de dos muestras de `getStats`.
 * Si un valor no existe en el navegador, queda ausente (la UI muestra «—»).
 */
export function metricsFromSamples(
  previous: InboundSample | null,
  current: InboundSample,
): PhoneMetrics {
  const out: PhoneMetrics = { at: current.at };
  const seconds = previous ? Math.max(0.001, (current.at - previous.at) / 1000) : 0;

  if (current.width && current.height) {
    out.width = current.width;
    out.height = current.height;
  }
  if (current.codec) out.codec = current.codec;
  if (current.rttMs !== null) out.rttMs = Math.round(current.rttMs);
  if (current.jitterMs !== null) out.jitterMs = round(current.jitterMs, 1);
  if (current.freezeCount !== null) out.freezeCount = Math.max(0, Math.round(current.freezeCount));
  if (current.freezeSeconds !== null) out.freezeSeconds = round(current.freezeSeconds, 2);
  if (current.framesDropped !== null) out.framesDropped = Math.max(0, Math.round(current.framesDropped));
  if (current.audioLevel !== null) out.audioLevel = Math.max(0, Math.min(1, current.audioLevel));

  if (previous && seconds > 0) {
    const decodedDelta = current.framesDecoded - previous.framesDecoded;
    if (decodedDelta > 0) {
      out.fps = round(decodedDelta / seconds, 1);
    } else if (decodedDelta === 0 && current.fps !== null && current.fps > 0) {
      // Algunos WebViews no mantienen `framesDecoded` pero sí `framesPerSecond`:
      // se usa el valor del navegador en vez de informar 0.
      out.fps = round(current.fps, 1);
    } else if (decodedDelta === 0) {
      out.fps = 0;
    }
    // Un contador que retrocede es un flujo reiniciado: el FPS queda ausente,
    // no se inventa un valor.
    if (current.bytesReceived >= previous.bytesReceived) {
      out.bitrateKbps = Math.round(((current.bytesReceived - previous.bytesReceived) * 8) / seconds / 1000);
    }
    // Un contador que retrocede solo significa que el flujo se reinició:
    // se informa 0 en vez de un valor negativo (nunca se inventa pérdida).
    const reset = current.packetsReceived < previous.packetsReceived || current.packetsLost < previous.packetsLost;
    const lost = reset ? 0 : Math.max(0, current.packetsLost - previous.packetsLost);
    const received = reset ? 0 : Math.max(0, current.packetsReceived - previous.packetsReceived);
    const total = lost + received;
    out.packetsLost = lost;
    if (reset) out.lossPercent = 0;
    else if (total > 0) out.lossPercent = round((lost * 100) / total, 2);
  } else {
    if (current.fps !== null) out.fps = round(current.fps, 1);
    if (current.packetsLost > 0) out.packetsLost = Math.round(current.packetsLost);
  }

  // Nunca se inventa latencia: si el navegador no la reporta, se omite.
  return out;
}

/** Resumen de pistas de un MediaStream para el detalle del estado. */
export function describeStream(stream: MediaStream | null): string {
  if (!stream) return 'sin pistas';
  const video = stream.getVideoTracks();
  const audio = stream.getAudioTracks();
  const parts: string[] = [];
  if (video.length) {
    const settings = video[0].getSettings?.() || {};
    const size = settings.width && settings.height ? `${settings.width}×${settings.height}` : '';
    parts.push(`video${size ? ` ${size}` : ''}`);
  }
  if (audio.length) parts.push('audio');
  return parts.length ? parts.join(' + ') : 'sin pistas';
}

/** ¿El teléfono está enviando imagen en este momento? */
export function streamHasVideo(stream: MediaStream | null): boolean {
  if (!stream) return false;
  return stream.getVideoTracks().some((track) => track.readyState === 'live');
}
