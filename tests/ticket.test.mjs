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
  createTicketStore,
  redactTicket,
  ticketFromUpgrade,
  TICKET_TTL_MS,
} from '../electron/phone/ticket.mjs';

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
  assert.deepEqual(ticketFromUpgrade({ url: '/ws?ticket=abc123&studioId=st_x' }), {
    value: 'abc123',
    source: 'query',
  });
  assert.deepEqual(ticketFromUpgrade({ url: '/ws', headers: { 'x-atelier-ticket': 'abc123' } }), {
    value: 'abc123',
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
