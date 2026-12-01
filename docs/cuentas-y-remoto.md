# Cuentas: Studio y Field desde cualquier red

Hasta ahora, vincular un teléfono fuera de la WiFi del canal exigía un paquete
compilado con un secreto compartido, un relay y un QR. Con cuentas alcanza con
**iniciar sesión en las dos puntas**:

```
  ATELIER STUDIO (PC, sala de control)          ATELIER FIELD (teléfono, 4G)
        │  correo + contraseña                          │  la misma cuenta
        ▼                                               ▼
        └──────►  relay.atelier.tv  ◄───────────────────┘
                  · cuentas y tokens
                  · sala privada acc:<id>
                  · reenvía solo señalización (KB)
                          │
              video WebRTC directo o por TURN
```

El relay **no guarda ni ve el video**: solo reenvía los mensajes de
señalización. El video va cifrado por DTLS-SRTP entre el teléfono y la PC, o
retransmitido por TURN cuando la red móvil no permite la conexión directa.

## Cómo se usa

1. **Desplegar el relay una vez** (VPS, ver `docs/relay-despliegue.md`).
2. **Studio:** Atelier Field → *Cuenta de Atelier* → servicio `https://relay.tudominio.com`,
   correo y contraseña → *Iniciar sesión*. También se puede crear la cuenta ahí.
3. **Field:** abrir `https://atelier-graphics.vercel.app/auth` en el teléfono,
   entrar con la misma cuenta (o crearla) y volver a Field.
4. **Field:** *Conectar con mi cuenta*. El teléfono pide al relay la sala del
   estudio, entra y Studio le da la sesión. No hay códigos que copiar.

Si el estudio no está abierto, Field lo dice: «Tu Atelier Studio no está
conectado». El QR y el código de 8 caracteres siguen funcionando para invitados
y para instalaciones sin cuentas (camino anterior, sin cambios).

## Qué viaja y qué se guarda

| Dato | Dónde vive | Quién lo ve |
| --- | --- | --- |
| Contraseña | nunca se guarda: hash scrypt con sal por cuenta | nadie |
| Token de la cuenta | config local de Studio y `localStorage` de Field | el relay lo verifica |
| Sala (`acc:<id>`) | memoria del relay | solo esa cuenta |
| Señalización (SDP/ICE) | se reenvía y se descarta | relay (necesario para enrutar) |
| Video y audio | WebRTC/TURN | nunca el relay |

Reglas del servidor:

- cada cuenta tiene su sala; dos estudios distintos no se ven;
- un teléfono solo entra con un token firmado (HMAC) y vigente;
- Studio acepta `hello` por cuenta **solo** si el canal llegó por el relay y el
  relay confirmó esa misma cuenta: el id de cuenta no sirve como llave desde la
  LAN ni por un canal del relay que no haya hecho `join`;
- los intentos de login/registro fallidos se limitan por IP;
- el cupo de cuentas (`--max-accounts`, 500 por defecto) evita llenar el disco;
- el archivo de cuentas (`relay-data/accounts.json`) no contiene contraseñas ni
  tokens, solo hashes y datos públicos; se escribe con permisos 0600 y, si está
  corrupto, el relay **no arranca** en vez de pisarlo con una lista vacía;
- un solo proceso por archivo de cuentas (no compartir el JSON entre relays).

### Revocar accesos

Cada cuenta tiene una `epoch` que viaja firmada en el token. **Revocar accesos**
(Studio → Cuenta de Atelier → *Revocar accesos*) la incrementa: todos los
tokens anteriores dejan de valer al instante, incluido el del teléfono perdido,
y el Studio que revoca recibe uno nuevo sin desconectarse. Los teléfonos que
intenten reconectar reciben `401`, borran su sesión local y piden iniciar
sesión otra vez.

El token dura 30 días. No hay verificación de correo (el servicio es del
canal): cualquier persona que llegue a la URL del relay puede crear una cuenta,
pero solo la suya. El registro informa si un correo ya existe, un compromiso
consciente para que el operador entienda el error.

## Desplegar

El relay necesita un **proceso Node permanente con WebSocket** y un archivo de
cuentas: no puede vivir en Vercel. `https://atelier-graphics.vercel.app` sirve el
sitio y Field (estático); `https://infinihon.vercel.app` es el sitio corporativo.
La dirección del servicio (API de cuentas + WebSocket) es una **tercera** URL:
la del relay.

```bash
# en un VPS limpio, con el dominio apuntando al servidor
git clone https://github.com/sarch-codelab/Atelier-Studio.git
cd Atelier-Studio
sudo bash deploy/relay/setup.sh relay.tudominio.com tu@correo.com
```

El script levanta relay + TURN + TLS, genera el `.env` y deja la API de cuentas
en `https://relay.tudominio.com/api`. Al final imprime los datos para Studio y
Field; el `PHONE_RELAY_SECRET` y el `TURN_SECRET` quedan en `.env` (permisos 600)
y en el volumen `relay-data`.

Para que Field arranque ya apuntando al servicio, compilar con:

```bash
VITE_ATELIER_API=https://relay.tudominio.com npm run build
```

Sin esa variable, la dirección se escribe una vez en `/auth` y queda guardada en
el teléfono.

### Relay en desarrollo

```bash
PHONE_RELAY_SECRET='secreto-de-desarrollo-con-32-caracteres' \
  node scripts/relay-server.mjs --port 8787 --data ./.relay/accounts.json --verbose
```

Studio: servicio de cuentas `http://127.0.0.1:8787` (HTTP solo se acepta en
loopback). Field: la misma dirección en `/auth`. La prueba automática
`tests/accounts.test.mjs` recorre este camino completo.

### Quién configura qué

- **Una vez, quien publica Atelier** (vos o IT de InfiniHon): despliega el relay en
  una dirección fija y compila las dos apps apuntando ahí. El operador no ve
  Cloudflare, ni VPS, ni URLs.
- **El operador**: instala el `.exe`, abre Atelier Field e inicia sesión con su
  correo y contraseña. En el teléfono, `/auth` con la misma cuenta y *Conectar
  con mi cuenta*. Nada más.

Compilación con la dirección ya adentro:

```bash
# Studio: la URL de cuentas viaja dentro del .exe
node scripts/embed-phone-config.mjs --account-api https://relay.tudominio.com
npm run pack

# Field: /auth sin campo de servicio
VITE_ATELIER_API=https://relay.tudominio.com npm run build
```

Si el paquete trae la dirección, la interfaz la muestra como dato y no como
campo editable; el operador solo escribe correo y contraseña.

### Sin VPS: relay en tu PC + túnel de Cloudflare

Para probar hoy, sin VPS ni dominio, el relay corre en la misma PC que Studio y
se publica con un túnel (HTTPS y WSS, sin abrir puertos):

```bash
# terminal 1 — relay; las cuentas quedan en .relay/accounts.json
cd "Atelier Studio"
PHONE_RELAY_SECRET="$(cat .relay/secret)" \
  node scripts/relay-server.mjs --port 8787 --data ./.relay/accounts.json

# terminal 2 — túnel
cloudflared tunnel --url http://127.0.0.1:8787 --no-autoupdate
```

cloudflared imprime una URL `https://algo.trycloudflare.com`: esa es la
dirección del servicio para Studio y para Field (`/auth`). El túnel solo lleva
señalización; el video sigue siendo WebRTC directo o por TURN.

Límites: la PC tiene que quedar encendida, la URL cambia al reiniciar el túnel
(hay que volver a escribirla en las dos puntas) y no incluye TURN. Si el 4G no
permite la conexión directa, hace falta coturn (VPS) o un TURN hospedado. Para
una dirección fija: túnel con nombre propio (`cloudflared tunnel create`) o el
despliegue con VPS de arriba.

## Puertos del servidor

| Puerto | Protocolo | Para |
| --- | --- | --- |
| 80, 443 | TCP | TLS, API de cuentas y WebSocket |
| 3478 | TCP + UDP | STUN/TURN |
| 5349 | TCP + UDP | TURN sobre TLS |
| 49160–49200 | UDP | medios por TURN |

TURN sigue siendo necesario para redes móviles cerradas o NAT simétrico. Sin
TURN, la conexión directa funciona en muchas redes, pero no en todas.

## Verificar un relay desplegado

Después de desplegar (y cada vez que cambie el proxy, el DNS o el relay), un
solo comando recorre el camino real: salud, alta, login, sala de la cuenta,
Studio como host por WSS, Field como teléfono por WSS y el `welcome` de vuelta.

```bash
node scripts/verify-relay.mjs --url https://relay.tudominio.com
# o: npm run verify:relay -- --url https://relay.tudominio.com
```

Si algo falla se detiene y nombra **el paso exacto**, con el código HTTP o el
cierre del WebSocket, la URL y una pista:

```
[5/8] Studio registrado como host (WSS) … FALLÓ

✖ Falló el paso 5 de 8: Studio registrado como host (WSS)
  Motivo: studio: el relay rechazó el WebSocket (HTTP 403)
  Pista: Origen no permitido: agregá https://atelier-graphics.vercel.app a
  PHONE_ALLOWED_ORIGINS (o pasá --origin con el dominio real de Field).
```

| Paso | Qué comprueba |
| --- | --- |
| 1 | `/healthz` responde `ok` y protocolo `v1` |
| 2 | alta de cuenta en `/api/accounts/register` |
| 3 | login y token en `/api/accounts/login` |
| 4 | la cuenta ve su sala `acc:<id>` y el relay devuelve un `wss://` válido |
| 5 | Studio entra por WSS con el token y queda en su sala |
| 6 | `/api/studio` lo muestra en línea |
| 7 | Field entra por WSS con `join` y su `Origin` de navegador |
| 8 | el frame del teléfono llega a Studio y el `welcome` vuelve al teléfono |

Opciones:

| Opción | Para |
| --- | --- |
| `--origin https://…` | Dominio real de Field (por defecto el de Vercel) |
| `--email` y `--password` | Usar una cuenta del canal en vez de crear una |
| `--ws-url wss://…` | Forzar el WebSocket si el proxy usa otra ruta |
| `--timeout 20000` | Redes lentas o relay detrás de un túnel |
| `--verbose` | Ver cada mensaje de los sockets |

Sin `--email`, el script crea una cuenta `verificacion-…@atelier.test` que
**queda en el relay** (no hay borrado de cuentas); para no acumularlas, pasá una
cuenta existente. El tramo de video (WebRTC/TURN) no se prueba: para eso hace
falta un teléfono real. Código de salida `0` si todo pasa, `1` en el primer
fallo.

## Problemas frecuentes

| Síntoma | Causa | Solución |
| --- | --- | --- |
| Field: «no se pudo conectar con el servicio» | URL mal escrita o relay caído | `curl https://relay.tudominio.com/healthz` → `{"ok":true}` |
| Field: «Tu Atelier Studio no está conectado» | Studio cerrado o con otra cuenta | abrir Atelier Field; revisar el correo en la cuenta |
| «Sesión no válida» | token vencido (30 días) o accesos revocados | volver a iniciar sesión |
| Un teléfono perdido sigue entrando | el token sigue vigente | *Revocar accesos* en Studio |
| Conecta pero no hay video | falta TURN o puertos UDP cerrados | `docker compose logs turn`; abrir 49160–49200/UDP |
| El navegador bloquea `ws://` | página HTTPS | usar `wss://` (el relay del despliegue ya lo es) |
