# Atelier Phone

> En la interfaz, esta función se llama **Atelier Field**. El módulo, la carpeta
> `electron/phone/` y este documento conservan el nombre técnico «Atelier Phone».

**Cámara y micrófono del teléfono como una fuente más de ATELIER.**

Atelier Phone lleva el video y el audio de un teléfono (iPhone con Safari,
Android con Chrome) a una escena de ATELIER por **WebRTC**, con la misma
previsualización, programa, mezclador, grabación y transmisión que cualquier
otra fuente.

Este documento es el **contrato entre Atelier PC y Atelier Phone**. Atelier
Phone (la app web de los reporteros) vive en
[`sarch-codelab/Atelier-Phone`](https://github.com/sarch-codelab/Atelier-Phone);
al momento de esta implementación ese repositorio solo tenía un README, así que
ATELIER incluye una **implementación de referencia** del lado del teléfono que
se sirve desde la propia PC. Ver
[Qué está probado y qué falta](#12-qué-está-probado-y-qué-falta).

---

## 1. Qué hace y qué no

| Hace | No hace |
| --- | --- |
| Fuente **Atelier Phone** en escenas, con PVW/PGM, capas, encuadre y audio al mezclador. | No simula conexiones ni métricas: todo estado y número sale de WebRTC. |
| Vinculación con **código de 8 caracteres y QR**, sesión temporal y desconexión. | No expone el control remoto existente a internet. |
| Estados reales: esperando, conectando, conectado, reconectando y desconectado. | No promete funcionar fuera de la LAN sin WSS y TURN configurados. |
| Tally (**EN EL AIRE**) al teléfono solo cuando su fuente está realmente en PGM. | No graba en el teléfono ni sube nada a la nube. |
| Métricas reales del enlace (RTT, FPS, bitrate, pérdida, cuadros descartados). | No inventa latencias ni pérdidas cuando el navegador no las reporta. |
| Reconexión con espera creciente, reinicio ICE y corte manual. | No hay un servidor de señalización público de ATELIER: es local o el que despliegues. |

---

## 2. Arquitectura

```text
 iPhone / Android                     PC de aire (Electron)
 ┌───────────────────┐                ┌──────────────────────────────────────────┐
 │ Atelier Phone     │  WSS / WS      │ Servicio de señalización (main)          │
 │  (app web HTTPS   │◄── señales ───►│  · códigos de un solo uso + QR           │
 │   o /phone local) │  answer/cand.  │  · sesión con token, cupo, TTL, intentos │
 │                   │                │  · tally (pgm) y estado                  │
 │  getUserMedia     │                │         ▲ IPC                            │
 │  RTCPeerConnection│  DTLS/SRTP     │         │                                │
 │  (solo responde)  │◄══ medios ════►│ PhoneReceiver (renderer)                 │
 │                   │   video+audio  │  RTCPeerConnection (oferente, recvonly)  │
 │  getStats (env.)  │                │  getStats (recepción)                    │
 └───────────────────┘                │         │ MediaStream                     │
                                      │         ▼                                │
                                      │ StudioEngine · Canvas 2D + WebAudio      │
                                      │  → PGM/PVW → MediaRecorder → ffmpeg      │
                                      └──────────────────────────────────────────┘
```

### Dónde se ejecuta cada cosa

| Componente | Proceso | Archivo |
| --- | --- | --- |
| Vinculación, códigos, QR, sesión y reglas de seguridad | Electron **main** | `electron/phone/signaling.mjs` |
| Servidor HTTP + WebSocket de señalización y página `/phone` | Electron **main** (solo al activar la función) | `electron/phone/server.mjs` |
| Cliente de referencia del teléfono | Se sirve desde el mismo servidor | `electron/phone/page.mjs` |
| Configuración, TURN, lecturas de estado y puente IPC | Electron **main** | `electron/phone/service.mjs`, `electron/main.cjs` |
| Oferta/respuesta WebRTC y recepción de medios | Electron **renderer** (Chromium) | `src/phone/receiver.ts` |
| Puente único con el motor | Renderer | `src/phone/bridge.ts` |
| Fuente, audio al mezclador, tallo en PGM | Renderer | `src/engine/engine.ts`, `src/App.tsx` |
| Servidor independiente (desarrollo / VPS) | Node | `scripts/phone-server.mjs` → `electron/phone/standalone.mjs` |

**Por qué el receptor WebRTC está en el renderer y no en el main:** el motor
compone con Canvas 2D y mezcla con Web Audio en el renderer. Mantener ahí el
`RTCPeerConnection` evita decodificar dos veces y permite que el audio entre al
mismo grafo que el resto de las fuentes y que el video se dibuje directo en el
lienzo de programa. El main solo transporta mensajes de señalización.

**Por qué la señalización es WebSocket y no DataChannel:** antes de que exista
un `RTCPeerConnection` hace falta un canal para ofrecer, responder e
intercambiar candidatos ICE. WebSocket es el transporte estándar para eso y no
agrega dependencias de servidor (ATELIER usa `ws`, que ya viene empaquetado).
Los medios nunca pasan por la PC: van directo teléfono ↔ PC por UDP/TCP (ICE),
y si hay TURN, por el servidor TURN.

### Por qué no hay un "servidor local" para el teléfono por sí solo

Atelier Phone se sirve por HTTPS (por ejemplo en Vercel). Un navegador **no
deja** que una página HTTPS abra un `ws://192.168.x.x` por HTTP: contenido
mixto. Por eso hay tres escenarios, y solo los dos últimos funcionan con
reporteros fuera del estudio:

| Escenario | App del teléfono | Señalización | Requiere |
| --- | --- | --- | --- |
| **LAN (misma Wi-Fi)** | `/phone` de la PC por `http://ip:puerto/phone` | `ws://ip:puerto/signal` | Nada. Windows puede pedir permiso de firewall. |
| **Remoto con proxy** | Vercel (HTTPS) | `wss://` de tu servidor (VM propia o el relay de abajo) | Un servicio de señalización con TLS y STUN. |
| **Remoto detrás de NAT estricto** | Vercel (HTTPS) | `wss://` de tu servidor | Además **TURN** (coturn), porque STUN no atraviesa NAT simétrico ni algunas redes móviles. |

ATELIER **no** incluye un servicio de señalización público. Dejarlo funcionando
fuera de la LAN exige desplegar uno (sección 9) y cargarlo en
Ajustes → Atelier Phone → Configuración. Si no está configurado, la interfaz
lo dice explícitamente y la fuente queda en **esperando**.

> El proxy para Vercel (`/api/phone-signal`) está documentado y existe como
> archivo de ejemplo, pero **no se puede probar desde esta sesión** porque el
> despliegue de Vercel no está disponible acá. Ver sección 9.3.

---

## 3. Contrato de vinculación

### 3.1 Código

- **8 caracteres** del alfabeto `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (32 símbolos, sin
  `I`, `O`, `0`, `1`).
- Se muestra como `ABCD-EFGH` y se acepta con o sin guiones, espacios o
  minúsculas.
- **Un solo uso.** Al vincularse se consume, aunque el teléfono se desconecte
  después (para volver se usa la sesión, sección 3.3).
- **Vence a los 5 minutos** (configurable entre 1 y 30).
- **Solo hay un código vigente:** generar uno nuevo anula el anterior.
- Máximo 10 intentos de uso por código y **8 intentos fallidos por IP por
  minuto**; después la vinculación responde `rate_limited` con el tiempo de
  espera.
- El código **nunca** se escribe en los registros: se enmascara (`ABCD••••`).

### 3.2 QR y enlace profundo

El QR contiene una URL de la app del teléfono con el payload: la parte que
ATELIER genera dentro de la app va en el **hash** (no viaja al servidor al
abrirse) y la dirección del servicio viaja adentro del payload:

```text
https://atelier-graphics.vercel.app/#pt=<base64url(JSON)>

JSON = { "v": 1, "ws": "wss://senales.midominio.com/signal", "code": "ABCDEFGH", "label": "Calle" }
```

`ws` es la URL exacta del WebSocket y `v` la versión del protocolo. Si el
servidor no tiene URL pública configurada, `ws` apunta al servicio local
(`ws://192.168.x.x:puerto/signal`) y el QR sirve para la LAN. El modal también
muestra el enlace local `http://ip:puerto/phone?c=…` para abrir la página de
referencia directamente.

Atelier Phone debe aceptar también un código escrito a mano, para cuando el QR
no se puede escanear.

### 3.3 Sesión temporal

Al aceptar la vinculación, el servidor entrega:

- `sessionId` (`se-…`) y `token` (24 bytes aleatorios en base64url);
- se validan con comparación de tiempo constante;
- se usan **solo** para reconectar: `hello` con `resume: "<sessionId>.<token>"`;
- no son el token del control remoto, no dan acceso a otra API y no se
  registran en disco.

Cupos y tiempos por defecto:

| Parámetro | Valor | Configurable |
| --- | --- | --- |
| Vigencia del código | 5 min | Sí (1–30 min) |
| Intentos fallidos por IP | 8/min | No (fijo) |
| Teléfonos simultáneos | 4 | No (fijo) |
| Ventana de reconexión antes de «desconectado» | 60 s | Sí (10–600 s) |
| Liberación automática de un enlace caído | ≥ 5 min | No |

Desconectar desde la PC revoca la sesión: el socket se cierra con código
`1000`, el teléfono recibe `close` y no puede volver con `resume`.

### 3.4 Vinculación por cuenta (sin código)

Studio y Field pueden compartir una **cuenta de Atelier**. En ese caso el
código de un solo uso no hace falta:

1. la PC inicia sesión (`POST /api/accounts/login` del relay) y guarda el token;
2. el puente saliente se registra con ese token y el relay le asigna la sala
   privada `acc:<id>`;
3. el teléfono, ya autenticado con el mismo token, envía por el relay
   `{v:1, type:"join", token}` y recibe `{v:1, type:"joined", room}`;
4. después del `join`, el teléfono manda
   `{v:1, type:"hello", account:"<id>", device:{…}}`.

Reglas del servidor de la PC:

- `hello.account` solo se acepta si el canal **llegó por el relay** y el id
  coincide con la cuenta que la PC tiene iniciada; desde la LAN se rechaza;
- si otra cuenta intenta entrar, el relay responde `error` y cierra;
- la sesión, el tally, las métricas y la revocación funcionan igual que en el camino por código.

El QR y el código siguen vigentes para invitados y para instalaciones sin
cuentas. Guía completa de despliegue y uso: [cuentas-y-remoto.md](cuentas-y-remoto.md).

---

## 4. Contrato de señalización

- Endpoint: **`WS /signal`** en el mismo host y puerto que la página.
- Texto, JSON, UTF-8. Tope de **256 KB por mensaje**.
- Versión del protocolo: **`v: 1`** obligatorio en cada mensaje. Cualquier otra
  versión se rechaza con `error.protocol`.
- La PC **siempre es el oferente**. El teléfono solo envía `answer` y
  `candidate`; si manda `offer`, el servidor responde `unsupported`.
- Los medios: `video` + `audio` con transceptores `recvonly`. El teléfono
  agrega sus pistas al responder.

### 4.1 Mensajes del teléfono → PC

| `type` | Campos | Cuándo |
| --- | --- | --- |
| `hello` | `code` **o** `resume`, `device?` | Primer mensaje, una sola vez por socket. |
| `signal` | `kind: "answer"`, `pcId`, `sdp` | Respuesta a cada oferta. |
| `signal` | `kind: "candidate"`, `pcId`, `candidate` | Candidatos ICE del teléfono (trickle). |
| `signal` | `kind: "restart"`, `pcId`, `reason` | El teléfono pide que la PC renegocie (ICE falló, cámara nueva). |
| `stats` | `data: { fps, bitrateKbps, rttMs, jitterMs, framesSent, framesDropped, packetsSent, lossPercent, width, height, batteryPercent, codec }` | Cada 2 s (opcional). Se acotan rangos y se descarta lo inválido. |
| `ping` | `id` | Latido; el servidor responde `pong` con el mismo `id`. |
| `bye` | `reason` | El reportero corta desde el teléfono. |

`candidate` es el `RTCIceCandidateInit`: `{ candidate, sdpMid, sdpMLineIndex, usernameFragment }`.

Ejemplo:

```json
{ "v": 1, "type": "hello", "code": "ABCD-EFGH",
  "device": { "name": "iPhone", "platform": "iOS 18", "app": "atelier-phone/1.0" } }
{ "v": 1, "type": "signal", "kind": "answer", "pcId": "ph-1a2b3c-pc1", "sdp": "v=0\r\n…" }
{ "v": 1, "type": "signal", "kind": "candidate", "pcId": "ph-1a2b3c-pc1",
  "candidate": { "candidate": "candidate:1 1 udp 2122260223 192.168.0.9 51234 typ host", "sdpMid": "0", "sdpMLineIndex": 0 } }
```

### 4.2 Mensajes de PC → teléfono

| `type` | Campos | Efecto en el teléfono |
| --- | --- | --- |
| `welcome` | `linkId`, `sessionId`, `token`, `label`, `secure`, `iceServers`, `pc` | Guardar la sesión; actualizar el hielo ICE. |
| `offer` | `pcId`, `sdp`, `iceRestart`, `at` | `setRemoteDescription` + `createAnswer` → enviar `answer`. |
| `candidate` | `pcId`, `candidate` | `addIceCandidate`. |
| `pgm` | `onAir`, `scene`, `at` | **Tally**: solo llega cuando la fuente está en PGM, y solo con el socket abierto. |
| `restart` | `reason` | Pedir renegociación (el teléfono envía `signal/restart`). |
| `close` | `reason` | La sesión se revocó; volver al ingreso de código. |
| `error` | `code`, `message`, `retryAfterMs?` | Mostrar el error y, si el código es terminal, cerrar. |
| `pong` | `id` | Latido. |

`welcome.iceServers` es la lista que el teléfono debe usar en su
`RTCPeerConnection`: STUN siempre; TURN con **credenciales temporales** si el
operador configuró un secreto (formato coturn REST: usuario
`<vencimiento>:<nombre>` y `HMAC-SHA1(usuario, secreto)`). El secreto de TURN
**nunca** se envía al teléfono.

`welcome.pc` describe este extremo: `{ offerer: "pc", restart: "pc", bitrateKbps: 2500, codec: "h264" }`.

### 4.3 Códigos de cierre

| Código | Significado | Qué hace el teléfono |
| --- | --- | --- |
| `4400` | Mensaje de protocolo inválido | Mostrar error; reconectar no sirve sin corregir. |
| `4401` | Vinculación rechazada (código inválido, usado o intento desde otro origen) | Volver al ingreso de código. |
| `4403` | Código vencido | Pedir un código nuevo. |
| `4404` | `resume` inválido o sesión revocada | Borrar la sesión y volver al código. |
| `4409` | Sin cupo de teléfonos | Avisar al reportero. |
| `4410` | Reemplazado | Reconectar. |
| `4412` | Demasiados mensajes | Reconectar con espera. |
| `1001` | El servicio se detuvo | Mostrar «ATELIER cerrado». |

### 4.4 Errores

```json
{ "v": 1, "type": "error", "code": "bad_code", "message": "Código inválido o vencido" }
```

| `code` | Causa |
| --- | --- |
| `protocol` | Versión, JSON, tamaño o campos inválidos. |
| `unsupported` | Mensaje que el teléfono no puede enviar (por ejemplo `offer`). |
| `bad_code` | Código inexistente, vencido o anulado. |
| `code_used` | El código ya se consumió. |
| `code_expired` | Vencido estrictamente. |
| `code_locked` | Se agotaron los intentos de ese código. |
| `rate_limited` | Demasiados intentos fallidos desde esa IP (`retryAfterMs`). |
| `capacity` | Ya hay 4 teléfonos. |
| `resume_failed` | Sesión inexistente, revocada o token inválido. |

---

## 5. Estados y tally

Estados públicos (los ve el operador en ATELIER y el reportero en el teléfono):

| Estado | Cuándo |
| --- | --- |
| `esperando` | Vinculado por señalización, todavía sin cámara/micrófono o sin oferta aceptada. |
| `conectando` | Se envió la oferta o el `RTCPeerConnection` está en `new`/`connecting`. |
| `conectado` | `RTCPeerConnection.connectionState === "connected"` (video y audio fluyendo). |
| `reconectando` | Se cayó el socket (dentro de la ventana de gracia) o el enlace de medios (`disconnected`, `failed`, reinicio ICE). |
| `desconectado` | Enlace revocado, ventana de gracia vencida, o el operador/apagado del servicio cortó la sesión. |

Si el socket se cae, el estado pasa a `reconectando` durante la ventana de
gracia (60 s por defecto). Si el teléfono vuelve con `resume`, el servidor lo
acepta y el renderer vuelve a ofertar; el estado sigue el del
`RTCPeerConnection`, no el del socket.

**Tally:** ATELIER calcula cada segundo qué enlaces están en PGM (escena activa,
fuente de tipo `phone` visible, sin tanda publicitaria al aire). Solo esos
reciben `pgm: true` con el nombre de la escena. El servidor **no** acepta
`pgm: true` si el socket está cerrado o el enlace está revocado. Al salir de
PGM se envía `pgm: false`; al desconectar se envía `close`.

---

## 6. Métricas

Todas son reales y salen de `RTCPeerConnection.getStats()`:

| Métrica | Origen en la PC | Cómo se calcula |
| --- | --- | --- |
| **RTT** | `remote-inbound-rtp.roundTripTime` (video y si no audio) | ×1000 ms, redondeado. |
| **FPS recibidos** | `inbound-rtp.framesDecoded` | Delta entre muestras / segundos. |
| **Bitrate** | `inbound-rtp.bytesReceived` | Delta × 8 / segundos. |
| **Pérdida** | `inbound-rtp.packetsLost` / `packetsReceived` | Del intervalo; si un contador retrocede se informa 0 (flujo reiniciado), nunca un valor inventado. |
| **Cuadros descartados** | `inbound-rtp.framesDropped` | Total acumulado reportado. |
| **Jitter** | `inbound-rtp.jitter` | ×1000 ms. |
| **Resolución** | `inbound-rtp.frameWidth/Height` | Directo. |
| **Congelamientos** | `inbound-rtp.freezeCount`, `totalFreezesDuration` | Directo (Chrome/Edge). |
| Códec | `codec.mimeType` | `H.264`, `VP8`, etc. |

Si un campo no existe en el motor del navegador, la interfaz muestra **«—»**.
Las métricas del teléfono (lado emisor) se muestran aparte y solo si el
teléfono las envía (`stats`); ATELIER no las completa ni las estima.

La medición se hace cada 2 s, con una muestra previa para los deltas. Al
reconectar se descarta la muestra anterior.

---

## 7. Fuente y audio en ATELIER

- Tipo de fuente `phone` (`phoneLinkId` en el modelo). Si no tiene enlace, no
  crea decodificador: dibuja «vinculá un teléfono».
- Video: el `MediaStream` del receptor se copia a un `<video>` propio del
  manejo de la fuente y el motor lo dibuja con el mismo encuadre
  (contener/cubrir/estirar), capas y opacidad que el resto.
- Audio: el mismo `MediaStream` se conecta con `createMediaStreamSource` al
  grafo Web Audio, con fader, mute y medidor por fuente. Sale por el master,
  grabación y transmisión como cualquier otra fuente.
- Mute: la fuente muteada baja el fader a 0 y deshabilita la pista de audio
  recibida; no corta la negociación.
- Sin imagen, el lienzo muestra el estado real del enlace («esperando al
  teléfono», «reconectando», «sin teléfono vinculado»), nunca una imagen falsa.
  El cartel de respaldo `SIN SEÑAL` sigue funcionando igual que con las demás
  fuentes.
- La lista de teléfonos marca **en escena** cuando alguna fuente viva usa el
  enlace, y **PGM** solo si además está al aire (el estado lo confirma el
  proceso principal, no la interfaz).
- Al quitar la fuente o sacarla de PGM, el tally se apaga aunque la fuente
  desaparezca de la escena: el motor avisa al servicio qué enlaces quedaron
  sin uso para no dejar un «EN EL AIRE» colgado en el teléfono.

---

## 8. Configuración

Se guarda dentro de `atelier-config.json` del equipo, bajo la clave `phone`:

| Clave | Por defecto | Qué hace |
| --- | --- | --- |
| `enabled` | `false` | Nada se abre al iniciar la app; el servicio arranca al activarlo. |
| `appUrl` | `https://atelier-graphics.vercel.app/` | App del QR. |
| `publicSignalUrl` | `''` | `wss://…/signal` del servicio público. Vacío = solo LAN. |
| `port` | `null` | Puerto fijo; vacío elige uno libre. |
| `pairingTtlMinutes` | `5` | Vigencia del código (1–30). |
| `graceSeconds` | `60` | Ventana de reconexión (10–600). |
| `iceServers` | `stun:stun.l.google.com:19302` | STUN/TURN que se reparten al teléfono. |
| `turnUrls` + `turnSecret` + `turnTtlSeconds` + `turnUsername` | vacío / `atelier` / `3600` | TURN con credenciales temporales (coturn `static-auth-secret`). |
| `tlsCert` / `tlsKey` | vacío | Sirve la señalización propia por HTTPS/WSS (ruta a los PEM). |
| `relaySecret` | vacío | Si el servicio está detrás del proxy público, exige `?rt=<secreto>` en cada WebSocket remoto. El proxy lo agrega; el teléfono nunca lo ve. |

El secreto TURN y la clave TLS **no** salen del proceso principal: `phone:config`
los omite y `info()` no los incluye.

### Firewall
Windows puede pedir permiso la primera vez que se activa. Hay que permitir en
**redes privadas**; para internet hace falta abrir el puerto del proxy/TURN en
el servidor, no en la PC de aire.

---

## 9. Fuera de la red local

### 9.1 STUN
Sin STUN, dos equipos detrás de NAT no se encuentran. El valor por defecto
(`stun:stun.l.google.com:19302`) sirve para pruebas. Para producción, usá un
STUN propio o el del servidor TURN.

### 9.2 TURN (obligatorio en redes móviles restrictivas)
El video/audio puede no llegar con NAT simétrico o redes 4G/5G con NAT
agresivo. Hay que desplegar **coturn** con TLS:

```bash
# /etc/turnserver.conf (resumen)
listening-port=3478
tls-listening-port=5349
fingerprint
lt-cred-mech
use-auth-secret
static-auth-secret=<secreto largo>
realm=turn.midominio.com
cert=/etc/letsencrypt/live/turn.midominio.com/fullchain.pem
pkey=/etc/letsencrypt/live/turn.midominio.com/privkey.pem
min-port=49160
max-port=49200
```

En ATELIER: Ajustes → Atelier Phone → Configuración →
`turn:turn.midominio.com:3478?transport=udp`, `turns:turn.midominio.com:5349?transport=tcp`
y el secreto. ATELIER entrega al teléfono `username=<vencimiento>:atelier` y
`credential=base64(HMAC-SHA1(username, secreto))`, rotando cada hora.

### 9.3 Servicio de señalización público
Es el único componente que hoy no se puede resolver "solo" con la app: la web
HTTPS del teléfono no puede abrir un WebSocket `ws://` local, y abrir el puerto
de la PC a internet sin TLS no es aceptable.

Opciones, de menor a mayor esfuerzo:

1. **Proxy en Vercel + túnel a la PC** (ejemplo incluido en
   `docs/vercel-phone-proxy/`): la función de Vercel recibe `wss://` y reenvía a
   la PC. El ejemplo usa un **token de relay** que no debe estar nunca en el
   frontend (`PHONE_RELAY_SECRET`). Riesgo: exige tener la PC expuesta por un
   túnel y mantener el token rotado.
2. **Servidor de señalización propio** en una VPS con un subdominio TLS:
   ```bash
   node scripts/phone-server.mjs --port 8425 --tls-cert fullchain.pem --tls-key privkey.pem
   ```
   detrás de nginx/caddy, o directamente con `wss://senales.midominio.com/signal`.
   Es el camino recomendado para un canal: controlás ubicación, logs y TLS.
   La app solo necesita `publicSignalUrl = wss://senales.midominio.com/signal`
   y el QR apuntará ahí.
3. **Producción multi-operador**: el mismo servidor con `--verbose`, un
   supervisor (systemd) y, si hace falta, varios enlaces. No se incluye
   autenticación de usuarios ni cuentas: la seguridad sigue siendo el código de
   un solo uso.

Lo que **no** se puede afirmar sin probarlo: que el túnel/proxy de Vercel
funcione con video en todas las redes. Queda como pendiente de prueba real
(ver sección 12).

---

## 10. Cómo probar

### 10.1 Pruebas automáticas (sin navegador, cobertura real)

```bash
npm test                    # 88 pruebas: protocolo, servidor real, relay, receptor y servicio
npm run test:unit           # códigos, tokens, ICE, estados, métricas, receptor
npm run test:server         # servidor de señalización real + HTTP + WebSocket
npm run test:e2e            # WebRTC real (DTLS/SRTP) contra el servidor real
```

`npm run test:e2e` necesito `werift` como herramienta de prueba: `npm i --no-save
werift`. No forma parte de la app y no se instala en producción.

Qué cubren:

| Archivo | Cubre |
| --- | --- |
| `tests/signaling.test.mjs` (25) | Códigos, QR/token, validación de mensajes, ICE, TTL, un solo uso, intentos por IP, sesión, estados, tally. |
| `tests/phone-server.test.mjs` (23) | Servidor real: `/phone`, `/health`, `/api/pair`, vinculación, código reusado, reconexión con `resume` (y reaplicación del tally), revocación, `bye`, cupo, enlace en uso, origen del WebSocket, token de relay y cierre del servicio. |
| `tests/relay.test.mjs` (2) | Proxy WSS de `docs/vercel-phone-proxy`: relevo real, token de relay y origen rechazado. |
| `tests/retry.test.ts` (10) | Espera creciente, mapeo de estados, cálculo de métricas (incluidos contadores que retroceden, datos ausentes y `framesPerSecond` sin `framesDecoded`). |
| `tests/receiver.test.ts` (15) | Oferta/receptor `recvonly`, answer, candidatos, pistas al motor, estados, reintento tras caída, reinicio conservando el stream, pcId nuevo por intento, sin `iceRestart` en conexión nueva, métricas, `resume` sin renegociar, cuadros congelados y flujo vivo con `framesPerSecond` ausente. |
| `scripts/e2e/rtc-real.mjs` (11 comprobaciones) | WebRTC real con `werift`: handshake DTLS/SRTP, pistas vivas, bitrate y códec de `getStats`, tally, `signal/restart` con pcId nuevo y reconexión. |
| `tests/phone-service.test.ts` (9) | Configuración persistida, QR SVG, TURN temporal (HMAC y vencimiento), privacidad de secretos (TURN y relay fuera del QR), arranque idempotente. |

### 10.2 Prueba manual en la PC, LAN (sin teléfono)

```bash
npm run dev
```

1. **+ Fuente → Atelier Phone → Activar**. Aparece el código y el QR.
2. En la misma PC, abrí `http://127.0.0.1:<puerto>/phone?c=<código>` (la
   dirección está en el modal). Chrome puede pedir cámara: aceptá.
3. Agregá la fuente del teléfono a la escena. Debe pasar a **Conectando** y
   luego **Conectado**; en Propiedades verás RTT, FPS, bitrate y pérdida reales.
4. Poné la escena en PGM: el teléfono debe mostrar **EN EL AIRE**.
5. **Desconectar** en la lista: el teléfono vuelve al ingreso de código y la
   fuente dibuja «desconectado».
6. Cerrá la pestaña del teléfono con la escena al aire: la PC pasa a
   **Reconectando**. Si el teléfono no vuelve en 60 s, queda **Desconectado** y
   hay que generar un código nuevo. Si la pestaña se recarga (misma sesión), el
   teléfono vuelve solo con `resume` y el enlace se recupera sin código.

### 10.3 iPhone (Safari)

1. Activar Atelier Phone en la PC y generar el QR.
2. iPhone y PC en la misma Wi-Fi. Escanear el QR con la cámara.
3. Safari pedirá **Cámara** y **Micrófono** («Mientras uso la app»). Aceptar.
4. Si el QR no se puede escanear: abrir `https://<ip-pc>:<puerto>/phone?c=<código>`
   con certificado TLS configurado y aceptar la advertencia del certificado
   autofirmado, o usar el escenario remoto con `wss://`.
5. Probar en el celular: bloquear/desbloquear la pantalla (Safari suspende la
   cámara al bloquear), cambiar de Wi-Fi a datos, cerrar la pestaña y volver a
   abrir. En la PC deben verse **Reconectando/Desconectado** y, al volver la
   pestaña, vinculación nueva con código.
6. Safari **exige HTTPS o localhost** para `getUserMedia`. En LAN la página
   `/phone` servida por la PC es `http://ip`: en iOS esto **no** habilita la
   cámara. Para iPhone en LAN hace falta servir `/phone` con HTTPS (certificado
   en `tlsCert`/`tlsKey`) o usar el escenario remoto con `wss://`. La página
   local por HTTP funciona en Chrome de escritorio (en `localhost`) y en
   Android con Chrome solo si el origen es `localhost`; **Safari y Chrome
   móvil por IP y HTTP no habilitan la cámara**. Es una restricción del
   navegador, no de ATELIER.

### 10.4 Android (Chrome)

1. Mismo procedimiento que iPhone. Chrome permite `getUserMedia` en `http://`
   **solo** si el origen es `localhost`; por IP de LAN también requiere HTTPS.
   Para probar en Android por LAN: habilitar TLS en Atelier Phone
   (`tlsCert`/`tlsKey`, con certificado aceptado en el teléfono) o usar el
   escenario remoto con `wss://`.
2. En Chrome, el ícono de candado muestra el uso de cámara/micrófono.
3. Cambiar de app o apagar la pantalla puede suspender la pestaña; al volver,
   Chrome la restaura y el enlace debe reconectarse solo.

> **Realidad del HTTPS:** la página `/phone` que sirve la PC puede ser HTTP
> (LAN) o HTTPS (con certificado). Los navegadores móviles bloquean
> `getUserMedia` en HTTP por IP. Por eso, para reporteros, el camino realista
> es servir Atelier Phone por HTTPS (Vercel) y usar un servicio de señalización
> `wss://` — con TURN si están fuera de la red.

### 10.5 Prueba de humo de la app

```bash
ATELIER_SMOKE=1 npx electron .
```

La prueba existente ahora verifica además, en la app real:

- Atelier Phone **no** abre puertos al iniciar;
- al activarlo entrega code+QR y sirve `/phone`;
- un cliente real de WebSocket se vincula con el código y aparece en
  `phone:status` como **esperando**;
- una fuente `phone` se agrega a la escena, el tally llega al teléfono solo con
  el socket abierto y al revocar el enlace queda en **desconectado**;
- al apagar el servicio se libera el puerto.

No puede verificar la cámara ni los medios del teléfono: eso requiere un
dispositivo real.

---

## 11. Implementar en Atelier Phone

El repositorio de Atelier Phone hoy solo tiene un README. Para que la app de
Vercel funcione, debe implementar:

1. **Leer el QR**: al abrir `#pt=<token>`, decodificar `base64url(JSON)` y
   obtener `{ v, ws, code, label }`. Mostrar el nombre del destino (`label`) y
   la URL del servicio. Si el hash no existe, pedir el código a mano.
2. **Abrir el WebSocket** `ws` y enviar `hello` con `code` y `device`
   (`{ name, platform, app }`). Reintentar con espera creciente si no hay red.
3. **Guardar** `sessionId` y `token` de `welcome` solo en memoria (o
   `sessionStorage`): al recargar, `hello` con `resume`.
4. **Pedir cámara y micrófono** con `getUserMedia({ video: { facingMode: "environment", width: {ideal: 1280}, height: {ideal: 720}, frameRate: {ideal: 30, max: 30} }, audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`.
   Manejar rechazo de permiso con un mensaje claro (no hay video sin cámara).
5. **Responder ofertas**: por cada `offer`, `setRemoteDescription`,
   `createAnswer`, `setLocalDescription`, enviar `answer`. Enviar los
   candidatos con `pc.onicecandidate`. Nunca crear ofertas.
6. **Renegociación**: ante `signal/restart` o `restart` de la PC, pedir una
   oferta nueva (`signal/restart`); usar `sender.replaceTrack` si cambia de
   cámara.
7. **Tally**: mostrar **EN EL AIRE** con `pgm.onAir` y la escena
   (`pgm.scene`). Nunca inferirlo: si no llega `pgm`, está en espera.
8. **Métricas del teléfono**: cada 2 s leer
   `outbound-rtp` (framesPerSecond, bytesSent, framesSent, framesDropped,
   qualityLimitationReason), `remote-inbound-rtp` (roundTripTime, packetsLost) y
   la batería (si el navegador la expone), y enviar `stats`. No inventar valores.
9. **Errores**: mostrar `error.message`; en `4401/4403/4404` volver al ingreso
   del código; en `4409` avisar que ATELIER está lleno.
10. **Ciclo de vida**: al rama visible/oculta, si la cámara se corta pedir
    nuevamente `getUserMedia` y `signal/restart`; si el usuario aprieta
    «Desconectar», enviar `bye` y liberar cámara. Reconectar el WebSocket con
    espera (1.5 s, 3 s, 6 s… tope 15 s) y `resume`.
11. **Seguridad**: no mostrar el token en la interfaz ni en logs; no aceptar
    mensajes con `v` distinta de 1; límite de 256 KB por mensaje.

La **implementación de referencia** (`electron/phone/page.mjs`, servida en
`/phone`) ya cumple estos puntos en un solo archivo y es la mejor base para
portar a React/Vite.

---

## 12. Qué está probado y qué falta

### Probado en esta sesión
- Protocolo y seguridad: códigos, TTL, un solo uso, intentos por IP, anulación,
  tokens de QR, validación de mensajes, ICE, estados, tally (25 pruebas).
- Servidor real: HTTP, WebSocket, vinculación, reconexión con `resume` y
  reaplicación del tally, revocación, `bye`, cupo, enlace en uso, cierre y
  liberación de puertos (23 pruebas).
- Receptor: oferta `recvonly`, answer, pistas al motor, estados, reintentos,
  reinicio conservando el stream, métricas con `getStats` normalizado, `resume`
  sin renegociar y detección de cuadros congelados (10 pruebas).
- Relay WSS opcional: relevo real de mensajes, token y origen (2 pruebas).
- Origen y relay del WebSocket: un origen ajeno se rechaza con 403, el de la app
  pasa, y con `relaySecret` el socket remoto exige `?rt=` mientras la página
  local entra sin token.
- Servicio: configuración, QR SVG, TURN temporal, privacidad de secretos,
  arranque idempotente y token de relay fuera del QR (9 pruebas).
- Compilación: `npm run typecheck` y `npm run build` sin errores.
- Integración app↔servidor↔receptor: un flujo con WebSocket real, servicio y
  receptor con `RTCPeerConnection` simulado pasó por vinculación, oferta,
  respuesta, pistas, tally encendido/apagado, caída, `resume`, revocación y
  cierre de sesión.
- **Medios reales sin navegador** (`npm run test:e2e`): el servidor real, el
  receptor real y un teléfono `werift` con DTLS/SRTP de verdad completaron el
  handshake, el receptor midió bitrate y códec desde `getStats`, el tally llegó
  al teléfono y un `signal/restart` renegoció a un `pcId` nuevo y volvió a
  conectar. 11 comprobaciones, todas en verde. El video lo genera `werift` como
  RTP VP8 sintético: prueba el camino de medios y el reloj de métricas, no la
  cámara de un teléfono.
- Servidor independiente: `node scripts/phone-server.mjs` arranca, genera
  código y atiende `/phone`, `/health` y `/api/pair`.

### No probado (requiere dispositivos o infraestructura externa)
- **Cámara real de un iPhone o Android**. El transporte DTLS/SRTP y el reloj de
  métricas sí están probados con medios sintéticos (ver arriba), pero no hay
  navegador ni cámara en esta sesión, y Electron no se puede ejecutar acá
  (faltan bibliotecas de X): falta la prueba con un teléfono físico, incluidos
  permisos, foco y suspensión de pantalla.
- **Safari/Chrome en dispositivos reales**, permisos, suspensión de pantalla y
  cambio de red.
- **STUN/TURN reales**: no se desplegó coturn ni se probó una conexión detrás de
  NAT simétrico.
- **Proxy de Vercel y despliegue del servicio público**: el ejemplo queda
  documentado, sin verificar.
- **Prueba de humo de Electron** (`ATELIER_SMOKE=1 npx electron .`): se amplió,
  pero no se pudo ejecutar en este entorno (el binario de Electron y las
  bibliotecas de X no están disponibles). Debe correrse en Windows.

---

## 13. Archivos

| Archivo | Rol |
| --- | --- |
| `electron/phone/signaling.mjs` | Núcleo puro: códigos, sesión, estados, ICE, validación, tokens, TURN config. |
| `electron/phone/server.mjs` | Servidor HTTP/WebSocket, página `/phone`, `/api/pair`, tally. |
| `electron/phone/page.mjs` | Cliente de referencia del teléfono (getUserMedia + WebRTC + stats). |
| `electron/phone/service.mjs` | Servicio del main: configuración, QR, TURN, puente con el renderer. |
| `electron/phone/standalone.mjs` | Servidor independiente para LAN/VPS con consola. |
| `scripts/phone-server.mjs` | Lanzador del servidor independiente. |
| `src/phone/retry.ts` | Funciones puras de estados, métricas y reintentos. |
| `src/phone/receiver.ts` | `RTCPeerConnection` del receptor (oferente, `recvonly`). |
| `src/phone/bridge.ts` | Puente IPC → receptor → store. |
| `src/components/PhonePanel.tsx` | Modal de Ajustes de Atelier Phone (QR, enlaces, config). |
| `src/components/AddSource.tsx` | Tipo de fuente «Atelier Phone». |
| `src/components/Properties.tsx` | Estado y métricas reales de la fuente. |
| `src/engine/engine.ts` | Reproducción del stream, audio al mezclador y cartel de estado. |
| `src/App.tsx` | Sincronización de estado y tally PGM. |
| `src/state/store.ts` | Estado en vivo de enlaces. |
| `src/types.ts` | Tipos del dominio Atelier Phone. |
| `tests/*` | Las 77 pruebas automáticas. |
| `docs/vercel-phone-proxy/` | Ejemplo de proxy WSS opcional para Vercel. |
