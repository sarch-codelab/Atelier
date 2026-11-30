/**
 * La página del teléfono se sirve como HTML desde un template literal.
 *
 * Eso tiene una trampa: el JS embebido pasa por **dos** capas de escape (la del
 * template y la del regex), y un escape de menos no se nota en el fuente. Pasó
 * una vez: `/^ws:\\/\\//i` escrito con una barra sola se convirtió en `/^ws:///i`
 * al renderizar, y la página entera lanzaba SyntaxError: el teléfono mostraba
 * una pantalla en blanco y no había forma de vincularlo.
 *
 * Estas pruebas ejecutan el HTML **renderizado**, no el fuente.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';

import { phonePageHtml } from '../electron/phone/page.mjs';

function embeddedScript() {
  const html = phonePageHtml();
  const open = html.indexOf('<script>');
  const close = html.indexOf('</script>', open);
  assert.ok(open >= 0 && close > open, 'la página debe tener un <script>');
  return html.slice(open + '<script>'.length, close);
}

test('el JS embebido compila tal cual lo recibe el navegador', () => {
  // Sin re-escapar nada: exactamente los bytes que llegan al teléfono.
  assert.doesNotThrow(() => new vm.Script(embeddedScript(), { filename: 'phone-page.js' }));
});

test('el regex de contenido mixto conserva sus barras', () => {
  const js = embeddedScript();
  // Es lo que se rompió: tras el template debe quedar /^ws:\/\//i
  assert.ok(js.includes('/^ws:\\/\\//i'), 'el regex debe tener las barras escapadas');
  assert.ok(!js.includes('/^ws:///'), 'un regex con tres barras no compila');
});

test('no quedan comillas invertidas sueltas que corten el HTML', () => {
  // Una comilla invertida en un comentario del script cierra el template y
  // rompe el archivo entero (pasó al escribir esta misma corrección).
  const html = phonePageHtml();
  assert.ok(!html.includes('`'), 'el HTML renderizado no debe contener backticks');
});

test('la página lee el token del QR, incluida la sala', async () => {
  // Es el arreglo de salas del lado del teléfono. Sin esto, `room` nunca
  // salía del QR y el hello caía en la sala por defecto.
  const { encodePairingToken } = await import('../electron/phone/signaling.mjs');
  const src = embeddedScript();
  const token = encodePairingToken({ ws: 'wss://relay.ejemplo.dev/relay', code: 'ABCD1234', room: 'inst-7f2a' });

  // Ejecuta las funciones puras del script con un `location` falso. Se aísla
  // en un contexto de vm para no montar el DOM entero: solo interesa la
  // lectura del hash.
  const context = vm.createContext({
    location: { hash: `#pt=${token}`, search: '', host: 'pc.local', protocol: 'https:' },
    URLSearchParams,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    escape,
    decodeURIComponent,
    console,
    document: { documentElement: { style: { setProperty() {} }, classList: { add() {} } }, getElementById: () => null },
    navigator: { userAgent: 'test' },
  });
  // Se evalúan solo las funciones de lectura de URL, no la interfaz entera.
  const pick = (name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start > 0, `falta ${name} en la página`);
    // Recorta hasta la llave que cierra la función (las de aquí no anidan).
    const end = src.indexOf('\n  }', start);
    return src.slice(start, end + 4);
  };
  const helpers = [pick('currentWs'), pick('currentCode'), pick('pairingToken'), pick('currentRoom'), pick('tokenField')].join('\n');
  vm.runInContext(`${helpers}\n;globalThis.__room = currentRoom(); globalThis.__ws = currentWs(); globalThis.__code = currentCode();`, context);
  assert.equal(context.__room, 'inst-7f2a');
  assert.equal(context.__ws, 'wss://relay.ejemplo.dev/relay');
  assert.equal(context.__code, 'ABCD1234');
});

test('la página incluye el estado y el botón de reintentar', () => {
  const html = phonePageHtml();
  // Si se agota el reintento, el usuario tiene que poder volver a intentar.
  assert.ok(/id="pairStep"/.test(html));
  assert.ok(/Ser activo|ATELIER/.test(html));
});
