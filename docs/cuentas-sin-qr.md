# Cuentas sin QR: la PC se encuentra sola

> **Estado:** implementado y probado con WebSockets reales. Requiere un relay
> desplegado y el cliente de InfiniHon habilitado: nada de eso se puede resolver
> desde el código de las dos apps.

## 1. Qué hace

Con la misma cuenta de InfiniHon en la PC y en el teléfono, el teléfono ya no
necesita escanear ni copiar el QR:

```text
  PC (Studio, sesión abierta)                Relay                    Teléfono (Field)
  ───────────────────────────                ─────                    ────────────────
  register { accountToken } ──▶  verifica el token
                                 guarda cuenta → sala (inst-…)
                                                             ◀──  GET /studios (Bearer)
                                 ──▶ { online, ws, room }
                                                             ◀──  join { token }
                                 verifica y abre el canal
                                 ──▶ phone-account (avisa a la PC)
                                 ──▶ phone-joined
                                                             ◀──  hello (sin código)
  valida que el canal sea de SU cuenta
  y crea el enlace ────────────  reenvía la señalización
```

El código de 8 caracteres **sigue existiendo** para el camino por QR y para la
LAN. Lo que cambia es que un canal autenticado por el relay no lo necesita: la
cuenta ya lo autorizó, y la PC comprueba que sea **su** cuenta.

## 2. Cómo se enciende en el relay

Sin estas variables el relay se comporta como siempre (QR y LAN intactos).

```bash
ATELIER_ACCOUNT_ISSUER=https://jcizfmpagprxyhvzuymx.supabase.co/auth/v1 \
ATELIER_ACCOUNT_AUDIENCE=authenticated \
ATELIER_PUBLIC_RELAY_URL=wss://relay.midominio.com/relay \
  node scripts/relay-server.mjs --port 8787
```

| Variable | Para qué |
| --- | --- |
| `ATELIER_ACCOUNT_ISSUER` | Emisor (`iss`) que se acepta. Con esto se descubre el `jwks_uri`. |
| `ATELIER_ACCOUNT_AUDIENCE` | Audiencia del access token. En Supabase es `authenticated`. |
| `ATELIER_ACCOUNT_JWKS` | JWKS en línea (JSON) o ruta a un archivo. Sin esto se usa el discovery. |
| `ATELIER_PUBLIC_RELAY_URL` | URL `wss://` que se le da al teléfono. Detrás de un proxy TLS es obligatoria: el relay solo no puede adivinar el esquema público. |

Con `ATELIER_ACCOUNT_ISSUER` vacío, `GET /studios` responde 404 y `join` cierra
con 1008: la función queda apagada, no a medias.

En Studio, el emisor de InfiniHon (`…supabase.co/auth/v1`, el mismo que usa
Field) y el cliente público de Atelier vienen cargados de fábrica, así que
«Ingresar con InfiniHon» aparece sin configurar nada. Lo único que falta del
lado de InfiniHon es dar de alta el redirect loopback de la app nativa
(`http://127.0.0.1:45871/callback`, el que muestra Ajustes → Proyecto) en ese
cliente; si registran uno propio para escritorio, se pega su `client_id` en
Ajustes y ese manda.

## 3. Qué se verifica, y de qué lado

| Comprobación | Dónde | Qué pasa si falla |
| --- | --- | --- |
| Firma del access token | Relay, contra el JWKS del emisor | `401` en `/studios`; `join` cierra 4401 |
| Emisor, audiencia y vencimiento | Relay | Ídem |
| La sala es la del host que presentó el token | Relay | El teléfono no puede pedir otra sala |
| El canal lo autenticó el relay **para esta cuenta** | PC | `hello` sin código se rechaza y se pide código |
| Un teléfono directo por LAN no tiene esa marca | PC | Sigue necesitando el código de un solo uso |

Lo que **no** se hace: leer el `sub` del token sin validar la firma, aceptar un
`accountId` que mande el cliente, o dar por buena una sala que pida el teléfono.

## 4. Control remoto por la misma cuenta

El control remoto (grabar, escena, tanda, cortar transmisión) viaja por el
mismo camino, en una **sala aparte** de la instalación (`inst-…~remote`):

```text
Telefono --join {kind:'remote'}--> relay --sala ~remote--> PC (tunel del remoto)
```

- Con la cuenta abierta, Studio **prende solo** Atelier Field y el control
  remoto al iniciar (y al iniciar sesión). En Ajustes → Atelier Field hay un
  interruptor para que no se abran solos. Sin cuenta, nada de eso se abre por
  relay: queda la LAN y la página con token, como antes.
- Iniciar o cerrar sesión **no reinicia** un Field que ya tiene teléfonos
  vinculados: la cuenta se cambia en caliente y solo se rehace el registro del
  relay, así no se corta la señalización ni el video en vivo.
- Los comandos están en **lista blanca** (`electron/remote/bridge.mjs`): `scene`,
  `record-start`, `record-stop`, `ad-toggle`, `stream-stop`. Un comando fuera de
  esa lista se rechaza y se avisa al teléfono. No hay teclado, ni archivos, ni
  configuración.
- En Field: **Control remoto** en la barra lateral. Muestra el estado real que
  reporta la PC y manda los comandos con la sesión de InfiniHon.
- En Studio: Ajustes → Control remoto dice si el túnel está conectado y qué
  queda expuesto con la cuenta.

## 5. Qué queda pendiente (fuera del código)

1. **Desplegar el relay** con TLS y las variables de la sección 2. Sin servidor
   público el camino no existe: en la LAN alcanza el QR.
2. **Habilitar el cliente público web en InfiniHon** para Field y el nativo para
   Studio. Mientras el proveedor no los registre, el botón de cuenta no puede
   completar el login y esta función queda sin usar.
3. **Prueba con un teléfono real** en 4G contra el relay desplegado.

Studio renueva el access token con el refresh token antes de que venza (un
minuto antes), igual que Field; si el proveedor lo rechaza, cierra la sesión y
la pantalla vuelve a pedir el acceso.

## 6. Pruebas

`tests/relay-studios.test.mjs` (en `npm test`) levanta el relay de verdad y
firma tokens ES256 contra un JWKS local:

- la cuenta ve su Studio en línea, con la sala que asignó el relay;
- el teléfono entra con `join` y se vincula con un `hello` **sin código**;
- otra cuenta no ve ese Studio;
- un token firmado con otra clave no consulta ni entra;
- el control remoto se abre por cuenta, recibe `record-start` y rechaza un
  comando fuera de la lista blanca.
