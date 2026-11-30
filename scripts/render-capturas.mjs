/**
 * Captura de la interfaz de Studio sin navegador.
 *
 * Requiere dependencias que NO están en package.json a propósito (son de
 * desarrollo y pesan; npm no las necesita para construir la app):
 *
 *   npm install --no-save satori @resvg/resvg-js
 *   node scripts/render-capturas.mjs
 *
 * La paleta no se replica a mano: se leen los tokens de `src/styles.css`.
 *
 * ---
 *
 * Captura de la interfaz de Studio sin navegador.
 *
 * No es un navegador: es satori (HTML+CSS flexbox → SVG) + resvg (→ PNG). Por
 * eso cada elemento se arma con flexbox explícito, y las clases se replican a
 * mano. **La paleta no se replica**: se leen los tokens de `src/styles.css`, así
 * la captura muestra los colores reales del código y no una copia que se
 * desincroniza.
 */
import fs from 'node:fs';
import satori from 'satori';
import { Resvg } from '@resvg/resvg-js';

const css = fs.readFileSync('src/styles.css', 'utf8');
const tokens = {};
for (const [, name, value] of css.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)) {
  tokens[name] = value.trim();
}
/** Resuelve `var(--x)` y `color-mix` simple, para que las capturas usen el color real. */
function color(value, backdrop = '#111512') {
  let out = String(value).trim();
  const mix = out.match(/color-mix\(in srgb, var\((--[a-z0-9-]+)\) (\d+)%, (transparent|white|black)\)/);
  if (mix) {
    const base = resolve(mix[1], backdrop);
    const pct = Number(mix[2]) / 100;
    if (mix[3] === 'transparent') return rgba(base, pct);
    return blend(base, mix[3] === 'white' ? '#ffffff' : '#000000', 1 - pct);
  }
  const v = out.match(/var\((--[a-z0-9-]+)\)/);
  if (v) return resolve(v[1], backdrop);
  return out;
}
function resolve(name, backdrop) {
  const raw = tokens[name.replace(/^--/, '')];
  if (raw === undefined) return backdrop;
  if (raw.startsWith('rgba')) return raw;
  return raw;
}
function rgba(hex, alpha) {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  return `rgba(${r},${g},${b},${alpha})`;
}
function blend(a, b, amount) {
  const pa = a.replace('#', '').match(/../g).map((x) => parseInt(x, 16));
  const pb = b.replace('#', '').match(/../g).map((x) => parseInt(x, 16));
  const mix = pa.map((v, i) => Math.round(v * amount + pb[i] * (1 - amount)));
  return '#' + mix.map((v) => v.toString(16).padStart(2, '0')).join('');
}

const C = {
  bg: color(tokens.bg),
  panel: color(tokens.panel),
  panel2: color(tokens['panel-2']),
  panel3: color(tokens['panel-3']),
  line: color(tokens.line),
  lineSoft: color(tokens['line-soft']),
  text: color(tokens.text),
  muted: color(tokens.muted),
  faint: color(tokens.faint),
  accent: color(tokens.accent),
  onAccent: color(tokens['on-accent']),
  onair: color(tokens.onair),
  onState: color(tokens['on-state']),
  ok: color(tokens.ok),
  warn: color(tokens.warn),
  pvw: color(tokens.pvw),
  error: color(tokens.error),
};

const fontRegular = fs.readFileSync('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf');
const fontBold = fs.readFileSync('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf');
const fonts = [
  { name: 'UI', data: fontRegular, weight: 400, style: 'normal' },
  { name: 'UI', data: fontBold, weight: 700, style: 'normal' },
];

const h = (type, style, children) => ({ type, props: { style, children } });
const txt = (text, style) => text;

/* ------------------------------------------------------------------ */
/* Piezas                                                             */
/* ------------------------------------------------------------------ */

const micro = (t) => txt(t, { fontSize: 9.5, letterSpacing: 0.9, fontWeight: 700, color: C.faint });

function pill(text, live) {
  return h('div', {
    display: 'flex', alignItems: 'center', gap: 7, padding: '5px 11px', borderRadius: 999,
    border: `1px solid ${live ? C.onair : C.line}`,
    background: live ? rgba(C.onair, 0.14) : C.panel,
    fontSize: 10.5, fontWeight: 700, letterSpacing: 0.7,
    color: live ? C.onair : C.muted,
  }, [h('div', { width: 7, height: 7, borderRadius: 999, background: live ? C.onair : C.faint }, []) , txt(text, {})]);
}

function btn(label, kind) {
  const styles = {
    primary: { background: C.accent, color: C.onAccent, border: `1px solid ${C.accent}`, fontWeight: 700 },
    rec: { background: rgba(C.onair, 0.14), color: C.onair, border: `1px solid ${C.onair}` },
    live: { background: C.onair, color: C.onState, border: `1px solid ${C.onair}`, fontWeight: 700 },
    ghost: { background: C.panel, color: C.text, border: `1px solid ${C.line}` },
  }[kind];
  return h('div', { display: 'flex', alignItems: 'center', gap: 7, padding: '6px 13px', borderRadius: 6, fontSize: 11.5, ...styles }, [txt(label, {})]);
}

function sceneCard(name, active, pvw) {
  return h('div', {
    display: 'flex', flexDirection: 'column', gap: 3, padding: '8px 10px', borderRadius: 6,
    border: `1px solid ${active ? C.accent : pvw ? C.pvw : C.lineSoft}`,
    background: active ? rgba(C.accent, 0.08) : C.panel,
  }, [
    h('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center' }, [
      txt(name, { fontSize: 12, fontWeight: active ? 700 : 400, color: active ? C.accent : C.text }),
      active ? txt('PGM', { fontSize: 8.5, fontWeight: 700, color: C.onAccent, background: C.accent, padding: '1px 4px', borderRadius: 3 }) : txt('', {}),
    ]),
    txt('3 fuentes', { fontSize: 9.5, color: C.faint }),
  ]);
}

function source(icon, name, kind) {
  return h('div', {
    display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px', borderRadius: 6,
    background: C.panel, border: `1px solid ${C.lineSoft}`,
  }, [
    h('div', { width: 22, height: 22, borderRadius: 4, background: C.panel3, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, color: C.muted }, [txt(icon, {})]),
    h('div', { display: 'flex', flexDirection: 'column', flex: 1 }, [
      txt(name, { fontSize: 11.5, color: C.text }),
      txt(kind, { fontSize: 9, color: C.faint }),
    ]),
  ]);
}

function monitor(label, live) {
  return h('div', { display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 0 }, [
    // Dos líneas: la etiqueta del monitor y, aparte, el estado. En una sola
    // línea la píldora empujaba a la etiqueta fuera de su columna.
    h('div', { display: 'flex', flexDirection: 'column', gap: 4 }, [
      micro(label),
      live ? pill('EN EL AIRE', true) : pill('FUERA DEL AIRE', false),
    ]),
    h('div', {
      flex: 1, background: '#0b0f0c', border: `1px solid ${live ? C.onair : C.line}`,
      borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center',
      minHeight: 128,
    }, [txt(live ? 'PROGRAMA' : 'sin señal', { fontSize: 11, color: live ? C.onair : C.faint, letterSpacing: 1.5, fontWeight: 700 })]),
  ]);
}

function meter(pct, state) {
  const fill = state === 'clip' ? C.error : state === 'hot' ? C.warn : C.ok;
  return h('div', { display: 'flex', alignItems: 'center', gap: 5, flex: 1 }, [
    h('div', { flex: 1, height: 7, background: '#0a0f0c', border: `1px solid ${C.lineSoft}`, borderRadius: 3 }, [
      h('div', { width: `${pct}%`, height: '100%', background: fill, borderRadius: 2 }, []),
    ]),
    state !== 'ok'
      ? txt(state === 'clip' ? 'CLIP' : 'HOT', { fontSize: 9, fontWeight: 700, color: fill, background: rgba(fill, 0.14), padding: '1px 3px', borderRadius: 3 })
      : txt('', {}),
  ]);
}

function channel(name, level, pct, muted) {
  return h('div', { display: 'flex', flexDirection: 'column', gap: 5, padding: '7px 0', borderBottom: `1px solid ${C.lineSoft}` }, [
    h('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center' }, [
      txt(name, { fontSize: 11, color: C.text }),
      txt(muted ? 'MUDO' : '♪', { fontSize: 9, fontWeight: 700, color: muted ? C.warn : C.ok }),
    ]),
    h('div', { display: 'flex', alignItems: 'center', gap: 7 }, [
      h('div', { width: 64, height: 4, background: C.lineSoft, borderRadius: 2 }, [
        h('div', { width: '68%', height: '100%', background: C.pvw, borderRadius: 2 }, []),
      ]),
      txt(`${level}`, { fontSize: 9.5, color: C.muted, width: 18 }),
      meter(pct, pct > 92 ? 'clip' : pct > 70 ? 'hot' : 'ok'),
    ]),
  ]);
}

/* ------------------------------------------------------------------ */
/* Pantalla 1: estudio en producción                                  */
/* ------------------------------------------------------------------ */

function studio() {
  return h('div', {
    width: 1180, height: 740, display: 'flex', flexDirection: 'column',
    background: C.bg, color: C.text, fontFamily: 'UI',
  }, [
    // barra superior
    h('div', {
      display: 'flex', alignItems: 'center', gap: 16, padding: '11px 14px',
      background: C.panel2, borderBottom: `1px solid ${C.line}`,
    }, [
      h('div', { display: 'flex', alignItems: 'center', gap: 9 }, [
        h('div', { width: 27, height: 27, borderRadius: 6, background: C.accent, color: C.onAccent, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: 14 }, [txt('A', {})]),
        h('div', { display: 'flex', flexDirection: 'column' }, [
          txt('ATELIER', { fontSize: 12.5, fontWeight: 700, letterSpacing: 2.4 }),
          txt('STUDIO', { fontSize: 8, color: C.faint, letterSpacing: 2.6 }),
        ]),
      ]),
      h('div', { display: 'flex', flexDirection: 'column', gap: 3 }, [
        micro('SALIDA'),
        txt('1440p  ·  60 fps', { fontSize: 10.5, color: C.muted }),
      ]),
      h('div', { flex: 1 }, []),
      pill('EN EL AIRE', true),
      h('div', { display: 'flex', gap: 9, alignItems: 'center', fontSize: 11 }, [
        txt('REC', { fontWeight: 700, color: C.onair, fontSize: 9.5 }),
        txt('00:12:41', { color: C.text }),
        txt('|', { color: C.line }),
        txt('LIVE', { fontWeight: 700, color: C.onair, fontSize: 9.5 }),
        txt('00:08:03', { color: C.text }),
      ]),
      btn('Detener grabación', 'rec'),
      btn('Transmitiendo', 'live'),
    ]),
    // cuerpo
    h('div', { display: 'flex', flex: 1, minHeight: 0 }, [
      // izquierda
      h('div', { width: 232, display: 'flex', flexDirection: 'column', gap: 9, padding: 11, borderRight: `1px solid ${C.line}`, background: C.panel }, [
        h('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center' }, [micro('ESCENAS'), txt('+', { color: C.accent, fontSize: 15, fontWeight: 700 })]),
        sceneCard('Apertura', false, false),
        sceneCard('Estudio A', true, false),
        sceneCard('Entrevista', false, true),
        sceneCard('Cierre', false, false),
        h('div', { height: 1, background: C.lineSoft, margin: '3px 0' }, []),
        h('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center' }, [micro('FUENTES'), txt('+', { color: C.accent, fontSize: 15, fontWeight: 700 })]),
        source('▣', 'Cámara principal', 'cámara · 1440p'),
        source('◫', 'Pantalla', 'captura · 1080p'),
        source('▤', 'Título inferior', 'gráfico'),
        source('▮', 'Teléfono · Ana', 'atelier field'),
      ]),
      // centro
      h('div', { flex: 1, display: 'flex', flexDirection: 'column', gap: 9, padding: 11 }, [
        h('div', { display: 'flex', gap: 9, flex: 1 }, [
          monitor('PREVIEW', false),
          monitor('PROGRAMA', true),
        ]),
        h('div', { display: 'flex', alignItems: 'center', gap: 9, padding: '9px 11px', background: C.panel, border: `1px solid ${C.line}`, borderRadius: 7 }, [
          txt('Transición', { fontSize: 10.5, color: C.muted }),
          h('div', { display: 'flex', gap: 3, padding: 2, background: C.bg, borderRadius: 5 }, [
            txt('CORTE', { fontSize: 9.5, fontWeight: 700, color: C.accent, background: rgba(C.accent, 0.14), padding: '3px 8px', borderRadius: 4 }),
            txt('FADE', { fontSize: 9.5, color: C.muted, padding: '3px 8px' }),
            txt('STING', { fontSize: 9.5, color: C.muted, padding: '3px 8px' }),
          ]),
          h('div', { flex: 1 }, []),
          btn('CORTE', 'primary'),
          btn('TAKE', 'ghost'),
        ]),
      ]),
      // derecha
      h('div', { width: 300, display: 'flex', flexDirection: 'column', gap: 9, padding: 11, borderLeft: `1px solid ${C.line}`, background: C.panel }, [
        h('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center' }, [micro('MEZCLADOR'), txt('4 canales', { fontSize: 9, color: C.faint })]),
        channel('Cámara principal', 72, 62, false),
        channel('Pantalla', 30, 21, false),
        channel('Teléfono · Ana', 96, 94, false),
        channel('Música', 55, 39, true),
        h('div', { height: 1, background: C.lineSoft }, []),
        h('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center' }, [micro('TELÉFONOS'), txt('1 en línea', { fontSize: 9, color: C.ok })]),
        h('div', { display: 'flex', flexDirection: 'column', gap: 5, padding: 8, background: C.bg, border: `1px solid ${C.lineSoft}`, borderRadius: 6 }, [
          h('div', { display: 'flex', alignItems: 'center', gap: 7 }, [
            h('div', { width: 7, height: 7, borderRadius: 999, background: C.ok }, []),
            txt('iPhone · Ana', { fontSize: 11, color: C.text, flex: 1 }),
            txt('conectado', { fontSize: 9, color: C.ok }),
          ]),
          txt('1080p · 24 ms · 3.2 Mbps', { fontSize: 9, color: C.faint }),
        ]),
      ]),
    ]),
    // barra de estado
    h('div', {
      display: 'flex', alignItems: 'center', gap: 14, padding: '6px 14px',
      background: C.panel2, borderTop: `1px solid ${C.line}`, fontSize: 10, color: C.muted,
    }, [
      h('div', { display: 'flex', alignItems: 'center', gap: 6 }, [
        h('div', { width: 6, height: 6, borderRadius: 999, background: C.ok }, []),
        txt('Señalización conectada', {}),
      ]),
      txt('·', { color: C.line }),
      txt('Relay 34 ms', {}),
      txt('·', { color: C.line }),
      h('div', { display: 'flex', alignItems: 'center', gap: 5 }, [
        txt('⚠', { color: C.warn, fontSize: 11 }),
        txt('Sin TURN configurado: la conexión móvil puede fallar', { color: C.warn }),
      ]),
      h('div', { flex: 1 }, []),
      txt('v0.9.2', { color: C.faint }),
    ]),
  ]);
}

/* ------------------------------------------------------------------ */
/* Pantalla 2: tokens y contraste                                     */
/* ------------------------------------------------------------------ */

function swatch(name, hex, fg, ratio, muestra = hex) {
  return h('div', { display: 'flex', flexDirection: 'column', gap: 5, width: 128 }, [
    h('div', {
      height: 46, background: hex, borderRadius: 5, border: `1px solid ${C.lineSoft}`,
      display: 'flex', alignItems: 'center', justifyContent: 'center', color: fg, fontSize: 10, fontWeight: 700,
    }, [ratio ? txt(ratio, {}) : txt('', {})]),
    txt(name, { fontSize: 9.5, color: C.text, fontWeight: 700 }),
    // La muestra es el color del token, no el del fondo donde se apoya.
    txt(muestra, { fontSize: 8.5, color: C.faint }),
  ]);
}

function tokensSheet() {
  return h('div', { width: 1180, height: 740, display: 'flex', flexDirection: 'column', background: C.bg, color: C.text, fontFamily: 'UI', padding: 22, gap: 14 }, [
    h('div', { display: 'flex', flexDirection: 'column', gap: 3 }, [
      txt('Atelier Studio — tokens de color', { fontSize: 20, fontWeight: 700 }),
      txt('Una fuente de verdad; el acento no reemplaza a los colores funcionales', { fontSize: 11.5, color: C.muted }),
    ]),
    h('div', { display: 'flex', flexDirection: 'column', gap: 7 }, [
      micro('ESTRUCTURA'),
      h('div', { display: 'flex', gap: 10 }, [
        swatch('--bg', C.bg, C.text), swatch('--panel', C.panel, C.text), swatch('--panel-2', C.panel2, C.text),
        swatch('--panel-3', C.panel3, C.text), swatch('--line', C.line, C.text), swatch('--line-soft', C.lineSoft, C.text),
      ]),
    ]),
    h('div', { display: 'flex', flexDirection: 'column', gap: 7 }, [
      micro('TEXTO  ·  contraste sobre --bg'),
      h('div', { display: 'flex', gap: 10 }, [
        swatch('--text', C.bg, C.text, '16.2:1', '#edf2e9'), swatch('--muted', C.bg, C.muted, '8.4:1', '#a7b2a4'),
        swatch('--faint', C.bg, C.faint, '5.6:1', '#849182'), swatch('--accent', C.bg, C.accent, '14.7:1', '#c9f47d'),
        swatch('--on-accent', C.accent, C.onAccent, '13.4:1', '#16200f'), swatch('--on-state', C.onair, C.onState, '5.5:1', '#10180c'),
      ]),
    ]),
    h('div', { display: 'flex', flexDirection: 'column', gap: 7 }, [
      micro('ESTADOS FUNCIONALES  ·  no los toca el acento'),
      h('div', { display: 'flex', gap: 10 }, [
        swatch('--onair', C.onair, C.onState, '5.5:1'), swatch('--error', C.error, C.bg, '6.6:1'),
        swatch('--warn', C.warn, C.bg, '11.5:1'), swatch('--ok', C.ok, C.bg, '10.7:1'),
        swatch('--pvw', C.pvw, C.bg, '7.5:1'), swatch('--meter-clip', '#ff5c5c', C.bg, '7.0:1'),
      ]),
    ]),
    h('div', { display: 'flex', flexDirection: 'column', gap: 8, padding: 12, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 7 }, [
      micro('EL ESTADO NO DEPENDE SOLO DEL COLOR'),
      h('div', { display: 'flex', gap: 18, alignItems: 'center' }, [
        h('div', { display: 'flex', gap: 6, alignItems: 'center' }, [pill('EN EL AIRE', true), txt('pill + texto', { fontSize: 9.5, color: C.muted })]),
        h('div', { display: 'flex', gap: 6, alignItems: 'center' }, [pill('FUERA DEL AIRE', false), txt('pill + texto', { fontSize: 9.5, color: C.muted })]),
        h('div', { display: 'flex', gap: 6, alignItems: 'center' }, [btn('Transmitiendo', 'live'), txt('botón + texto', { fontSize: 9.5, color: C.muted })]),
        h('div', { display: 'flex', gap: 8, alignItems: 'center' }, [meter(94, 'clip'), txt('el medidor avisa CLIP con palabra', { fontSize: 9.5, color: C.muted })]),
      ]),
      h('div', { display: 'flex', gap: 18, alignItems: 'center' }, [
        h('div', { display: 'flex', gap: 8, alignItems: 'center' }, [meter(76, 'hot'), txt('y HOT en el umbral de precaución', { fontSize: 9.5, color: C.muted })]),
        h('div', { display: 'flex', gap: 6, alignItems: 'center' }, [meter(40, 'ok'), txt('nivel normal', { fontSize: 9.5, color: C.muted })]),
        h('div', { display: 'flex', gap: 5, alignItems: 'center' }, [
          txt('⚠', { color: C.warn, fontSize: 12 }), txt('Advertencia con icono y texto', { fontSize: 9.5, color: C.warn }),
        ]),
      ]),
    ]),
  ]);
}

/* ------------------------------------------------------------------ */

/**
 * satori no aplica `gap` entre hijos que son texto suelto: los une en un solo
 * nodo. Este recorrido envuelve cada string en un <div> para que el gap del
 * contenedor se respete. Es la diferencia entre "ATELIERSTUDIO" y "ATELIER STUDIO".
 */
function wrapText(node) {
  if (node === null || typeof node !== 'object') return node;
  const { props } = node;
  if (!props || !Array.isArray(props.children)) return node;
  const children = props.children.map((child) => {
    if (typeof child === 'string') return h('div', { display: 'flex' }, [child]);
    return wrapText(child);
  });
  return { type: node.type, props: { ...props, children } };
}

async function shoot(element, file) {
  const svg = await satori(wrapText(element), { width: 1180, height: 740, fonts });
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: 1180 } }).render().asPng();
  fs.writeFileSync(file, png);
  console.log('escrito', file, png.length, 'bytes');
}

fs.mkdirSync('/tmp/caps', { recursive: true });
await shoot(studio(), '/tmp/caps/studio-produccion.png');
await shoot(tokensSheet(), '/tmp/caps/studio-tokens.png');
console.log('tokens leídos del CSS:', Object.keys(C).length);
