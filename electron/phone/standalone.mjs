/**
 * Arranque del servicio de señalización de Atelier Field fuera de Electron.
 *
 * Uso:
 *   node scripts/phone-server.mjs [--port 8425] [--tls-cert cert.pem --tls-key key.pem]
 *                                 [--turn turn:host:3478] [--relay-secret s]
 *                                 [--app-origin https://atelier-graphics.vercel.app] [--verbose]
 *
 * Pensado para:
 *  - probar el servidor en desarrollo (LAN o detrás de un proxy TLS);
 *  - desplegarlo en una VPS como servicio de señalización público (WSS) para
 *    reporteros fuera del estudio, detrás de nginx/caddy con certificado.
 *
 * NO reemplaza al de la app: la terminal de Atelier (Electron) levanta su
 * propia instancia solo cuando el operador activa la función.
 */

import fs from 'node:fs';
import readline from 'node:readline';

import { PhoneSignalingServer } from './server.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const port = Number(value('port', '0')) || 0;
const tlsCert = value('tls-cert', '');
const tlsKey = value('tls-key', '');
const verbose = flag('verbose');
const relaySecret = value('relay-secret', process.env.PHONE_RELAY_SECRET || '');
const appOrigin = value('app-origin', 'https://atelier-graphics.vercel.app');
const iceServers = [
  { urls: 'stun:stun.l.google.com:19302' },
  ...(value('turn', '') ? [{ urls: value('turn') }] : []),
];

const logger = (level, text) => {
  if (!verbose && level === 'info') return;
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${level}: ${text}`);
};

const server = new PhoneSignalingServer({
  port,
  tls: tlsCert && tlsKey ? { cert: tlsCert, key: tlsKey } : null,
  iceServers,
  relaySecret,
  extraOrigins: [appOrigin],
  logger,
  onEvent: (event) => {
    if (event.type === 'peer') console.log(`vinculado: ${event.link.label} (${event.link.id})`);
    if (event.type === 'link') console.log(`estado: ${event.link.label} → ${event.link.state}`);
    if (event.type === 'answer' && verbose) console.log(`answer de ${event.linkId}`);
  },
  autoTick: true,
});

const started = await server.start();
if (!started.ok) {
  console.error(`No se pudo iniciar: ${started.error}`);
  process.exit(1);
}

const scheme = started.secure ? 'wss' : 'ws';
console.log(`Atelier Field · señalización en ${scheme}://0.0.0.0:${started.port}/signal`);
if (relaySecret) console.log('Relay público activo: el WebSocket exige ?rt=<secreto>.');
console.log(`Página del teléfono: ${started.secure ? 'https' : 'http'}://<ip>:${started.port}/phone`);

// Consola mínima para operar el servicio sin la app: código, estado y salida.
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const prompt = () => process.stdout.write('phone> ');
prompt();
rl.on('line', async (line) => {
  const [command, ...rest] = line.trim().split(/\s+/);
  if (command === 'code') {
    const pairing = server.createPairing({ label: rest.join(' ') });
    console.log(`código ${pairing.displayCode} vence ${new Date(pairing.expiresAt).toISOString()}`);
  } else if (command === 'links') {
    for (const link of server.listLinks()) {
      console.log(`${link.id} · ${link.label} · ${link.state}${link.revoked ? ' · revocado' : ''}`);
    }
    if (!server.listLinks().length) console.log('sin teléfonos');
  } else if (command === 'revoke') {
    console.log(server.revoke(rest[0]) ? 'desconectado' : 'no existe');
  } else if (command === 'pgm') {
    const onAir = rest[1] === 'on';
    console.log(server.setPgm(rest[0], onAir, onAir ? 'PRUEBA' : '') ? 'tally enviado' : 'sin socket');
  } else if (command === 'help' || command === '?') {
    console.log('comandos: code [etiqueta] · links · revoke <linkId> · pgm <linkId> on|off · quit');
  } else if (command === 'quit' || command === 'exit') {
    await server.stop();
    process.exit(0);
  } else if (command) {
    console.log(`comando desconocido: ${command}`);
  }
  prompt();
});

process.on('SIGINT', async () => {
  await server.stop();
  process.exit(0);
});
