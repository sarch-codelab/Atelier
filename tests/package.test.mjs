/**
 * Lo que de verdad viaja dentro del `.exe`.
 *
 * El riesgo no es teórico: `electron/phone/oidc.mjs` era parte del paquete
 * hasta que se movió a `scripts/`, que **no** está en `build.files`. El código
 * funcionaba en las pruebas (Node lo encuentra desde el repo) y habría fallado
 * en la app instalada con `ERR_MODULE_NOT_FOUND`. Este test lee la
 * configuración real de `electron-builder` y avisa si alguien vuelve a dejar
 * fuera un módulo que la app importa.
 *
 * No empaqueta nada: no hay Electron ni wine en este entorno. Comprueba las
 * reglas del empaquetado contra los imports reales.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/**
 * Convierte un patrón de `electron-builder` en un predicado.
 *
 * Reglas de glob que importan acá: `**` cruza barras, `*` no. Y `electron/**`
 * incluye todo lo que cuelga de `electron/`, no el directorio solo.
 */
function matcher(pattern) {
  const body = pattern
    .split('**')
    .map((part) =>
      part
        .split('*')
        .map((chunk) => chunk.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]*'),
    )
    .join('.*')
    .replace(/\/\.\*$/, '(/.*)?');
  return (file) => new RegExp(`^${body}$`).test(file);
}

const included = (pkg.build?.files || []).flatMap((entry) => {
  // `electron-builder` acepta strings o { from, to }; acá solo usamos strings.
  const pattern = typeof entry === 'string' ? entry : '';
  return pattern ? [matcher(pattern)] : [];
});

const isPackaged = (file) => included.some((match) => match(file));

/** Los módulos que la app importa en ejecución, según `main.cjs`. */
function shippedModules() {
  const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
  const found = new Set();
  // `import('./phone/service.mjs')` y variantes con `.mjs`.
  for (const match of main.matchAll(/import\(\s*['"]\.\/([^'"]+\.mjs)['"]\s*\)/g)) {
    found.add(`electron/${match[1]}`);
  }
  return [...found];
}

test('la app importa módulos que sí viajan en el paquete', () => {
  const modules = shippedModules();
  assert.ok(modules.length > 0, 'no se detectó ningún import dinámico en main.cjs');
  for (const file of modules) {
    assert.ok(isPackaged(file), `${file} lo importa main.cjs y no está en build.files`);
  }
});

test('el cliente OIDC y los tickets viajan en el .exe', () => {
  // Se movieron de scripts/ (no empaquetado) a electron/ (empaquetado).
  for (const file of ['electron/account/oidc.mjs', 'electron/account/ticket.mjs']) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `falta ${file}`);
    assert.ok(isPackaged(file), `${file} no está incluido por build.files`);
  }
});

test('los módulos empaquetados no importan nada de fuera del paquete', () => {
  // Un import relativo que salga de electron/ (por ejemplo `../scripts/x.mjs`)
  // se rompe en el `.exe` aunque funcione en las pruebas.
  const dirs = ['electron'];
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.cjs')) files.push(rel);
    }
  };
  for (const dir of dirs) walk(dir);

  const offenders = [];
  for (const file of files) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const match of source.matchAll(/(?:import\s+[^'"]*from\s*|import\(\s*|require\(\s*)['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (spec.startsWith('node:') || !spec.startsWith('.')) continue;
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
      if (!resolved.startsWith('electron/') && !resolved.startsWith('dist/')) {
        offenders.push(`${file} → ${spec} (resuelve a ${resolved})`);
      }
    }
  }
  assert.deepEqual(offenders, [], `imports fuera del paquete:\n${offenders.join('\n')}`);
});

test('los módulos de cuenta no arrastran dependencias de node_modules', () => {
  // Solo `node:crypto` y `node:http`: nada que electron-builder tenga que
  // resolver fuera de lo declarado en build.files.
  for (const file of ['electron/account/oidc.mjs', 'electron/account/ticket.mjs']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of imports) {
      assert.ok(spec.startsWith('node:'), `${file} importa ${spec}: no es un módulo nativo`);
    }
  }
});
