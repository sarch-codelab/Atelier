/**
 * La IP del cliente detrás de un proxy.
 *
 * Lo que se prueba, y por qué importa cada cosa:
 *   1. sin proxies de confianza, la cabecera se ignora (nadie elige su IP);
 *   2. con un proxy de confianza, se toma el salto de la derecha, no el de la
 *      izquierda (el de la izquierda lo escribe el cliente);
 *   3. un proxy de confianza intermedio no se confunde con el cliente;
 *   4. redes móviles: compartir IP es normal, y el cupo lo contempla.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ipMatches, normalizeIp, resolveClientIp } from '../relay/account/client-ip.mjs';

test('sin proxies de confianza, la cabecera no se cree', () => {
  const result = resolveClientIp({
    remoteAddress: '203.0.113.7',
    forwardedFor: '1.2.3.4',
  });
  assert.deepEqual(result, { ip: '203.0.113.7', source: 'directa', trusted: false });
});

test('con proxy de confianza, se toma el cliente y no el proxy', () => {
  const result = resolveClientIp({
    remoteAddress: '10.0.0.2',
    forwardedFor: '198.51.100.9',
    trustedProxies: ['10.0.0.2'],
  });
  assert.deepEqual(result, { ip: '198.51.100.9', source: 'cabecera', trusted: true });
});

test('una cabecera inventada por el cliente no gana: se toma el último salto', () => {
  // El cliente manda "9.9.9.9" para elegir su propia IP; el proxy agrega la
  // suya a la derecha. La cadena queda "9.9.9.9, 198.51.100.9".
  const result = resolveClientIp({
    remoteAddress: '10.0.0.2',
    forwardedFor: '9.9.9.9, 198.51.100.9',
    trustedProxies: ['10.0.0.2'],
  });
  assert.equal(result.ip, '198.51.100.9');
});

test('varios proxies de confianza: se saltan todos', () => {
  const result = resolveClientIp({
    remoteAddress: '10.0.0.2',
    forwardedFor: '198.51.100.9, 10.0.0.3, 10.0.0.4',
    trustedProxies: ['10.0.0.0/8'],
  });
  assert.equal(result.ip, '198.51.100.9');
});

test('un proxy que NO está en la lista no se cree aunque mande la cabecera', () => {
  const result = resolveClientIp({
    remoteAddress: '203.0.113.50',
    forwardedFor: '127.0.0.1',
    trustedProxies: ['10.0.0.2'],
  });
  assert.equal(result.ip, '203.0.113.50');
  assert.equal(result.trusted, false);
});

test('IPv6 con prefijo mapeado y con puerto se normaliza', () => {
  assert.equal(normalizeIp('::ffff:192.0.2.1'), '192.0.2.1');
  assert.equal(normalizeIp('[::1]:8080'), '::1');
  assert.equal(normalizeIp('192.0.2.1:5555'), '192.0.2.1');
  assert.equal(normalizeIp('  192.0.2.1  '), '192.0.2.1');
});

test('CIDR IPv4 e IPv6', () => {
  assert.equal(ipMatches('192.168.1.5', '192.168.1.0/24'), true);
  assert.equal(ipMatches('192.168.2.5', '192.168.1.0/24'), false);
  assert.equal(ipMatches('10.0.0.2', '10.0.0.2'), true);
  assert.equal(ipMatches('::1', '::1'), true);
  assert.equal(ipMatches('2001:db8::1', '2001:db8::/32'), true);
  assert.equal(ipMatches('2001:db9::1', '2001:db8::/32'), false);
  // Una IPv4 nunca cae en un prefijo IPv6, ni al revés.
  assert.equal(ipMatches('192.0.2.1', '::/0'), false);
});

test('una cadena entera de proxies devuelve el extremo izquierdo', () => {
  const result = resolveClientIp({
    remoteAddress: '10.0.0.2',
    forwardedFor: '10.0.0.3, 10.0.0.4',
    trustedProxies: ['10.0.0.0/8'],
  });
  assert.equal(result.ip, '10.0.0.3');
  assert.equal(result.source, 'cabecera');
});

test('una cabecera basura no rompe la resolución', () => {
  const result = resolveClientIp({
    remoteAddress: '10.0.0.2',
    forwardedFor: ',,  ,basura',
    trustedProxies: ['10.0.0.2'],
  });
  // "basura" no es una IP: se filtra y queda la cadena vacía → IP directa.
  assert.equal(result.ip, '10.0.0.2');
  assert.equal(result.source, 'directa');
});

test('red móvil: muchos usuarios bajo una IP son lo normal', () => {
  // No es una prueba de lógica, es la documentación ejecutable del riesgo:
  // dos clientes distintos llegan con la misma IP de operador, y el cupo por
  // IP los agrupa. Si el cupo fuera igual al global, se bloquearían entre sí.
  const a = resolveClientIp({ remoteAddress: '100.64.0.9' });
  const b = resolveClientIp({ remoteAddress: '100.64.0.9' });
  assert.equal(a.ip, b.ip);
});

test('una cadena de basura no crea un cubo por conexión', () => {
  // El agujero que esto cierra: si la cabecera aceptara cualquier texto, un
  // atacante mandaría una cadena distinta en cada socket y nunca repetiría
  // cubo. Ahora lo inválido se descarta y cae a la IP real del proxy.
  const uno = resolveClientIp({ remoteAddress: '10.0.0.2', forwardedFor: 'basura1', trustedProxies: ['10.0.0.2'] });
  const dos = resolveClientIp({ remoteAddress: '10.0.0.2', forwardedFor: 'basura2', trustedProxies: ['10.0.0.2'] });
  assert.equal(uno.ip, '10.0.0.2');
  assert.equal(dos.ip, '10.0.0.2');
  assert.equal(uno.ip, dos.ip, 'la basura no debe producir cubos distintos');
});
