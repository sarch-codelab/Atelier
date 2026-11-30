/**
 * ATELIER — validación de tokens y PKCE. **Lado del relay.**
 *
 * El relay corre en un VPS que es nuestro; Atelier Studio corre en la PC del
 * usuario. Son dos servidores distintos y este archivo es del primero:
 *
 *   - aquí se valida el token que presenta el cliente;
 *   - aquí se decide si una cuenta puede abrir sesión;
 *   - aquí se emiten los tickets.
 *
 * Nada de esto viaja en el `.exe`. La regla es simple: si el cliente pudiera
 * saltarse una comprobación editando el código de su máquina, la comprobación
 * está en el lugar equivocado.
 *
 * Lo que el cliente recibe a cambio es lo mínimo: un `sessionId` y, para el
 * WebSocket, un ticket de treinta segundos.
 *
 * Sin dependencias más que `node:crypto`: el relay las tiene disponibles y así
 * este módulo se puede probar sin instalar nada.
 */

import crypto from 'node:crypto';

/** Verificador PKCE (RFC 7636): 43–128 caracteres de aleatorio en base64url. */
export function createCodeVerifier() {
  return crypto.randomBytes(48).toString('base64url').slice(0, 96);
}

/** Desafío S256 a partir del verificador. */
export function createCodeChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

/** Base64url de un JSON, para leer el payload de un JWT sin validarlo. */
export function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Valida un ID/access token JWT contra el JWKS del emisor.
 *
 * Es lo que el relay (y la PC) deben usar: **no** basta leer el payload, porque
 * cualquiera puede fabricar un JSON con `sub` inventado y firmarlo con su clave.
 * Se comprueba firma, `iss`, `aud`, `exp` y tipo.
 *
 * @param {object} options
 * @param {string} options.token JWT compacto.
 * @param {(kid:string) => Promise<object|null>} options.keyFor devuelve la
 *   clave pública (objeto JWK o KeyObject) para el `kid` del header.
 * @param {string} options.issuer Emisor esperado.
 * @param {string|string[]} options.audience Audiencia esperada.
 * @param {'id'|'access'|''} [options.kind] Tipo esperado.
 * @param {() => number} [options.now]
 */
/**
 * Dos tokens, dos propósitos (no son intercambiables):
 *
 *  - **ID token**: dice *quién* es el usuario. `aud` = `client_id` del cliente
 *    al que se emitió y `typ` distinto de `at+jwt`/`access+jwt`. Sirve para
 *    abrir sesión en el cliente que lo pidió.
 *  - **Access token**: dice *a qué* puede acceder. `aud` = `authenticated` (el
 *    rol de Postgres) y `typ` = `at+jwt`/`access+jwt`. Sirve para que el relay
 *    y los servicios lo acepten.
 *
 * Presentar un ID token al relay no debe servir aunque la firma sea válida: es
 * de otra audiencia. Por eso `audience` es obligatoria de facto: sin ella la
 * función no valida ese punto y quien la llame se estaría saltando el control.
 */
export async function verifyJwt({ token, keyFor, issuer, audience, kind = '', now = Date.now }) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { ok: false, error: 'formato' };
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'ilegible' };
  }
  if (header?.alg !== 'RS256' && header?.alg !== 'ES256' && header?.alg !== 'EdDSA') {
    return { ok: false, error: `algoritmo no soportado: ${header?.alg}` };
  }
  const key = await keyFor(String(header.kid || ''));
  if (!key) return { ok: false, error: 'clave desconocida' };

  let valid = false;
  try {
    // `keyFor` puede devolver un KeyObject, un JWK o PEM.
    const publicKey =
      // Un KeyObject ya es una clave utilizable (`type` es 'public'/'private',
      // no 'publicKey'); pasarlo por `createPublicKey` lo rechaza.
      key instanceof crypto.KeyObject
        ? key
        : // Un JWKS entrega JWK, y `createPublicKey` exige `format: 'jwk'`
          // explícito: sin él intenta interpretarlo como PEM y falla.
          key && typeof key === 'object' && typeof key.kty === 'string'
          ? crypto.createPublicKey({ key, format: 'jwk' })
          : crypto.createPublicKey(key);
    if (header.alg === 'EdDSA') {
      valid = crypto.verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'));
    } else if (header.alg === 'ES256') {
      // ECDSA: la firma JWA es R||S sin DER, de ahí `ieee-p1363`.
      valid = crypto.verify(
        'sha256',
        Buffer.from(`${parts[0]}.${parts[1]}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(parts[2], 'base64url'),
      );
    } else {
      // RSA: PKCS#1 v1.5 con SHA-256. `dsaEncoding` no aplica y confunde.
      valid = crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'));
    }
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, error: 'firma' };

  if (issuer && payload.iss !== issuer) return { ok: false, error: 'emisor' };

  // `typ` solo se exige si el llamador pide un tipo: los proveedores reales no
  // son consistentes con este campo, así que el control fuerte es `aud`.
  const typ = String(header.typ || '');
  if (kind === 'access' && typ && typ !== 'at+jwt' && typ !== 'access+jwt') {
    return { ok: false, error: 'tipo: se esperaba un access token' };
  }
  if (kind === 'id' && (typ === 'at+jwt' || typ === 'access+jwt')) {
    return { ok: false, error: 'tipo: se esperaba un ID token' };
  }

  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const wanted = Array.isArray(audience) ? audience : [audience];
  if (audience && !wanted.some((item) => aud.includes(item))) return { ok: false, error: 'audiencia' };
  if (typeof payload.exp !== 'number') return { ok: false, error: 'sin vencimiento' };
  if (payload.exp * 1000 <= now()) return { ok: false, error: 'vencido' };
  if (typeof payload.nbf === 'number' && payload.nbf * 1000 > now() + 60_000) {
    return { ok: false, error: 'todavía no válido' };
  }
  return { ok: true, payload, header };
}
