/**
 * ATELIER STUDIO — cuentas InfiniHon.
 *
 * El flujo vive en `oidc.mjs` (Authorization Code + PKCE, navegador del
 * sistema, redirect en loopback). Acá solo se decide *cuándo* se puede usar,
 * *dónde* queda la configuración y *dónde* la sesión:
 *
 *  - el emisor y el `client_id` nativo se cargan desde Ajustes y se guardan en
 *    la carpeta de datos de la app: una PC instalada no tiene variables de
 *    entorno. `ATELIER_OIDC_ISSUER` / `ATELIER_OIDC_CLIENT_ID` quedan como
 *    atajo de desarrollo y solo se usan si la app no tiene nada guardado;
 *  - sin esos dos datos `status().configured` es `false` y la pantalla sigue
 *    ofreciendo el acceso de prueba. Nunca se inventan endpoints;
 *  - la sesión (tokens) se guarda cifrada con el almacén del sistema (DPAPI en
 *    Windows). El renderer no la ve: pide estado y la app resuelve;
 *  - si el cifrado no está disponible, la sesión vive solo en memoria. Es
 *    preferible pedir el acceso otra vez a dejar tokens en claro en el disco.
 */

import fs from 'node:fs';
import path from 'node:path';

import { createNativeOidcClient } from './oidc.mjs';

const SESSION_FILE = 'atelier-account.json';
const CONFIG_FILE = 'atelier-account-config.json';
const SESSION_FORMAT = 'atelier-account';
/**
 * Emisor que publica InfiniHon (el mismo que ya usa Atelier Field). No es un
 * secreto ni un endpoint inventado: se comprobó su discovery. Queda cargado
 * de fábrica para que Ajustes solo necesite el client_id de la app nativa.
 */
export const DEFAULT_ISSUER = 'https://jcizfmpagprxyhvzuymx.supabase.co/auth/v1';
/**
 * Cliente público que ya usa Atelier en la web (el mismo de Atelier Field).
 *
 * Viene de fábrica para que «Ingresar con InfiniHon» exista sin configurar
 * nada: es un cliente público con PKCE, sin secreto que guardar. Lo que falta
 * de su lado es dar de alta el redirect de la app nativa; si InfiniHon registra
 * un cliente propio para escritorio, se pega en Ajustes y ese manda.
 */
export const DEFAULT_CLIENT_ID = '8bc4a7c5-5578-4c98-88d1-4554ab861836';
/** Se renueva un minuto antes de que venza, para no viajar con un token al límite. */
const REFRESH_MARGIN_MS = 60_000;
/** Un fallo de red no cierra la sesión: se reintenta en este plazo. */
const REFRESH_RETRY_MS = 5 * 60_000;

/** Mensajes para los fallos conocidos del flujo, sin jerga OAuth. */
const LOGIN_ERRORS = {
  timeout: 'No volviste del navegador. Probá otra vez y completá el acceso.',
  // Código estándar de OAuth para «la persona dijo que no» (RFC 6749 §4.1.2.1).
  access_denied: 'Cancelaste el acceso con InfiniHon en el navegador.',
  state: 'La respuesta del proveedor no correspondía a este intento. Probá otra vez.',
  id_token: 'InfiniHon devolvió una identidad que no se pudo verificar.',
  token: 'InfiniHon no entregó un token válido.',
  navegador: 'No se pudo abrir el navegador del sistema.',
  sin_code: 'InfiniHon no devolvió el código de acceso.',
};

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** El emisor se guarda sin barra final: el discovery se arma concatenando. */
const normalizeIssuer = (value) => text(value).replace(/\/+$/, '');

const isLoopback = (url) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);

export function createAccountService({
  dataDir = '',
  openExternal = () => {},
  /**
   * Almacén del sistema para cifrar la sesión. Se recibe como funciones para
   * que este módulo no dependa de Electron y se pueda probar con un doble.
   */
  safeStorage = null,
  logger = () => {},
  env = process.env,
  /** Solo para pruebas: evita salir a la red al leer el discovery del emisor. */
  fetchImpl = globalThis.fetch,
} = {}) {
  const configPath = dataDir ? path.join(dataDir, CONFIG_FILE) : '';
  const sessionPath = dataDir ? path.join(dataDir, SESSION_FILE) : '';
  const redirectPort = Number(env.ATELIER_OIDC_REDIRECT_PORT) || 45871;
  const scopes =
    typeof env.ATELIER_OIDC_SCOPES === 'string' && env.ATELIER_OIDC_SCOPES.trim()
      ? env.ATELIER_OIDC_SCOPES.trim()
      : 'openid profile email';
  /** La dirección exacta que hay que registrar en InfiniHon. */
  const redirectUri = `http://127.0.0.1:${redirectPort}/callback`;

  /**
   * Lo guardado desde la app manda. Las variables de entorno son el atajo de
   * desarrollo y completan solo lo que la app no tenga guardado.
   */
  function readConfig() {
    let stored = {};
    if (configPath) {
      try {
        stored = JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
      } catch {
        stored = {};
      }
    }
    return {
      issuer:
        normalizeIssuer(stored.issuer) || normalizeIssuer(env.ATELIER_OIDC_ISSUER) || DEFAULT_ISSUER,
      clientId:
        text(stored.clientId) || text(env.ATELIER_OIDC_CLIENT_ID) || DEFAULT_CLIENT_ID,
    };
  }

  /** `null` cuando no hay cifrado del sistema o falla: no se escribe nada. */
  function encryptSession(value) {
    if (!safeStorage || typeof safeStorage.encrypt !== 'function') return null;
    try {
      return safeStorage.encrypt(value);
    } catch (error) {
      logger('warn', `no se pudo cifrar la sesión (${String((error && error.message) || error)})`);
      return null;
    }
  }

  function decryptSession(payload) {
    if (!safeStorage || typeof safeStorage.decrypt !== 'function') return null;
    try {
      return safeStorage.decrypt(payload);
    } catch {
      return null;
    }
  }

  function readSession() {
    if (!sessionPath) return null;
    try {
      const stored = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
      if (!stored || stored.format !== SESSION_FORMAT || typeof stored.payload !== 'string') return null;
      const json = decryptSession(stored.payload);
      if (!json) return null;
      const parsed = JSON.parse(json);
      if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.profile?.sub) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  let config = readConfig();
  let session = readSession();
  let client = null;
  let busy = false;
  let refreshTimer = null;

  function clearRefreshTimer() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  /**
   * Renueva el access token sin interrumpir al operador. El refresh token es
   * el mismo camino que usa Field; el de Supabase puede rotar, así que se
   * guarda el que venga.
   */
  async function refreshSession() {
    const current = session;
    if (!current || !client || !current.refreshToken) return { ok: false, error: 'sin refresh token' };
    try {
      const result = await client.refresh(current.refreshToken);
      if (!result.ok) {
        // 400/401: el refresh ya no sirve. Se cierra la sesión para que la
        // interfaz pida el acceso otra vez, en vez de mostrar una sesión muerta.
        if (/\((400|401|403)\)/.test(String(result.error || ''))) {
          if (session === current) {
            session = null;
            persistSession();
            clearRefreshTimer();
            logger('warn', 'la sesión de InfiniHon venció; hay que volver a entrar');
          }
        } else {
          scheduleRefresh(REFRESH_RETRY_MS);
        }
        return result;
      }
      // Pudo cambiar la sesión mientras se renovaba (logout o login nuevo).
      if (session !== current) return { ok: false, error: 'la sesión cambió' };
      const tokens = result.tokens || {};
      session = {
        ...current,
        accessToken: String(tokens.access_token || current.accessToken),
        refreshToken:
          typeof tokens.refresh_token === 'string' && tokens.refresh_token
            ? tokens.refresh_token
            : current.refreshToken,
        expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
      };
      persistSession();
      scheduleRefresh();
      logger('info', 'sesión de InfiniHon renovada');
      return { ok: true };
    } catch (error) {
      scheduleRefresh(REFRESH_RETRY_MS);
      logger('warn', `no se pudo renovar la sesión (${String((error && error.message) || error)}); se reintenta`);
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  /** Programa la renovación; `delayMs` fuerza un reintento tras un fallo. */
  function scheduleRefresh(delayMs = 0) {
    clearRefreshTimer();
    if (!session || !client || !session.refreshToken) return;
    const expiresAt = Number(session.expiresAt) || Date.now() + 50 * 60_000;
    const wait = delayMs || Math.max(5_000, expiresAt - Date.now() - REFRESH_MARGIN_MS);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshSession();
    }, wait);
    refreshTimer.unref?.();
  }

  function persistSession() {
    if (!sessionPath) return;
    if (!session) {
      try {
        fs.rmSync(sessionPath, { force: true });
      } catch {
        /* nada que borrar */
      }
      return;
    }
    const payload = encryptSession(JSON.stringify(session));
    if (!payload) return; // sin cifrado no se persiste: la sesión queda en memoria
    try {
      fs.writeFileSync(sessionPath, JSON.stringify({ format: SESSION_FORMAT, payload }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch (error) {
      logger('warn', `no se pudo guardar la sesión (${String((error && error.message) || error)})`);
    }
  }

  function persistConfig() {
    if (!configPath) return;
    try {
      // La configuración de fábrica no hace falta guardarla: solo se persiste
      // lo que el operador cambió a mano.
      if (!config.clientId || (config.clientId === DEFAULT_CLIENT_ID && config.issuer === DEFAULT_ISSUER)) {
        fs.rmSync(configPath, { force: true });
        return;
      }
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      logger('warn', `no se pudo guardar el acceso (${String((error && error.message) || error)})`);
    }
  }

  function isConfigured() {
    return Boolean(config.issuer && config.clientId && configPath);
  }

  /** El cliente se arma con la configuración vigente; sin datos, no hay cliente. */
  function buildClient() {
    clearRefreshTimer();
    client = isConfigured()
      ? createNativeOidcClient({
          issuer: config.issuer,
          clientId: config.clientId,
          scopes,
          redirectPort,
          openExternal,
          logger,
          fetchImpl,
        })
      : null;
  }

  buildClient();
  // Una sesión guardada de un arranque anterior se renueva sola.
  scheduleRefresh();

  function status() {
    return {
      configured: isConfigured(),
      issuer: config.issuer,
      clientId: config.clientId,
      redirectUri,
      signedIn: Boolean(session),
      profile: session ? { ...session.profile } : null,
    };
  }

  /**
   * Emisor y client_id de la app nativa. Cambiarlos cierra la sesión: los
   * tokens abiertos son de otro cliente y no se pueden presentar como del nuevo.
   */
  function setConfig(patch = {}) {
    // Sin campos no se toca nada: borrar el acceso tiene que ser explícito.
    if (!('issuer' in patch) && !('clientId' in patch)) {
      return { ok: false, error: 'Faltan el emisor y el client_id.', status: status() };
    }
    const issuer = normalizeIssuer(patch.issuer);
    const clientId = text(patch.clientId);

    if (!issuer && !clientId) {
      // Se vuelve al emisor de fábrica: el operador solo borra lo que cargó.
      config = { issuer: DEFAULT_ISSUER, clientId: DEFAULT_CLIENT_ID };
      persistConfig();
      session = null;
      persistSession();
      buildClient();
      logger('info', 'acceso con InfiniHon desconfigurado: queda el acceso de prueba');
      return { ok: true, status: status() };
    }

    if (!issuer || !clientId) {
      return { ok: false, error: 'Completá el emisor y el client_id: hacen falta los dos.', status: status() };
    }

    let url;
    try {
      url = new URL(issuer);
    } catch {
      return {
        ok: false,
        error: 'El emisor no es una dirección válida (por ejemplo https://id.infinihon.tv).',
        status: status(),
      };
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) {
      return {
        ok: false,
        error: 'El emisor tiene que ser https. Solo se acepta http en 127.0.0.1 para pruebas.',
        status: status(),
      };
    }

    const changed = issuer !== config.issuer || clientId !== config.clientId;
    config = { issuer, clientId };
    persistConfig();
    if (changed) {
      session = null;
      persistSession();
    }
    buildClient();
    // Si la sesión sobrevive (mismos datos), vuelve a programarse la renovación
    // que `buildClient` canceló al rehacer el cliente.
    scheduleRefresh();
    logger('info', `acceso con InfiniHon configurado (${issuer})`);
    return { ok: true, status: status() };
  }

  /**
   * Identidad del ID token **ya verificado** contra el JWKS del emisor. No se
   * leen claims sueltos de otro token: el access token es para los servicios,
   * no para decir quién entró.
   */
  function profileFrom(identity) {
    const claims = identity.claims || {};
    return {
      sub: String(identity.sub || ''),
      email: String(identity.email || ''),
      name: String(claims.name || claims.full_name || identity.email || '').trim(),
    };
  }

  async function login() {
    if (!client) {
      return {
        ok: false,
        error: 'Este equipo no tiene el acceso con InfiniHon configurado. Cargá el emisor y el client_id en Ajustes → Proyecto.',
      };
    }
    if (busy) return { ok: false, error: 'Ya hay un acceso en curso: terminalo en el navegador.' };
    busy = true;
    try {
      const result = await client.login();
      if (!result.ok) {
        // Un fallo de discovery llega como mensaje, no como clave: se muestra
        // tal cual en vez de taparlo con un texto genérico.
        const base = LOGIN_ERRORS[result.error] || result.error || 'InfiniHon no completó el acceso.';
        return { ok: false, error: result.detail ? `${base} (${result.detail})` : base };
      }
      const profile = result.identity ? profileFrom(result.identity) : null;
      if (!profile?.sub) return { ok: false, error: 'InfiniHon no devolvió una identidad verificada.' };
      session = {
        accessToken: String(result.tokens.access_token),
        refreshToken: typeof result.tokens.refresh_token === 'string' ? result.tokens.refresh_token : '',
        // Se guarda el vencimiento aunque todavía no se renueve: es el dato que
        // necesita el refresco silencioso y evita adivinarlo más adelante.
        expiresAt: Date.now() + (Number(result.tokens.expires_in) || 3600) * 1000,
        profile,
      };
      persistSession();
      scheduleRefresh();
      logger('info', `acceso con InfiniHon: ${profile.email || profile.sub}`);
      return { ok: true, status: status() };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    } finally {
      busy = false;
    }
  }

  /**
   * Cierra la sesión local. No se llama a un endpoint de revocación porque no
   * hay uno anunciado en el discovery; el cierre local es el que la app puede
   * garantizar, y desde InfiniHon se puede revocar el consentimiento.
   */
  function logout() {
    session = null;
    persistSession();
    clearRefreshTimer();
    return { ok: true, status: status() };
  }

  /**
   * Lo mínimo que necesita el relay de Field: quién es y con qué token. Sin
   * perfil y sin refresh token: el relay solo valida la cuenta, y el access
   * token nunca sale de este proceso hacia el teléfono.
   */
  function relaySession() {
    return {
      accountId: String(session?.profile?.sub || ''),
      accessToken: String(session?.accessToken || ''),
    };
  }

  return { login, logout, status, setConfig, relaySession };
}
