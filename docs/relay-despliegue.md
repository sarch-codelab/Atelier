# Relay y TURN: llevar un teléfono a otra red

Cómo funciona el camino completo cuando el teléfono **no** está en la WiFi de la
sala de control: un reportero en exteriores, con 4G o con la red del canal.

```
  TELEFONO (4G)                INTERNET                  SALA DE CONTROL
  ─────────────                ────────                  ───────────────
  cliente Phone  ──WSS──▶  relay.atelier.tv  ◀──WSS──  PC (Atelier .exe)
       │                   (señalización)              abre el túnel solo
       │
       └──────── WebRTC (video) ─────────────────────▶ TURN ──▶ PC
                 directo si el NAT lo permite;
                 por TURN si la red móvil es cerrada
```

Tres piezas, y solo una se despliega:

| Pieza | Dónde vive | Quién la configura |
| --- | --- | --- |
| Puente saliente | Dentro del `.exe` | Nadie: arranca con Atelier Phone |
| Relay + TURN | Un servidor (ver abajo) | El que compila el instalador, una vez |
| URL del relay | `embedded.config.json` dentro del `.exe` | Nadie: viaja en el paquete |
| Clave de la instalación | Se genera en la PC al primer arranque | Nadie |
| Secreto de TURN | Solo en el servidor | Nadie más lo ve |

## Qué lleva y qué NO lleva el instalador

El `.exe` es público: cualquiera puede extraer su contenido. Por eso **no lleva
ningún secreto**:

| Dentro del `.exe` | Fuera del `.exe` |
| --- | --- |
| URL del relay | Clave privada de la instalación (se genera en la PC) |
| URL de la app del teléfono | Token del relay (emitido por instalación) |
| STUN público | Secreto de TURN (solo en el servidor) |
| | Usuario y contraseña temporales de TURN |

**Cómo se autentica cada PC sin secretos compartidos:** al primer arranque crea
un par de claves Ed25519 y lo guarda en su carpeta de datos. Para entrar al
relay pide un desafío, lo firma, y el relay le da un token atado a esa clave y
una **sala propia** (`inst-<hash>`). Consecuencias:

- extraer el `.exe` no da acceso al relay de nadie;
- robar un token no permite renovarlo (el relay exige la clave privada);
- dos noticieros **nunca** comparten sala, aunque estén al aire a la vez;
- si el token vence o se pierde, la PC pide otro sola: el operador no hace nada.

**TURN:** el secreto de coturn se queda en el servidor. La PC pide credenciales
temporales (una hora) al relay en `/turn` y se las reparte al teléfono. Del
instalador no se puede sacar TURN gratis.

El generador del paquete **se niega** a empaquetar un secreto de relay o de
TURN, aunque se lo pidan por entorno o por línea de comandos.

El operador final instala el `.exe`, abre **Atelier Phone**, escanea el QR y el
teléfono entra. No hay campos que llenar, ni puertos que abrir, ni cuentas.

## Por qué no Vercel

Vercel es serverless: las funciones tienen un tiempo máximo de ejecución y no
mantienen WebSockets abiertos. El relay necesita una conexión viva mientras
dura la emisión y TURN necesita puertos UDP. Un VPS pequeño (2 vCPU, 2 GB,
~6 USD/mes) alcanza para decenas de teléfonos; el tráfico de señalización son
unos pocos KB por sesión, así que el costo real es el video que pase por TURN.

## Despliegue en un comando

En un VPS limpio (Ubuntu 24.04), con un registro `A` apuntando el dominio al
servidor y el firewall del proveedor abierto (ver tabla de abajo):

```bash
git clone https://github.com/sarch-codelab/Atelier.git
cd Atelier
sudo bash deploy/relay/setup.sh relay.atelier.tv tu@correo.com
```

El script instala Docker, genera los secretos, abre los puertos, levanta relay +
TURN + TLS y **te imprime el comando exacto** para generar el `.exe`. Es
idempotente. Lo de abajo es el detalle paso a paso, por si algo falla.

## Despliegue paso a paso (30 minutos, una sola vez)

1. **Servidor**: VPS con Ubuntu 24.04, IP pública. Abrir en el firewall:

   | Puerto | Protocolo | Para |
   | --- | --- | --- |
   | 80, 443 | TCP | TLS y WebSocket |
   | 3478 | TCP + UDP | STUN/TURN |
   | 5349 | TCP + UDP | TURN sobre TLS (redes que bloquean 3478) |
   | 49160–49200 | UDP | medios (video) por TURN |

2. **DNS**: un registro `A` de `relay.atelier.tv` a la IP del servidor.

3. **Secretos**:

   ```bash
   cd deploy/relay
   cp .env.example .env
   openssl rand -base64 36   # → PHONE_RELAY_SECRET
   openssl rand -base64 36   # → TURN_SECRET
   ```

   Los secretos **no** van al repositorio (`.gitignore` los cubre); viven en el
   servidor y en `embedded.config.json`, que tampoco se versiona.

4. **Arranque**:

   ```bash
   docker compose up -d
   docker compose logs -f relay     # debe decir "relay escuchando"
   curl https://relay.atelier.tv/healthz
   ```

5. **Métricas de salud**: `{"ok":true,"rooms":N}` — `N` es cuántas PCs están
   conectadas en ese momento.

## Generar el `.exe` ya configurado

En la máquina que compila, una sola vez:

```bash
node scripts/embed-phone-config.mjs \
  --relay wss://relay.atelier.tv/relay \
  --app https://atelier-graphics.vercel.app/

npm run pack
```

Sin secretos: cada instalación se identifica sola y el TURN se pide al relay.
El resultado es `release/ATELIER-<versión>-portable.exe`. Quien lo copie y lo
ejecute vincula teléfonos desde cualquier red.

`--check` valida sin escribir. El script se niega a generar un paquete al que le
falte el relay, y también si alguien intenta meterle un secreto compartido: un
paquete a medias se descubre en el peor momento, en exteriores.

## Qué ve el operador

- En **Atelier Phone**, el QR y el código son los mismos de siempre.
- La lista de teléfonos marca los que vinieron por relay.
- Un indicador dice si el túnel está listo o reconectando.
- Si el servidor se cae, el panel avisa: «El servicio de relay no responde» y
  el túnel reintenta solo (1 s, 2 s, 4 s… hasta 30 s). La app sigue abierta.

## El respaldo por red local: lo que realmente pasa

Antes se decía que, sin relay, los teléfonos de la LAN «siguen funcionando
igual». **No es cierto, y ahora la app lo dice en vez de prometerlo.** Hay dos
bloqueos de navegador, y ninguno se puede sortear desde el código:

1. **Contenido mixto.** La app del teléfono será HTTPS y un `ws://` local queda
   bloqueado. Sin aviso, sin opción de aceptar.
2. **Cámara en origen inseguro.** Si la página del teléfono se sirve desde la PC
   por `http://<ip>`, el navegador no da cámara. En iPhone ni siquiera existe
   `navigator.mediaDevices`. No hay respaldo usable por esa vía.

Por eso el panel muestra: «El respaldo por red local no está disponible» con el
motivo concreto. En la práctica **el relay no es opcional**: es el camino. Lo
que sí queda como respaldo real es que la app no se cierra y el túnel se
recupera solo.

El único LAN que funcionaría es con un certificado TLS válido para la IP de la
PC (no autofirmado) y sirviendo la página desde la propia PC. Está soportado en
el código y diagnosticado, pero no es el camino recomendado.

## Operación diaria

| Síntoma | Causa probable | Qué hacer |
| --- | --- | --- |
| El QR apunta a la LAN y no vincula | El `.exe` se compiló sin `embedded.config.json` | Recompilar con los pasos de arriba |
| «Token inválido» en los registros | El relay se reinició sin `PHONE_RELAY_STATE` persistente | Montar el volumen `relay-state` (ver compose) |
| «La PC no está conectada» en el teléfono | La PC está cerrada o sin internet | Abrir Atelier Phone; revisar `relay.connected` en la app |
| Vincula pero no hay video | TURN caído o puertos UDP cerrados | `docker compose logs turn`; abrir 49160–49200/UDP |
| Video con cortes en 4G | Ancho de banda del TURN saturado | Ampliar el rango de puertos / subir el VPS |

## Qué está probado y qué no

Honestidad sobre el estado, porque aquí es fácil darse por listo antes de tiempo:

**Probado con pruebas automatizadas (128):**

- la PC se registra con su clave y recibe token y sala propia;
- dos instalaciones no comparten sala ni se ven entre sí;
- un token inventado, un desafío reusado o una firma con otra clave: rechazados;
- un teléfono entra por el relay y se vincula (welcome) desde «otra red»;
- varios teléfonos a la vez, y la caída de uno sin afectar al resto;
- el relay caído no tumba la app y el túnel se recupera;
- el generador se niega a empaquetar secretos;
- las credenciales TURN se emiten solo con token válido (401 sin él);
- el respaldo LAN se reporta como no disponible, con motivo.

**NO probado todavía (requiere hardware real):**

- un teléfono físico en 4G contra un relay y un TURN desplegados;
- la calidad del video por TURN con la red de un canal;
- Safari en un iPhone real (solo se modelaron sus restricciones);
- el `.exe` compilado con `electron-builder` y firmado;
- rotación del token a los 7 días en una instalación en uso.

**No declarar «listo para 4G» hasta hacer la prueba física** con el relay y el
TURN desplegados. Lo que está verificado es el diseño y el protocolo, no la red
real.

## Límites y seguridad

- **Cupo**: cada PC acepta hasta 12 teléfonos por relay (`MAX_PHONES_PER_ROOM`)
  y el servidor local aplica además su `maxLinks`. Se suben si el noticiero lo
  necesita, pero el ancho de banda de subida del TURN manda.
- **Códigos**: 8 caracteres, un solo uso, 5 minutos. Un código vigente a la vez.
- **Secreto del host**: viaja solo en la cabecera de la PC hacia el relay. Nunca
  aparece en el QR, en la URL, en el teléfono ni en los registros.
- **Origen**: el relay solo acepta WebSockets desde el dominio del cliente Phone
  (y de clientes nativos como la PC, que no mandan `Origin`).
- **El relay no ve el video**: solo reenvía JSON de señalización. El video va
  cifrado por DTLS-SRTP de punta a punta; TURN reenvía paquetes sin poder leerlos.
- **Frame máximo**: 256 KB. Un cliente que lo exceda o deje de responder se
  descarta sin afectar a los demás.
