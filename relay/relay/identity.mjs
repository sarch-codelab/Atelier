/**
 * ATELIER — la compuerta de cuentas dentro del relay real.
 *
 * Envuelve `relay/account/*` para que `scripts/relay-server.mjs` pueda usarlo
 * **sin duplicar lógica y sin cambiar nada cuando la bandera está apagada**.
 *
 * ## La bandera
 *
 * `ATELIER_ACCOUNT_GATE=1` (o `--account-gate`) enciende la compuerta. Por
 * defecto está **apagada**: el relay se comporta exactamente como antes
 * (instalaciones con token propio, teléfonos que entran al primer mensaje).
 *
 * ## Qué cambia al encenderla
 *
 * Solo los sockets que **presentan un ticket** cambian de camino:
 *
 *  - un socket que llega con `?ticket=…` en la URL o con `x-atelier-ticket`
 *    entra en la compuerta y no puede hablar hasta canjearlo;
 *  - un socket que **no** trae ticket sigue el camino de siempre. Esto es
 *    deliberado: **Field todavía no manda la trama `auth`**, y si la compuerta
 *    se aplicara a todos, encender la bandera dejaría a Field afuera. La
 *    bandera enciende el camino nuevo, no apaga el viejo.
 *
 * Cuando Field implemente `auth`, el paso siguiente es un modo `strict` que
 * exija ticket a todos los sockets de teléfono. Ese modo **no** está aquí
 * todavía, y no se activa hasta que Field esté listo.
 *
 * ## Cómo entra un socket a la vía principal
 *
 * Con `/account` en la ruta. `GET /account` es «este socket habla el protocolo
 * de cuentas y manda `auth` como primera trama». No lleva ningún secreto en la
 * URL, no es adivinable como credencial y separa los dos protocolos sin
 * ambigüedad:
 *
 *   - `/signal` o `/relay` → camino de siempre (Field hoy);
 *   - `/account` → compuerta; nada se procesa hasta el `auth`.
 *
 * Sin esta separación, encender la bandera habría que aplicarla a **todos** los
 * sockets de teléfono, y Field —que no manda `auth`— quedaría afuera. Con la
 * ruta, la bandera enciende el camino nuevo y el viejo sigue intacto. El modo
 * `strict` (que apaga el camino viejo) es un paso posterior y explícito.
 *
 * ## La vía URL
 *
 * `ATELIER_ACCOUNT_URL_TICKET=1` habilita leer el ticket de la URL del
 * handshake. Va **apagada por defecto** y es incompatible con la política del
 * nonce: un ticket leído de la URL no puede demostrar que quien lo presenta es
 * quien lo pidió. Solo existe para depurar y para un cliente que no pueda
 * mandar la primera trama; queda registrada su uso.
 */

import { resolveClientIp } from '../account/client-ip.mjs';
import { CLOSE, createGateRegistry, openGate } from '../account/gate.mjs';
import { createConnectionNonce, createTicketStore, ticketFromUpgrade } from '../account/ticket.mjs';

/**
 * Prepara el subsistema de cuentas.
 *
 * @param {object} options
 * @param {boolean} [options.enabled] la bandera principal.
 * @param {boolean} [options.urlTicket] permite el ticket en la URL (plan B).
 * @param {string[]} [options.trustedProxies] IPs/CIDR de proxies de confianza.
 * @param {(level: string, message: string) => void} [options.log]
 * @param {object} [options.ticketStore] inyectable para pruebas.
 * @param {object} [options.registry] inyectable para pruebas.
 */
export function createIdentitySurface({
  enabled = false,
  urlTicket = false,
  trustedProxies = [],
  log = () => {},
  /** `(socketId, code, reason) => void`: cierra el socket real. */
  onKick = () => {},
  /** Ruta del protocolo de cuentas. */
  accountPath = '/account',
  ticketStore = createTicketStore(),
  registry = createGateRegistry(),
} = {}) {
  /** Sockets con compuerta abierta, por id de socket. */
  const gates = new Map();

  const clientIp = (req) =>
    resolveClientIp({
      remoteAddress: req?.socket?.remoteAddress || '',
      forwardedFor: req?.headers?.['x-forwarded-for'] || '',
      trustedProxies,
    });

  /**
   * Busca un ticket en la petición de upgrade. Solo si la vía URL está
   * habilitada: con la bandera apagada, `?ticket=` es un parámetro más y se
   * ignora, igual que hoy.
   */
  const ticketFromRequest = (req) => {
    if (!urlTicket) return { value: '', source: '' };
    return ticketFromUpgrade({ url: req?.url || '', headers: req?.headers || {} });
  };

  /** ¿La ruta de esta petición es la del protocolo de cuentas? */
  const wantsAccountGate = (req) => {
    try {
      return new URL(req?.url || '/', 'http://127.0.0.1').pathname === accountPath;
    } catch {
      return false;
    }
  };

  /**
   * Decide si este upgrade entra por la compuerta.
   *
   * Entra si la ruta es la de cuentas, o si trae ticket de URL con esa vía
   * habilitada. Cualquier otra cosa devuelve `null`: el socket sigue el camino
   * de siempre, sin compuerta y sin cambios.
   *
   * @returns {{gate: object, socketId: string, identity?: object} |
   *           {reject: true, code: number, reason: string} | null}
   */
  const admit = (req, socketId) => {
    if (!enabled) return null;
    const onAccountPath = wantsAccountGate(req);
    const found = ticketFromRequest(req);
    if (!onAccountPath && !found.value) return null;

    const origin = clientIp(req).ip;
    const gate = openGate({
      store: ticketStore,
      socketId,
      // La compuerta cierra el socket **real** por su id: el servidor lo busca
      // en su tabla de sockets vivos. Sin esto, el timeout de 5 s cerraría una
      // compuerta que nadie conecta con el socket, y el socket quedaría vivo.
      close: (id, code, reason) => onKick(id, code, reason),
      log: (event, data) => log('info', `compuerta ${event}${data?.code ? ` (${data.code})` : ''}`),
    });

    const added = registry.add(socketId, gate, { origin });
    if (!added.accepted) {
      return { reject: true, code: CLOSE.CAPACITY, reason: added.reason || 'sin capacidad' };
    }
    gates.set(socketId, gate);

    if (found.value) {
      // Vía URL (plan B, apagada por defecto): el ticket se canjea ya, y si
      // falla el socket se cierra. Es justo por esto que va apagada.
      const identity = gate.authenticate(found.value);
      if (!identity) {
        return { reject: true, code: CLOSE.UNAUTHORIZED, reason: 'ticket de URL inválido' };
      }
      return { gate, socketId, identity };
    }

    // Vía principal: la compuerta queda cerrada esperando el `auth`.
    return { gate, socketId };
  };

  return {
    enabled,
    urlTicket,
    accountPath,
    admit,
    /** ¿Este upgrade pide el protocolo de cuentas? */
    wantsAccountGate,
    /** Emite un ticket con nonce. Mañana lo hará `POST /atelier/ticket`. */
    mintTicket: (data) => mintTicket(ticketStore, data),
    /** La compuerta asociada a un socket, si la tiene. */
    gateFor: (socketId) => gates.get(socketId) || null,
    release: (socketId) => {
      gates.delete(socketId);
      registry.remove(socketId);
    },
    /** Se expone para las pruebas del servidor. */
    store: ticketStore,
    registry,
    clientIp,
  };
}

/** Lee la bandera del entorno o de los argumentos. Apagada por defecto. */
export function readGateFlags({ env = process.env, args = [] } = {}) {
  const hasFlag = (name) => args.includes(`--${name}`);
  const envOn = (name) => String(env[name] || '').trim() === '1';
  return {
    enabled: envOn('ATELIER_ACCOUNT_GATE') || hasFlag('account-gate'),
    urlTicket: envOn('ATELIER_ACCOUNT_URL_TICKET') || hasFlag('account-url-ticket'),
    trustedProxies: String(env.ATELIER_TRUSTED_PROXIES || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  };
}

/**
 * Emite un ticket. **Exige nonce**: es la política, y el almacén lanza si falta.
 * Esta función es la que usaría `POST /atelier/ticket` cuando exista; hoy solo
 * la usan las pruebas.
 */
export function mintTicket(store, { accountId, studioId, deviceId, sessionId } = {}) {
  const connectionNonce = createConnectionNonce();
  const issued = store.issue({ accountId, studioId, deviceId, sessionId, connectionNonce });
  return { ...issued, connectionNonce };
}
