/**
 * ATELIER — la compuerta del WebSocket. **Lado del relay.**
 *
 * ## Por qué existe
 *
 * Para autenticar un WebSocket desde el navegador hay dos caminos, y ninguno es
 * perfecto:
 *
 *  - **ticket en la URL** (`?ticket=…`): el navegador puede mandarlo, pero la
 *    URL acaba en logs de acceso, `Referer` e historial.
 *  - **ticket en la primera trama**: no toca la URL, pero el socket ya está
 *    abierto antes de validar. Cualquiera puede abrir un socket y quedarse
 *    callado: consumo de memoria y de file descriptors sin credencial.
 *
 * La elección no tiene que ser binaria. Este módulo implementa **las dos vías
 * con la misma compuerta**, y el cliente elige. La compuerta es lo que importa:
 *
 *  - el socket nace **cerrado**: no hay estado de sesión, ni de sala, ni de
 *    cuenta hasta que el ticket se canjea;
 *  - **límite de tiempo** para presentarse (por defecto 5 s). Si no llega, se
 *    cierra con 4408. Un atacante no puede dejar sockets abiertos;
 *  - **límite de mensajes antes de autenticar** (por defecto 3). Aunque no
 *    pase el tiempo, no puede inundar: se cierra con 4401;
 *  - **ningún mensaje se procesa** hasta que `authenticate()` terminó con
 *    éxito. El buffer no es una cola: los mensajes pre-auth se descartan, no
 *    se guardan para «después validar»;
 *  - **un límite global de sockets pre-auth**. Si se llega, se cierra el más
 *    viejo. Sin esto, el tiempo límite no impide agotar los descriptores.
 *
 * ## Por qué el nonce
 *
 * En la vía «primera trama», el ticket viaja en la URL del handshake. Un
 * atacante que pueda leer esa URL (sniffer TLS en la misma máquina, proxy con
 * logs) puede conectarse antes que el cliente legítimo y quedarse con el
 * socket. Para frenarlo, el ticket viene con un **nonce de conexión** que el
 * relay generó: el cliente tiene que demostrarlo en la primera trama. Quien
 * ve la URL no ve el nonce, porque ese va cifrado hacia el servidor.
 *
 * Esto **acota** el ataque; no lo elimina (un atacante que además lea la
 * memoria del proceso lo tiene todo). Por eso el ticket sigue siendo de 30
 * segundos y de un solo uso.
 *
 * Este módulo no habla con sockets reales: recibe mensajes y devuelve
 * decisiones. Las pruebas simulan el socket para poder comprobar el cierre y
 * que no se filtre nada.
 */

/** Códigos de cierre. Son estables: el cliente decide qué hacer con cada uno. */
export const CLOSE = Object.freeze({
  /** No presentó ticket dentro del plazo. */
  TIMEOUT: 4408,
  /** Ticket inválido, vencido, reusado o de otra conexión. */
  UNAUTHORIZED: 4401,
  /** Demasiados mensajes antes de autenticarse. */
  FLOOD: 4409,
  /** El relay está a tope de conexiones sin autenticar; descarta la más vieja. */
  CAPACITY: 4429,
});

export const GATE_DEFAULTS = Object.freeze({
  /** Tiempo para presentar el ticket antes de cerrar. */
  authTimeoutMs: 5_000,
  /** Mensajes permitidos antes de autenticar (hello + un reintento). */
  maxPreAuthMessages: 3,
  /** Sockets sin autenticar que se toleran a la vez. */
  maxPending: 256,
});

/**
 * Abre una compuerta para un socket recién aceptado.
 *
 * @param {object} options
 * @param {object} options.store almacén de tickets (de `ticket.mjs`).
 * @param {(socketId: string) => void} [options.close] cierra el socket.
 * @param {number} [options.authTimeoutMs]
 * @param {number} [options.maxPreAuthMessages]
 * @param {() => number} [options.now]
 * @param {(event: string, data?: object) => void} [options.log] se llama con
 *   eventos, nunca con el contenido de los mensajes.
 */
export function openGate({
  store,
  socketId = '',
  close = () => {},
  authTimeoutMs = GATE_DEFAULTS.authTimeoutMs,
  maxPreAuthMessages = GATE_DEFAULTS.maxPreAuthMessages,
  now = Date.now,
  log = () => {},
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!store) throw new Error('la compuerta necesita el almacén de tickets');

  /** `null` hasta que se autentique: no hay sesión, ni sala, ni cuenta. */
  let identity = null;
  let closed = false;
  let closedReason = '';
  let preAuthMessages = 0;
  const openedAt = now();

  const closeWith = (code, reason) => {
    if (closed) return;
    closed = true;
    closedReason = reason;
    log('gate-close', { socketId, code, reason });
    close(socketId, code, reason);
  };

  const timer = setTimer(() => {
    if (!identity) closeWith(CLOSE.TIMEOUT, 'sin ticket a tiempo');
  }, authTimeoutMs);
  // No debe mantener vivo el proceso por sí solo.
  timer?.unref?.();

  /**
   * Canjea un ticket. Es la **única** forma de pasar de "socket abierto" a
   * "sesión". Devuelve el resultado o `null` si no se pudo.
   *
   * @param {string} ticketValue
   * @param {string} [connectionNonce] el nonce de la primera trama, si la vía
   *   es la de mensaje. En la vía URL el relay ya lo conoce: no hace falta.
   */
  function authenticate(ticketValue, connectionNonce) {
    if (closed) return null;
    if (identity) return null; // no se reautentica sobre una sesión abierta
    const record = store.redeem(ticketValue);
    if (!record) {
      closeWith(CLOSE.UNAUTHORIZED, 'ticket inválido');
      return null;
    }
    // El ticket puede exigir un nonce de conexión. Si lo exige y no coincide,
    // es un socket que no es el que pidió el ticket: no se acepta.
    if (record.connectionNonce && record.connectionNonce !== String(connectionNonce || '')) {
      closeWith(CLOSE.UNAUTHORIZED, 'nonce de conexión no coincide');
      return null;
    }
    clearTimer(timer);
    identity = {
      accountId: record.accountId,
      studioId: record.studioId,
      deviceId: record.deviceId,
      sessionId: record.sessionId,
    };
    log('gate-open', { socketId, studioId: record.studioId });
    return { ...identity };
  }

  /**
   * Procesa un mensaje del cliente. Antes de autenticar **no** devuelve el
   * mensaje: lo cuenta, lo descarta y, si corresponde, cierra.
   *
   * @returns {{ok: true, message: object} | {ok: false, reason: string}}
   */
  function handle(raw) {
    if (closed) return { ok: false, reason: 'cerrado' };
    if (identity) return { ok: true, message: raw };

    preAuthMessages += 1;
    if (preAuthMessages > maxPreAuthMessages) {
      closeWith(CLOSE.FLOOD, 'demasiados mensajes sin autenticar');
      return { ok: false, reason: 'flood' };
    }

    // Forma mínima de la primera trama. Cualquier otra cosa se descarta: no se
    // guarda "para más tarde" porque no hay nada que guardar sin identidad.
    const message = raw && typeof raw === 'object' ? raw : null;
    const ticket = message?.ticket;
    if (message?.type !== 'auth' || typeof ticket !== 'string') {
      return { ok: false, reason: 'sin credencial' };
    }
    const result = authenticate(ticket, message.connectionNonce);
    if (!result) return { ok: false, reason: 'ticket' };
    // El mensaje de `auth` **no** se reenvía al manejo normal: ya hizo su
    // trabajo y no debe llegar a la capa de sesiones.
    return { ok: false, reason: 'autenticado' };
  }

  return {
    handle,
    authenticate,
    /** Cierra desde fuera (el registro de capacidad). Acepta el código. */
    close: (code = 1000, reason = 'cierre') => closeWith(code, reason),
    get identity() {
      return identity ? { ...identity } : null;
    },
    get closed() {
      return closed;
    },
    get closedReason() {
      return closedReason;
    },
    get preAuthMessages() {
      return preAuthMessages;
    },
    get ageMs() {
      return now() - openedAt;
    },
  };
}

/**
 * Registro de las compuertas abiertas, para poder aplicar el límite de sockets
 * **sin autenticar**. Un socket que ya presentó ticket no ocupa cupo: el cupo
 * existe para que nadie agote descriptores abriendo sockets y callándose.
 */
export function createGateRegistry({ maxPending = GATE_DEFAULTS.maxPending, now = Date.now } = {}) {
  const gates = new Map(); // socketId → { gate, openedAt }
  let seq = 0;

  const pendingEntries = () => [...gates.entries()].filter(([, entry]) => !entry.gate.identity);

  /**
   * Registra una compuerta. Devuelve la lista de sockets que se cerraron para
   * hacer sitio (puede ser vacía).
   */
  function add(socketId, gate) {
    gates.set(socketId, { gate, openedAt: now(), seq: (seq += 1) });
    const pending = pendingEntries();
    if (pending.length <= maxPending) return [];
    // Se cierran los **más viejos** sin autenticar, no el que acaba de entrar:
    // así un atacante no puede expulsar a los clientes nuevos.
    const victims = pending
      .sort((a, b) => a[1].seq - b[1].seq)
      .slice(0, pending.length - maxPending);
    return victims.map(([id, entry]) => {
      entry.gate.close(CLOSE.CAPACITY, 'capacidad');
      gates.delete(id);
      return id;
    });
  }

  function remove(socketId) {
    gates.delete(socketId);
  }

  return {
    add,
    remove,
    get size() {
      return gates.size;
    },
    get pending() {
      return pendingEntries().length;
    },
    maxPending,
  };
}
