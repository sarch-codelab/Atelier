/**
 * ATELIER — verificación del token de cuenta en el relay.
 *
 * Es la pieza que faltaba para que el teléfono encuentre la PC **sin QR**: el
 * relay necesita saber a qué cuenta pertenece cada Studio y, cuando un teléfono
 * abre el WebSocket, quién es. La respuesta sale del access token de InfiniHon,
 * validado en el servidor (firma, emisor, audiencia y vencimiento), nunca de un
 * `accountId` que mande el cliente.
 *
 * Reglas:
 *  - sin `issuer` y sin claves, esto queda **apagado** y el relay se comporta
 *    como siempre (camino QR/LAN intacto);
 *  - las claves se piden al `jwks_uri` del discovery del emisor y se cachean;
 *    si el emisor no responde, se siguen usando las últimas claves conocidas;
 *  - se aceptan `jwks` en línea (pruebas y emisores cerrados) para no depender
 *    de la red en la suite.
 *
 * Sin dependencias: `node:crypto` y `verify.mjs`, igual que el resto del relay.
 */

import { verifyJwt } from './verify.mjs';

const DEFAULT_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;

/** Audiencia por defecto: el rol de Postgres de Supabase, no el `client_id`. */
const DEFAULT_AUDIENCE = 'authenticated';

/**
 * @param {object} options
 * @param {string} options.issuer Emisor esperado (`iss`), sin barra final.
 * @param {string|string[]} [options.audience] Audiencia esperada (`aud`).
 * @param {object|null} [options.jwks] JWKS ya cargado (pruebas).
 * @param {string} [options.jwksUrl] JWKS fijo; si falta, se usa el discovery.
 * @param {Function} [options.fetchImpl] `fetch` inyectable.
 * @param {number} [options.ttlMs] Vida de la caché de claves.
 * @param {() => number} [options.now]
 * @param {(level:string, message:string) => void} [options.log]
 */
export function createAccountVerifier({
  issuer = '',
  audience = DEFAULT_AUDIENCE,
  jwks = null,
  jwksUrl = '',
  fetchImpl = globalThis.fetch,
  ttlMs = DEFAULT_TTL_MS,
  now = Date.now,
  log = () => {},
} = {}) {
  const expectedIssuer = String(issuer || '').replace(/\/+$/, '');
  const audiences = (Array.isArray(audience) ? audience : String(audience || '').split(','))
    .map((item) => String(item).trim())
    .filter(Boolean);

  let keys = null;
  let loadedAt = 0;
  let keyUrl = String(jwksUrl || '');
  let inFlight = null;

  const seed = (document) => {
    if (!document || !Array.isArray(document.keys) || !document.keys.length) return false;
    keys = document;
    loadedAt = now();
    return true;
  };

  if (jwks) seed(jwks);

  const enabled = Boolean(expectedIssuer && (keys || keyUrl || String(jwks || '')));

  async function getJson(url) {
    if (typeof fetchImpl !== 'function') throw new Error('sin fetch');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Claves vigentes. En fallo de red se devuelve la última copia buena. */
  async function ensureKeys() {
    if (keys && now() - loadedAt < ttlMs) return keys;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      let document = null;
      if (!keyUrl) {
        const discovery = await getJson(`${expectedIssuer}/.well-known/openid-configuration`);
        const uri = String(discovery?.jwks_uri || '');
        if (!/^https:\/\//i.test(uri)) throw new Error('discovery sin jwks_uri');
        keyUrl = uri;
      }
      document = await getJson(keyUrl);
      if (!seed(document)) throw new Error('JWKS vacío');
      log('info', 'cuentas: claves del emisor actualizadas');
      return keys;
    })()
      .catch((error) => {
        if (keys) {
          log('warn', `cuentas: no se pudieron actualizar las claves (${String(error?.message || error)}); se usan las anteriores`);
          return keys;
        }
        throw error;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  /**
   * Verifica un access token y devuelve la cuenta.
   * @returns {Promise<{ok:true, accountId:string, email:string}|{ok:false, error:string}>}
   */
  async function verify(presented) {
    if (!enabled) return { ok: false, error: 'cuentas no configuradas' };
    const token = String(presented || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return { ok: false, error: 'sin token' };

    let document;
    try {
      document = await ensureKeys();
    } catch (error) {
      return { ok: false, error: `claves: ${String(error?.message || error)}` };
    }

    const byKid = new Map();
    for (const key of document.keys) {
      if (key && typeof key === 'object') byKid.set(String(key.kid || ''), key);
    }
    const single = byKid.size === 1 ? [...byKid.values()][0] : null;

    const result = await verifyJwt({
      token,
      keyFor: (kid) => byKid.get(String(kid || '')) || single,
      issuer: expectedIssuer,
      audience: audiences,
      kind: 'access',
      now,
    });
    if (!result.ok) return { ok: false, error: result.error };

    const accountId = String(result.payload?.sub || '').trim();
    if (!accountId) return { ok: false, error: 'token sin sub' };
    return { ok: true, accountId, email: String(result.payload?.email || '') };
  }

  return { enabled, verify, issuer: expectedIssuer, audience: audiences };
}
