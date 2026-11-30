/**
 * Lectura de medidores de audio, en funciones puras.
 *
 * Están separadas del motor para poder probarlas con números: lo importante de
 * un medidor no es que se dibuje, es que **no diga más de lo que sabe**.
 */

/** Mayor magnitud absoluta de una ventana de bytes sin signo (0..255, centro 128). */
export function peakOfBytes(buffer: Uint8Array): number {
  let peak = 0;
  for (let i = 0; i < buffer.length; i++) {
    const value = Math.abs(buffer[i] - 128) / 128;
    if (value > peak) peak = value;
  }
  return peak;
}

/**
 * ¿Esta ventana de punto flotante alcanza el techo de la escala?
 *
 * Solo 1.0 (o más) demuestra saturación: la salida de la Web Audio API está
 * acotada a ±1.0 y cualquier muestra que llegue ahí significa que no entraba
 * más señal. Un 0.999 **no** es saturación, y por eso no se usa un umbral
 * "casi": con bytes esa distinción es imposible, con flotantes es exacta.
 */
export function clipsFloat(buffer: Float32Array): boolean {
  for (let i = 0; i < buffer.length; i++) {
    if (Math.abs(buffer[i]) >= 1) return true;
  }
  return false;
}

/**
 * Aviso de mezcla, derivado del nivel y no de la calidad final.
 *
 * `percent` es la posición en una escala **visual** que no está calibrada en
 * dBFS. Pasar del 70 % solo dice "hay mucha señal", y el nombre lo refleja:
 * `ALTO`, no `CLIP`.
 */
export function isAlto(percent: number): boolean {
  return percent > 70;
}

/** La etiqueta de nivel. Existe para que ningún componente invente la suya. */
export function nivelTag(percent: number): 'ALTO' | null {
  return isAlto(percent) ? 'ALTO' : null;
}
