/**
 * ATELIER · cuentas del relay.
 *
 * El relay público deja de depender de un único secreto compartido: cada
 * estudio tiene una cuenta y su propio «cuarto» (`acc:<id>`). Con la misma
 * cuenta, Atelier Studio (la PC) y Atelier Field (el teléfono) se encuentran
 * sin escribir códigos y desde cualquier red.
 *
 * Este módulo es puro respecto de la red: no abre puertos ni conoce WebSocket.
 * Guarda las cuentas en un JSON (escritura atómica, permisos 0600) y firma
 * tokens con HMAC.
 *
 * Reglas:
 *  - la contraseña nunca se guarda: solo un hash scrypt con sal por cuenta;
 *  - el token es `at1.<payload base64url>.<firma>` y vence;
 *  - cada cuenta tiene una `epoch`: al revocar accesos se incrementa y todos
 *    los tokens anteriores dejan de valer (el que revoca recibe uno nuevo);
 *  - un archivo de cuentas corrupto impide arrancar en vez de borrar cuentas;
 *  - comparaciones en tiempo constante.
 *
 * Pensado para **un solo proceso** por archivo de datos (el relay del
 * despliegue). Varias instancias sobre el mismo JSON no es un escenario
 * soportado.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TOKEN_PREFIX = 'at1';
export const DEFAULT_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const b64url = (value) => Buffer.from(value).toString('base64url');

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

export function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().slice(0, 200) : '';
}

export function validateCredentials({ email, password } = {}) {
  const clean = normalizeEmail(email);
  if (!EMAIL_RE.test(clean)) return { ok: false, error: 'Escribí un correo válido' };
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    return { ok: false, error: `La contraseña necesita al menos ${MIN_PASSWORD} caracteres` };
  }
  if (password.length > MAX_PASSWORD) return { ok: false, error: 'La contraseña es demasiado larga' };
  return { ok: true, email: clean, password };
}

function emptyData() {
  return { version: 1, accounts: [] };
}

/**
 * Lee el archivo. Si existe y no se puede interpretar, falla: devolver una
 * lista vacía borraría todas las cuentas en el siguiente registro.
 */
function readData(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyData();
    throw new Error(`No se pudo leer el archivo de cuentas (${file}): ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`El archivo de cuentas está corrupto (${file}). Corregilo o restaurá un respaldo.`);
  }
  if (!parsed || !Array.isArray(parsed.accounts)) {
    throw new Error(`El archivo de cuentas no tiene el formato esperado (${file}).`);
  }
  return {
    version: 1,
    accounts: parsed.accounts
      .filter((item) => item && typeof item.id === 'string' && typeof item.hash === 'string')
      .map((item) => ({ ...item, epoch: Number(item.epoch) || 0 })),
  };
}

function writeData(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  // `rename` conserva el modo; se fija por si el archivo venía de otro umask.
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* sistemas sin permisos POSIX */
  }
}

const publicAccount = (account) => ({
  id: account.id,
  email: account.email,
  name: account.name || '',
  createdAt: account.createdAt,
});

/**
 * Crea el registro de cuentas.
 *
 * @param {object} options
 * @param {string} options.file ruta del JSON de cuentas
 * @param {string} options.secret secreto de firma (mínimo 24 caracteres)
 * @param {() => number} [options.now]
 * @param {number} [options.tokenTtlSeconds]
 */
export function createAccountStore({ file, secret, now = () => Date.now(), tokenTtlSeconds = DEFAULT_TOKEN_TTL_SECONDS } = {}) {
  if (!file) throw new Error('createAccountStore requiere un archivo');
  if (typeof secret !== 'string' || secret.length < 24) {
    throw new Error('El secreto de firma necesita 24 caracteres o más');
  }
  let data = readData(file);

  const sign = (payload) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');

  const issue = (account) => {
    const payload = {
      sub: account.id,
      email: account.email,
      ep: account.epoch || 0,
      iat: Math.floor(now() / 1000),
      exp: Math.floor(now() / 1000) + Math.max(60, Math.round(tokenTtlSeconds)),
    };
    const body = b64url(JSON.stringify(payload));
    return `${TOKEN_PREFIX}.${body}.${sign(body)}`;
  };

  const find = (id) => data.accounts.find((account) => account.id === id) || null;

  return {
    count() {
      return data.accounts.length;
    },

    register({ email, password, name = '' } = {}) {
      const valid = validateCredentials({ email, password });
      if (!valid.ok) return { ok: false, error: valid.error };
      if (data.accounts.some((item) => item.email === valid.email)) {
        return { ok: false, error: 'Ese correo ya tiene una cuenta' };
      }
      const salt = crypto.randomBytes(16).toString('hex');
      const account = {
        id: crypto.randomBytes(9).toString('hex'),
        email: valid.email,
        name: typeof name === 'string' ? name.trim().slice(0, 60) : '',
        salt,
        hash: crypto.scryptSync(valid.password, salt, 64).toString('hex'),
        epoch: 0,
        createdAt: now(),
      };
      data = { version: 1, accounts: [...data.accounts, account] };
      writeData(file, data);
      return { ok: true, account: publicAccount(account), token: issue(account) };
    },

    login({ email, password } = {}) {
      const clean = normalizeEmail(email);
      const account = data.accounts.find((item) => item.email === clean);
      // Mismo trabajo aunque el correo no exista: no se filtra qué cuentas hay.
      const salt = account?.salt || 'sal-de-relleno-para-tiempo-constante';
      const expected = account?.hash || '';
      const given = crypto.scryptSync(String(password || ''), salt, 64).toString('hex');
      if (!account || !safeEqual(given, expected)) {
        return { ok: false, error: 'Correo o contraseña incorrectos' };
      }
      return { ok: true, account: publicAccount(account), token: issue(account) };
    },

    /** Verifica firma, vencimiento y que el token no haya sido revocado. */
    verifyToken(token) {
      if (typeof token !== 'string') return null;
      const parts = token.trim().split('.');
      if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
      const [, body, signature] = parts;
      if (!safeEqual(signature, sign(body))) return null;
      let payload;
      try {
        payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      } catch {
        return null;
      }
      if (!payload || typeof payload.sub !== 'string') return null;
      if (!Number.isFinite(payload.exp) || payload.exp * 1000 <= now()) return null;
      const account = find(payload.sub);
      if (!account || account.email !== payload.email) return null;
      // Revocar accesos incrementa `epoch`: todo token anterior deja de valer.
      if ((Number(payload.ep) || 0) !== account.epoch) return null;
      return publicAccount(account);
    },

    /**
     * Invalida todos los tokens de la cuenta y devuelve uno nuevo para quien
     * revoca (así el Studio que pide la revocación sigue conectado).
     */
    revokeTokens(id) {
      const account = find(String(id || ''));
      if (!account) return { ok: false, error: 'Cuenta inexistente' };
      const next = { ...account, epoch: account.epoch + 1 };
      data = { version: 1, accounts: data.accounts.map((item) => (item.id === account.id ? next : item)) };
      writeData(file, data);
      return { ok: true, token: issue(next) };
    },
  };
}
