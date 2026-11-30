/**
 * La compuerta del WebSocket: **nada antes del ticket**.
 *
 * Estas pruebas simulan el socket y comprueban tres cosas que en producción
 * cuestan caro si fallan:
 *   1. antes de autenticar no existe sesión, ni sala, ni cuenta;
 *   2. los mensajes pre-auth no se procesan ni se guardan: se descartan;
 *   3. sin credencial, el socket se cierra solo (tiempo, flood, capacidad).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createGateRegistry, GATE_DEFAULTS, openGate } from '../relay/account/gate.mjs';
import { createConnectionNonce, createTicketStore } from '../relay/account/ticket.mjs';

/** Socket de prueba: registra los cierres con su código. */
function fakeSocket() {
  const closed = [];
  return { closed, close: (_id, code, reason) => closed.push({ code, reason }) };
}

function setup(options = {}) {
  const store = createTicketStore();
  const socket = fakeSocket();
  let clock = 1_000_000;
  const gate = openGate({
    store,
    socketId: 's1',
    close: socket.close,
    now: () => clock,
    // Temporizador manual: las pruebas deciden cuándo vence.
    setTimer: (fn) => ({ fn, unref() {} }),
    clearTimer: () => {},
    ...options,
  });
  return { store, socket, gate, advance: (ms) => (clock += ms) };
}

test('un socket recién abierto no tiene identidad', () => {
  const { gate } = setup();
  assert.equal(gate.identity, null);
  assert.equal(gate.closed, false);
});

test('sin ticket, los mensajes se descartan y se cuentan', () => {
  const { gate } = setup();
  assert.deepEqual(gate.handle({ type: 'offer', sdp: 'v=0' }), { ok: false, reason: 'sin credencial' });
  assert.deepEqual(gate.handle({ type: 'ice', candidate: 'x' }), { ok: false, reason: 'sin credencial' });
  assert.deepEqual(gate.handle({ type: 'answer' }), { ok: false, reason: 'sin credencial' });
  // Al cuarto se cierra por flood: no puede inundar esperando a "acertar".
  assert.deepEqual(gate.handle({ type: 'answer' }), { ok: false, reason: 'flood' });
  assert.equal(gate.closed, true);
});

test('una primera trama válida abre la sesión y no se reenvía', () => {
  const { gate } = setup();
  // Se emite un ticket con nonce de conexión.
  const nonce = createConnectionNonce();
  const store2 = createTicketStore();
  const ticket = store2.issue({ accountId: 'ana', studioId: 'st_canal1', deviceId: 'iphone', sessionId: 'ses', connectionNonce: nonce });

  const local = openGate({ store: store2, socketId: 's2', setTimer: (fn) => ({ fn, unref() {} }) });
  const result = local.handle({ type: 'auth', ticket: ticket.ticket, connectionNonce: nonce });
  // El mensaje de auth no pasa a la capa de sesiones: ya hizo su trabajo.
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'autenticado');
  assert.deepEqual(local.identity, {
    accountId: 'ana',
    studioId: 'st_canal1',
    deviceId: 'iphone',
    sessionId: 'ses',
  });
  // Y ahora los mensajes sí pasan, tal cual.
  assert.deepEqual(local.handle({ type: 'offer', sdp: 'v=0' }), { ok: true, message: { type: 'offer', sdp: 'v=0' } });
});

test('un ticket de otra conexión (nonce distinto) se rechaza', () => {
  const store = createTicketStore();
  const ticket = store.issue({
    accountId: 'ana',
    studioId: 'st_x',
    sessionId: 's',
    connectionNonce: createConnectionNonce(),
  });
  const socket = fakeSocket();
  const gate = openGate({ store, socketId: 's3', close: socket.close, setTimer: (fn) => ({ fn, unref() {} }) });
  const result = gate.handle({ type: 'auth', ticket: ticket.ticket, connectionNonce: 'otro-nonce' });
  assert.equal(result.ok, false);
  assert.equal(gate.identity, null);
  assert.equal(socket.closed.at(-1).code, 4401);
});

test('un ticket válido pero sin el nonce exigido se rechaza', () => {
  const store = createTicketStore();
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: 'abc' });
  const socket = fakeSocket();
  const gate = openGate({ store, socketId: 's4', close: socket.close, setTimer: (fn) => ({ fn, unref() {} }) });
  assert.equal(gate.handle({ type: 'auth', ticket: ticket.ticket }).reason, 'ticket');
  assert.equal(gate.identity, null);
});

test('un ticket ya usado no vuelve a abrir', () => {
  const store = createTicketStore();
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x' });
  const gate = openGate({ store, socketId: 's5', setTimer: (fn) => ({ fn, unref() {} }) });
  assert.ok(gate.authenticate(ticket.ticket));
  // Otro socket con el mismo ticket: el almacén ya lo borró.
  const otro = openGate({ store, socketId: 's6', setTimer: (fn) => ({ fn, unref() {} }) });
  assert.equal(otro.authenticate(ticket.ticket), null);
  assert.equal(otro.identity, null);
});

test('si no se presenta ticket a tiempo, el socket se cierra', () => {
  let trigger = null;
  const socket = fakeSocket();
  const store = createTicketStore();
  const gate = openGate({
    store,
    socketId: 's7',
    close: socket.close,
    authTimeoutMs: 5_000,
    setTimer: (fn) => {
      trigger = fn;
      return { unref() {} };
    },
    clearTimer: () => {},
  });
  assert.equal(socket.closed.length, 0);
  trigger(); // el reloj de la compuerta vence
  assert.equal(gate.closed, true);
  assert.equal(gate.identity, null);
  assert.equal(socket.closed[0].code, 4408);
});

test('autenticarse cancela el temporizador de cierre', () => {
  let cleared = false;
  const store = createTicketStore();
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x' });
  const gate = openGate({
    store,
    socketId: 's8',
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {
      cleared = true;
    },
  });
  assert.ok(gate.authenticate(ticket.ticket));
  assert.equal(cleared, true);
});

test('no se reautentica sobre una sesión abierta', () => {
  const store = createTicketStore();
  const uno = store.issue({ accountId: 'ana', studioId: 'st_a' });
  const dos = store.issue({ accountId: 'luis', studioId: 'st_b' });
  const gate = openGate({ store, socketId: 's9', setTimer: () => ({ unref() {} }) });
  assert.equal(gate.authenticate(uno.ticket).accountId, 'ana');
  // Un segundo ticket no puede cambiar de cuenta en el mismo socket.
  assert.equal(gate.authenticate(dos.ticket), null);
  assert.equal(gate.identity.accountId, 'ana');
});

test('el registro cierra los sockets más viejos sin autenticar', () => {
  const store = createTicketStore();
  const registry = createGateRegistry({ maxPending: 2 });
  const sockets = [];
  for (let i = 0; i < 3; i += 1) {
    const socket = fakeSocket();
    sockets.push(socket);
    const gate = openGate({ store, socketId: `r${i}`, close: socket.close, setTimer: () => ({ unref() {} }) });
    registry.add(`r${i}`, gate);
  }
  // Con tope 2 y tres sockets, el más viejo (r0) se cierra.
  assert.equal(sockets[0].closed.length, 1);
  assert.equal(sockets[0].closed[0].code, 4429);
  assert.equal(sockets[2].closed.length, 0, 'el recién llegado no se sacrifica');
});

test('un socket autenticado no cuenta para el tope', () => {
  const store = createTicketStore();
  const registry = createGateRegistry({ maxPending: 1 });
  const s1 = fakeSocket();
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x' });
  const gate1 = openGate({ store, socketId: 'a', close: s1.close, setTimer: () => ({ unref() {} }) });
  gate1.authenticate(ticket.ticket);
  registry.add('a', gate1);

  const s2 = fakeSocket();
  const gate2 = openGate({ store, socketId: 'b', close: s2.close, setTimer: () => ({ unref() {} }) });
  registry.add('b', gate2);
  // El autenticado no se toca; hay 2 abiertos pero solo 1 pendiente.
  assert.equal(s1.closed.length, 0);
  assert.equal(s2.closed.length, 0);
});

test('los valores por defecto son conservadores', () => {
  assert.equal(GATE_DEFAULTS.authTimeoutMs, 5_000);
  assert.equal(GATE_DEFAULTS.maxPreAuthMessages, 3);
  assert.ok(GATE_DEFAULTS.maxPending > 0);
});
