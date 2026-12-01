/**
 * ATELIER PHONE — identidad de la instalación.
 *
 * El `.exe` no lleva ningún secreto maestro. Al primer arranque cada
 * instalación crea su par de claves Ed25519 y lo guarda en la carpeta de datos
 * del usuario. Con esa clave pide un token al relay, y con ese token entra a
 * su propia sala, separada de la de cualquier otro cliente.
 *
 * Qué se guarda y por qué:
 *  - `privateKey`: la clave de la instalación. Nunca sale de la máquina.
 *  - `token` / `tokenExpiresAt`: el token que emitió el relay. Se guarda para
 *    no pedir uno en cada arranque; si vence, se pide otro sin intervención.
 *
 * Si el archivo se pierde, la instalación pide identidad nueva y sigue
 * funcionando: no hay nada que restaurar a mano.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const FILE = 'phone-identity.json';

const b64 = (buffer) => Buffer.from(buffer).toString('base64');
const unb64 = (text) => Buffer.from(String(text || ''), 'base64');

/**
 * Clave pública "cruda" (32 bytes) de una clave Ed25519 en formato SPKI DER.
 * El relay trabaja con los 32 bytes; el DER agrega una cabecera fija.
 */
export function rawPublicKey(publicKey) {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32);
}

export class PhoneIdentity {
  /**
   * @param {object} options
   * @param {(name:string) => string} options.dataDir carpeta de datos (Electron la da)
   * @param {(level:string, message:string) => void} [options.logger]
   */
  constructor({ dataDir, logger = () => {} } = {}) {
    this.dataDir = dataDir || '';
    this.logger = logger;
    this.state = null;
  }

  get file() {
    return this.dataDir ? path.join(this.dataDir, FILE) : '';
  }

  /** Carga o crea la identidad. Es idempotente. */
  load() {
    if (this.state) return this.state;
    let stored = null;
    try {
      stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      stored = null;
    }

    if (stored?.privateKey) {
      try {
        const privateKey = crypto.createPrivateKey({
          key: unb64(stored.privateKey),
          format: 'der',
          type: 'pkcs8',
        });
        this.state = {
          privateKey,
          publicKey: crypto.createPublicKey(privateKey),
          token: typeof stored.token === 'string' ? stored.token : '',
          tokenExpiresAt: Number(stored.tokenExpiresAt) || 0,
        };
        return this.state;
      } catch {
        this.logger('warn', 'Atelier Field: la identidad guardada no se pudo leer; se crea una nueva');
      }
    }

    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    this.state = { privateKey, publicKey, token: '', tokenExpiresAt: 0 };
    this.save();
    this.logger('info', 'Atelier Field: identidad de esta instalación creada');
    return this.state;
  }

  save() {
    if (!this.file || !this.state) return;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const payload = {
        v: 1,
        privateKey: b64(this.state.privateKey.export({ type: 'pkcs8', format: 'der' })),
        token: this.state.token,
        tokenExpiresAt: this.state.tokenExpiresAt,
      };
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      try {
        fs.chmodSync(this.file, 0o600);
      } catch {
        /* Windows no usa permisos POSIX */
      }
    } catch (error) {
      this.logger('warn', `Atelier Field: no se pudo guardar la identidad (${error?.message || error})`);
    }
  }

  /** Clave pública en base64 (32 bytes): lo único que ve el relay. */
  installKey() {
    return b64(rawPublicKey(this.load().publicKey));
  }

  /** Token vigente, o vacío si venció o nunca hubo. */
  token() {
    const state = this.load();
    if (state.token && state.tokenExpiresAt > Date.now() + 60_000) return state.token;
    return '';
  }

  setToken(token, expiresAt) {
    const state = this.load();
    state.token = String(token || '');
    state.tokenExpiresAt = Number(expiresAt) || 0;
    this.save();
  }

  /**
   * Firma el desafío del relay con la clave de la instalación.
   *
   * Junto con la clave pública se envía la firma del PRODUCTO sobre esa clave
   * (`approval`), que es lo que le dice al relay «esta instalación salió de un
   * Atelier legítimo» sin que el instalador lleve ningún secreto.
   */
  signChallenge(challenge) {
    const state = this.load();
    const challengeBytes = Buffer.from(String(challenge || ''), 'base64url');
    return {
      installKey: this.installKey(),
      signature: b64(crypto.sign(null, challengeBytes, state.privateKey)),
    };
  }
}
