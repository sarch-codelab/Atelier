#!/usr/bin/env node
/**
 * Escribe `electron/phone/embedded.config.json`: los valores que viajan dentro
 * del `.exe` para que el operador no configure nada.
 *
 * Uso típico (una sola vez, por el que compila el instalador):
 *
 *   node scripts/embed-phone-config.mjs \
 *     --relay wss://relay.atelier.tv/relay \
 *     --app https://atelier-graphics.vercel.app/
 *
 * Luego `npm run pack`. El JSON queda dentro del asar.
 *
 * Lo que NO se escribe acá, a propósito:
 *  - el secreto del relay: cada instalación se identifica con su propia clave
 *    y pide un token (ver electron/phone/identity.mjs);
 *  - el secreto de TURN: las credenciales temporales las emite el relay en
 *    `/turn`, con el secreto de coturn que nunca sale del servidor.
 *
 * Cualquier secreto que viaje en el instalador se puede extraer, y uno
 * compartido sirve para suplantar a todos los clientes. Este script se niega a
 * escribir uno aunque se lo pidan.
 *
 * `--check` solo valida y muestra qué quedaría (sin escribir).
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
const appUrl = value('app', process.env.ATELIER_PHONE_APP_URL || 'https://atelier-graphics.vercel.app/');
const stun = values('stun');

const problems = [];
if (!relayUrl) problems.push('falta --relay wss://…/relay');
else if (!/^wss:\/\//i.test(relayUrl)) {
  problems.push('el relay debe ser wss:// (por ws:// el token y la señalización viajan en claro)');
}
// Se rechaza explícitamente si alguien intenta empaquetar un secreto maestro.
if (value('relay-secret', '') || process.env.PHONE_RELAY_SECRET) {
  problems.push(
    'no se empaqueta PHONE_RELAY_SECRET: cada instalación usa su propia clave. Un secreto compartido en el .exe se extrae y sirve para suplantar a todos los clientes',
  );
}
if (value('turn-secret', '') || process.env.ATELIER_PHONE_TURN_SECRET) {
  problems.push(
    'no se empaqueta el secreto de TURN: el relay emite credenciales temporales en /turn. Un secreto de coturn en el .exe da TURN gratis a cualquiera',
  );
}

const config = {
  relayUrl,
  relayRoom: value('room', 'atelier-phone'),
  appUrl,
  iceServers: (stun.length ? stun : ['stun:stun.l.google.com:19302']).map((urls) => ({ urls })),
  turnUrls: [],
  turnSecret: '',
  turnUsername: 'atelier',
  turnTtlSeconds: Number(value('turn-ttl', '3600')) || 3600,
};

if (problems.length) {
  console.error('No se puede generar el paquete:');
  for (const problem of problems) console.error(`  · ${problem}`);
  process.exit(1);
}

const shown = { ...config };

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
