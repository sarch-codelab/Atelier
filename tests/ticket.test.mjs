/**
 * Ticket de conexión: el mecanismo que hace posible autenticar el WebSocket
 * desde Field, cuyo navegador no puede mandar cabeceras.
 *
 * Lo que se comprueba:
 *  - el ticket es opaco y no contiene la cuenta ni el Studio en claro;
 *  - un solo uso: el segundo canje falla, incluso con el mismo valor;
 *  - vence: pasado el TTL ya no sirve;
 *  - el relay prioriza la query (lo único que el navegador puede mandar) y
 *    acepta la cabecera como respaldo nativo;
 *  - los logs nunca muestran el ticket.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createConnectionNonce,
  createTicketStore,
  redactTicket,
  ticketFromUpgrade,
  TICKET_TTL_MS,
} from '../relay/account/ticket.mjs';

test('el ticket es opaco: 43 caracteres, sin datos legibles', () => {
  const store = createTicketStore();
  const { ticket, expiresIn } = store.issue({ accountId: 'cuenta-ana', studioId: 'st_canal1' });
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(ticket.length, 43);
  assert.ok(!ticket.includes('ana') && !ticket.includes('canal1'), 'el ticket no debe filtrar datos');
  assert.equal(expiresIn, TICKET_TTL_MS / 1000);
});

test('el ticket se canjea una sola vez', () => {
  const store = createTicketStore();
  const { ticket } = store.issue({ accountId: 'cuenta-ana', studioId: 'st_canal1', deviceId: 'iphone' });
  const first = store.redeem(ticket);
  assert.deepEqual(first, {
    accountId: 'cuenta-ana',
    studioId: 'st_canal1',
    deviceId: 'iphone',
    kind: 'phone',
    sessionId: '',
    connectionNonce: '',
  });
  assert.equal(store.redeem(ticket), null, 'el segundo canje debe fallar');
  assert.equal(store.size(), 0);
});

test('el ticket vence y no sobrevive al TTL', () => {
  let clock = 1_000;
  const store = createTicketStore({ now: () => clock });
  const { ticket } = store.issue({ accountId: 'cuenta-ana', studioId: 'st_canal1' });
  clock += TICKET_TTL_MS - 1;
  assert.ok(store.redeem(ticket), 'antes del TTL debe servir');

  const second = store.issue({ accountId: 'cuenta-ana', studioId: 'st_canal1' });
  clock += TICKET_TTL_MS + 1;
  assert.equal(store.redeem(second.ticket), null, 'vencido no debe servir');
});

test('un ticket de otra cuenta no abre el Studio de esta', () => {
  const store = createTicketStore();
  const deAna = store.issue({ accountId: 'ana', studioId: 'st_canal1' });
  const deLuis = store.issue({ accountId: 'luis', studioId: 'st_canal2' });
  assert.equal(store.redeem(deLuis.ticket).studioId, 'st_canal2');
  assert.equal(store.redeem(deAna.ticket).accountId, 'ana');
});

test('no se emite ticket sin cuenta o sin Studio', () => {
  const store = createTicketStore();
  assert.throws(() => store.issue({ accountId: '', studioId: 'st_x' }), /sin cuenta/);
  assert.throws(() => store.issue({ accountId: 'ana' }), /sin cuenta/);
});

test('el ticket se toma de la query (Field) y de la cabecera (nativo)', () => {
  // La forma es la real: base64url de 43 caracteres.
  const ticket = 'A'.repeat(43);
  assert.deepEqual(ticketFromUpgrade({ url: `/ws?ticket=${ticket}&studioId=st_x` }), {
    value: ticket,
    source: 'query',
  });
  assert.deepEqual(ticketFromUpgrade({ url: '/ws', headers: { 'x-atelier-ticket': ticket } }), {
    value: ticket,
    source: 'header',
  });
  assert.deepEqual(ticketFromUpgrade({ url: '/ws' }), { value: '', source: '' });
});

test('redactTicket borra ticket, code y token de una URL', () => {
  const url = 'wss://relay.example/ws?studioId=st_x&ticket=SEGUNDO&code=CODIGO&token=TOKEN';
  const safe = redactTicket(url);
  assert.ok(!safe.includes('SEGUNDO'));
  assert.ok(!safe.includes('CODIGO'));
  assert.ok(!safe.includes('TOKEN'));
  assert.ok(safe.includes('st_x'), 'lo que no es secreto se conserva para diagnosticar');
});

/* ------------------------------------------------------------------ */
/* Sesión del servicio Atelier                                         */
/* ------------------------------------------------------------------ */

test('la sesión del servicio nace de un access token ya validado', () => {
  const store = createTicketStore();
  const { sessionId, expiresIn } = store.openSession({ accountId: 'ana', deviceId: 'iphone', kind: 'phone' });
  assert.match(sessionId, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(sessionId.length, 32);
  assert.ok(expiresIn > 0);
  assert.deepEqual(store.getSession(sessionId), {
    sessionId,
    accountId: 'ana',
    deviceId: 'iphone',
    kind: 'phone',
  });
  assert.equal(store.getSession('no-existe'), null);
});

test('un ticket emitido para una sesión queda atado a ella', () => {
  const store = createTicketStore();
  const { sessionId } = store.openSession({ accountId: 'ana', deviceId: 'iphone' });
  const minted = store.issueForSession(sessionId, { studioId: 'st_canal1' });
  assert.ok(minted.ticket);
  const redeemed = store.redeem(minted.ticket);
  assert.equal(redeemed.sessionId, sessionId);
  assert.equal(redeemed.accountId, 'ana');
  assert.equal(redeemed.deviceId, 'iphone');
});

test('un ticket de sesión no sirve para otra sesión', () => {
  const store = createTicketStore();
  const ana = store.openSession({ accountId: 'ana', deviceId: 'iphone-ana' });
  const luis = store.openSession({ accountId: 'luis', deviceId: 'iphone-luis' });
  const deAna = store.issueForSession(ana.sessionId, { studioId: 'st_canal1' });
  const canjeado = store.redeem(deAna.ticket);
  // El relay compara el sessionId del ticket con el que dice el mensaje.
  assert.notEqual(canjeado.sessionId, luis.sessionId);
  assert.notEqual(canjeado.accountId, 'luis');
});

test('una sesión cerrada no emite más tickets', () => {
  const store = createTicketStore();
  const { sessionId } = store.openSession({ accountId: 'ana' });
  assert.ok(store.issueForSession(sessionId, { studioId: 'st_x' }));
  store.closeSession(sessionId);
  assert.equal(store.issueForSession(sessionId, { studioId: 'st_x' }), null);
  assert.equal(store.redeem(store.issueForSession(sessionId, { studioId: 'st_x' })?.ticket || ''), null);
});

test('una sesión vencida no emite tickets ni se puede leer', () => {
  let clock = 5_000;
  const store = createTicketStore({ now: () => clock });
  const { sessionId } = store.openSession({ accountId: 'ana', ttlMs: 1_000 });
  assert.ok(store.getSession(sessionId));
  clock += 1_001;
  assert.equal(store.getSession(sessionId), null);
  assert.equal(store.issueForSession(sessionId, { studioId: 'st_x' }), null);
});

test('el cupo de cambios de ticket frena un bucle de reconexión', () => {
  const store = createTicketStore();
  const { sessionId } = store.openSession({ accountId: 'ana' });
  let emitted = 0;
  for (let i = 0; i < 50; i += 1) {
    if (store.issueForSession(sessionId, { studioId: 'st_x' })) emitted += 1;
  }
  assert.equal(emitted, 10, 'el cupo debe ser explícito, no infinito');
  assert.equal(store.issueForSession('inventada', { studioId: 'st_x' }), null);
  assert.throws(() => store.issueForSession(sessionId), /necesita el Studio/);
});

test('una copia del ticket no gana por reintentar después', () => {
  const store = createTicketStore();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x' });
  assert.ok(store.redeem(ticket));
  // El registro se borró: reintentar no "reactiva" nada aunque no haya vencido.
  for (let i = 0; i < 5; i += 1) assert.equal(store.redeem(ticket), null);
});

test('redactTicket limpia también formularios, cabeceras y JWTs', () => {
  const body = 'grant_type=authorization_code&code=SECRETO1&code_verifier=SECRETO2&client_id=atelier';
  const safeBody = redactTicket(body);
  assert.ok(!safeBody.includes('SECRETO1'));
  assert.ok(!safeBody.includes('SECRETO2'));
  assert.ok(safeBody.includes('client_id=atelier'), 'lo no secreto se conserva');

  const header = 'authorization: Bearer abc.def-ghi';
  assert.ok(!redactTicket(header).includes('abc.def-ghi'));
  assert.ok(redactTicket(header).includes('[redactado]'));

  const jwt = `eyJ${'a'.repeat(30)}.${'b'.repeat(20)}.${'c'.repeat(20)}`;
  assert.equal(redactTicket(`token ${jwt}`).includes(jwt), false);

  const ticketHeader = 'x-atelier-ticket: ' + 'B'.repeat(43);
  assert.ok(!redactTicket(ticketHeader).includes('B'.repeat(43)));
});

/* ------------------------------------------------------------------ */
/* El ticket en la URL: lo que queda expuesto y lo que no              */
/* ------------------------------------------------------------------ */

test('un ticket con forma inválida se rechaza sin romper el upgrade', () => {
  // Basura, muy largo, con caracteres raros: ninguno debe pasar.
  for (const basura of ['', 'corto', 'x'.repeat(100), 'a%2Fb', '../../etc/passwd', 'a b c']) {
    assert.deepEqual(ticketFromUpgrade({ url: `/ws?ticket=${basura}` }), { value: '', source: '' });
  }
  // Una URL rota no debe tirar excepción: el relay tiene que poder rechazar.
  assert.deepEqual(ticketFromUpgrade({ url: '%' }), { value: '', source: '' });
});

test('solo el ticket sale de la URL: el resto de los parámetros se ignora', () => {
  // Si alguien intenta "colar" una cuenta o un Studio por query, no existe.
  const { value, source } = ticketFromUpgrade({
    url: '/ws?ticket=abcdefghijklmnopqrstuvwxyz&accountId=otro&studioId=st_ajeno',
  });
  assert.equal(value, 'abcdefghijklmnopqrstuvwxyz');
  assert.equal(source, 'query');
  const canje = createTicketStore();
  const { ticket } = canje.issue({ accountId: 'ana', studioId: 'st_propio' });
  // El Studio sale del ticket, no de la URL: no hay forma de pedir otro.
  assert.equal(canje.redeem(ticket).studioId, 'st_propio');
});

test('redactTicket limpia la URL completa y deja lo útil para diagnosticar', () => {
  const url = 'wss://relay.example/ws?ticket=abcdefghijklmnopqrstuvwxyz&studioId=st_canal1';
  const safe = redactTicket(url);
  assert.equal(safe.includes('abcdefghijklmnopqrstuvwxyz'), false, 'el ticket no debe quedar en el log');
  assert.ok(safe.includes('st_canal1'), 'el Studio sí sirve para diagnosticar');
  assert.ok(safe.includes('relay.example'), 'el host sí sirve para diagnosticar');
});

test('el nonce de conexión viaja en el ticket y se devuelve al canjear', () => {
  const store = createTicketStore();
  const nonce = createConnectionNonce();
  assert.equal(nonce.length, 32, '24 bytes en base64url');
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: nonce });
  assert.equal(store.redeem(ticket).connectionNonce, nonce);
});

test('un ticket sin nonce de conexión sigue siendo válido', () => {
  // La vía URL no necesita nonce: el relay ya asignó el socket. Solo se exige
  // cuando el ticket lo trae.
  const store = createTicketStore();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x' });
  assert.equal(store.redeem(ticket).connectionNonce, '');
});

/* ------------------------------------------------------------------ */
/* peek / redeemIfMatch: mirar sin gastar                              */
/* ------------------------------------------------------------------ */

test('peek no consume el ticket', () => {
  const store = createTicketStore();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x' });
  assert.equal(store.peek(ticket).accountId, 'ana');
  assert.equal(store.peek(ticket).accountId, 'ana');
  assert.equal(store.size(), 1, 'mirar no gasta');
});

test('peek ve el vencido como nulo', () => {
  let clock = 1_000_000;
  const store = createTicketStore({ now: () => clock });
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x' });
  clock += 30_001;
  assert.equal(store.peek(ticket), null);
});

test('peek con nonce distinto devuelve nulo y no gasta', () => {
  const store = createTicketStore();
  const nonce = createConnectionNonce();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: nonce });
  assert.equal(store.peek(ticket, { connectionNonce: 'otro' }), null);
  assert.equal(store.size(), 1);
  assert.equal(store.peek(ticket, { connectionNonce: nonce }).accountId, 'ana');
});

test('redeemIfMatch gasta solo cuando el nonce coincide', () => {
  const store = createTicketStore();
  const nonce = createConnectionNonce();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: nonce });

  assert.equal(store.redeemIfMatch(ticket, { connectionNonce: 'mal' }), null);
  assert.equal(store.size(), 1, 'el nonce malo no gasta el ticket');

  const record = store.redeemIfMatch(ticket, { connectionNonce: nonce });
  assert.equal(record.accountId, 'ana');
  assert.equal(store.size(), 0);
  assert.equal(store.redeemIfMatch(ticket, { connectionNonce: nonce }), null, 'un solo uso');
});

test('redeemIfMatch sin condición de nonce se comporta como redeem', () => {
  const store = createTicketStore();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: 'x' });
  assert.equal(store.redeemIfMatch(ticket).accountId, 'ana');
});

test('un nonce de distinto largo no rompe (comparación constante)', () => {
  const store = createTicketStore();
  const { ticket } = store.issue({ accountId: 'ana', studioId: 'st_x', connectionNonce: createConnectionNonce() });
  assert.equal(store.redeemIfMatch(ticket, { connectionNonce: '' }), null);
  assert.equal(store.redeemIfMatch(ticket, { connectionNonce: 'x'.repeat(500) }), null);
  assert.equal(store.size(), 1);
});
