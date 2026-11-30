/**
 * Límites de intentos de vinculación: por **código** y por **conexión**.
 *
 * ## Por qué no alcanza el límite por IP que ya existe
 *
 * `signaling.mjs` cuenta fallos por `ip`, y eso funciona en la LAN. Pero un
 * teléfono que entra por el relay llega a través del puente, que reporta
 * `conn.ip = 'relay'` para todos: no conoce la IP real, y aunque el relay la
 * conozca, pasársela al host sería confiar en un dato armado con cabeceras.
 * Con una sola clave compartida por todos los teléfonos del mundo pasan dos
 * cosas a la vez:
 *
 *  - **cualquier teléfono ajeno** que falle ocho veces deja sin poder vincular
 *    a **todos** los demás durante un minuto: un extraño provoca una caída;
 *  - y como el atacante comparte esa clave, el límite **no lo frena a él**.
 *
 * La IP del puente no sirve ni para proteger ni para repartir. Lo que sí es
 * propio de cada intento es **el código** (que hay que adivinar) y **la
 * conexión** (que hay que abrir). Esos son los dos ejes de este módulo.
 *
 * ## Qué frena cada límite
 *
 * | Límite | Sí frena | No frena |
 * | --- | --- | --- |
 * | Por código (5 fallos / 5 min) | Fuerza bruta contra **ese** código | Probar códigos distintos |
 * | Por conexión (8 fallos) | Un teléfono que prueba y prueba | Abrir varias conexiones |
 * | Por IP (LAN, ya existía) | Un equipo de la LAN en bucle | Varios equipos; por el relay, nada |
 *
 * Ninguno basta solo y **ninguno detiene un ataque distribuido**. Sumados, el
 * costo de adivinar un código de 40 bits (8 símbolos de un alfabeto de 32) deja
 * de ser una vía práctica. No prometen invulnerabilidad y no se documentan así.
 *
 * ## Las ventanas
 *
 * El vencimiento del bloqueo por código se mide **desde el primer fallo**, no
 * desde el último: si fuera desde el último, un atacante mantendría el código
 * bloqueado para siempre sin acertar nunca. Al vencer, el operador genera un
 * código nuevo, que cuesta un clic.
 */

/** Fallos que tolera un código antes de quemarse (sumando todas las conexiones). */
export const CODE_MAX_FAILURES = 5;

/** Cuánto dura el bloqueo de un código quemado, desde su primer fallo. */
export const CODE_FAILURE_WINDOW_MS = 5 * 60_000;

/** Fallos que tolera una conexión antes de cerrarse. */
export const CONNECTION_MAX_FAILURES = 8;

/**
 * Crea el registro de intentos.
 *
 * @param {object} [options]
 * @param {() => number} [options.now] reloj inyectable (pruebas)
 * @param {number} [options.codeMaxFailures]
 * @param {number} [options.codeWindowMs]
 * @param {number} [options.connectionMaxFailures]
 */
export function createAttemptLimiter(options = {}) {
  const now = options.now || (() => Date.now());
  const codeMaxFailures = options.codeMaxFailures ?? CODE_MAX_FAILURES;
  const codeWindowMs = options.codeWindowMs ?? CODE_FAILURE_WINDOW_MS;
  const connectionMaxFailures = options.connectionMaxFailures ?? CONNECTION_MAX_FAILURES;

  /** @type {Map<string, {failures:number, firstAt:number}>} */
  const byCode = new Map();
  /** @type {Map<string, {failures:number}>} */
  const byConnection = new Map();

  function prune() {
    const at = now();
    for (const [code, record] of byCode) {
      if (at - record.firstAt > codeWindowMs) byCode.delete(code);
    }
  }

  /**
   * ¿Puede intentarse este código desde esta conexión?
   *
   * No consume cupo: `fail` es el que cuenta. Así un intento que no llega a
   * validarse no gasta el margen de nadie.
   *
   * @returns {{ok:true}|{ok:false, error:'code_locked'|'connection_locked', message:string, retryAfterMs:number}}
   */
  function check(code, connectionId) {
    prune();
    const at = now();
    const codeRecord = byCode.get(code);
    if (codeRecord && codeRecord.failures >= codeMaxFailures) {
      return {
        ok: false,
        error: 'code_locked',
        message: 'Ese código acumuló demasiados intentos fallidos; generá uno nuevo',
        retryAfterMs: Math.max(0, codeWindowMs - (at - codeRecord.firstAt)),
      };
    }
    const conn = byConnection.get(connectionId);
    if (conn && conn.failures >= connectionMaxFailures) {
      return {
        ok: false,
        error: 'connection_locked',
        message: 'Demasiados intentos fallidos desde este teléfono',
        retryAfterMs: 30_000,
      };
    }
    return { ok: true };
  }

  /** Registra un fallo. Se llama solo cuando el código **no** era válido. */
  function fail(code, connectionId) {
    const at = now();
    let record = byCode.get(code);
    if (!record || at - record.firstAt > codeWindowMs) {
      record = { failures: 0, firstAt: at };
      byCode.set(code, record);
    }
    record.failures += 1;

    let conn = byConnection.get(connectionId);
    if (!conn) {
      conn = { failures: 0 };
      byConnection.set(connectionId, conn);
    }
    conn.failures += 1;
  }

  /** Un acierto limpia ambos registros: era el teléfono correcto. */
  function succeed(code, connectionId) {
    byCode.delete(code);
    byConnection.delete(connectionId);
  }

  /** Olvida una conexión cerrada (para no crecer sin límite). */
  function forget(connectionId) {
    byConnection.delete(connectionId);
  }

  return {
    check,
    fail,
    succeed,
    forget,
    prune,
    size: () => ({ codes: byCode.size, connections: byConnection.size }),
  };
}

/**
 * Decide si hay que **cerrar** el socket después de un rechazo.
 *
 * Un código vencido, usado o mal escrito no es un ataque: es un usuario que se
 * equivocó o un QR que caducó. Cerrar ahí alimenta justo el bucle que tenía el
 * teléfono (cierra → reconecta → falla → reconecta). Cerrar es para el que
 * insiste.
 */
export function shouldCloseAfter(error) {
  return error === 'connection_locked';
}
