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

/** Ticket opaco: base64url de 32 bytes (43 caracteres), sin estructura legible. */
export function createTicketValue() {
  return crypto.randomBytes(TICKET_BYTES).toString('base64url');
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
  function issue({ accountId, studioId, deviceId = '', kind = 'phone' } = {}) {
    if (!accountId || !studioId) throw new Error('ticket sin cuenta o sin Studio');
    purge();
    const value = createTicketValue();
    tickets.set(value, {
      accountId: String(accountId),
      studioId: String(studioId),
      deviceId: String(deviceId),
      kind,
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
    if (!record) return null;
    tickets.delete(value);
    if (record.used || record.expiresAt <= now()) return null;
    return {
      accountId: record.accountId,
      studioId: record.studioId,
      deviceId: record.deviceId,
      kind: record.kind,
    };
  }

  /** Solo para pruebas y diagnóstico: cuántos tickets vivos hay. */
  function size() {
    purge();
    return tickets.size;
  }

  return { issue, redeem, size };
}

/**
 * De dónde saca el relay el ticket en una petición de upgrade.
 *
 * Se prioriza la query (`?ticket=`) porque es lo único que el navegador puede
 * mandar. La cabecera se acepta para clientes nativos y pruebas, pero no es la
 * vía de Field.
 */
export function ticketFromUpgrade({ url = '', headers = {} } = {}) {
  try {
    const parsed = new URL(url, 'http://127.0.0.1');
    const fromQuery = parsed.searchParams.get('ticket');
    if (fromQuery) return { value: fromQuery, source: 'query' };
  } catch {
    /* URL rara: se sigue con la cabecera */
  }
  const header = headers['x-atelier-ticket'];
  if (typeof header === 'string' && header) return { value: header, source: 'header' };
  return { value: '', source: '' };
}

/**
 * Oculta el ticket de una URL antes de registrarla en un log. Cualquier cosa
 * que se loguee pasa por acá; el ticket es de un solo uso, pero un log es
 * permanente y no hay razón para conservarlo.
 */
export function redactTicket(url = '') {
  return String(url)
    .replace(/([?&]ticket=)[^&\s]*/gi, '$1[redactado]')
    .replace(/([?&]code=)[^&\s]*/gi, '$1[redactado]')
    .replace(/([?&]token=)[^&\s]*/gi, '$1[redactado]');
}
