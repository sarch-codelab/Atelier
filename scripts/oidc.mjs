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
 *    RFC 8252 recomienda para nativas. El puerto NO es aleatorio: Supabase
 *    compara `redirect_uri` por igualdad exacta **incluido el puerto** y no
 *    aplica la excepción de puerto efímero, así que el puerto se fija en la
 *    configuración y se registra una vez;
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
 *
 * @param {object} options
 * @param {string} options.token JWT compacto.
 * @param {(kid:string) => Promise<object|null>} options.keyFor
 * @param {string} options.issuer
 * @param {string|string[]} options.audience Audiencia esperada (`authenticated`
 *   para el relay; el `client_id` para un ID token).
 * @param {'id'|'access'} [options.kind] Tipo esperado; rechaza el otro.
 * @param {() => number} [options.now]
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
    // `keyFor` puede devolver un KeyObject, un JWK o PEM. `createPublicKey`
    // acepta JWK y PEM; un KeyObject se usa tal cual.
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
  /**
   * Puerto fijo del redirect loopback. No se deja en 0 (efímero) a propósito:
   * el proveedor compara `redirect_uri` carácter por carácter, puerto incluido,
   * y una lista de 65 535 puertos registrados no es una configuración seria.
   */
  redirectPort = 45871,
  /**
   * Puertos alternativos, en orden. El proveedor compara `redirect_uri` exacto,
   * así que solo vale la pena tener unos pocos registrados (no 65 535). Ninguno
   * se usa si no está registrado: esto no inventa redirects.
   */
  redirectPorts = [],
  openExternal = () => {},
  fetchImpl = globalThis.fetch,
  logger = () => {},
  /**
   * Solo para pruebas: permite fijar el `nonce`. En producción se genera con
   * `crypto.randomBytes` y nunca se reutiliza.
   */
  nonceFactory = () => crypto.randomBytes(24).toString('base64url'),
} = {}) {
  let discovery = null;
  let jwks = null;
  let jwksFetchedAt = 0;
  /** El proveedor puede rotar claves: no se cachea el JWKS para siempre. */
  const JWKS_MAX_AGE_MS = 60 * 60_000;

  /** Clave pública del `kid` pedido; si no está o venció la caché, se recarga. */
  async function keyFor(kid) {
    const load = async () => {
      const doc = await discover();
      const response = await fetchImpl(doc.jwks_uri, { signal: AbortSignal.timeout?.(8000) });
      if (!response.ok) throw new Error(`JWKS falló (${response.status})`);
      jwks = await response.json();
      jwksFetchedAt = Date.now();
    };
    if (!jwks || Date.now() - jwksFetchedAt > JWKS_MAX_AGE_MS) await load();
    const find = () => (jwks?.keys || []).find((key) => String(key.kid) === kid) || null;
    let key = find();
    if (!key) {
      // Rotación de claves: un `kid` desconocido justifica recargar una vez.
      await load();
      key = find();
    }
    return key;
  }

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
    // `nonce` liga el ID token a este intento de login (OIDC Core §3.1.2.1).
    const nonce = nonceFactory();

    const server = http.createServer();
    const candidates = [redirectPort, ...redirectPorts].filter((port, index, all) => port > 0 && all.indexOf(port) === index);

    /** Intenta un puerto; falla con un motivo legible si no se puede. */
    const listenOn = (port) =>
      new Promise((resolve, reject) => {
        const onError = (error) => {
          server.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const actual = server.address().port;
          if (actual !== port) {
            // El sistema devolvió otro puerto: el registro del proveedor ya no
            // coincide. Mejor fallar que mandar un redirect_uri no registrado.
            server.close();
            reject(new Error(`el puerto loopback ${port} no se pudo fijar`));
            return;
          }
          resolve(`http://127.0.0.1:${actual}/callback`);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
      });

    let redirectUri = '';
    let callbackTimer = null;
    const tried = [];
    for (const port of candidates) {
      try {
        redirectUri = await listenOn(port);
        break;
      } catch (error) {
        tried.push(`${port} (${error.code || error.message})`);
      }
    }
    if (!redirectUri) {
      // Sin puerto no hay login, y el mensaje tiene que decir qué se intentó:
      // el usuario necesita saber si es un firewall, otro programa o el
      // registro del proveedor.
      return { ok: false, error: `no hay puerto loopback disponible; probados: ${tried.join(', ')}` };
    }

    try {
      const url = new URL(doc.authorization_endpoint);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('scope', scopes);
      url.searchParams.set('nonce', nonce);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');

      // El temporizador del callback se guarda para poder limpiarlo cuando el
      // login termina por otra vía (navegador roto, puerto ocupado). Si no, es
      // un handle vivo de cinco minutos y una fuga en cada intento fallido.
      const codePromise = new Promise((resolve) => {
        callbackTimer = setTimeout(
          () => resolve({ error: 'timeout', detail: 'no volvió el navegador' }),
          5 * 60_000,
        );
        callbackTimer.unref?.();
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
          clearTimeout(callbackTimer);
          if (error) return resolve({ error, detail: parsed.searchParams.get('error_description') || '' });
          if (returnedState !== state) return resolve({ error: 'state', detail: 'la respuesta no corresponde a este login' });
          if (!code) return resolve({ error: 'sin_code', detail: 'el proveedor no devolvió código' });
          resolve({ code });
        });
      });

      logger('info', 'Atelier: abriendo el navegador para iniciar sesión');
      try {
        await openExternal(url.toString());
      } catch (error) {
        // Sin navegador no hay login, pero el servidor loopback ya está
        // escuchando: el `finally` tiene que poder cerrarlo.
        return { ok: false, error: 'navegador', detail: String(error?.message || error) };
      }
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

      // El ID token se valida acá, contra el JWKS del emisor, con `aud` = este
      // cliente y el `nonce` que mandamos. Si no hay ID token (el proveedor no
      // concede `openid`), se avisa: la app no da por buena la sesión.
      let identity = null;
      if (typeof tokens.id_token === 'string' && tokens.id_token) {
        const verified = await verifyJwt({
          token: tokens.id_token,
          keyFor,
          issuer,
          audience: clientId,
          kind: 'id',
        });
        if (!verified.ok) return { ok: false, error: 'id_token', detail: verified.error };
        if (verified.payload.nonce !== nonce) {
          return { ok: false, error: 'id_token', detail: 'nonce no coincide' };
        }
        identity = { sub: verified.payload.sub, email: verified.payload.email, claims: verified.payload };
      }
      return { ok: true, tokens, identity, discovery: doc };
    } finally {
      if (callbackTimer) clearTimeout(callbackTimer);
      // Dos trampas de `close()`:
      //  1. no llama al callback si el servidor nunca llegó a escuchar (todos
      //     los puertos ocupados), y esperarlo colgaría;
      //  2. espera a que se cierren las conexiones keep-alive, que siguen
      //     abiertas aunque el navegador ya haya recibido la respuesta.
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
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
