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
| **Nivel de audio** | **solo color** (verde/ámbar/rojo) | **`ALTO` / `SAT` con texto** |
| **Foco de teclado** | **no existía** | **anillo `--focus-ring` + halo** |

El medidor era el único estado que se comunicaba exclusivamente por color. Ahora
tiene `role="meter"` y `aria-valuenow`, para que un lector de pantalla lo anuncie,
y dos marcas de texto con significados distintos:

- **`ALTO`** — la señal pasa el 70 % de la escala visual. Es una advertencia de
  mezcla, **no** una medición de calidad: la escala no está calibrada en dBFS.
- **`SAT`** — el master entregó una muestra con magnitud 1.0 después del
  limitador. Es un **aviso de recorte probable**, no una prueba: no dice cuándo
  (el latch queda encendido hasta que se limpia) ni dónde (está en el master,
  después del limitador, así que no se puede atribuir a un canal).

Antes la marca decía `CLIP` a partir del 92 % de la escala, **y era engañosa**:
en esa cadena nada recortaba; el 92 % era solo el borde del dibujo. Se renombró.

Dos límites que conviene tener escritos, porque el indicador tampoco puede
prometer lo que no mide:

1. **`SAT` tampoco es prueba de nada absoluto.** La ausencia no descarta un pico:
   el detector se lee en el bucle de dibujo (~cada 16 ms) sobre una ventana de
   2048 muestras (~46 ms), así que casi siempre hay solape, pero **si la ventana
   se oculta o se minimiza el bucle se detiene y la detección con él**. La barra
   visible se redibuja cada 110 ms; el detector no.
   
   Y la presencia no dice ni cuándo ni en qué canal. Se mantiene porque un aviso
   aproximado es útil cuando se presenta como tal; presentarlo como medición
   exacta sería el error que se corrigió con `CLIP`.
2. **Con el limitador encendido (umbral −3 dB, 20:1) `SAT` normalmente no se
   enciende**, porque la salida no llega a 1.0. Eso es el limitador trabajando,
   no un fallo del indicador. Se enciende con el limitador apagado o desbordado.

El color de la barra sigue al **nivel actual**; el latch de `SAT` no la pinta de
rojo, para no mentir al revés (barra roja con nivel bajo).

## 4b. Foco de teclado

No había **ningún** `:focus` en los botones: un operador que trabaja con teclado
no podía saber dónde estaba. Se agregó una regla única con `:focus-visible`
(ratón no, teclado sí): anillo `--focus-ring` (`#eaffb8`, 14.7:1 sobre el fondo)
más un halo oscuro de 4 px, que mantiene el contraste también sobre el botón
lima y sobre los bloques de estado rojos. Los campos de texto ya no dependen de
un cambio de borde tenue para indicar foco.

## 5. Cómo se hicieron las capturas (y qué no son)

No hay navegador en este entorno: Chromium no se puede descargar y sus
dependencias del sistema no están. Las capturas se generan con
[`scripts/render-capturas.mjs`](https://github.com/sarch-codelab/Atelier-Studio/blob/arena/b546bcd1-atelier/scripts/render-capturas.mjs)
usando **satori** (HTML+CSS flexbox → SVG) y **resvg** (SVG → PNG).

Las cinco nuevas:

| Archivo | Qué muestra |
| --- | --- |
| `docs/capturas/05-tema-verde.png` | Estudio completo en el tema nuevo, con monitores y PGM |
| `docs/capturas/06-tokens.png` | La paleta con sus valores y el contraste medido |
| `docs/capturas/07-mezclador.png` | Canales, `ALTO`/`SAT`, nombre largo y foco sobre el medidor |
| `docs/capturas/08-ajustes.png` | Modal de ajustes con foco en campo, interruptor y botón cerrar |
| `docs/capturas/09-transmision.png` | Fuera del aire / preparando / EN EL AIRE, botones, error largo |

Las `01`–`04` son las capturas públicas del sitio y **siguen con el tema
anterior**: sirven de referencia de la estructura, no del color.

Lo importante: **la paleta no está copiada a mano**. El script lee
`src/styles.css` y resuelve los tokens de verdad, así que si una captura se ve
distinta del código, es que el código cambió.

Pero conviene ser exacto sobre lo que son:

- **no es una captura de pantalla de la app**; es un render del diseño;
- reproduce la estructura, los colores, la tipografía relativa y los estados,
  pero no el motor real del navegador de Electron;
- puede diferir en detalles de medición de texto, sombras y bordes redondeados.

**Lo que falta, y es requisito para fusionar**: abrir Studio en Electron y
mirarlo. Hay un PR abierto (`sarch-codelab/Atelier-Studio#2`) que no debe
fusionarse hasta entonces. Entre las capturas y el programa real, los tres
puntos que se pidieron revisar:

| Punto | Dónde mirarlo |
| --- | --- |
| Foco de teclado | ajustes (campo, interruptor, botón cerrar) y transmisión (botón «Grabar») |
| Textos largos | mezclador (nombre de micrófono), transmisión (URL de error, nombre de fuente) |
| Grabación y emisión | transmisión: fuera del aire / preparando / **EN EL AIRE**, y los botones en sus tres estados |

Aun así **no son capturas de la app**: son renders del diseño. El
desplazamiento real, el contraste sobre un monitor de producción, la altura de
fila con el texto real y el orden de tabulación solo se ven ejecutando el
programa. Hasta que alguien abra Studio en Electron, este trabajo **no está
aprobado para fusionar**, y así queda anotado en el PR.

## 6. Lo que no se tocó

- Ni un archivo de lógica de emisión, mezcla, escenas o señalización.
- Ni la integración de cuentas ni el relay: este trabajo es visual y no se mezcla
  con eso.
- Ni el icono ni las capturas viejas (`01`–`04`), que siguen mostrando el tema
  anterior hasta que se regeneren desde la app real.
