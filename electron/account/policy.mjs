/**
 * ATELIER — política de correo verificado, del lado del relay.
 *
 * ## Por qué existe este módulo
 *
 * InfiniHon tiene su propia verificación por código de 6 dígitos, pero **no
 * bloquea el inicio de sesión**: su función solo escribe
 * `profiles.email_verified_at`. Y como el proyecto tiene
 * `mailer_autoconfirm = true`, Supabase considera el correo confirmado y el ID
 * token del OAuth Server sale con `email_verified: true` **aunque nadie haya
 * pasado por el código**.
 *
 * Conclusión: `email_verified` del token no sirve para decidir. Si el relay se
 * guiara por ese claim, cualquier registro sin verificar entraría a un Studio.
 *
 * ## Qué hace este módulo
 *
 * Consulta el campo real (`profiles.email_verified_at`) con una credencial de
 * servicio que **nunca** viaja al `.exe`, y **falla cerrado**: ante duda, sin
 * configuración, con error de red o con respuesta rara, **no hay sesión**.
 *
 * Falla cerrado de verdad, no "por defecto sí":
 *
 * | Situación | Resultado |
 * | --- | --- |
 * | sin `fetchVerification` configurado | 403 `sin_politica` |
 * | timeout / red caída | 403 `sin_respuesta` |
 * | 401/403 del proveedor (clave vencida) | 403 `sin_respuesta` |
 * | respuesta sin el campo esperado | 403 `sin_respuesta` |
 * | `email_verified_at` nulo o vacío | 403 `correo_sin_verificar` |
 * | fecha del futuro (imposible) | 403 `correo_sin_verificar` |
 * | fecha válida en el pasado | **pasa** |
 *
 * Este módulo es la parte pura: recibe una función que consulta y decide. La
 * consulta concreta (URL, clave de servicio) la arma el relay y no está acá.
 */

/** Códigos de rechazo. Son estables: el cliente y los logs dependen de ellos. */
export const EMAIL_REJECTIONS = Object.freeze({
  NO_POLICY: 'sin_politica',
  NO_ANSWER: 'sin_respuesta',
  UNVERIFIED: 'correo_sin_verificar',
});

const REJECTION_STATUS = Object.freeze({
  [EMAIL_REJECTIONS.NO_POLICY]: 403,
  [EMAIL_REJECTIONS.NO_ANSWER]: 403,
  [EMAIL_REJECTIONS.UNVERIFIED]: 403,
});

/**
 * Decide si una cuenta puede abrir sesión según su correo.
 *
 * `fetchVerification(sub)` debe devolver:
 *   - `{ ok: true, emailVerifiedAt: string | null }` cuando consultó bien;
 *   - `{ ok: false, reason }` cuando no pudo consultar.
 *
 * Cualquier otra cosa se trata como `ok: false`: no se adivina.
 *
 * @returns {Promise<{ok: true} | {ok: false, code: string, status: number}>}
 */
export async function checkEmailVerified({
  sub,
  accountEmailVerifier = null,
  now = Date.now,
  /**
   * Tolerancia para relojes desfasados entre el proveedor y el relay. Un poco
   * de holgura evita rechazar a alguien verificado por un segundo de deriva,
   * sin abrir la puerta a fechas inventadas.
   */
  clockSkewMs = 5 * 60_000,
} = {}) {
  const reject = (code) => ({ ok: false, code, status: REJECTION_STATUS[code] });

  if (!sub || typeof sub !== 'string') return reject(EMAIL_REJECTIONS.NO_ANSWER);
  // Sin verificador no se puede comprobar nada, y no comprobar no es permitir.
  if (typeof accountEmailVerifier !== 'function') return reject(EMAIL_REJECTIONS.NO_POLICY);

  let result;
  try {
    result = await accountEmailVerifier(sub);
  } catch {
    // Una excepción en la consulta es una consulta que no ocurrió.
    return reject(EMAIL_REJECTIONS.NO_ANSWER);
  }

  if (!result || result.ok !== true) return reject(EMAIL_REJECTIONS.NO_ANSWER);
  // `email_verified_at` tiene que venir como propiedad. `undefined` (campo
  // ausente por un cambio de esquema) no es lo mismo que `null` (sin verificar),
  // pero los dos rechazan: no se asume nada.
  if (!('emailVerifiedAt' in result)) return reject(EMAIL_REJECTIONS.NO_ANSWER);

  const value = result.emailVerifiedAt;
  if (value === null || value === '') return reject(EMAIL_REJECTIONS.UNVERIFIED);
  if (typeof value !== 'string') return reject(EMAIL_REJECTIONS.UNVERIFIED);

  const when = Date.parse(value);
  if (Number.isNaN(when)) return reject(EMAIL_REJECTIONS.UNVERIFIED);
  // Una fecha muy en el futuro sería un valor inventado o un reloj roto: no
  // prueba que la persona haya verificado nada.
  if (when > now() + clockSkewMs) return reject(EMAIL_REJECTIONS.UNVERIFIED);

  return { ok: true, verifiedAt: new Date(when).toISOString() };
}

/**
 * Envuelve la política en una respuesta HTTP para el relay, para que no haya
 * dos maneras distintas de decir "no".
 */
export function emailPolicyResponse(decision) {
  if (decision?.ok) return { status: 200, body: null };
  return {
    status: decision?.status || 403,
    body: { ok: false, code: decision?.code || EMAIL_REJECTIONS.NO_ANSWER },
  };
}
