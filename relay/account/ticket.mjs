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
 * Las alternativas habituales y por qué se descartan:
 *
 *  - **Token en la URL (`?token=…`)**: termina en logs de acceso, en el
 *    `Referer`, en el historial y en las capturas del proxy. Nunca.
 *  - **Token en el primer mensaje**: el socket ya se abrió. En el relay hay que
 *    aceptar la conexión antes de saber quién es, mantenerla abierta sin
 *    autenticar y poner un temporizador de "autenticá o te cierro". Se puede,
 *    pero cualquier error ahí es una conexión anónima viva.
 *  - **Subprotocolo (`new WebSocket(url, ['bearer', token])`)**: el token viaja
 *    en una cabecera (`Sec-WebSocket-Protocol`) que sí queda en los logs y en
 *    los errores de algunos proxies; además los servidores lo reflejan de
 *    vuelta por diseño y no todos respetan el largo.
 *
 * ## La solución: ticket de corta duración y un solo uso
 *
 * 1. Field tiene un **access token** de InfiniHon (lo obtuvo con PKCE).
 * 2. Lo canjea por un **ticket** en `POST /ticket` del relay, con el access
 *    token en la cabecera `Authorization` — una petición HTTP normal, donde sí
 *    se permiten cabeceras y `fetch` no la escribe en ningún log.
 * 3. El relay valida el access token (firma, `iss`, `aud`, `exp`, `scope`) y
 *    emite un ticket opaco: 32 bytes aleatorios, **30 segundos** de vida, un
 *    solo uso, atado a la cuenta y al Studio.
 * 4. Field abre `wss://…/ws?ticket=<ticket>`. El ticket en la URL es aceptable
 *    *porque deja de ser un secreto reutilizable*: quien lo lea cinco minutos
 *    después no puede hacer nada, y si lo usa primero, el dueño lo ve fallar.
 *    Aun así el relay no lo registra en logs.
 * 5. El relay canjea el ticket (lo borra atómicamente), deriva cuenta y
 *    Studio, y recién entonces completa el handshake del WebSocket.
 *
 * Este módulo es la parte pura: genera, guarda y canjea tickets en memoria. La
 * emisión (que exige validar el access token) y el handshake están en el
 * servidor; acá no hay red ni endpoints.
 *
 * ## Por qué no se usa el ID token
 *
 * El ID token dice *quién es el usuario* para el cliente que lo pidió (`aud` =
 * `client_id`). El relay no es ese cliente: es un servicio distinto. Lo que el
 * relay necesita es un token que lo autorice **a él**, y eso es el access
 * token con `aud: 'authenticated'` y el `scope` del Studio. Aceptar el ID token
 * en el relay daría a cualquier app a la que el usuario le haya dado login un
 * pase directo a los Studios. Se rechaza por audiencia y por tipo (ver
 * `verifyJwt({ kind: 'access' })` en `oidc.mjs`).
 */

import crypto from 'node:crypto';

export const TICKET_BYTES = 32;
export const TICKET_TTL_MS = 30_000;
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
  function issue({ accountId, studioId, deviceId = '', kind = 'phone', sessionId = '', connectionNonce = '' } = {}) {
    if (!accountId || !studioId) throw new Error('ticket sin cuenta o sin Studio');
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
      connectionNonce: String(connectionNonce),
      expiresAt: now() + ttlMs,
      used: false,
    });
    return { ticket: value, expiresIn: Math.floor(ttlMs / 1000) };
  }

  /**
   * Canjea un ticket. Devuelve `null` si no existe, venció o ya se usó. El
   * borrado es inmediato: no hay ventana para reusarlo ni siquiera en la misma
   * petición.
   */
  function redeem(value) {
    if (typeof value !== 'string' || !value) return null;
    const record = tickets.get(value);
    // Se borra incluso si venció: así una copia del ticket no gana por
    // reintentar después (el registro ya no existe).
    if (!record) return null;
    tickets.delete(value);
    if (record.used || record.expiresAt <= now()) return null;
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

  return { issue, redeem, size, openSession, getSession, issueForSession, closeSession, sessionCount };
}

/**
 * De dónde saca el relay el ticket en una petición de upgrade.
 *
 * Se prioriza la query (`?ticket=`) porque es lo único que el navegador puede
 * mandar. La cabecera se acepta para clientes nativos (Atelier Studio) y para
 * pruebas, pero no es la vía de Field.
 *
 * Dos detalles que importan y no son obvios:
 *
 *  - **Solo la query**: el resto de los parámetros se ignoran. Un cliente no
 *    puede "colar" una cuenta o un Studio por la URL; esos datos salen del
 *    ticket, no de lo que mande el socket.
 *  - **`decodeURIComponent` seguro**: un `%` suelto en la URL no debe tirar el
 *    upgrade con una excepción justo cuando hay que aceptar o rechazar.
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
