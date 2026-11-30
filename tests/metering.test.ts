/**
 * Pruebas del medidor de audio.
 *
 * La pregunta que responden no es "¿dibuja una barra?" sino "¿miente?". Un
 * medidor que dice `SAT` cuando no hubo recorte es peor que no tener medidor,
 * porque el operador deja de mirarlo.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clipsFloat, isAlto, nivelTag, peakOfBytes } from '../src/engine/metering';

function bytes(...values: number[]) {
  return new Uint8Array(values);
}

function floats(...values: number[]) {
  return new Float32Array(values);
}

test('peakOfBytes: silencio es cero y el centro de la escala también', () => {
  assert.equal(peakOfBytes(bytes(128, 128, 128)), 0);
  assert.equal(peakOfBytes(bytes()), 0);
});

test('peakOfBytes: mide la mayor desviación del centro, con signo', () => {
  // 128 es cero; 192 es +0.5 y 64 es -0.5. Ambos valen lo mismo.
  assert.equal(peakOfBytes(bytes(128, 192, 128)), 0.5);
  assert.equal(peakOfBytes(bytes(128, 64, 128)), 0.5);
  // Un valor a la izquierda no cancela a uno a la derecha: se toma el máximo.
  assert.equal(peakOfBytes(bytes(0, 128, 255)), 1);
});

test('clipsFloat: 0.999 no es saturación', () => {
  // Es la razón de existir de este detector. Con bytes, 0.99 y 1.0 son el
  // mismo valor; con flotantes no, y afirmar "satura" sin distinguirlos sería
  // una indicación engañosa.
  assert.equal(clipsFloat(floats(0.999, -0.999, 0.5)), false);
  assert.equal(clipsFloat(floats(1)), true);
  assert.equal(clipsFloat(floats(-1)), true);
  // La Web Audio API puede entregar algo por encima de 1 en un compresor con
  // make-up: también cuenta.
  assert.equal(clipsFloat(floats(0.2, -1.4)), true);
});

test('clipsFloat: una ventana silenciosa no enciende nada', () => {
  assert.equal(clipsFloat(floats(0, 0, 0, 0)), false);
  assert.equal(clipsFloat(floats()), false);
});

test('ALTO es un umbral de mezcla, no de calidad', () => {
  assert.equal(isAlto(70), false); // justo en el borde no avisa
  assert.equal(isAlto(70.1), true);
  assert.equal(isAlto(100), true);
  assert.equal(nivelTag(69), null);
  assert.equal(nivelTag(96), 'ALTO');
});

test('la etiqueta se llama ALTO y nunca CLIP', () => {
  // Regresión: el nombre anterior afirmaba recorte donde no lo había.
  for (let p = 0; p <= 100; p++) {
    assert.notEqual(nivelTag(p), 'CLIP');
  }
});
