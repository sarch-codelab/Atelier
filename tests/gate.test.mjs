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

/** Nonce con forma válida: el ticket ya no se emite sin él. */
const nonceValido = () => createConnectionNonce();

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
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: nonceValido() });
  const socket = fakeSocket();
  const gate = openGate({ store, socketId: 's4', close: socket.close, setTimer: (fn) => ({ fn, unref() {} }) });
  assert.equal(gate.handle({ type: 'auth', ticket: ticket.ticket }).reason, 'ticket');
  assert.equal(gate.identity, null);
});

test('un ticket ya usado no vuelve a abrir', () => {
  const store = createTicketStore();
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x' , connectionNonce: nonceValido() });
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
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x' , connectionNonce: nonceValido() });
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
  const uno = store.issue({ accountId: 'ana', studioId: 'st_a' , connectionNonce: nonceValido() });
  const dos = store.issue({ accountId: 'luis', studioId: 'st_b' , connectionNonce: nonceValido() });
  const gate = openGate({ store, socketId: 's9', setTimer: () => ({ unref() {} }) });
  assert.equal(gate.authenticate(uno.ticket).accountId, 'ana');
  // Un segundo ticket no puede cambiar de cuenta en el mismo socket.
  assert.equal(gate.authenticate(dos.ticket), null);
  assert.equal(gate.identity.accountId, 'ana');
});

test('el registro rechaza al nuevo en vez de expulsar a un legítimo', () => {
  const store = createTicketStore();
  const registry = createGateRegistry({ maxPending: 2, maxPendingPerOrigin: 8 });
  const sockets = [];
  for (let i = 0; i < 3; i += 1) {
    const socket = fakeSocket();
    sockets.push(socket);
    const gate = openGate({ store, socketId: `r${i}`, close: socket.close, setTimer: () => ({ unref() {} }) });
    // Orígenes distintos: así el que decide es el tope global, no el de IP.
    const result = registry.add(`r${i}`, gate, { origin: `10.0.0.${i + 1}` });
    if (i < 2) assert.equal(result.accepted, true);
    else {
      // El tercero no entra, y a los dos que ya esperaban no se los toca.
      assert.equal(result.accepted, false);
      assert.equal(result.reason, 'sin capacidad');
    }
  }
  assert.equal(sockets[0].closed.length, 0, 'el viejo legítimo NO se expulsa');
  assert.equal(sockets[1].closed.length, 0);
  assert.equal(registry.pending, 2);
});

test('un socket autenticado no cuenta para el tope', () => {
  const store = createTicketStore();
  const registry = createGateRegistry({ maxPending: 1, maxPendingPerOrigin: 1 });
  const s1 = fakeSocket();
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x' , connectionNonce: nonceValido() });
  const gate1 = openGate({ store, socketId: 'a', close: s1.close, setTimer: () => ({ unref() {} }) });
  gate1.authenticate(ticket.ticket);
  registry.add('a', gate1);

  const s2 = fakeSocket();
  const gate2 = openGate({ store, socketId: 'b', close: s2.close, setTimer: () => ({ unref() {} }) });
  const result = registry.add('b', gate2);
  // El autenticado no se toca; hay 2 abiertos pero solo 1 pendiente.
  assert.equal(result.accepted, true);
  assert.equal(s1.closed.length, 0);
  assert.equal(s2.closed.length, 0);
});

test('los valores por defecto son conservadores', () => {
  assert.equal(GATE_DEFAULTS.authTimeoutMs, 5_000);
  assert.equal(GATE_DEFAULTS.maxPreAuthMessages, 3);
  assert.ok(GATE_DEFAULTS.maxPending > 0);
  // El cupo por IP tiene que ser chico: si fuera igual al global, una sola IP
  // llenaría la cola y el cupo no serviría para nada.
  assert.ok(GATE_DEFAULTS.maxPendingPerOrigin < GATE_DEFAULTS.maxPending / 4);
  assert.ok(GATE_DEFAULTS.maxPendingPerOrigin >= 2, 'un cliente necesita reintentar');
  assert.ok(GATE_DEFAULTS.staleAfterMs >= GATE_DEFAULTS.authTimeoutMs * 2);
});

/* ------------------------------------------------------------------ */
/* El nonce no puede quemar un ticket válido                           */
/* ------------------------------------------------------------------ */

function gateConNonce(options = {}) {
  const store = createTicketStore();
  const socket = fakeSocket();
  let clock = 1_000_000;
  const gate = openGate({
    store,
    socketId: 'n1',
    close: socket.close,
    now: () => clock,
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
    ...options,
  });
  return { store, socket, gate, advance: (ms) => (clock += ms) };
}

test('un nonce equivocado NO quema el ticket', () => {
  const { store, gate, socket } = gateConNonce();
  const nonce = createConnectionNonce();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: nonce });

  // Primero un socket que vio la URL pero no el nonce: manda basura.
  const primero = gate.authenticate(ticket, 'nonce-inventado');
  assert.equal(primero, null, 'el nonce falso no debe abrir');
  assert.equal(socket.closed[0]?.code, 4401);

  // El ticket tiene que seguir vivo para su dueño.
  assert.equal(store.size(), 1, 'el ticket no se gastó con el nonce malo');
});

test('el dueño del ticket entra después del intento fallido', () => {
  const { store } = gateConNonce();
  const nonce = createConnectionNonce();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: nonce });

  // Atacante (otro socket) con nonce equivocado.
  const atacante = openGate({ store, socketId: 'atk', setTimer: () => ({ unref() {} }) });
  assert.equal(atacante.authenticate(ticket, 'nope'), null);

  // El socket legítimo, con el nonce correcto, sí entra.
  const dueño = openGate({ store, socketId: 'ok', setTimer: () => ({ unref() {} }) });
  const sesion = dueño.authenticate(ticket, nonce);
  assert.equal(sesion.accountId, 'ana');
  assert.equal(sesion.studioId, 'st_x');
});

test('con el nonce correcto el ticket se gasta y no se reusa', () => {
  const { store } = gateConNonce();
  const nonce = createConnectionNonce();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: nonce });

  const uno = openGate({ store, socketId: 'a', setTimer: () => ({ unref() {} }) });
  assert.ok(uno.authenticate(ticket, nonce));
  assert.equal(store.size(), 0, 'el canje bueno lo borra');

  const dos = openGate({ store, socketId: 'b', setTimer: () => ({ unref() {} }) });
  assert.equal(dos.authenticate(ticket, nonce), null, 'un solo uso');
});

test('un ticket sin nonce no exige nonce (vía URL)', () => {
  const { store } = gateConNonce();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x' , connectionNonce: nonceValido() });
  assert.ok(store.redeemIfMatch(ticket, { connectionNonce: undefined }));
});

test('el ticket tampoco se gasta si el socket ya estaba cerrado', () => {
  const { store, gate } = gateConNonce();
  const nonce = nonceValido();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: nonce });
  gate.close(1000, 'por fuera');
  assert.equal(gate.authenticate(ticket, nonce), null);
  assert.equal(store.size(), 1, 'un socket cerrado no consume el ticket de nadie');
});

/* ------------------------------------------------------------------ */
/* Abuso de la cola de pendientes                                      */
/* ------------------------------------------------------------------ */

test('un atacante desde una IP no puede llenar la cola global', () => {
  const store = createTicketStore();
  const registry = createGateRegistry({ maxPending: 10, maxPendingPerOrigin: 3 });
  const abiertos = [];
  for (let i = 0; i < 3; i += 1) {
    const socket = fakeSocket();
    const gate = openGate({ store, socketId: `a${i}`, close: socket.close, setTimer: () => ({ unref() {} }) });
    assert.equal(registry.add(`a${i}`, gate, { origin: '203.0.113.9' }).accepted, true);
    abiertos.push(socket);
  }
  const extra = fakeSocket();
  const gate = openGate({ store, socketId: 'a9', close: extra.close, setTimer: () => ({ unref() {} }) });
  const result = registry.add('a9', gate, { origin: '203.0.113.9' });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'cupo del origen');
  assert.equal(registry.pendingFor('203.0.113.9'), 3);
  // Nadie de esa IP fue expulsado: solo el nuevo se quedó afuera.
  assert.equal(abiertos.every((s) => s.closed.length === 0), true);
});

test('otra IP sí entra aunque la primera esté topada', () => {
  const store = createTicketStore();
  const registry = createGateRegistry({ maxPending: 10, maxPendingPerOrigin: 2 });
  for (let i = 0; i < 2; i += 1) {
    const gate = openGate({ store, socketId: `r${i}`, setTimer: () => ({ unref() {} }) });
    registry.add(`r${i}`, gate, { origin: '198.51.100.1' });
  }
  const legitimo = openGate({ store, socketId: 'ok', setTimer: () => ({ unref() {} }) });
  assert.equal(registry.add('ok', legitimo, { origin: '192.0.2.5' }).accepted, true);
});

test('el tope global rechaza al nuevo sin tocar a los que esperan', () => {
  const store = createTicketStore();
  const registry = createGateRegistry({ maxPending: 2, maxPendingPerOrigin: 8 });
  const viejos = [];
  for (let i = 0; i < 2; i += 1) {
    const socket = fakeSocket();
    const gate = openGate({ store, socketId: `v${i}`, close: socket.close, setTimer: () => ({ unref() {} }) });
    registry.add(`v${i}`, gate, { origin: `10.9.0.${i}` });
    viejos.push(socket);
  }
  const nuevo = fakeSocket();
  const gate = openGate({ store, socketId: 'nuevo', close: nuevo.close, setTimer: () => ({ unref() {} }) });
  const result = registry.add('nuevo', gate, { origin: '10.9.0.9' });
  assert.equal(result.accepted, false);
  assert.equal(viejos[0].closed.length, 0);
  assert.equal(viejos[1].closed.length, 0);
});

test('solo se reciclan los pendientes muertos por edad', () => {
  const store = createTicketStore();
  let clock = 1_000_000;
  const registry = createGateRegistry({ maxPending: 2, maxPendingPerOrigin: 8, staleAfterMs: 10_000, now: () => clock });
  const viejo = fakeSocket();
  const gViejo = openGate({ store, socketId: 'viejo', close: viejo.close, setTimer: () => ({ unref() {} }) });
  registry.add('viejo', gViejo, { origin: '10.1.1.1' });
  const fresco = fakeSocket();
  const gFresco = openGate({ store, socketId: 'fresco', close: fresco.close, setTimer: () => ({ unref() {} }) });
  clock += 1_000;
  registry.add('fresco', gFresco, { origin: '10.1.1.2' });

  // Pasa el tiempo: el viejo ya está muerto, el fresco no.
  clock += 9_500;
  const nuevo = fakeSocket();
  const gNuevo = openGate({ store, socketId: 'nuevo', close: nuevo.close, setTimer: () => ({ unref() {} }) });
  const result = registry.add('nuevo', gNuevo, { origin: '10.1.1.3' });
  assert.equal(result.accepted, true);
  assert.deepEqual(result.closed, ['viejo'], 'solo el muerto por edad');
  assert.equal(viejo.closed[0].code, 4429);
  assert.equal(fresco.closed.length, 0, 'el que está a tiempo no se toca');
});

test('el cupo se libera cuando un pendiente se autentica', () => {
  const store = createTicketStore();
  const registry = createGateRegistry({ maxPending: 4, maxPendingPerOrigin: 1 });
  const ticket = store.issue({ accountId: 'ana', studioId: 'st_x' , connectionNonce: nonceValido() });
  const gate = openGate({ store, socketId: 'a', setTimer: () => ({ unref() {} }) });
  registry.add('a', gate, { origin: '10.2.2.2' });
  assert.equal(registry.pendingFor('10.2.2.2'), 1);
  gate.authenticate(ticket.ticket);
  assert.equal(registry.pendingFor('10.2.2.2'), 0, 'autenticado deja de ocupar cupo');

  const otro = openGate({ store, socketId: 'b', setTimer: () => ({ unref() {} }) });
  assert.equal(registry.add('b', otro, { origin: '10.2.2.2' }).accepted, true);
});
