#!/usr/bin/env node
/**
 * Escribe `electron/phone/embedded.config.json`: los valores que viajan dentro
 * del `.exe` para que el operador no configure nada.
 *
 * Uso típico (una sola vez, por el que compila el instalador):
 *
 *   PHONE_RELAY_SECRET=… node scripts/embed-phone-config.mjs \
 *     --relay wss://relay.atelier.tv/relay \
 *     --turn turn:relay.atelier.tv:3478 --turn-secret … \
 *     --app https://atelier-graphics.vercel.app/
 *
 * Luego `npm run pack`. El JSON queda dentro del asar y nadie más lo ve.
 *
 * Reglas:
 *  - el secreto del host NUNCA va en la URL ni en la línea de comandos sin
 *    querer: se toma de `PHONE_RELAY_SECRET` y se valida el largo;
 *  - si falta algo, el script falla en vez de generar un paquete a medias;
 *  - `--check` solo valida y muestra qué quedaría (sin escribir).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'electron/phone/embedded.config.json');

const args = process.argv.slice(2);
const value = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const values = (name) => {
  const out = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === `--${name}` && args[index + 1]) out.push(args[index + 1]);
  }
  return out;
};

const relayUrl = value('relay', process.env.ATELIER_PHONE_RELAY_URL || '');
const relaySecret = String(process.env.PHONE_RELAY_SECRET || process.env.ATELIER_PHONE_RELAY_SECRET || '');
const turnUrls = values('turn');
const turnSecret = value('turn-secret', process.env.ATELIER_PHONE_TURN_SECRET || '');
const turnUsername = value('turn-user', process.env.ATELIER_PHONE_TURN_USER || 'atelier');
const appUrl = value('app', process.env.ATELIER_PHONE_APP_URL || 'https://atelier-graphics.vercel.app/');
const stun = values('stun');
// La API de cuentas vive en el mismo host que el relay; el operador no tiene
// que escribirla: "Cuenta de Atelier" ya aparece con la dirección del canal.
let accountApiUrl = value('account-api', process.env.ATELIER_PHONE_ACCOUNT_API || '');
if (!accountApiUrl && /^wss?:\/\//i.test(relayUrl)) {
  try {
    accountApiUrl = `https://${new URL(relayUrl).host}`;
  } catch {
    accountApiUrl = '';
  }
}

const problems = [];
if (!relayUrl) problems.push('falta --relay wss://…/relay');
else if (!/^wss:\/\//i.test(relayUrl)) problems.push('el relay debe ser wss:// (el secreto viaja en una cabecera)');
if (!relaySecret) problems.push('falta PHONE_RELAY_SECRET');
else if (relaySecret.length < 24) problems.push('PHONE_RELAY_SECRET debe tener al menos 24 caracteres');
if (!turnUrls.length) problems.push('falta --turn turn:host:3478 (sin TURN el video no sale del NAT móvil)');
if (turnUrls.length && !turnSecret) problems.push('falta --turn-secret (credenciales TURN temporales)');

const config = {
  relayUrl,
  relaySecret,
  relayRoom: value('room', 'atelier-phone'),
  accountApiUrl,
  appUrl,
  iceServers: [
    ...(stun.length ? stun : ['stun:stun.l.google.com:19302']).map((urls) => ({ urls })),
    ...turnUrls.map((urls) => ({ urls })),
  ],
  turnUrls,
  turnSecret,
  turnUsername,
  turnTtlSeconds: Number(value('turn-ttl', '3600')) || 3600,
};

if (problems.length) {
  console.error('No se puede generar el paquete:');
  for (const problem of problems) console.error(`  · ${problem}`);
  process.exit(1);
}

// Lo que se muestra omite el secreto, igual que los registros de la app.
const shown = {
  ...config,
  relaySecret: `${relaySecret.slice(0, 4)}… (${relaySecret.length} caracteres)`,
  turnSecret: turnSecret ? `${turnSecret.slice(0, 4)}… (${turnSecret.length} caracteres)` : '',
};

if (args.includes('--check')) {
  console.log('Configuración embebida válida:');
  console.log(JSON.stringify(shown, null, 2));
  process.exit(0);
}

fs.writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
try {
  fs.chmodSync(target, 0o600);
} catch {
  /* sistemas sin permisos POSIX */
}
console.log(`Escrito ${path.relative(root, target)}`);
console.log(JSON.stringify(shown, null, 2));
