/**
 * Puente de relay para Atelier Field: señalización a través de un servicio
 * público cuando el teléfono está fuera de la LAN.
 *
 * El problema: en exteriores el teléfono está en otra red (4G, WiFi de hotel,
 * la del canal) y no puede alcanzar `192.168.x.x:8425`. El video WebRTC podría
 * atravesar el NAT, pero sin un punto público en común no hay dónde intercambiar
 * la oferta, la respuesta y los candidatos ICE.
 *
 * La solución: la PC abre **una** conexión saliente (WSS) hacia el servicio de
 * relay y se registra como host de una sala. Cada teléfono que escanea el QR
 * entra a la misma sala con un id de canal propio y el relay reenvía los frames
 * JSON de señalización entre ese teléfono y la PC. El relay nunca ve el video:
 * eso sigue viajando por WebRTC (P2P o por TURN).
 *
 * Por qué así y no un servidor propio en la PC:
 *  - no hay que abrir puertos ni tener IP fija;
 *  - funciona en cualquier red (hotel, 4G, la del canal);
 *  - la URL pública viaja dentro del paquete, así que el operador no configura
 *    nada: instala, escanea el QR y listo.
 *
 * Varios teléfonos a la vez: cada uno recibe su propio `RelaySocket`, que el
 * servidor local registra como una conexión más. Los canales se numeran en el
 * relay (`<room>#1`, `#2`, …) y se cierran de a uno; un teléfono lento no frena
 * a los demás.
 *
 * Seguridad: el secreto de host (`secret`) no sale nunca del proceso principal
 * ni viaja al teléfono. El código de vinculación sigue siendo de un solo uso y
 * con vencimiento; el relay solo reenvía.
 *
 * Si el servicio no responde, la PC sigue funcionando en LAN: el puente es
 * opcional y se degrada sin romper nada.
 */

import { WebSocket } from 'ws';

/** Protocolo del puente. Cambiarlo obliga a actualizar relay y app a la vez. */
export const RELAY_PROTOCOL = 1;

const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** Si el relay no confirma en este plazo, se reintenta. */
const HELLO_TIMEOUT_MS = 10_000;
/** Los frames de señalización son pequeños; un abuso no debe consumir memoria. */
const MAX_FRAME_BYTES = 256 * 1024;

/**
 * Fachada mínima de WebSocket para una conexión remota.
 *
 * El servidor local trata cada WebSocket como una conexión y usa `readyState`,
 * `send`, `close`, `on` y `terminate`. Para las remotas fabricamos este objeto y
 * así el resto del servidor (validación del contrato, límites, cierre, estados)
 * no se entera de que el teléfono no está en la misma red.
 */
class RelaySocket {
  constructor(openState) {
    this.OPEN = openState;
    this.readyState = openState;
    this._send = () => {};
    this._close = () => {};
    this._listeners = new Map();
  }

  send(data) {
    if (this.readyState !== this.OPEN) return;
    this._send(String(data));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this._close(code, String(reason || ''));
  }

  terminate() {
    this.close(1000, 'terminado');
  }

  on(event, handler) {
    this._listeners.set(event, handler);
  }

  /** Notifica a los oyentes del servidor (cierre, error). */
  emit(event, ...args) {
    const handler = this._listeners.get(event);
    if (handler) handler(...args);
  }
}

/**
 * Crea el puente hacia el servicio de relay.
 *
 * @param {object} options
 * @param {string} options.url URL `wss://…` del servicio.
 * @param {string} options.secret Secreto de host o token de la cuenta.
 * @param {string} [options.accountToken] Token de la cuenta del estudio. Si
 *   viene, el relay registra la PC en la sala privada `acc:<id>` y los
 *   teléfonos de la misma cuenta entran sin código.
 * @param {string} [options.room] Sala; por defecto la que asigna el relay.
 * @param {(remote:object)=>void} [options.onRemoteOpen] Cada teléfono nuevo:
 *   el servidor debe registrarlo con `server.attachRemote(remote)`. Después de
 *   eso el `RelaySocket` avisa por `message` y `close`, igual que un socket real.
 * @param {(level:string,message:string)=>void} [options.logger]
 * @param {number} [options.reconnectMinMs]
 * @param {number} [options.reconnectMaxMs]
 */
export function createRelayBridge({
  url = '',
  secret = '',
  accountToken = '',
  room = '',
  onRemoteOpen = () => {},
  logger = () => {},
  reconnectMinMs = BACKOFF_MIN_MS,
  reconnectMaxMs = BACKOFF_MAX_MS,
  timers = globalThis,
} = {}) {
  let socket = null;
  let running = false;
  let attempt = 0;
  let retryTimer = null;
  let helloTimer = null;
  let lastError = '';
  let connectedAt = 0;
  /** canal → { remote, socket } de los teléfonos conectados por el relay. */
  const remotes = new Map();

  const setTimeoutFn = timers.setTimeout?.bind(timers) || setTimeout;
  const clearTimeoutFn = timers.clearTimeout?.bind(timers) || clearTimeout;

  const snapshot = () => ({
    enabled: running,
    connected: !!socket && socket.readyState === WebSocket.OPEN && connectedAt > 0,
    // URL sin credenciales: el secreto nunca se expone.
    url: url ? url.replace(/^([a-z]+:\/\/)[^@]*@/i, '$1') : '',
    secured: /^wss:\/\//i.test(url),
    attempts: attempt,
    connectedAt,
    phones: remotes.size,
    lastError,
  });

  const clearTimers = () => {
    if (retryTimer) clearTimeoutFn(retryTimer);
    if (helloTimer) clearTimeoutFn(helloTimer);
    retryTimer = null;
    helloTimer = null;
  };

  const closeChannel = (channel, reason) => {
    const entry = remotes.get(channel);
    if (!entry) return;
    remotes.delete(channel);
    const ws = entry.remote.ws;
    ws.readyState = WebSocket.CLOSED;
    try {
      // Igual que un socket real: el servidor limpia el vínculo solo.
      ws.emit('close');
    } catch {
      /* el servidor ya lo soltó */
    }
    logger('info', `Atelier Field: enlace remoto cerrado (${reason}); quedan ${remotes.size}`);
  };

  const closeAll = (reason) => {
    for (const channel of [...remotes.keys()]) closeChannel(channel, reason);
  };

  /** Envuelve un frame ya serializado y lo manda por el túnel. */
  const sendRawTo = (channel, data) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify({ v: RELAY_PROTOCOL, type: 'frame', channel, data: String(data) }));
      return true;
    } catch {
      return false;
    }
  };

  const scheduleRetry = (reason) => {
    if (!running) return;
    lastError = String(reason || '');
    const delay = Math.min(reconnectMaxMs, reconnectMinMs * 2 ** Math.min(attempt, 5));
    attempt += 1;
    logger('warn', `Atelier Field: relay sin conexión (${reason}); reintento en ${Math.round(delay / 1000)}s`);
    retryTimer = setTimeoutFn(() => {
      retryTimer = null;
      void connect();
    }, delay);
    retryTimer?.unref?.();
  };

  /** Abre un canal nuevo: cada teléfono es una conexión propia del servidor. */
  const openChannel = (channel, account = '') => {
    if (remotes.has(channel)) return;
    const ws = new RelaySocket(WebSocket.OPEN);
    // `send` del servidor ya entrega JSON serializado: se envuelve tal cual.
    ws._send = (data) => sendRawTo(channel, data);
    ws._close = (code, reason) => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(
            JSON.stringify({
              v: RELAY_PROTOCOL,
              type: 'close',
              channel,
              code,
              reason: String(reason || '').slice(0, 100),
            }),
          );
        } catch {
          /* el relay limpia al caer */
        }
      }
      remotes.delete(channel);
    };
    const remote = {
      ws,
      ip: 'relay',
      secure: true,
      linkId: null,
      hello: false,
      alive: true,
      connectedAt: Date.now(),
      helloTimer: null,
      remote: true,
      channel,
      /** Cuenta con la que el relay ya autenticó este canal (si vino con `join`). */
      account: String(account || '').slice(0, 64),
    };
    remotes.set(channel, { remote, socket: ws });
    // El servidor arma el `conn` (su propio temporizador de hello, etc.).
    try {
      onRemoteOpen(remote);
    } catch (error) {
      logger('warn', `Atelier Field: el servidor rechazó el enlace remoto (${error?.message || error})`);
      closeChannel(channel, 'rechazado por el servidor');
      ws.emit('close');
      return;
    }
    // Le avisa al relay que el canal ya tiene dueño local; lo que el teléfono
    // haya mandado mientras tanto se entrega ahora, en orden.
    if (socket && socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ v: RELAY_PROTOCOL, type: 'channel-ready', channel }));
      } catch {
        /* el cierre lo maneja */
      }
    }
    logger('info', `Atelier Field: teléfono remoto conectado (canal ${channel}); hay ${remotes.size}`);
  };

  /** Entrega un frame del teléfono a su enlace, como un socket real. */
  const deliver = (channel, data) => {
    const entry = remotes.get(channel);
    if (!entry) return;
    try {
      entry.remote.ws.emit('message', data);
    } catch (error) {
      logger('warn', `Atelier Field: frame remoto inválido (${error?.message || error})`);
    }
  };

  /**
   * Conexión saliente. Es idempotente: llamarla dos veces no abre dos túneles.
   */
  async function connect() {
    if (!running || socket) return snapshot();
    const credential = accountToken || secret;
    if (!url || !credential) {
      lastError = 'falta configuración del relay';
      logger('warn', 'Atelier Field: relay sin URL o sin secreto; se usa solo la LAN');
      return snapshot();
    }
    let ws;
    try {
      // El secreto va en la cabecera, no en el query: no queda en logs de proxies.
      ws = new WebSocket(url, {
        headers: {
          authorization: `Bearer ${credential}`,
          'x-atelier-relay': String(RELAY_PROTOCOL),
        },
        maxPayload: MAX_FRAME_BYTES,
        handshakeTimeout: HELLO_TIMEOUT_MS,
      });
    } catch (error) {
      scheduleRetry(`no se pudo abrir: ${error?.message || error}`);
      return snapshot();
    }
    socket = ws;

    helloTimer = setTimeoutFn(() => {
      lastError = 'el relay no respondió';
      try {
        ws.close();
      } catch {
        /* ya cerrado */
      }
    }, HELLO_TIMEOUT_MS);
    helloTimer?.unref?.();

    ws.on('open', () => {
      try {
        // Con cuenta la sala la decide el relay a partir del token: el cliente
        // no puede elegir una sala ajena.
        ws.send(
          JSON.stringify({
            v: RELAY_PROTOCOL,
            type: 'register',
            role: 'host',
            room: accountToken ? undefined : room || undefined,
          }),
        );
      } catch {
        /* el cierre lo maneja */
      }
    });

    ws.on('message', (raw) => {
      if (raw.length > MAX_FRAME_BYTES) return;
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      // Los frames del teléfono ya vienen dentro de `frame`; los mensajes de
      // control del relay llevan `v`. No se mezclan.
      if (message.type !== 'frame' && message.v !== RELAY_PROTOCOL) return;

      if (message.type === 'registered') {
        // Confirmación del relay: ya hay ruta para los teléfonos.
        clearTimeoutFn(helloTimer);
        helloTimer = null;
        attempt = 0;
        lastError = '';
        connectedAt = Date.now();
        logger('info', 'Atelier Field: relay conectado; los teléfonos pueden vincularse desde cualquier red');
        return;
      }

      if (message.type === 'phone-joined') {
        const channel = String(message.channel || '').slice(0, 64);
        if (channel) openChannel(channel, message.account);
        return;
      }

      if (message.type === 'phone-left' || message.type === 'peer-gone') {
        const channel = String(message.channel || '').slice(0, 64);
        if (remotes.has(channel)) closeChannel(channel, 'el teléfono se desconectó');
        return;
      }

      if (message.type === 'error') {
        lastError = message.message || 'error del relay';
        logger('warn', `Atelier Field: el relay reporta ${lastError}`);
        return;
      }

      // Frames del teléfono: mismo formato que el WebSocket local.
      if (message.type === 'frame' && typeof message.data === 'string') {
        const channel = String(message.channel || '').slice(0, 64);
        if (channel && remotes.has(channel)) deliver(channel, message.data);
        return;
      }
    });

    ws.on('close', () => {
      socket = null;
      clearTimers();
      connectedAt = 0;
      const had = remotes.size;
      closeAll('se cerró la conexión con el relay');
      for (const channel of [...remotes.keys()]) remotes.delete(channel);
      if (running) scheduleRetry(had ? `se cortó con ${had} teléfono(s) conectado(s)` : 'conexión cerrada');
    });

    ws.on('error', (error) => {
      lastError = String(error?.message || error);
      // `close` llega después y se encarga del reintento.
    });

    return snapshot();
  }

  function start() {
    if (running) return snapshot();
    running = true;
    attempt = 0;
    void connect();
    return snapshot();
  }

  function stop(reason = 'servicio detenido') {
    running = false;
    clearTimers();
    closeAll(reason);
    if (socket) {
      try {
        socket.close(1000, 'servicio detenido');
      } catch {
        /* ya cerrado */
      }
      socket = null;
    }
    connectedAt = 0;
    return snapshot();
  }

  return {
    start,
    stop,
    status: snapshot,
    /** Teléfonos remotos activos, por canal. */
    get remotes() {
      return remotes;
    },
  };
}
