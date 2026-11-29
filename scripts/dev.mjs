import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';

const require = createRequire(import.meta.url);
const PORT = 5273;
const root = path.resolve(import.meta.dirname, '..');

const vite = spawn(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(PORT)], {
  stdio: 'inherit',
  cwd: root,
});

const waitForPort = (port, timeoutMs = 60000) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const attempt = () => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) reject(new Error('Vite no respondio a tiempo'));
        else setTimeout(attempt, 400);
      });
    };
    attempt();
  });

let electron;
try {
  await waitForPort(PORT);
  const electronBinary = require('electron');
  electron = spawn(electronBinary, [root], {
    stdio: 'inherit',
    cwd: root,
    env: { ...process.env, ATELIER_DEV: '1' },
  });
  electron.on('exit', () => {
    vite.kill();
    process.exit(0);
  });
} catch (err) {
  console.error(String(err));
  vite.kill();
  process.exit(1);
}

process.on('SIGINT', () => {
  electron?.kill();
  vite.kill();
  process.exit(0);
});
