/**
 * Ruta de Vercel para el proxy de señalización de Atelier Phone.
 *
 * En un proyecto Node de Vercel, exportá el servidor HTTP con el upgrade:
 *
 *   // server.mjs
 *   import http from 'node:http';
 *   import { createRelayHandler } from './signal.mjs';
 *   const relay = createRelayHandler({
 *     upstream: process.env.PHONE_UPSTREAM,
 *     secret: process.env.PHONE_RELAY_SECRET,
 *     allowedOrigins: (process.env.PHONE_ALLOWED_ORIGINS || '').split(','),
 *   });
 *   const server = http.createServer((req, res) => { res.statusCode = 404; res.end(); });
 *   server.on('upgrade', relay);
 *   server.listen(process.env.PORT || 3000);
 *
 * `vercel.json`:
 *
 *   { "functions": { "server.mjs": { "maxDuration": 300 } } }
 *
 * Importante: la función serverless de Vercel no mantiene sockets largos por
 * defecto. Para producción conviene un servidor propio (docs/atelier-phone.md,
 * sección 9.3) o el runtime Node de Vercel con un túnel persistente.
 */

import { createRelayHandler } from '../signal.mjs';

export const relay = createRelayHandler({
  upstream: process.env.PHONE_UPSTREAM || '',
  secret: process.env.PHONE_RELAY_SECRET || '',
  allowedOrigins: (process.env.PHONE_ALLOWED_ORIGINS || '').split(','),
});

export default relay;
