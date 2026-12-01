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
| Puente saliente | Dentro del `.exe` | Nadie: arranca con Atelier Field |
| Relay + TURN | Un servidor (ver abajo) | El que compila el instalador, una vez |
| Valor del relay | `embedded.config.json` dentro del `.exe` | Nadie: viaja en el paquete |

El operador final instala el `.exe`, abre **Atelier Field**, escanea el QR y el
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
git clone https://github.com/sarch-codelab/Atelier-Studio.git
cd Atelier-Studio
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
PHONE_RELAY_SECRET='<el mismo del servidor>' \
node scripts/embed-phone-config.mjs \
  --relay wss://relay.atelier.tv/relay \
  --turn turn:relay.atelier.tv:3478 \
  --turn turns:relay.atelier.tv:5349 \
  --turn-secret '<el mismo TURN_SECRET>' \
  --app https://atelier-graphics.vercel.app/

npm run pack
```

El resultado es `release/ATELIER-<versión>-portable.exe`. Ese archivo ya trae
todo: quien lo copie y lo ejecute vincula teléfonos desde cualquier red.

`--check` valida sin escribir, y el script se niega a generar un paquete al que
le falte el relay, el secreto o el TURN. Es a propósito: un paquete a medias se
descubre en el peor momento, en exteriores.

## Cuentas: el paso que reemplaza al QR

El mismo servidor expone la API de cuentas en `https://<dominio>/api`. Con ella,
Studio y Field se encuentran desde cualquier red sin códigos:

1. **Studio** → Atelier Field → *Cuenta de Atelier* → servicio `https://<dominio>`,
   correo y contraseña → *Iniciar sesión*.
2. **Field** (`/auth`) → la misma cuenta y el mismo servicio.
3. **Field** → *Conectar con mi cuenta*.

Las cuentas se guardan en el volumen `relay-data` (permisos 0600) y el cupo por
defecto es 500 (`--max-accounts`). *Revocar accesos* en Studio invalida los
tokens de todos los teléfonos. Para que el `.exe` traiga la dirección cargada,
agregar `--account-api https://<dominio>` al generar la configuración embebida.
Detalle: [cuentas-y-remoto.md](cuentas-y-remoto.md).

## Qué ve el operador

- En **Atelier Field**, el QR y el código son los mismos de siempre.
- La lista de teléfonos marca los que vinieron por relay.
- Mientras el túnel conecta, o si el servidor se cae, el QR **vuelve solo a la
  red local** y el panel avisa: «El servicio de relay no responde». Así el
  noticiero nunca queda sin poder vincular, y el operador sabe por qué no
  entran los teléfonos de afuera.
- El túnel reintenta solo (1 s, 2 s, 4 s… hasta 30 s) y al volver el QR regresa
  al relay sin que nadie toque nada.

## Operación diaria

| Síntoma | Causa probable | Qué hacer |
| --- | --- | --- |
| El QR vincula solo en la LAN | El `.exe` se compiló sin `embedded.config.json` | Recompilar con los pasos de arriba |
| «La PC no está conectada» en el teléfono | La PC está cerrada o sin internet | Abrir Atelier Field; revisar `relay.connected` en la app |
| Vincula pero no hay video | TURN caído o puertos UDP cerrados | `docker compose logs turn`; abrir 49160–49200/UDP |
| Video con cortes en 4G | Ancho de banda del TURN saturado | Ampliar el rango de puertos / subir el VPS |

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
