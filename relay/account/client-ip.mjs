/**
 * ATELIER — quién es el cliente detrás de un proxy. **Lado del relay.**
 *
 * ## Por qué esto no es `req.socket.remoteAddress`
 *
 * Detrás de nginx/Caddy/Cloudflare, `remoteAddress` es la IP **del proxy**: si
 * se usa tal cual para el cupo por origen, todos los usuarios comparten un solo
 * cubo y el cupo por IP deja de proteger. Y si se confía en `X-Forwarded-For`
 * sin más, cualquiera escribe la cabecera y elige su propia IP: se salta el
 * cupo con una línea de `curl`.
 *
 * ## La regla
 *
 * Se confía en `X-Forwarded-For` **solo si** la conexión viene de una dirección
 * de confianza explícita (`trustedProxies`). En ese caso se recorre la cadena
 * **de derecha a izquierda**, saltando los proxies confiables: el primer salto
 * que no lo es, es el cliente. Se descarta lo de la izquierda, porque lo
 * escribió el cliente. Es el error clásico: tomar el valor más a la izquierda
 * convierte la cabecera en un campo libre.
 *
 * Sin proxies confiables (`trustedProxies` vacío, lo normal cuando el proceso
 * escucha directo), la cabecera **se ignora por completo**.
 *
 * ## Redes móviles y CGNAT: el cupo por IP no es justicia
 *
 * Miles de teléfonos comparten una IP de operador. Por eso el cupo cuenta
 * **pendientes**, no conexiones autenticadas, es generoso respecto a lo que un
 * cliente real necesita y documenta lo que es: **reducción de abuso, no defensa
 * completa**. Un ataque distribuido (muchas IPs) no se detiene con este cupo;
 * para eso están el tope global, la cuota por cuenta y, en el borde, un WAF.
 */

/**
 * @param {object} options
 * @param {string} [options.remoteAddress] `req.socket.remoteAddress`
 * @param {string|string[]} [options.forwardedFor] cabecera `x-forwarded-for`
 * @param {string[]} [options.trustedProxies] IPs o prefijos CIDR de confianza.
 *   Vacío = no se cree ninguna cabecera.
 * @returns {{ ip: string, source: 'directa'|'cabecera', trusted: boolean }}
 */
export function resolveClientIp({ remoteAddress = '', forwardedFor = '', trustedProxies = [] } = {}) {
  const direct = normalizeIp(remoteAddress);
  const trusted = trustedProxies.map(String).filter(Boolean);
  const fromTrustedProxy = trusted.length > 0 && trusted.some((entry) => ipMatches(direct, entry));

  if (!fromTrustedProxy) {
    return { ip: direct, source: 'directa', trusted: false };
  }

  // Solo se aceptan valores con **forma de IP**. Si no, `X-Forwarded-For:
  // basura1`, `basura2`, … daría una clave de cubo distinta por conexión y el
  // cupo por IP se volvería decorativo.
  const chain = String(Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor || '')
    .split(',')
    .map((part) => normalizeIp(part))
    .filter(isIpLike);

  if (chain.length === 0) return { ip: direct, source: 'directa', trusted: true };

  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const candidate = chain[i];
    const isTrusted = trusted.some((entry) => ipMatches(candidate, entry));
    if (!isTrusted) return { ip: candidate, source: 'cabecera', trusted: true };
  }

  return { ip: chain[0], source: 'cabecera', trusted: true };
}

/** Quita el prefijo IPv4-mapped de IPv6 (`::ffff:1.2.3.4` → `1.2.3.4`). */
export function normalizeIp(value = '') {
  let ip = String(value || '').trim();
  if (!ip) return '';
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    if (end > 0) ip = ip.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }
  if (ip.toLowerCase().startsWith('::ffff:')) ip = ip.slice(7);
  return ip.toLowerCase();
}

/** ¿Tiene forma de IPv4 o IPv6? No valida rangos raros, sí lo suficiente. */
export function isIpLike(value = '') {
  const ip = normalizeIp(value);
  if (!ip) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    return ip.split('.').every((part) => Number(part) <= 255);
  }
  return expandIpv6(ip) !== null;
}

/** ¿`ip` cae en `entry`? IP exacta o prefijo CIDR (IPv4 o IPv6). */
export function ipMatches(ip, entry) {
  const address = normalizeIp(ip);
  const rule = normalizeIp(entry);
  if (!address || !rule) return false;
  if (!rule.includes('/')) return address === rule;

  const [network, bitsRaw] = rule.split('/');
  const bits = Number(bitsRaw);
  const family = network.includes(':') ? 6 : 4;
  const addressFamily = address.includes(':') ? 6 : 4;
  if (family !== addressFamily) return false;
  if (!Number.isInteger(bits) || bits < 0 || bits > (family === 6 ? 128 : 32)) return false;

  const toBytes = (value) => (family === 6 ? expandIpv6(value) : value.split('.').map(Number));
  const a = toBytes(address);
  const n = toBytes(network);
  if (!a || !n || a.length !== n.length) return false;
  if (a.some((part) => !Number.isInteger(part))) return false;

  let remaining = bits;
  for (let i = 0; i < n.length; i += 1) {
    const take = Math.min(8, remaining);
    if (take <= 0) break;
    const mask = take === 8 ? 0xff : (0xff << (8 - take)) & 0xff;
    if ((a[i] & mask) !== (n[i] & mask)) return false;
    remaining -= take;
  }
  return true;
}

/** `::1` o `2001:db8::1` → arreglo de bytes. `null` si no es válida. */
function expandIpv6(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text.includes(':')) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 2
    ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail]
    : head;
  if (groups.length !== 8) return null;
  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value16 = parseInt(group, 16);
    bytes.push((value16 >> 8) & 0xff, value16 & 0xff);
  }
  return bytes;
}
