'use strict';

/**
 * Compara versiones tipo 1.2.3.
 *
 * Ignora el prefijo "v" y cualquier sufijo de preestreno o build ("-rc1",
 * "+build7"): sin eso, una 1.3.0+build7 se veía más nueva que la 1.3.0 ya
 * instalada y el aviso aparecía para siempre.
 */
function compareVersions(a, b) {
  const parts = (value) =>
    String(value || '')
      .trim()
      .replace(/^v/i, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  const left = parts(a);
  const right = parts(b);
  const size = Math.max(left.length, right.length);
  for (let i = 0; i < size; i += 1) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * Valida el JSON publicado. Devuelve null si no sirve (sin versión válida),
 * para que un archivo roto nunca se muestre como aviso de actualización.
 */
function parseUpdateFeed(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = String(raw.version || '').trim();
  if (!/^v?\d+(\.\d+)*$/i.test(version)) return null;
  const url = String(raw.url || '').trim();
  const page = String(raw.page || '').trim();
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  return {
    version,
    notes: String(raw.notes || '').trim().slice(0, 400),
    url: /^https?:\/\//i.test(url) ? url : '',
    page: /^https?:\/\//i.test(page) ? page : '',
    // Sin huella válida la app no ofrece instalar: se puede ver, no descargar.
    sha256: /^[a-f0-9]{64}$/.test(sha256) ? sha256 : '',
  };
}

module.exports = { compareVersions, parseUpdateFeed };
