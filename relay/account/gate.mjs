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
 *  - **un límite global de sockets pre-auth**. Sin esto, el tiempo límite no
 *    impide agotar los descriptores. Ver «el tope no expulsa a los legítimos».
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
 * ## El orden importa: mirar, comprobar, y recién ahí canjear
 *
 * Si se canjeara primero y se comprobara el nonce después, **un nonce
 * equivocado quemaría un ticket válido**: el dueño lo vería fallar y el
 * atacante habría logrado una denegación de servicio con un mensaje. Por eso el
 * canje y la comprobación del nonce son **una sola operación**,
 * `store.redeemIfMatch(ticket, { connectionNonce })`: si el nonce no coincide,
 * el ticket **no se gasta**. Está probado en `tests/gate.test.mjs` («un nonce
 * equivocado no quema el ticket»).
 *
 * ## El tope de pendientes no expulsa a los legítimos
 *
 * Con un tope y la regla «cierro el más viejo», un atacante que abra sockets
 * puede llenar la cola y, en el próximo pedido de un cliente real, expulsar a
 * ese cliente si entró antes. La defensa es en tres capas:
 *
 *  1. **Cupo por origen**: cada IP tiene un máximo de pendientes. Un atacante
 *     desde una IP no puede llenar la cola global.
 *  2. **Al llegar al tope no se admite al nuevo** (cierre 4429) en vez de
 *     sacrificar a alguien que ya estaba: el que lleva más tiempo esperando es
 *     el que más probablemente sea legítimo.
 *  3. **Los viejos solo se reciclan a una edad mayor**: un pendiente que lleva
 *     más de 2× el tiempo de autenticación está muerto igual (su temporizador
 *     lo cerraría en el próximo tick); liberar ese cupo no perjudica a nadie.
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
  /** Sockets sin autenticar que se toleran a la vez en total. */
  maxPending: 256,
  /**
   * Sockets sin autenticar por origen (IP). Bajo a propósito: un cliente real
   * abre uno o dos (reintento), nunca ocho. Con 256 globales y 8 por IP hacen
   * falta ≥32 IPs para llenar la cola, en vez de una sola.
   */
  maxPendingPerOrigin: 8,
  /**
   * Edad a partir de la cual un pendiente se considera muerto y su cupo se
   * recicla. 2× el tiempo de autenticación: a los 5 s el temporizador de la
   * propia compuerta ya lo habría cerrado.
   */
  staleAfterMs: 10_000,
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
    const record = store.redeemIfMatch(ticketValue, { connectionNonce });
    if (!record) {
      // Distinguir «ticket no sirve» de «ticket sí, nonce no» solo sirve para
      // el log: el cliente recibe el mismo cierre en los dos casos, para no
      // confirmarle a un atacante que acertó con un ticket válido y falló el
      // nonce (eso le diría que su copia de la URL vale algo).
      const glimpse = store.peek?.(ticketValue);
      const reason = glimpse && record === null ? 'nonce de conexión no coincide' : 'ticket inválido';
      closeWith(CLOSE.UNAUTHORIZED, reason);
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
   * @returns {{ok: true, message: object} |
   *           {ok: false, reason: 'autenticado', identity: object} |
   *           {ok: false, reason: string}}
   *   La rama 'autenticado' lleva la identidad **solo para que el servidor pueda
   *   confirmarla**; no es un mensaje para reenviar al cliente y no sale de acá
   *   hacia la red sin que el servidor lo decida.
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
    // La vía mensaje **siempre** comprueba el nonce, y un nonce ausente es un
    // nonce vacío, no un «no comprobar»: si se pasara `undefined`, un atacante
    // que solo leyó la URL podría abrir el socket omitiendo el campo. El
    // `undefined` (= no comprobar) queda reservado a la vía URL, donde el
    // relay generó el nonce para ese mismo socket y no hay nada que el cliente
    // pueda falsear.
    const result = authenticate(ticket, String(message.connectionNonce ?? ''));
    if (!result) return { ok: false, reason: 'ticket' };
    // El mensaje de `auth` **no** se reenvía al manejo normal: ya hizo su
    // trabajo y no debe llegar a la capa de sesiones. La identidad va en el
    // resultado para que el servidor pueda contestar `authenticated` sin volver
    // a consultar el almacén.
    return { ok: false, reason: 'autenticado', identity: { ...identity } };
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
 * Registro de las compuertas abiertas, con **cupo por origen**.
 *
 * El cupo existe para que nadie agote descriptores abriendo sockets y
 * callándose. Un socket que ya presentó ticket no ocupa cupo: ya pagó su
 * credencial.
 *
 * La regla de capacidad (y por qué **no** es «cierro el más viejo»):
 *
 *  - si la IP del socket nuevo ya llenó **su** cupo → se rechaza **ese**
 *    socket, con 4429. Un atacante desde una IP se topa con su propio techo y
 *    no puede tocar a nadie más;
 *  - si el total llegó al tope → se rechaza **el nuevo**. Cerrar a uno que ya
 *    estaba sería dejar que un atacante elija a quién expulsar: si abre un
 *    socket justo antes que el cliente legítimo, el legítimo es el «más
 *    nuevo» y se llevaría el cierre. Rechazar al que llega es peor para el
 *    atacante (gasta su cupo sin lograr nada) y no le quita el lugar a nadie
 *    que ya estaba esperando;
 *  - la **única** excepción es un pendiente que ya está muerto por edad
 *    (`staleAfterMs`, por defecto 2× el tiempo de autenticación). Ese socket
 *    iba a cerrarse igual en el próximo tick de su temporizador; reciclar su
 *    cupo no perjudica a un cliente real, y evita que el relay se quede
 *    bloqueado si algún temporizador no disparó.
 *
 * `add()` devuelve `{ closed: [...] }` con los sockets que se cerraron; el
 * socket nuevo, si no entra, **no** queda registrado (el llamador lo cierra).
 */
export function createGateRegistry({
  maxPending = GATE_DEFAULTS.maxPending,
  maxPendingPerOrigin = GATE_DEFAULTS.maxPendingPerOrigin,
  staleAfterMs = GATE_DEFAULTS.staleAfterMs,
  now = Date.now,
} = {}) {
  if (!(maxPending > 0)) throw new Error('maxPending debe ser positivo');
  if (!(maxPendingPerOrigin > 0)) throw new Error('maxPendingPerOrigin debe ser positivo');

  const gates = new Map(); // socketId → { gate, openedAt, origin, seq }
  let seq = 0;

  const pending = () => [...gates.entries()].filter(([, entry]) => !entry.gate.identity);
  const countByOrigin = (origin) => {
    let n = 0;
    for (const [, entry] of gates) {
      if (!entry.gate.identity && entry.origin === origin) n += 1;
    }
    return n;
  };

  /**
   * Registra una compuerta.
   *
   * @param {string} socketId
   * @param {object} gate
   * @param {{origin?: string}} [meta] origen del socket (IP, o lo que use el
   *   transporte). Sin origen, el socket cuenta contra el cupo global pero no
   *   contra el de ninguna IP.
   * @returns {{closed: string[], accepted: boolean}}
   */
  function add(socketId, gate, { origin = '' } = {}) {
    const key = String(origin || '');

    // 1) Cupo por origen: el atacante se topa con su propio techo.
    if (key && countByOrigin(key) >= maxPendingPerOrigin) {
      return { accepted: false, closed: [], reason: 'cupo del origen' };
    }

    // 2) Tope global: se rechaza el nuevo, no se sacrifica a los que esperan.
    const current = pending();
    if (current.length >= maxPending) {
      const stale = current.filter(([, entry]) => now() - entry.openedAt > staleAfterMs);
      if (stale.length === 0) {
        return { accepted: false, closed: [], reason: 'sin capacidad' };
      }
      // Solo se reciclan los que ya están muertos por edad. Es un acto de
      // saneamiento, no una política de desalojo.
      const closed = [];
      for (const [id, entry] of stale.sort((a, b) => a[1].seq - b[1].seq)) {
        entry.gate.close(CLOSE.CAPACITY, 'capacidad');
        gates.delete(id);
        closed.push(id);
      }
      // Aun así, si después de limpiar sigue lleno, no entra.
      if (pending().length >= maxPending) {
        return { accepted: false, closed, reason: 'sin capacidad' };
      }
      gates.set(socketId, { gate, openedAt: now(), origin: key, seq: (seq += 1) });
      return { accepted: true, closed };
    }

    gates.set(socketId, { gate, openedAt: now(), origin: key, seq: (seq += 1) });
    return { accepted: true, closed: [] };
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
      return pending().length;
    },
    pendingFor(origin) {
      return countByOrigin(String(origin || ''));
    },
    maxPending,
    maxPendingPerOrigin,
  };
}
