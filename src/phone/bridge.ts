/**
 * ATELIER PHONE — puente único entre el proceso principal y el receptor WebRTC.
 *
 * El proceso principal habla por IPC (`window.atelier.phone.*`); este módulo
 * escucha eventos, mantiene el `PhoneReceiver` y publica los enlaces y sus
 * métricas reales en el store para que la interfaz y el motor los usen.
 *
 * Es un singleton a propósito: solo debe existir un RTCPeerConnection por
 * enlace, y el motor lo obtiene con `phoneBridge.stream(linkId)`.
 */

import { addLog, getState, setPhoneLinks } from '../state/store';
import type { PhoneLink, PhonePairing } from '../types';
import { PhoneReceiver } from './receiver';

let receiver: PhoneReceiver | null = null;
let iceServers: RTCIceServer[] = [];
let initialized = false;
let detachers: (() => void)[] = [];

function ensureReceiver(): PhoneReceiver | null {
  if (receiver) return receiver;
  if (typeof window === 'undefined' || !window.atelier?.phone) return null;
  const api = window.atelier.phone;
  initialized = true;
  receiver = new PhoneReceiver({
    offer: (linkId, pcId, sdp, options) => {
      void api.offer({ linkId, pcId, sdp, iceRestart: options?.iceRestart });
    },
    candidate: (linkId, pcId, candidate) => {
      api.candidate({ linkId, pcId, candidate });
    },
    state: (linkId, state, detail) => {
      void api.setState({ linkId, state, detail });
    },
    metrics: (linkId, metrics) => {
      api.setMetrics({ linkId, metrics });
    },
    log: (kind, text) => addLog(kind === 'error' ? 'error' : kind === 'warn' ? 'warn' : 'info', text),
  });
  detachers.push(
    api.onPeer((link, greeting) => {
      if (greeting?.iceServers?.length) iceServers = greeting.iceServers;
      receiver?.ensure(link, iceServers.length ? iceServers : greeting?.iceServers || []);
      // Si el teléfono vuelve con `resume`, la conexión anterior puede seguir
      // viva (misma pestaña, solo se cayó el WebSocket): primero se consulta el
      // estado real del RTCPeerConnection y solo se oferta de nuevo si no está
      // conectada.
      if (greeting?.resumed && receiver?.signalRestored(link.id)) return;
      receiver?.offer(link.id);
    }),
    api.onAnswer(({ linkId, pcId, sdp }) => {
      void receiver?.applyAnswer(linkId, pcId, sdp);
    }),
    api.onCandidate(({ linkId, pcId, candidate }) => {
      void receiver?.addCandidate(linkId, pcId, candidate);
    }),
    api.onRestart(({ linkId, reason }) => {
      receiver?.restart(linkId, reason);
    }),
    api.onClosed(({ linkId }) => {
      receiver?.remove(linkId);
    }),
    api.onLinks((links) => {
      setPhoneLinks(links);
      for (const link of links) receiver?.markSignalRestored(link.id);
    }),
    api.onLink((link) => {
      const current = getState().phone.links;
      const others = current.filter((item) => item.id !== link.id);
      setPhoneLinks([...others, link].sort((a, b) => a.createdAt - b.createdAt));
    }),
  );
  void api.status().then((info) => {
    if (info?.iceServers?.length) {
      iceServers = info.iceServers.map((server) => ({ urls: server.urls }));
      receiver?.applyIceServers(iceServers);
    }
  });
  return receiver;
}

export const phoneBridge = {
  init() {
    ensureReceiver();
    return initialized;
  },

  /** MediaStream recibido para un enlace (lo usa el motor). */
  stream(linkId: string): MediaStream | null {
    return receiver?.getStream(linkId) || null;
  },

  ensureLink(link: PhoneLink) {
    ensureReceiver()?.ensure(link, iceServers);
  },

  removeLink(linkId: string) {
    receiver?.remove(linkId);
  },

  setMuted(linkId: string, muted: boolean) {
    receiver?.setMuted(linkId, muted);
  },

  /** Marca si alguna fuente de la app está usando ese enlace (para la interfaz). */
  setAttached(linkId: string, attached: boolean) {
    if (!linkId) return;
    try {
      window.atelier?.phone?.setAttached({ linkId, attached });
    } catch {
      /* sin proceso principal */
    }
  },

  /**
   * Publica el tally real: solo los enlaces cuya fuente está en PGM (escena
   * activa, visible y con audio del motor) reciben `onAir: true`.
   * Lo llama App cada segundo; el servidor es quien hace cumplir la regla.
   */
  publishTally(entries: { linkId: string; onAir: boolean; scene: string }[]) {
    if (!entries.length) return;
    try {
      window.atelier?.phone?.setTally({ entries });
    } catch {
      /* sin proceso principal */
    }
  },

  /** Reenvía el estado al proceso principal (para el registro y el tally). */
  reportState(linkId: string, state: PhoneLink['state'], detail = '') {
    try {
      window.atelier?.phone?.setState({ linkId, state, detail });
    } catch {
      /* sin proceso principal */
    }
  },

  metrics(linkId: string) {
    return receiver?.metrics(linkId) || null;
  },

  destroy() {
    for (const detach of detachers) detach();
    detachers = [];
    receiver?.destroyAll();
    receiver = null;
    initialized = false;
  },
};

export type { PhonePairing };
