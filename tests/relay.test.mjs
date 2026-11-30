/**
 * Prueba del proxy de señalización WSS → WSS de docs/vercel-phone-proxy.
 * Levanta dos servidores HTTP locales y verifica el relevo real de mensajes,
 * el token de relay y el rechazo de orígenes no autorizados.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import { WebSocket, WebSocketServer } from 'ws';

import { createRelayHandler } from '../docs/vercel-phone-proxy/signal.mjs';

let upstream;
let upstreamPort;
let proxy;
let proxyPort;

before(async () => {
  upstream = http.createServer();
  const wss = new WebSocketServer({ server: upstream });
  wss.on('connection', (socket, req) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    socket.send(JSON.stringify({ v: 1, type: 'welcome', relay: url.searchParams.get('rt') }));
    socket.on('message', (data) => socket.send(String(data)));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamPort = upstream.address().port;

  proxy = http.createServer((req, res) => {
    res.statusCode = 404;
    res.end();
  });
  proxy.on(
    'upgrade',
    createRelayHandler({
      upstream: `ws://127.0.0.1:${upstreamPort}/signal`,
      secret: 'secreto-de-prueba-suficientemente-largo',
      allowedOrigins: ['https://atelier-graphics.vercel.app'],
      logger: { error: () => {} },
    }),
  );
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  proxyPort = proxy.address().port;
});

after(async () => {
  await new Promise((resolve) => proxy.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
});

test('el proxy reenvía mensajes al servicio real y agrega el token de relay', async () => {
  const socket = new WebSocket(`ws://127.0.0.1:${proxyPort}/api/phone-signal?rt=secreto-de-prueba-suficientemente-largo`, {
    origin: 'https://atelier-graphics.vercel.app',
  });
  const messages = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(messages[0].type, 'welcome');
  assert.equal(messages[0].relay, 'secreto-de-prueba-suficientemente-largo');

  socket.send(JSON.stringify({ v: 1, type: 'ping', id: 5 }));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(messages.some((message) => message.type === 'ping' && message.id === 5));
  socket.close();
});

test('el proxy rechaza sin token o con origen ajeno', async () => {
  const withoutToken = new WebSocket(`ws://127.0.0.1:${proxyPort}/api/phone-signal`, {
    origin: 'https://atelier-graphics.vercel.app',
  });
  const rejected = await new Promise((resolve) => {
    withoutToken.once('error', () => resolve(true));
    withoutToken.once('open', () => resolve(false));
  });
  assert.equal(rejected, true);

  const foreign = new WebSocket(`ws://127.0.0.1:${proxyPort}/api/phone-signal?rt=secreto-de-prueba-suficientemente-largo`, {
    origin: 'https://sitio-ajeno.example.com',
  });
  const denied = await new Promise((resolve) => {
    foreign.once('error', () => resolve(true));
    foreign.once('open', () => resolve(false));
  });
  assert.equal(denied, true);
});
