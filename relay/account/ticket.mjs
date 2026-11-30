/**
 * ATELIER — ticket de conexión para WebSocket.
 *
 * ## El problema que resuelve
 *
 * La API `WebSocket` del navegador (y la de React Native / el WebView de
 * Field) **no permite mandar cabeceras**: el constructor solo acepta la URL y
 * los subprotocolos. Es lo que corrigió la reseña del contrato: mandar
 * `Authorization` "en la cabecera del WebSocket" desde Field es imposible.
 *
 * Las alternativas y qué se hace con cada una:
 *
 *  - **Token en la URL (`?token=…`)**: termina en logs de acceso, en el
 *    `Referer`, en el historial y en las capturas del proxy. **Descartado.**
 *  - **Ticket en la primera trama** — *la vía principal*: el socket se abre sin
 *    credencial, el cliente manda `{type:'auth', ticket, connectionNonce}` como
 *    primer mensaje, y el relay **no procesa nada más** hasta validarlo (la
 *    compuerta de `gate.mjs`: 5 s, 3 mensajes, y los pre-auth se descartan).
 *    Costo: un socket anónimo existe durante esos milisegundos. Es el
 *    intercambio que elegimos.
 *  - **Ticket en la URL (`?ticket=…`)** — *se conserva por compatibilidad*, con
 *    `redactTicket` y 30 s de vida. No es la vía de Field ni la de Studio si
 *    pueden usar la primera trama. Queda como plan B para un cliente que no
 *    pueda mandar el primer mensaje (un navegador muy viejo, un proxy que
 *    bufferice el frames). Cualquier cliente nuevo usa la primera trama.
 *  - **Subprotocolo (`new WebSocket(url, ['bearer', token])`)**: el token viaja
 *    en `Sec-WebSocket-Protocol`, que sí queda en logs y en errores de algunos
 *    proxies, y varios servidores lo reflejan de vuelta por diseño. Descartado.
 *
 * ## La solución: ticket de corta duración y un solo uso
 *
 * 1. El cliente tiene un **access token** de InfiniHon (lo obtuvo con PKCE).
 * 2. Lo canjea por un **ticket** en el endpoint del relay, con el access token
 *    en la cabecera `Authorization` — una petición HTTP normal, donde sí se
 *    permiten cabeceras y `fetch` no la escribe en ningún log.
 * 3. El relay valida el access token (firma, `iss`, `aud`, `exp`) y emite un
 *    ticket opaco: 32 bytes aleatorios, **30 segundos** de vida, un solo uso,
 *    atado a la cuenta, al Studio **y a la sesión del servicio**.
 * 4. El cliente abre el WebSocket **sin ticket en la URL** y manda el ticket en
 *    la primera trama. La URL no lleva nada reutilizable ni identificable.
 * 5. El relay canjea el ticket (lo borra atómicamente), comprueba el nonce y
 *    recién entonces el socket tiene cuenta y Studio.
 *
 * Este módulo es la parte pura: genera, guarda y canjea tickets en memoria. La
 * emisión (que exige validar el access token) y el handshake están en el
 * servidor; acá no hay red ni endpoints.

 * ## Por qué no se usa el ID token
 *
 * El ID token dice *quién es el usuario* para el cliente que lo pidió (`aud` =
 * `client_id`). El relay no es ese cliente: es un servicio distinto. Lo que el
 * relay necesita es un token que lo autorice **a él**, y eso es el access token
 * con `aud: 'authenticated'` y el `client_id` de la app de Atelier. Aceptar el
 * ID token en el relay daría a cualquier app a la que el usuario le haya dado
 * login un pase directo a los Studios. Se rechaza por audiencia y por tipo (ver
 * `relay/account/verify.mjs`, que es el que valida el relay).
 *
 * ## Permisos: los pone el servicio, no el token
 *
 * **No hay scopes personalizados.** InfiniHon (Supabase Auth) solo admite los
 * scopes estándar de OIDC (`openid`, `email`, `profile`, …). Qué Studios ve una
 * cuenta y quién puede escribir en ellos lo decide **el servicio Atelier**, con
 * sus propias tablas, y se refleja en el ticket. Por eso acá no se busca un
 * `scope: 'studio:<id>'` en el token: no existe y no depende del proveedor.
 */

import crypto from 'node:crypto';

export const TICKET_BYTES = 32;
export const TICKET_TTL_MS = 30_000;
/**
 * **El nonce es obligatorio.** Un ticket sin `connectionNonce` no se emite.
 *
 * No es una preferencia de estilo: el ticket viaja en la URL del handshake en
 * las dos vías (en la principal solo sirve para pedir el `auth`). Si el ticket
 * no exige nonce, quien lea esa URL puede abrir el socket antes que su dueño, y
 * el nonce era justamente la defensa contra eso. Emitir tickets sin nonce es
 * abrir un agujero por configción.
 *
 * `allowMissingNonce` existe **solo** para la vía URL de compatibilidad, que va
 * desactivada por defecto y hay que pedirla explícitamente. Con `false` (lo
 * normal), `issue()` lanza si le falta el nonce.
 */
export const NONCE_REQUIRED = true;
/** Largo del nonce en caracteres base64url (24 bytes → 32 caracteres). */
export const NONCE_LENGTH = 32;
/** Un nonce solo puede ser base64url de ese largo: nada de cadenas inventadas. */
export const NONCE_PATTERN = /^[A-Za-z0-9_-]{32}$/;
/** Tope de cambios de ticket por sesión: más que eso es un bucle, no un fallo. */
export const MAX_TICKET_MINTS_PER_SESSION = 10;

/** Ticket opaco: base64url de 32 bytes (43 caracteres), sin estructura legible. */
export function createTicketValue() {
  return crypto.randomBytes(TICKET_BYTES).toString('base64url');
}

/** Nonce de conexión: lo genera el relay y vuelve en la primera trama. */
export function createConnectionNonce() {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * Almacén de tickets de un solo uso.
 *
 * En memoria a propósito: un ticket que sobrevive a un reinicio del relay ya no
 * es de "un solo uso" en el sentido que importa (alguien pudo copiarlo), y 30
 * segundos no justifican persistencia. Si el relay se reinicia, Field pide otro.
 */
export function createTicketStore({ ttlMs = TICKET_TTL_MS, now = Date.now } = {}) {
  const tickets = new Map();
  /** Vida de una sesión del servicio: si se cae el socket, se reconecta dentro. */
  const SESSION_TTL_MS = 60 * 60_000;

  const purge = () => {
    const current = now();
    for (const [value, record] of tickets) {
      if (record.expiresAt <= current) tickets.delete(value);
    }
  };

  /**
   * Emite un ticket para una cuenta y un Studio ya autorizados por el llamador.
   * El llamador (el relay) es quien validó el access token: acá no se aceptan
   * tokens, solo datos ya verificados.
   */
  function issue({
    accountId,
    studioId,
    deviceId = '',
    kind = 'phone',
    sessionId = '',
    connectionNonce = '',
    /** Solo para la vía URL de compatibilidad (apagada por defecto). */
    allowMissingNonce = !NONCE_REQUIRED,
  } = {}) {
    if (!accountId || !studioId) throw new Error('ticket sin cuenta o sin Studio');
    const nonce = String(connectionNonce || '');
    if (NONCE_REQUIRED && !allowMissingNonce) {
      if (!nonce) throw new Error('ticket sin connectionNonce: el nonce es obligatorio');
      if (!NONCE_PATTERN.test(nonce)) {
        throw new Error('connectionNonce con forma inválida: se esperan 32 caracteres base64url');
      }
    }
    purge();
    const value = createTicketValue();
    tickets.set(value, {
      accountId: String(accountId),
      studioId: String(studioId),
      deviceId: String(deviceId),
      kind,
      // Sesión del servicio Atelier a la que se ata el ticket. Si viene, el
      // ticket solo puede abrir una conexión de ESAS sesiones.
      sessionId: String(sessionId),
      // Nonce que viajará en la **primera trama** del WebSocket. Sin él, quien
      // pueda leer la URL (un sniffer TLS local) podría abrir el socket antes
      // que el cliente legítimo. Con él, ese atacante ve la URL pero no la
      // primera trama, que va cifrada hacia el servidor.
      connectionNonce: nonce,
      /** Si el ticket exige nonce. Un ticket sin nonce no se emite salvo vía URL. */
      requiresNonce: Boolean(nonce),
      expiresAt: now() + ttlMs,
      used: false,
    });
    return { ticket: value, expiresIn: Math.floor(ttlMs / 1000) };
  }

  /**
   * Mide la longitud en tiempo constante y compara. Un `===` sobre el nonce
   * filtra por temporización cuántos caracteres acertó el atacante; con 32
   * caracteres aleatorios la ventana real es diminuta, pero el costo de hacerlo
   * bien es cero.
   */
  function safeEqual(a, b) {
    const left = Buffer.from(String(a || ''), 'utf8');
    const right = Buffer.from(String(b || ''), 'utf8');
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
  }

  /**
   * Mira un ticket **sin consumirlo**. Existe para que la compuerta pueda
   * comprobar el nonce *antes* de gastar el ticket: si lo gastara primero, un
   * atacante que leyera la URL del handshake podría quemar el ticket del
   * cliente legítimo mandando un nonce equivocado. Es un ataque de denegación
   * barato, y se evita separando mirar de canjear.
   *
   * La comprobación atómica vive en `redeemIfMatch`: `peek` + `redeem` por
   * separado tiene una carrera (entre los dos pasos otro socket podría
   * canjearlo). Nada que llame a `peek` debe consumir después; se usa `peek`
   * solo para descartar rápido, y `redeemIfMatch` para la decisión real.
   *
   * Devuelve `null` si no existe o venció. Un ticket vencido **no** se borra
   * acá: lo hace `purge`.
   */
  function peek(value, { connectionNonce } = {}) {
    if (typeof value !== 'string' || !value) return null;
    const record = tickets.get(value);
    if (!record || record.expiresAt <= now()) return null;
    // Si el llamador pide comprobar el nonce, se comprueba acá: el ticket
    // sigue vivo y utilizable cuando el nonce no coincide.
    if (connectionNonce !== undefined && record.connectionNonce && !safeEqual(record.connectionNonce, connectionNonce)) {
      return null;
    }
    return {
      accountId: record.accountId,
      studioId: record.studioId,
      deviceId: record.deviceId,
      kind: record.kind,
      sessionId: record.sessionId,
    };
  }

  /**
   * Comprobación y consumo **atómicos**: devuelve el registro solo si el ticket
   * existe, no venció, ni se usó, **y** cumple la condición. Si la condición
   * falla, el ticket **no se gasta**.
   *
   * `connectionNonce` es la condición que importa: si el ticket exige un nonce
   * y no coincide, se devuelve `null` y el ticket sigue disponible para su
   * dueño. Un `undefined` significa «no comprobar el nonce» (lo usa la vía URL,
   * donde el relay ya conoce el nonce porque lo generó para ese socket).
   *
   * Todo ocurre en una sola vuelta del bucle de eventos de Node: entre la
   * lectura y el borrado no puede intercalarse otro socket, así que no hay
   * ventana de doble canje ni de nonce malo que queme un ticket válido.
   */
  function redeemIfMatch(value, { connectionNonce } = {}) {
    if (typeof value !== 'string' || !value) return null;
    const record = tickets.get(value);
    if (!record) return null;
    if (record.used || record.expiresAt <= now()) {
      // Vencido o ya usado: se borra y no hay nada que devolver. Un ticket
      // vencido no debe quedar en memoria esperando un reloj que ya pasó.
      tickets.delete(value);
      return null;
    }
    if (connectionNonce !== undefined && record.connectionNonce && !safeEqual(record.connectionNonce, connectionNonce)) {
      // Nonce incorrecto: **no** se borra. El ticket legítimo sigue valiendo.
      return null;
    }
    record.used = true;
    tickets.delete(value);
    return {
      accountId: record.accountId,
      studioId: record.studioId,
      deviceId: record.deviceId,
      kind: record.kind,
      sessionId: record.sessionId,
      connectionNonce: record.connectionNonce,
    };
  }

  /**
   * Canjea un ticket. Devuelve `null` si no existe, venció o ya se usó. El
   * borrado es inmediato: no hay ventana para reusarlo ni siquiera en la misma
   * petición.
   *
   * Sin condición de nonce: esta es la forma histórica y la que usa la vía URL.
   * Para la vía primera trama se usa `redeemIfMatch`, que no gasta el ticket si
   * el nonce no coincide.
   */
  function redeem(value) {
    return redeemIfMatch(value);
  }

  /**
   * Sesión del **servicio Atelier** (no de InfiniHon). Nace de un access token
   * ya validado y vive en el relay; es lo que se ata a los tickets. Los
   * mensajes del WebSocket llevan su `sessionId`, así que un ticket robado no
   * sirve para escribir en otra sesión.
   */
  const sessions = new Map();

  function openSession({ accountId, deviceId = '', kind = 'phone', ttlMs: sessionTtl = SESSION_TTL_MS } = {}) {
    if (!accountId) throw new Error('sesión sin cuenta');
    const sessionId = crypto.randomBytes(24).toString('base64url');
    sessions.set(sessionId, {
      accountId: String(accountId),
      deviceId: String(deviceId),
      kind,
      expiresAt: now() + sessionTtl,
      mintedTickets: 0,
    });
    return { sessionId, expiresIn: Math.floor(sessionTtl / 1000) };
  }

  /** Devuelve la sesión si existe y está viva; `null` si no. */
  function getSession(sessionId) {
    const session = sessions.get(String(sessionId || ''));
    if (!session) return null;
    if (session.expiresAt <= now()) {
      sessions.delete(sessionId);
      return null;
    }
    return { sessionId, accountId: session.accountId, deviceId: session.deviceId, kind: session.kind };
  }

  /**
   * Emite un ticket ligado a una sesión existente. `null` si la sesión no
   * existe, venció o ya gastó su cupo de cambios de ticket (un bucle de
   * reconexión no debe convertirse en un grifo de tickets).
   */
  function issueForSession(sessionId, { studioId = '', connectionNonce = '' } = {}) {
    if (!studioId) throw new Error('el ticket necesita el Studio al que se conecta');
    const session = sessions.get(String(sessionId || ''));
    if (!session || session.expiresAt <= now()) return null;
    if (session.mintedTickets >= MAX_TICKET_MINTS_PER_SESSION) return null;
    session.mintedTickets += 1;
    return issue({
      studioId,
      accountId: session.accountId,
      deviceId: session.deviceId,
      kind: session.kind,
      sessionId,
      connectionNonce,
    });
  }

  function closeSession(sessionId) {
    sessions.delete(String(sessionId || ''));
  }

  function sessionCount() {
    const current = now();
    for (const [id, session] of sessions) {
      if (session.expiresAt <= current) sessions.delete(id);
    }
    return sessions.size;
  }

  /** Solo para pruebas y diagnóstico: cuántos tickets vivos hay. */
  function size() {
    purge();
    return tickets.size;
  }

  return {
    issue,
    peek,
    redeem,
    redeemIfMatch,
    size,
    openSession,
    getSession,
    issueForSession,
    closeSession,
    sessionCount,
  };
}

/**
 * De dónde saca el relay el ticket en una petición de upgrade.
 *
 * **Plan B, no el camino normal.** El camino normal es: el socket se abre con
 * la URL limpia y el ticket llega en la primera trama (`gate.mjs`). Un socket
 * que llega sin ticket en la URL **no se rechaza**: entra con la compuerta
 * cerrada hasta que mande el `auth`.
 *
 * Esta función existe solo para los clientes que no pueden mandar el primer
 * mensaje (o para depurar). Debe usarse con una bandera de configuración que
 * **no** esté activada por defecto, y con la URL redactada en todos los logs.
 *
 * Cuando se usa, solo la query y la cabecera: el resto de los parámetros se
 * ignoran. Un cliente no puede «colar» una cuenta o un Studio por la URL; esos
 * datos salen del ticket, no de lo que mande el socket.
 *
 * Y `decodeURIComponent` va dentro de `try`: un `%` suelto en la URL no debe
 * tirar el upgrade con una excepción justo cuando hay que aceptar o rechazar.
 */
export function ticketFromUpgrade({ url = '', headers = {} } = {}) {
  try {
    const parsed = new URL(url, 'http://127.0.0.1');
    const fromQuery = parsed.searchParams.get('ticket');
    // Un ticket válido es base64url: 43 caracteres, sin `%` ni espacios.
    if (fromQuery && /^[A-Za-z0-9_-]{20,64}$/.test(fromQuery)) {
      return { value: fromQuery, source: 'query' };
    }
  } catch {
    /* URL rara: se sigue con la cabecera */
  }
  // Cabecera: solo la puede mandar un cliente nativo (Electron, Node). El
  // navegador no puede, y `Sec-WebSocket-Protocol` se descartó por filtrarse
  // en logs y en errores de proxies.
  const header = headers['x-atelier-ticket'];
  if (typeof header === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(header)) {
    return { value: header, source: 'header' };
  }
  return { value: '', source: '' };
}

/**
 * Oculta credenciales antes de registrar algo en un log.
 *
 * No alcanza con limpiar URLs: un cuerpo `application/x-www-form-urlencoded`
 * (`code=…&code_verifier=…`), un `Bearer` en una cabecera y un JSON de error de
 * un proveedor también llevan secretos. Esta función es la que se aplica a
 * **todo** lo que se loguee, y es mejor que sobre a que falte: un log es
 * permanente y no hay forma de pedirle un token de vuelta.
 */
export function redactTicket(text = '') {
  return String(text)
    // Pares clave=valor típicos de query strings y formularios.
    .replace(/(^|[?&;\s])(ticket|code|code_verifier|code_challenge|token|access_token|refresh_token|id_token|client_secret|password|state|nonce)=[^&;\s"']*/gi, '$1$2=[redactado]')
    // Cabeceras de autorización y de ticket.
    .replace(/(authorization:\s*)(bearer|basic)\s+[^\s,]+/gi, '$1$2 [redactado]')
    .replace(/\b(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[jwt-redactado]')
    .replace(/(x-atelier-ticket:\s*)[^\s,]+/gi, '$1[redactado]');
}
