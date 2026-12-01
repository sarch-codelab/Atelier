<div align="center">

# ATELIER

**Suite de emisión y continuidad para televisión, pensada para equipos modestos.**

[![Electron](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?logo=windows&logoColor=white)](#requisitos)
[![Licencia](https://img.shields.io/badge/licencia-MIT-3DA639)](LICENSE)

[Funciones](#funciones) · [Capturas](#capturas) · [Instalación](#instalación) · [Desarrollo](#desarrollo) · [Arquitectura](#arquitectura) · [Roadmap](#roadmap)

</div>

![Pantalla principal de ATELIER](docs/capturas/01-estudio.png)

ATELIER es una suite de emisión de escritorio para televisoras: realza escenas, mezcla audio, graba y transmite, y automatiza lo que en un canal no puede depender de una persona: **la tanda publicitaria y la continuidad del programa**.

No es otro OBS. Está pensada para el operador de aire de una televisora: interfaz en español, escenas con PGM/PVW, una pestaña de anuncios que corta sola, importación de carpetas completas y un ejecutable portable que no requiere instalación, cuenta ni nube.

- **Sin cuenta ni nube.** Todo se guarda en el equipo.
- **Portable.** Un solo ejecutable; no instala servicios ni drivers.
- **Bajo consumo.** Perfil 480p/24 fps para PC sin GPU, con decodificación solo de las fuentes al aire.
- **Automatización de canal.** Tanda automática, parrilla con tiempos y playlist por carpeta.
- **Pensada para quedar al aire.** Reconexión automática, cartel de respaldo, limitador de audio y registro de emisión en CSV.
- **Control remoto en la red.** Grabá y cambiá de escena desde el celular; la app sirve su propia página, sin nube.
- **Atelier Field.** Cámara y micrófono del teléfono por WebRTC como una fuente más: código de un solo uso, QR, estado en vivo y tally al teléfono.

## Funciones

### Realización

- Escenas ilimitadas y **modo estudio** con programa (PGM) y previsualización (PVW).
- Transiciones de corte, fundido, deslizar y barrido, con duración configurable.
- Capas con posición, tamaño, opacidad y rotación; se mueven directamente sobre el monitor de programa.
- Once tipos de fuente: cámara o capturadora, pantalla/ventana, video, audio, imagen, texto/cintillo, color sólido, secuencia IP MJPEG, lista de reproducción, señal profesional y **Atelier Field** (teléfono por WebRTC).
- Multivista vivo con programa, previsualización y todas las fuentes de la escena.

### Publicidad automática

- Se elige una **carpeta de anuncios** y ATELIER la escanea en orden natural.
- Cada N minutos pausa el programa, emite los spots en orden aleatorio y **vuelve al video donde quedó**, sin intervención humana.
- Tope de spots por tanda, duración máxima de tanda y rótulo `PUBLICIDAD` opcional.
- La tanda entra en la señal: queda en la grabación y en la transmisión.
- Si un anuncio no abre, se saltea; si se agota la cola o el programa cambia de escena, la tanda se cierra sola.

### Continuidad

- Importación de **carpetas completas** en dos modos: lista de reproducción (un solo decodificador, recomendado para equipos antiguos) o fuentes individuales ocultas.
- Avance y salto manual dentro de la lista.
- Parrilla con bloques y duración que avanza automáticamente.

### Señales profesionales

- **RTSP, SRT, RTMP, HLS/HTTP y UDP/MPEG-TS** mediante ffmpeg: cámaras IP, enlaces de contribución y receptores de decodificadores.
- La señal se decodifica y recodifica a H.264 dentro de la app y entra al motor como una fuente más, con audio, ajuste y recorte.
- **NDI y SDI/HDMI por DeckLink** se habilitan solos si el ffmpeg configurado trae esas entradas; la app detecta el soporte y avisa cuando falta.
- Las capturadoras HDMI/USB ya entran por **Cámara**, sin configuración adicional.

### Atelier Field

- Fuente **Atelier Field**: la cámara y el micrófono de un teléfono entran por **WebRTC** (baja latencia, peer-to-peer; TURN solo si la red lo exige).
- Vinculación con **código de 8 caracteres y QR**, sesión temporal y botón para desconectar el teléfono.
- Estados reales (esperando, conectando, conectado, reconectando, desconectado), reconexión con espera creciente y corte de señal.
- **Tally**: el teléfono muestra «EN EL AIRE» solo cuando su fuente está en PGM.
- Métricas del enlace reales: RTT, FPS recibidos, bitrate, pérdida de paquetes y cuadros descartados.
- La PC es la que llama (oferente) y el teléfono solo responde: no se expone el control remoto ni otra API. El servicio de señalización se enciende solo cuando el operador lo activa.
- **Cuentas de Atelier:** con la misma cuenta en Studio y en Field, el teléfono entra al estudio desde cualquier red sin códigos ni abrir puertos. La sala es privada por cuenta y el relay solo reenvía señalización. Ver [Cuentas y remoto](docs/cuentas-y-remoto.md).
- En LAN funciona con la página que sirve la propia app; el QR y el código de 8 caracteres siguen disponibles para invitados y para instalaciones sin cuentas (documentado en [`docs/atelier-phone.md`](docs/atelier-phone.md)).
- **Guía del operador:** los pasos de campo, sin configurar servidores ni direcciones. Ver [Guía del operador](docs/guia-operador.md).

### Audio

- Mezclador por fuente con fader, silencio y medidor en tiempo real.
- Master con medidor y monitoreo por parlantes independiente de la salida.
- Audio de todas las fuentes activas se suma a la grabación y a la transmisión.

### Salidas

- Grabación local en MP4, MKV o WebM, con ffmpeg incluido.
- Transmisión RTMP (YouTube, Twitch, Facebook, Nginx/Wowza o cualquier servidor propio).
- Grabar y transmitir a la vez, de forma independiente.

### Rendimiento

- Perfiles de salida **Legado** (854×480 · 24 fps), **Estándar** (1280×720 · 30 fps) y **Alta definición** (1920×1080 · 30 fps).
- Las fuentes visuales ocultas y las de escenas que no están al aire no crean decodificador.
- Composición en Canvas 2D: funciona sin GPU dedicada.
- Detección de encoders H.264 (NVENC, Quick Sync, AMF, libx264) con selección manual y opción de recodificar en CBR estable.

### Confiabilidad y registro

- **Reconexión automática:** si ffmpeg o el enlace caen, la app deja de mentir con "EN EL AIRE" y reintenta hasta tres veces con espera creciente, avisando en el registro y en la ventana de transmisión.
- **Cartel de respaldo:** si ninguna fuente visual del programa tiene imagen (cámara desconectada, video roto, playlist vacía), sale al aire un cartel `SIN SEÑAL` con la escena y la hora en vez de negro.
- **Limitador de picos** en el master y **nivelación automática** de volumen opcional, para que la tanda no salga más fuerte que el programa.
- **Registro de emisión (as-run)**: CSV diario con cambios de escena, spots, tandas, grabaciones, transmisiones y cortes inesperados, pensado para facturación y control.
- **Diagnóstico en vivo:** fps, frames perdidos durante grabación/transmisión, bitrate de subida, CPU y RAM.
- **Atajos de operador:** `C` corte, `T` transición, `A` tanda, `R` grabar, `1–9` escenas.

### Control remoto

- Se activa en **Ajustes → Control remoto** y muestra una dirección con token para abrir en el celular.
- Permite **empezar y detener la grabación**, cambiar de escena, lanzar o cortar la tanda y detener la transmisión, con estado y tiempo en vivo.
- La grabación remota se guarda con nombre automático en `Videos/ATELIER`, sin diálogo en la PC.
- Funciona con la PC y el teléfono en la misma red Wi-Fi; Windows puede pedir permiso de firewall la primera vez.
- La página de control la sirve la propia app. Una web externa en HTTPS (por ejemplo Vercel) no puede llamar a un servidor local por HTTP: hay que abrir la dirección que muestra la app.

## Capturas

| Anuncios automáticos | Ajustes de producción |
| --- | --- |
| ![Pestaña Anuncios](docs/capturas/02-anuncios.png) | ![Ajustes](docs/capturas/03-ajustes.png) |

| Control de transmisión | Estudio en vivo |
| --- | --- |
| ![Transmitir](docs/capturas/04-transmitir.png) | ![Estudio](docs/capturas/01-estudio.png) |

## Instalación

### Ejecutable portable

El repositorio contiene el código fuente. El ejecutable se genera localmente:

```bash
npm install
npm run pack
```

El resultado queda en `release/ATELIER-<versión>-portable.exe`. Es un único archivo: se copia a la PC de aire y se ejecuta, sin instalación ni permisos de administrador.

### Requisitos

- Windows 10 u 11 de 64 bits.
- 4 GB de RAM para 480p; 8 GB para 720p o más.
- ffmpeg: se usa el binario incluido con la aplicación. Si se desea uno del sistema, se puede definir `ATELIER_FFMPEG` con la ruta al ejecutable. Para NDI o DeckLink hace falta uno compilado con esas entradas; RTSP, SRT, RTMP, HLS y UDP funcionan con el binario estándar.

## Uso rápido

1. **Escenas → + Fuente → Carpeta completa** para cargar un bloque de videos como lista, o elegir cámara, pantalla, video, texto y demás. Para una cámara IP o un enlace de contribución, usar **Señal profesional** (RTSP/SRT/NDI).
2. Con **Modo estudio** activo, se prepara la siguiente escena en PVW y se manda al aire con **CORTE** o **TRANSICIÓN**.
3. Para un teléfono, **+ Fuente → Atelier Field → Activar**: se muestra un código y un QR; se escanea desde el celular y la fuente aparece en la escena. Ver [Atelier Field](docs/atelier-phone.md).
4. En **Anuncios**, se elige la carpeta de publicidad, el intervalo y el máximo por tanda. Con *Cortar a publicidad sin intervención* activo, la tanda entra sola; *Tanda ahora* la dispara a mano.
5. En **Transmitir**, se pega el servidor RTMP y la clave, y se inicia la emisión.
6. **Grabar** guarda la señal completa (incluida la tanda) en el equipo.

Atajos: `C` corte al aire · `T` transición · `A` tanda publicitaria · `R` grabación · `1–9` escenas.

## Desarrollo

### Requisitos

- Node.js 20.19+ o 22+
- npm

### Comandos

```bash
npm install        # dependencias
npm run dev        # Vite + Electron con recarga en caliente
npm run typecheck  # TypeScript sin emitir
npm run build      # typecheck + build de producción
npm run start      # build + Electron
npm run pack       # build + portable en release/
npm test           # pruebas automáticas (protocolo, servidor y receptor)
npm run test:unit  # pruebas rápidas sin red
npm run test:server# servidor de señalización real + relay
```

Servicio de señalización de Atelier Field para LAN/VPS (sin Electron):

```bash
node scripts/phone-server.mjs --port 8425 --verbose
node scripts/phone-server.mjs --port 8443 --tls-cert fullchain.pem --tls-key privkey.pem
```

Relay público con cuentas (lo que conecta Studio y Field fuera de la red):

```bash
PHONE_RELAY_SECRET='secreto-de-desarrollo-con-32-caracteres' \
  node scripts/relay-server.mjs --port 8787 --data ./.relay/accounts.json --verbose
```

Despliegue completo en un VPS: `sudo bash deploy/relay/setup.sh relay.tudominio.com tu@correo.com`. Guía: [Cuentas y remoto](docs/cuentas-y-remoto.md).

### Prueba de humo

El proyecto incluye una prueba de integración que abre la aplicación real, genera videos de prueba con ffmpeg y ejercita el motor:

```bash
# Git Bash / macOS / Linux
ATELIER_SMOKE=1 npx electron .

# PowerShell
$env:ATELIER_SMOKE=1; npx electron .
```

Verifica escaneo de carpetas, lista de reproducción, tanda publicitaria, dibujo del multivista, apertura de Ajustes/Transmitir/Anuncios, un anuncio ilegible, un cambio de escena con la tanda al aire, la reconexión automática ante la caída de ffmpeg, el puente de señal profesional (ffmpeg → fMP4 local), el control remoto (página, token, grabación y estado) y Atelier Field (el servicio no se abre solo, code+QR, página `/phone` y vinculación real por WebSocket). El tramo de cámara del teléfono requiere un dispositivo y no se prueba acá. Termina con `SMOKE_OK` y código 0, o `SMOKE_FAIL`.

## Arquitectura

```text
Fuentes (cámara, pantalla, video, imagen, texto, IP, lista, RTSP/SRT/NDI, Atelier Field)
        │
        ▼
StudioEngine · composición Canvas 2D + mezcla WebAudio
        │
        ├─► monitor de programa, previsualización y multivista
        │
        └─► MediaRecorder ──► ffmpeg ──► MP4 / MKV / WebM
                                   └──► RTMP
```

- **`electron/main.cjs`** — ventana, protocolo `atelier-media` (sirve archivos locales con soporte de *range*), diálogos, escaneo recursivo de carpetas, captura de escritorio, procesos de ffmpeg y configuración, y puente de señales profesionales (ffmpeg → fMP4 sobre HTTP local).
- **`electron/phone/`** — Atelier Field: servidor de vinculación y señalización (WebSocket, solo mientras la función está activa), página de referencia del teléfono, configuración, TURN y el puente de estados.
- **`src/phone/`** — receptor WebRTC del renderer (la PC oferta, el teléfono responde), funciones puras de estados y métricas, y el puente con el motor.
- **`electron/preload.cjs`** — API mínima `window.atelier` con aislamiento de contexto.
- **`src/engine/engine.ts`** — motor: handles por fuente, composición, audio, transiciones, multivista, grabación, transmisión y tanda publicitaria.
- **`src/state/store.ts`** — estado inmutable, persistencia automática en JSON y acciones.
- **`src/components/`** — interfaz React (escenas, monitores, mezclador, propiedades, parrilla, anuncios, ajustes y transmisión).
- **`scripts/dev.mjs`** — arranque coordinado de Vite y Electron.

```text
ATELIER/
├─ electron/          proceso principal, preload y Atelier Field
├─ src/
│  ├─ components/     interfaz (React)
│  ├─ engine/         composición, audio y salidas
│  ├─ phone/          receptor WebRTC y puente de Atelier Field
│  ├─ state/          estado, persistencia y parrilla
│  ├─ styles.css
│  └─ types.ts
├─ scripts/           desarrollo, capturas y servidor de señalización
├─ tests/             pruebas automáticas de Atelier Field
├─ docs/capturas/     capturas usadas en este README
├─ docs/atelier-phone.md  contrato entre Atelier PC y Atelier Field
├─ index.html
├─ vite.config.ts
└─ package.json
```

La configuración del proyecto se guarda en `%APPDATA%/ATELIER/atelier-config.json`; las grabaciones, por defecto, en la carpeta de videos del usuario.

## Estado y limitaciones

ATELIER está en desarrollo activo. Lo que hoy **no** hace:

- Una sola salida RTMP: sin SRT/WHIP ni varios destinos en paralelo.
- Atelier Field funciona en la red local con la página que sirve la app. Para reporteros fuera de la red hay que desplegar una vez el relay con cuentas y TURN (`deploy/relay/setup.sh`): después Studio y Field se encuentran solo con iniciar sesión, sin códigos. Ver [Cuentas y remoto](docs/cuentas-y-remoto.md). El tramo de medios con teléfonos reales en 4G todavía requiere validación de campo: ver [Estado y pruebas](docs/atelier-phone.md#12-qué-está-probado-y-qué-falta).
- Audio con una sola pista mezclada; sin compresor, puerta de ruido, EQ ni plugins VST.
- NDI y SDI/DeckLink dependen de un ffmpeg con esas entradas; el binario incluido cubre RTSP, SRT, RTMP, HLS y UDP. Sin filtros de video ni recorte de fuentes, sin fuente de navegador (HTML).
- Sin replay, cámara virtual ni salidas independientes de preview/multivista.
- Un solo proyecto a la vez y sin deshacer.
- Soporte oficial solo para Windows; macOS y Linux no están probados.

## Roadmap

El plan prioriza lo que evita salir del aire y lo que una televisora necesita para facturar emisión:

1. **Confiabilidad — completado en 1.1:** reconexión de la transmisión, limitador y nivelación de audio, cartel de respaldo y registro de emisión (as-run).
   - **Atelier Field (en curso):** recepción WebRTC, vinculación y tally implementados y probados en protocolo; falta validar medios con teléfonos reales y desplegar el servicio WSS/TURN para reporteros remotos.
2. **Rendimiento y operación — en curso:** selección de encoder por hardware y diagnóstico ya disponibles; faltan atajos configurables y control remoto WebSocket, multivista con audímetros.
3. **Diferenciación de canal:** tanda por reloj y pesos por campaña, cintillos con plantillas y cola de CG, filtros de audio y video básicos.
4. **Realización competitiva con vMix:** NDI/SDI nativo sin depender del build de ffmpeg, titulación, replay y salidas independientes.

## ATELIER frente a OBS Studio y vMix

| | OBS Studio 33 | vMix 29 | ATELIER |
| --- | --- | --- | --- |
| Tanda automática que pausa y reanuda el programa | ❌ | ❌ | ✅ |
| Importar una carpeta completa como fuente | ❌ | ❌ | ✅ |
| Parrilla con tiempos | ⚠️ plugin | ⚠️ playlist | ✅ |
| Registro de emisión (as-run) | ❌ | ❌ | ✅ |
| Portable, gratis y en español | ⚠️ portable | ❌ pago (USD 60–1.200) | ✅ |
| Entrada NDI/SDI, titulación GT, replay, filtros, fuente web | ⚠️ NDI por plugin | ✅ | ⚠️ RTSP/SRT sí; NDI/SDI con ffmpeg extendido |

OBS es un switcher genérico y gratuito; vMix es el estándar de realización para televisoras en Windows. ATELIER no compite en cantidad de efectos: apunta a la continuidad de un canal con costo cero, automatización de publicidad y registro de emisión. El [roadmap](#roadmap) marca qué falta para cerrar la brecha de realización.

## Contribuir

Las contribuciones son bienvenidas. Antes de abrir un pull request:

```bash
npm run typecheck
npm run build
ATELIER_SMOKE=1 npx electron .
```

Se agradece mantener el estilo del código existente, la interfaz en español y los mensajes de la barra de estado claros para un operador de aire.

## Licencia

Distribuido bajo licencia MIT. Consulta [LICENSE](LICENSE).
