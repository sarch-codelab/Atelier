/**
 * ATELIER PHONE — credenciales TURN pedidas al relay.
 *
 * El instalador no lleva el secreto de coturn. La PC pide credenciales
 * temporales al relay con el token de su instalación y las reparte al
 * teléfono. Coturn las acepta porque las firmó el mismo secreto que él tiene,
 * que nunca sale del servidor.
 *
 * Si no hay relay (o falla), el servicio sigue con STUN: peor atravesamiento
 * de NAT, pero nada se rompe y la app avisa.
 */

const TTL_MS = 55 * 60_000; // se renuevan antes de vencer
const MAX_CACHE = 4;

export function createTurnFetcher({
  relayUrl = '',
  token = '',
  fetchImpl = globalThis.fetch,
  logger = () => {},
  now = () => Date.now(),
} = {}) {
  let cache = null;
  let inFlight = null;
  let lastError = '';

  /** URL HTTP del endpoint `/turn` a partir de la URL WSS del relay. */
  const endpoint = () => {
    if (!relayUrl) return '';
    try {
      const url = new URL(relayUrl);
      url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
      url.pathname = '/turn';
      url.search = '';
      return url.toString();
    } catch {
      return '';
    }
  };

  const valid = () => (cache && cache.expiresAt > now() + 60_000 ? cache : null);

  const parse = (payload) => {
    const turn = payload?.turn;
    if (!turn || !Array.isArray(turn.urls) || !turn.urls.length) return null;
    if (typeof turn.username !== 'string' || typeof turn.credential !== 'string') return null;
    return {
      urls: turn.urls.slice(0, MAX_CACHE),
      username: turn.username,
      credential: turn.credential,
      expiresAt: Number(turn.expiresAt) || now() + TTL_MS,
    };
  };

  /**
   * Devuelve `{ urls, username, credential }` o `null`. Nunca lanza: en caso de
   * fallo de red devuelve lo último bueno si sigue vigente.
   */
  async function get() {
    const fresh = valid();
    if (fresh) return { urls: fresh.urls, username: fresh.username, credential: fresh.credential };
    if (!token || !endpoint() || typeof fetchImpl !== 'function') return null;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        const response = await fetchImpl(endpoint(), {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout?.(8000),
        });
        if (!response.ok) {
          lastError = `el relay respondió ${response.status}`;
          logger('warn', `Atelier Phone: sin credenciales TURN (${lastError})`);
          return null;
        }
        const parsed = parse(await response.json());
        if (!parsed) {
          lastError = 'respuesta TURN inválida';
          return null;
        }
        cache = parsed;
        lastError = '';
        return { urls: parsed.urls, username: parsed.username, credential: parsed.credential };
      } catch (error) {
        lastError = String(error?.message || error);
        logger('warn', `Atelier Phone: no se pudieron pedir credenciales TURN (${lastError})`);
        return null;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return {
    get,
    /** Último resultado conocido, sin red (para el estado de la interfaz). */
    cached: () => valid(),
    status: () => ({
      configured: !!endpoint(),
      ready: !!valid(),
      expiresAt: cache?.expiresAt || 0,
      lastError,
    }),
  };
}
