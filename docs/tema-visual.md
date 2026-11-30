# Tema visual de Studio: la familia Atelier

> **Estado: propuesta, sin fusionar.** Capturas en
> [`capturas/05-tema-verde.png`](capturas/05-tema-verde.png) (interfaz) y
> [`capturas/06-tokens.png`](capturas/06-tokens.png) (tokens y contraste).
> No se cambió comportamiento: ni emisión, ni mezcla, ni señalización. Solo
> color, y un detalle del medidor de audio (§4).

## 1. Qué se hizo

| Antes | Ahora |
| --- | --- |
| Acento naranja `#ff8a3d` | Verde lima `#c9f47d` |
| Fondos azul-gris (`#080b0f`, `#0f141b`) | Verde casi negro (`#111512`, `#1a221b`) |
| 148 líneas con colores crudos | **0** colores fuera de tokens |
| Rojo, verde, ámbar y azul dispersos en literales | Tokens con nombre y un solo lugar |

La distribución **no cambió**: barra superior, tres columnas, monitores, mezclador
y barra de estado están donde estaban. La interfaz sigue siendo la herramienta,
no una página.

## 2. Los tokens

```css
--bg: #111512;        --text: #edf2e9;      --accent: #c9f47d;
--panel: #1a221b;     --muted: #a7b2a4;     --on-accent: #16200f;
--panel-2: #1f2a21;   --faint: #849182;     --onair: #ff4d45;
--panel-3: #26382a;   --line: #46553f;      --ok: #4ade9c;
                      --line-soft: #2b3a2f; --warn: #ffc247;
                                            --pvw: #6aa6ff;
                                            --error: #ff6b5e;
```

El acento es para **acción y foco**: botón primario, escena al aire, controles
activos, enlaces. No tiñe estados.

## 3. Contraste: medido, no estimado

Todos los pares texto/fondo de la captura se calcularon con la fórmula de
luminancia relativa de WCAG:

| Par | Ratio | AA texto (4.5) |
| --- | --- | --- |
| texto sobre fondo | 16.2:1 | sí |
| secundario sobre fondo | 8.4:1 | sí |
| secundario sobre panel | 7.4:1 | sí |
| terciario sobre panel | 4.9:1 | sí |
| acento sobre fondo | 14.7:1 | sí |
| texto sobre acento | 13.4:1 | sí |
| texto sobre estado lleno | 5.5:1 | sí |

Un caso que estaba mal y se corrigió: la etiqueta `PGM` ponía texto claro sobre
rojo y daba **2.9:1**. Ahora usa `--on-state` (verde casi negro), que da 5.5:1
sobre cualquiera de los colores de estado sin depender del tono.

## 4. El estado no depende solo del color

Es la parte que más importa en una herramienta que se mira ocho horas y que puede
usarse en un monitor saturado o por alguien que no distingue rojo de verde.

| Estado | Ya tenía | Se agregó |
| --- | --- | --- |
| En el aire | texto «EN EL AIRE» + punto rojo | — |
| Grabando | texto «Detener grabación» / «Grabar» | — |
| Teléfono | palabra del estado («conectado», «reconectando») | — |
| Escena al aire | etiqueta `PGM` | — |
| Advertencia | icono ⚠ + texto | — |
| **Nivel de audio** | **solo color** (verde/ámbar/rojo) | **`HOT` / `CLIP` con texto** |

El medidor era el único estado que se comunicaba exclusivamente por color. Ahora,
al pasar los umbrales, aparece una marca de texto al lado; además tiene
`role="meter"` y `aria-valuenow`, para que un lector de pantalla lo anuncie.

## 5. Cómo se hicieron las capturas (y qué no son)

No hay navegador en este entorno: Chromium no se puede descargar y sus
dependencias del sistema no están. Las capturas se generan con
[`scripts/render-capturas.mjs`](https://github.com/sarch-codelab/Atelier/blob/arena/b546bcd1-atelier/scripts/render-capturas.mjs)
usando **satori** (HTML+CSS flexbox → SVG) y **resvg** (SVG → PNG).

Lo importante: **la paleta no está copiada a mano**. El script lee
`src/styles.css` y resuelve los tokens de verdad, así que si una captura se ve
distinta del código, es que el código cambió.

Pero conviene ser exacto sobre lo que son:

- **no es una captura de pantalla de la app**; es un render del diseño;
- reproduce la estructura, los colores, la tipografía relativa y los estados,
  pero no el motor real del navegador de Electron;
- puede diferir en detalles de medición de texto, sombras y bordes redondeados.

**Lo que falta**: abrir Studio en Electron y mirarlo. Especialmente el
desplazamiento, los estados de foco del teclado, el contraste real sobre un
monitor de producción y las alturas de fila con textos largos. Eso no lo puede
sustituir un render.

## 6. Lo que no se tocó

- Ni un archivo de lógica de emisión, mezcla, escenas o señalización.
- Ni la integración de cuentas ni el relay: este trabajo es visual y no se mezcla
  con eso.
- Ni el icono ni las capturas viejas (`01`–`04`), que siguen mostrando el tema
  anterior hasta que se regeneren desde la app real.
