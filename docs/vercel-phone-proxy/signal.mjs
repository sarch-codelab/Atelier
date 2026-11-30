/**
 * Proxy de señalización WSS → WSS para Atelier Phone en Vercel.
 *
 * Ejemplo funcional en Node, sin dependencias más allá de `ws`. No se probó
 * en un despliegue real (ver README). Reglas:
 *  - solo el origen permitido puede abrir el socket (lista explícita);
 *  - la PC exige el secreto de relay en el query, nunca en el frontend;
 *  - reenvía mensajes de texto y cierra si el upstream se cae.
 *
 * Uso en `api/phone-signal.mjs`:
 *
 *   import { createRelayHandler } from '../../docs/vercel-phone-proxy/signal.mjs';
 *   const handler = createRelayHandler({
 *     upstream: process.env.PHONE_UPSTREAM,
 *     secret: process.env.PHONE_RELAY_SECRET,
 *     allowedOrigins: (process.env.PHONE_ALLOWED_ORIGINS || '').split(','),
 *   });
 *   export default { fetch: handler };  // o el adaptador de tu runtime
 */

import { WebSocket, WebSocketServer } from 'ws';

const safeOrigin = (value) => {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
};

export function createRelayHandler({ upstream, secret, allowedOrigins = [], logger = console } = {}) {
  if (!upstream || !/^wss?:\/\//.test(upstream)) {
    throw new Error('PHONE_UPSTREAM debe ser una URL wss://');
  }
  if (!secret || secret.length < 24) {
    throw new Error('PHONE_RELAY_SECRET falta o es demasiado corto');
  }
  const origins = new Set(allowedOrigins.map(safeOrigin).filter(Boolean));

  return function handle(req, socket, head) {
    const origin = safeOrigin(req.headers.origin || '');
    if (origins.size && !origins.has(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.searchParams.get('rt') !== secret) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!/^\/api\/phone-signal\/?$/.test(url.pathname)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const target = new URL(upstream);
    target.searchParams.set('rt', secret);
    const wss = new WebSocketServer({ noServer: true });

    wss.handleUpgrade(req, socket, head, (client) => {
      const remote = new WebSocket(target.toString(), {
        headers: { 'x-forwarded-for': String(req.headers['x-forwarded-for'] || '') },
      });
      const queue = [];
      client.on('message', (data, isBinary) => {
        if (isBinary) return client.close(4400, 'solo texto');
        if (remote.readyState === WebSocket.OPEN) remote.send(data);
        else queue.push(data);
      });
      remote.on('open', () => {
        for (const data of queue.splice(0)) remote.send(data);
      });
      remote.on('message', (data) => {
        if (client.readyState === WebSocket.OPEN) client.send(data);
      });
      remote.on('close', (code) => {
        try {
          client.close(code >= 1000 && code <= 4999 ? code : 1000, 'upstream cerrado');
        } catch {
          client.terminate();
        }
      });
      remote.on('error', (err) => {
        logger.error(`relay phone: ${String(err.message || err)}`);
        try {
          client.close(1011, 'upstream no disponible');
        } catch {
          client.terminate();
        }
      });
      client.on('close', () => {
        try {
          remote.close();
        } catch {
          remote.terminate();
        }
      });
      client.on('error', () => remote.terminate());
    });
  };
}
