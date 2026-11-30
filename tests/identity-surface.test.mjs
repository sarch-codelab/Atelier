/**
 * La superficie de cuentas del relay, sin servidor: aquí se prueba **qué
 * upstream entra por la compuerta** y el camino feliz completo con un ticket
 * real. Las pruebas con WebSockets de verdad están en `relay-gate-e2e.test.mjs`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createTicketStore } from '../relay/account/ticket.mjs';
import { createIdentitySurface, mintTicket, readGateFlags } from '../relay/relay/identity.mjs';

const req = (url, extra = {}) => ({ url, headers: {}, socket: { remoteAddress: '127.0.0.1' }, ...extra });

test('bandera apagada: ningún socket entra a la compuerta', () => {
  const surface = createIdentitySurface({ enabled: false });
  assert.equal(surface.admit(req('/account'), 's1'), null);
  assert.equal(surface.admit(req('/signal?ticket=abcdefghijklmnopqrstuvwxyz'), 's2'), null);
});

test('bandera encendida: /signal sin ticket sigue el camino de siempre', () => {
  const surface = createIdentitySurface({ enabled: true });
  assert.equal(surface.admit(req('/signal'), 's1'), null);
  assert.equal(surface.admit(req('/relay'), 's2'), null);
});

test('bandera encendida: /account entra con la compuerta cerrada', () => {
  const surface = createIdentitySurface({ enabled: true });
  const resultado = surface.admit(req('/account'), 's1');
  assert.ok(resultado.gate);
  assert.equal(resultado.gate.identity, null, 'sin auth no hay identidad');
  assert.equal(surface.registry.pending, 1);
});

test('la vía URL está apagada por defecto: ?ticket= no abre nada', () => {
  const surface = createIdentitySurface({ enabled: true });
  // Con la vía URL apagada, `?ticket=` no se lee ni en /signal ni en /account.
  const resultado = surface.admit(req('/signal?ticket=abcdefghijklmnopqrstuvwxyz'), 's1');
  assert.equal(resultado, null, 'el ticket de la URL se ignora');
});

test('camino feliz: ticket con nonce válido autentica y deja pasar', () => {
  const surface = createIdentitySurface({ enabled: true });
  const { ticket, connectionNonce } = mintTicket(surface.store, {
    accountId: 'ana',
    studioId: 'st_canal1',
    sessionId: 'ses',
  });
  const { gate } = surface.admit(req('/account'), 's1');

  // Primero basura: se descarta.
  assert.deepEqual(gate.handle({ type: 'hello', code: '1' }), { ok: false, reason: 'sin credencial' });
  // Luego el auth verdadero.
  const auth = gate.handle({ type: 'auth', ticket, connectionNonce });
  assert.equal(auth.reason, 'autenticado');
  assert.deepEqual(gate.identity, { accountId: 'ana', studioId: 'st_canal1', deviceId: '', sessionId: 'ses' });
  // Y desde acá, los mensajes pasan.
  assert.equal(gate.handle({ type: 'offer', sdp: 'v=0' }).ok, true);
});

test('nonce incorrecto: no abre y no quema el ticket', () => {
  const surface = createIdentitySurface({ enabled: true });
  const { ticket, connectionNonce } = mintTicket(surface.store, { accountId: 'ana', studioId: 'st_x' });
  const { gate } = surface.admit(req('/account'), 's1');
  assert.equal(gate.handle({ type: 'auth', ticket, connectionNonce: 'otro' }).reason, 'ticket');
  assert.equal(surface.store.size(), 1, 'el ticket sigue vivo para su dueño');
  void connectionNonce;
});

test('ticket reutilizado: el segundo socket no entra', () => {
  const surface = createIdentitySurface({ enabled: true });
  const { ticket, connectionNonce } = mintTicket(surface.store, { accountId: 'ana', studioId: 'st_x' });
  const primero = surface.admit(req('/account'), 's1');
  assert.equal(primero.gate.handle({ type: 'auth', ticket, connectionNonce }).reason, 'autenticado');
  const segundo = surface.admit(req('/account'), 's2');
  assert.equal(segundo.gate.handle({ type: 'auth', ticket, connectionNonce }).reason, 'ticket');
});

test('ticket vencido: no abre', () => {
  let clock = 1_000_000;
  const store = createTicketStore({ now: () => clock });
  const propio = createIdentitySurface({ enabled: true, ticketStore: store });
  const { ticket, connectionNonce } = mintTicket(store, { accountId: 'ana', studioId: 'st_x' });
  clock += 30_001;
  const { gate } = propio.admit(req('/account'), 's1');
  assert.equal(gate.handle({ type: 'auth', ticket, connectionNonce }).reason, 'ticket');
});

test('sin ticket en la primera trama, el socket no tiene identidad', () => {
  const surface = createIdentitySurface({ enabled: true });
  const { gate } = surface.admit(req('/account'), 's1');
  assert.deepEqual(gate.handle({ type: 'auth' }), { ok: false, reason: 'sin credencial' });
  assert.equal(gate.identity, null);
});

test('un socket autenticado deja de ocupar cupo por IP', () => {
  const surface = createIdentitySurface({ enabled: true });
  const { ticket, connectionNonce } = mintTicket(surface.store, { accountId: 'ana', studioId: 'st_x' });
  const { gate } = surface.admit(req('/account'), 's1');
  assert.equal(surface.registry.pendingFor('127.0.0.1'), 1);
  gate.handle({ type: 'auth', ticket, connectionNonce });
  assert.equal(surface.registry.pendingFor('127.0.0.1'), 0);
});

test('la IP sale de la conexión, no de la cabecera, sin proxy de confianza', () => {
  const surface = createIdentitySurface({ enabled: true });
  const conCabecera = surface.clientIp({
    url: '/account',
    headers: { 'x-forwarded-for': '9.9.9.9' },
    socket: { remoteAddress: '127.0.0.1' },
  });
  assert.deepEqual(conCabecera, { ip: '127.0.0.1', source: 'directa', trusted: false });
});

test('con proxy de confianza, la IP sale de la cabecera', () => {
  const surface = createIdentitySurface({ enabled: true, trustedProxies: ['10.0.0.2'] });
  const resuelta = surface.clientIp({
    url: '/account',
    headers: { 'x-forwarded-for': '9.9.9.9, 198.51.100.7' },
    socket: { remoteAddress: '10.0.0.2' },
  });
  assert.equal(resuelta.ip, '198.51.100.7');
});

test('las banderas leen entorno y argumentos, y por defecto están apagadas', () => {
  const porDefecto = readGateFlags({ env: {}, args: [] });
  assert.equal(porDefecto.enabled, false);
  assert.equal(porDefecto.urlTicket, false);

  const porEnv = readGateFlags({ env: { ATELIER_ACCOUNT_GATE: '1' }, args: [] });
  assert.equal(porEnv.enabled, true);

  const porArg = readGateFlags({ env: {}, args: ['--account-gate'] });
  assert.equal(porArg.enabled, true);

  // 'true', 'yes' o '0' no encienden: solo '1', para que no haya sorpresas.
  assert.equal(readGateFlags({ env: { ATELIER_ACCOUNT_GATE: 'true' }, args: [] }).enabled, false);
  assert.equal(readGateFlags({ env: { ATELIER_ACCOUNT_GATE: '0' }, args: [] }).enabled, false);
});
