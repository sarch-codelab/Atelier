/**
 * ATELIER STUDIO — cliente OIDC para aplicación nativa (Authorization Code +
 * PKCE con navegador del sistema).
 *
 * Reglas que no dependen del proveedor, porque son del estándar:
 *  - una app nativa NO puede guardar un `client_secret`: va como cliente
 *    público con PKCE (RFC 8252 + RFC 7636);
 *  - el navegador del sistema es el único lugar donde se escribe la
 *    contraseña. La app nunca ve credenciales del usuario;
 *  - el redirect vuelve a `http://127.0.0.1:<puerto>` (loopback), que es lo que
 *    RFC 8252 recomienda para nativas;
 *  - `state` y `code_verifier` se validan al volver: si no coinciden, se
 *    descarta la respuesta (protección contra respuesta cruzada).
 *
 * Lo que este módulo NO hace: inventar endpoints. Los lee de
 * `/.well-known/openid-configuration` del emisor configurado. Si no hay emisor,
 * no hay login: no se simula uno.
 */

import crypto from 'node:crypto';
import http from 'node:http';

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
 * Se comprueba firma, `iss`, `aud` y `exp`.
 *
 * @param {object} options
 * @param {string} options.token JWT compacto.
 * @param {(kid:string) => Promise<object|null>} options.keyFor devuelve la
 *   clave pública (objeto JWK o KeyObject) para el `kid` del header.
 * @param {string} options.issuer Emisor esperado.
 * @param {string|string[]} options.audience Audiencia esperada.
 * @param {() => number} [options.now]
 */
export async function verifyJwt({ token, keyFor, issuer, audience, now = Date.now }) {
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
    // `keyFor` puede devolver un KeyObject, un JWK o PEM. `createPublicKey`
    // acepta JWK y PEM; un KeyObject se usa tal cual.
    const publicKey =
      key && typeof key === 'object' && typeof key.type === 'string' && key.type === 'public'
        ? key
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
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  const wanted = Array.isArray(audience) ? audience : [audience];
  if (audience && !wanted.some((item) => aud.includes(item))) return { ok: false, error: 'audiencia' };
  if (typeof payload.exp === 'number' && payload.exp * 1000 <= now()) return { ok: false, error: 'vencido' };
  if (typeof payload.nbf === 'number' && payload.nbf * 1000 > now() + 60_000) {
    return { ok: false, error: 'todavía no válido' };
  }
  return { ok: true, payload, header };
}

/**
 * Flujo completo de login en una app nativa.
 *
 * `openExternal` es el navegador del sistema (en Electron, `shell.openExternal`).
 * `fetchImpl` permite inyectar en pruebas; en producción es el `fetch` nativo.
 *
 * No se puede probar de verdad hasta que exista el proveedor: acá no hay ningún
 * endpoint escrito a mano, todo sale del discovery.
 */
export function createNativeOidcClient({
  issuer = '',
  clientId = '',
  scopes = 'openid profile email',
  redirectPort = 0,
  openExternal = () => {},
  fetchImpl = globalThis.fetch,
  logger = () => {},
} = {}) {
  let discovery = null;

  const requireConfig = () => {
    if (!issuer) throw new Error('falta el emisor OIDC: configurá ATELIER_OIDC_ISSUER');
    if (!clientId) throw new Error('falta el client_id de la app nativa');
    if (typeof fetchImpl !== 'function') throw new Error('no hay fetch disponible');
  };

  /** Lee y cachea `/.well-known/openid-configuration`. */
  async function discover() {
    requireConfig();
    if (discovery) return discovery;
    const url = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const response = await fetchImpl(url, { signal: AbortSignal.timeout?.(8000) });
    if (!response.ok) throw new Error(`discovery falló (${response.status})`);
    const doc = await response.json();
    for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
      if (typeof doc[field] !== 'string' || !doc[field]) {
        throw new Error(`discovery incompleto: falta ${field}`);
      }
    }
    // PKCE S256 es obligatorio para este cliente; si el proveedor no lo soporta,
    // se avisa en vez de degradar a un flujo inseguro.
    if (Array.isArray(doc.code_challenge_methods_supported) && !doc.code_challenge_methods_supported.includes('S256')) {
      throw new Error('el proveedor no soporta PKCE S256: no se puede hacer login seguro desde una app nativa');
    }
    discovery = doc;
    return doc;
  }

  /**
   * Abre el navegador y espera el redirect en loopback.
   * @returns {Promise<{ok:boolean, tokens?:object, error?:string}>}
   */
  async function login() {
    let doc;
    try {
      doc = await discover();
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }

    const verifier = createCodeVerifier();
    const challenge = createCodeChallenge(verifier);
    const state = crypto.randomBytes(24).toString('base64url');

    const server = http.createServer();
    const redirectUri = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(redirectPort, '127.0.0.1', () => {
        const { port } = server.address();
        resolve(`http://127.0.0.1:${port}/callback`);
      });
    });

    try {
      const url = new URL(doc.authorization_endpoint);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('scope', scopes);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');

      const codePromise = new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ error: 'timeout', detail: 'no volvió el navegador' }), 5 * 60_000);
        server.on('request', (req, res) => {
          const parsed = new URL(req.url || '/', 'http://127.0.0.1');
          if (parsed.pathname !== '/callback') {
            res.writeHead(404).end();
            return;
          }
          const error = parsed.searchParams.get('error');
          const code = parsed.searchParams.get('code');
          const returnedState = parsed.searchParams.get('state');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<h2>Atelier</h2><p>Ya podés volver a la aplicación.</p>');
          clearTimeout(timer);
          if (error) return resolve({ error, detail: parsed.searchParams.get('error_description') || '' });
          if (returnedState !== state) return resolve({ error: 'state', detail: 'la respuesta no corresponde a este login' });
          if (!code) return resolve({ error: 'sin_code', detail: 'el proveedor no devolvió código' });
          resolve({ code });
        });
      });

      logger('info', 'Atelier: abriendo el navegador para iniciar sesión');
      await openExternal(url.toString());
      const result = await codePromise;
      if (!result.code) return { ok: false, error: result.error, detail: result.detail };

      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: result.code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      });
      const tokenResponse = await fetchImpl(doc.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      if (!tokenResponse.ok) {
        return { ok: false, error: 'token', detail: `el proveedor respondió ${tokenResponse.status}` };
      }
      const tokens = await tokenResponse.json();
      if (typeof tokens.access_token !== 'string' || !tokens.access_token) {
        return { ok: false, error: 'token', detail: 'respuesta sin access_token' };
      }
      return { ok: true, tokens, discovery: doc };
    } finally {
      server.close();
    }
  }

  /** Renueva sin intervención usando el refresh token (flujo público: sin secreto). */
  async function refresh(refreshToken) {
    const doc = await discover();
    if (typeof refreshToken !== 'string' || !refreshToken) return { ok: false, error: 'sin refresh token' };
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    });
    const response = await fetchImpl(doc.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!response.ok) return { ok: false, error: `renovación falló (${response.status})` };
    return { ok: true, tokens: await response.json() };
  }

  return { login, refresh, discover, status: () => ({ configured: !!issuer && !!clientId, issuer }) };
}
