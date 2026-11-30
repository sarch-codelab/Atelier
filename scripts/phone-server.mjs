#!/usr/bin/env node
/**
 * Lanza el servidor de señalización de Atelier Phone como proceso independiente.
 * Ver `electron/phone/standalone.mjs` y `docs/atelier-phone.md`.
 *
 *   node scripts/phone-server.mjs --port 8425 --verbose
 *   node scripts/phone-server.mjs --port 8443 --tls-cert cert.pem --tls-key key.pem
 */
import '../electron/phone/standalone.mjs';
