/**
 * Pruebas del feed de actualizaciones. Son puras: no abren Electron ni salen a
 * la red, solo validan cómo se compara una versión y cómo se lee el JSON.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compareVersions, parseUpdateFeed } from '../electron/update-feed.cjs';

test('compara versiones numéricamente, no como texto', () => {
  assert.equal(compareVersions('1.3.0', '1.3.0'), 0);
  assert.equal(compareVersions('1.3.1', '1.3.0'), 1);
  assert.equal(compareVersions('1.3', '1.3.0'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  assert.equal(compareVersions('v1.4', '1.3.9'), 1);
  assert.equal(compareVersions('0.9', '1.0'), -1);
  assert.equal(compareVersions('', '0.0.1'), -1);
});

test('el sufijo de build o preestreno no inventa una versión nueva', () => {
  assert.equal(compareVersions('1.3.0+build7', '1.3.0'), 0);
  assert.equal(compareVersions('1.3.0-rc1', '1.3.0'), 0);
  assert.equal(compareVersions('1.4.0-rc1', '1.3.0'), 1);
});

test('un feed sin versión válida se descarta', () => {
  assert.equal(parseUpdateFeed(null), null);
  assert.equal(parseUpdateFeed([]), null);
  assert.equal(parseUpdateFeed({ notes: 'sin versión' }), null);
  assert.equal(parseUpdateFeed({ version: 'nueva' }), null);
});

test('normaliza notas y descarta enlaces que no son http(s)', () => {
  const feed = parseUpdateFeed({
    version: 'v1.4.0',
    notes: '  arreglos  ',
    url: 'javascript:alert(1)',
  });
  assert.equal(feed.version, 'v1.4.0');
  assert.equal(feed.notes, 'arreglos');
  assert.equal(feed.url, '');

  const conUrl = parseUpdateFeed({ version: '1.4.0', url: 'https://example.com/bajar' });
  assert.equal(conUrl.url, 'https://example.com/bajar');
  assert.equal(conUrl.page, '');

  const conPagina = parseUpdateFeed({
    version: '1.4.0',
    page: 'https://github.com/sarch-codelab/Atelier-Studio/releases',
  });
  assert.equal(conPagina.page, 'https://github.com/sarch-codelab/Atelier-Studio/releases');
  assert.equal(conPagina.url, '');

  const largas = parseUpdateFeed({ version: '1.4.0', notes: 'x'.repeat(900) });
  assert.equal(largas.notes.length, 400);
});

test('la huella sha256 solo vale si son 64 hex', () => {
  const buena = 'A'.repeat(64);
  assert.equal(parseUpdateFeed({ version: '1.4.0', sha256: buena }).sha256, buena.toLowerCase());
  assert.equal(parseUpdateFeed({ version: '1.4.0' }).sha256, '');
  assert.equal(parseUpdateFeed({ version: '1.4.0', sha256: 'abc123' }).sha256, '');
  assert.equal(parseUpdateFeed({ version: '1.4.0', sha256: 'g'.repeat(64) }).sha256, '');
});
