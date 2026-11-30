# Cuentas InfiniHon: diseño sin QR ni códigos

Estado: **propuesta**. No hay nada integrado contra un proveedor real ni contra
Field. Este documento describe qué depende de quién y qué queda fijo por
estándar.

## 1. El problema

Hoy un teléfono entra a un Studio con un código de emparejamiento (o un QR que
lo contiene), y el host se autentica con una clave de instalación. Eso funciona,
pero:

- el código es un secreto de un solo uso que hay que hacer llegar a la persona;
- no hay noción de cuenta: cualquier teléfono con el código entra;
- varios teléfonos y varios Studios se manejan a mano;
- no hay forma de revocar el acceso de un dispositivo sin tocar la PC.

La cuenta tiene que reemplazar el código como **camino principal**, sin
reemplazar la infraestructura de conexión: WSS, TURN y WebRTC siguen siendo los
mismos. La cuenta decide **quién puede entrar a qué sala**; no transporta video.

## 2. Vocabulario

| Término | Qué es |
| --- | --- |
| **Cuenta** | Usuario de InfiniHon. Un `sub` estable en el proveedor de identidad. |
| **Studio** | Una instalación de Atelier Studio (una PC) registrada en una cuenta. |
| **Dispositivo** | Un teléfono con Field, o la propia PC. |
| **Sesión** | Un WebSocket abierto entre un dispositivo y un Studio, con su sala. |
| **Ticket** | Credencial efímera de un solo uso que canjea Field por el WebSocket. |

## 3. Dónde vive cada cosa (corregido)

Hay tres sistemas y cada uno tiene dueño:

| Sistema | Dueño | Qué guarda |
| --- | --- | --- |
| **Identidad** | InfiniHon (Supabase Auth) | Cuentas, correo verificado, credenciales, tokens |
| **Studios** | **Atelier (nuestro servicio)** | Qué Studio pertenece a qué cuenta, nombre, si está en línea |
| **Relay / TURN** | Atelier | Salas, transporte de señalización, retransmisión de video |

**La lista de Studios y el estado «en línea» NO se piden a InfiniHon.** No
dependemos de que el proveedor agregue un claim de Studios al token, porque:

- una lista de Studios dentro de un JWT emitido por un tercero es un dato de
  negocio nuestro viviendo en su base;
- cada cambio (renombrar un Studio, conectarlo o no) obligaría a reemitir el
  token;
- un proveedor con *custom access token hook* podría hacerlo, pero eso es una
  dependencia de implementación de su lado que no controlamos.

En cambio, el token solo dice **quién es la persona** (`sub`, `email`,
`email_verified`). El relay mantiene la tabla `studios(account_id, studio_id,
name, last_seen_at)` y responde `GET /studios` con el access token. «En línea»
sale de si hay un host registrado en la sala de ese Studio, no de InfiniHon.

## 4. Qué es el proveedor real, hoy

Revisado en `elsanchez-ok/infinihon` (commit `f7313b4`, 2026-11-26):

- **Supabase Auth (GoTrue)**, proyecto `jcizfmpagprxyhvzuymx.supabase.co`.
- Registro con correo/contraseña y **verificación propia de correo por código de
  6 dígitos** (`send-verification-code` / `verify-email-code`, con hash +
  pepper + intentos limitados), además de Google (ID token).
- `mailer_autoconfirm = true`: la sesión se crea sin esperar al mailer de
  Supabase; la verificación se exige después, en la aplicación.
- **Claves de firma asimétricas ya activas**: el JWKS público devuelve una
  clave **ES256** (`kid fb9edf2e-…`).

Y el dato que cambia el diseño: **Supabase Auth tiene un servidor OAuth 2.1 con
OIDC, en beta, disponible en todos los planes y sin cargo aparte**. Ya publica
discovery en el proyecto de InfiniHon:

```
https://jcizfmpagprxyhvzuymx.supabase.co/auth/v1/.well-known/openid-configuration
```

Lo leí y devuelve, entre otras cosas:

- `authorization_endpoint` → `/auth/v1/oauth/authorize`
- `token_endpoint` → `/auth/v1/oauth/token`
- `jwks_uri` → `/auth/v1/.well-known/jwks.json`
- `response_types_supported: ["code"]`, `grant_types_supported:
  ["authorization_code", "refresh_token"]`
- `code_challenge_methods_supported: ["S256", "plain"]`
- `token_endpoint_auth_methods_supported: ["client_secret_basic",
  "client_secret_post", "none"]`

O sea: **no hace falta que InfiniHon construya un servidor OIDC**. Le alcanza
con habilitar OAuth Server, escribir la pantalla de consentimiento y registrar
dos clientes. Eso reduce el trabajo de su lado de «implementar identidad» a
«configurar y registrar».

## 5. Depende de InfiniHon (bloqueante)

Ahora son pocas cosas, y son de configuración más que de desarrollo:

| # | Qué necesito | Por qué |
| --- | --- | --- |
| 1 | **Habilitar OAuth Server** en el proyecto (`Authentication → OAuth Server`), con una *authorization path* | Sin eso, `/oauth/authorize` responde error y no hay flujo. **No pude verificar si está habilitado**: el sandbox no alcanza ese dominio. |
| 2 | **Pantalla de consentimiento** en esa ruta (usa `getAuthorizationDetails` / `approveAuthorization`) | Es la única pieza de frontend que les toca. Sin ella el flujo no completa. |
| 3 | **Cliente público nativo** para Atelier Studio: `client_type: public`, `token_endpoint_auth_method: none`, redirect **exacto** `http://127.0.0.1:45871/callback` | El redirect no admite comodines e incluye el puerto. Por eso el puerto es fijo, no efímero (ver §6). |
| 4 | **Cliente público web** para Field: `public`, `none`, redirect exacto a la página de callback de Field | Mismo motivo. |
| 5 | **Confirmar el emisor canónico** (`https://<ref>.supabase.co/auth/v1`) y que el discovery sea el de producción | Si más adelante ponen dominio propio, el `iss` cambia y hay que actualizarlo en ambos clientes. |
| 6 | **Decisión de producto sobre el correo verificado**, no un cambio técnico (ver §5.1) | Nadie sin verificar debería poder conectar un Studio. |
| 7 | **Revocación / cierre de sesión**: cuánto tarda en invalidarse un access token revocado | Define si el relay puede cachear la validación o debe consultar `userinfo`/sesión. |
| 8 | **Confirmar compatibilidad del flujo nativo**: que acepten un `redirect_uri` loopback **con puerto fijo** y `token_endpoint_auth_method: none` | Es lo que hay que probar con un cliente real; hoy no lo puedo afirmar. |

### 5.1 El correo verificado: lo que ya averigüé

Revisando sus funciones, la verificación **no bloquea el inicio de sesión**: el
código de 6 dígitos solo escribe `profiles.email_verified_at`. La sesión ya
existe antes (`mailer_autoconfirm = true` en Supabase). Y como para Supabase el
correo está confirmado, el ID token del OAuth Server saldría con
`email_verified: true` **aunque la persona no haya pasado por su código**.

Consecuencia práctica: **Atelier no puede confiar en `email_verified`** para
decidir si alguien entra. Si se exige correo verificado, el relay tiene que
consultar `profiles.email_verified_at` del usuario, y para eso necesita una
lectura con la clave de servicio (nunca en el `.exe`), o que el consentimiento
no se muestre hasta que el correo esté verificado en su flujo.

Recomendación: que el consentimiento OAuth exija
`profiles.email_verified_at` antes de aprobar. Es una condición de su UI, no
nuestro código, y evita que un registro sin verificar llegue a un Studio.

Lo que **no** les pido: que agreguen Studios al token, que creen endpoints
propios, ni que implementen OIDC desde cero.

## 6. Decisiones fijas por estándar (no dependen de nadie)

- **App nativa → Authorization Code + PKCE con navegador del sistema**, cliente
  público, **sin `client_secret`**. Un `.exe` no puede guardar un secreto.
- **Redirect loopback con puerto fijo `45871`**, no efímero. RFC 8252 permite
  cualquier puerto, pero Supabase compara `redirect_uri` por **igualdad exacta,
  puerto incluido**, y no aplica la excepción de puerto dinámico. Registrar
  65 535 puertos no es una opción; si el puerto está ocupado, el login falla con
  un mensaje claro en vez de mandar un `redirect_uri` no registrado.
- **`state` + `nonce` + `code_verifier`** en cada intento; se validan al volver.
  El `nonce` se exige dentro del ID token: un token emitido para otro login no
  sirve.
- **El relay valida el JWT en el servidor** en cada conexión: firma contra el
  JWKS, `iss`, `aud`, `exp` y tipo. Nada de confiar en lo que diga el cliente.
- **Ningún secreto maestro en el `.exe`**: ni `client_secret`, ni clave de
  relay, ni secreto de TURN. La clave de instalación sigue siendo el respaldo
  del host.
- **El cliente de ejemplo de Supabase usa `aud: 'authenticated'`** en el access
  token y el `client_id` como claim adicional. Por eso el relay **no** puede
  usar `aud` para distinguir clientes: usa `client_id` y la tabla de Studios.

## 7. ID token ≠ access token

Es la corrección más importante del contrato. Son dos tokens con propósitos
distintos y **no son intercambiables**:

| | **ID token** | **Access token** |
| --- | --- | --- |
| Dice | *quién* es el usuario | *a qué* puede acceder |
| `aud` | el `client_id` que lo pidió | `authenticated` (rol de Postgres) |
| `typ` | `JWT` | `at+jwt` |
| Quién lo acepta | el cliente que lo pidió, para abrir sesión | el relay y los servicios |
| Vida | 1 hora | 1 hora (`expires_in: 3600`) |
| Se manda a | nadie (queda en el cliente) | `POST /ticket` del relay |

Reglas:

1. **Studio y Field usan el ID token solo para saber quién entró.** Verifican
   firma, `aud = su client_id` y `nonce`. No lo mandan a ningún lado.
   **No hay scopes personalizados** en Supabase (solo `openid`, `email`,
   `profile`, `phone`): no se piden permisos tipo `atelier:relay`. La
   autorización de qué Studio puede abrir cada cuenta vive en la tabla del
   relay, no en el scope del token.
2. **El relay solo acepta access tokens.** Comprueba `aud = authenticated`,
   `typ` de access, firma, `iss` y `exp`, y que el `client_id` sea uno de los
   clientes registrados para Atelier. Un ID token presentado al relay se
   rechaza por audiencia y por tipo (hay prueba de esto).
3. **Un token válido para login no autoriza el relay.** Que alguien tenga sesión
   en InfiniHon no significa que pueda entrar a un Studio: eso lo decide la
   tabla de Studios del relay, con la cuenta del token.
4. El relay **no** lee permisos de un claim del token. Autorización = tabla
   propia. Así, un cambio de permisos no espera a que venza un JWT.

Implementado en `electron/phone/oidc.mjs`: `verifyJwt({ audience, kind })`
rechaza `kind: 'access'` cuando el `typ` es de ID token y viceversa, y exige
`exp` (un token sin vencimiento no pasa).

## 8. Autenticar el WebSocket desde Field: ticket de conexión

**El contrato anterior estaba mal.** Decía «el token va en la cabecera del
WebSocket». La API `WebSocket` del navegador **no permite mandar cabeceras**:
solo acepta URL y subprotocolos. Field corre en el navegador del teléfono, así
que esa vía no existe.

Alternativas descartadas:

| Vía | Por qué no |
| --- | --- |
| `?token=<access token>` en la URL | Termina en logs de acceso, `Referer`, historial y proxies. Es un token de una hora, reutilizable. |
| Primer mensaje después de abrir | El relay tiene que aceptar el socket antes de saber quién es y mantener una conexión anónima viva con temporizador. Un error deja la puerta abierta. |
| Subprotocolo `['bearer', token]` | Viaja en `Sec-WebSocket-Protocol`, que varios proxies registran; los servidores lo reflejan por diseño y algunos imponen largo máximo. |

**Diseño: ticket de corta duración y un solo uso.**

1. Field ya tiene el **access token** (lo obtuvo con PKCE).
2. `POST /ticket` con `Authorization: Bearer <access token>`. Es una petición
   HTTP normal: ahí sí hay cabeceras y no queda en la URL.
3. El relay valida el access token (§7), busca el Studio en **su** tabla y
   verifica que la cuenta tenga acceso. Si no, 403.
4. El relay emite un ticket **opaco** (32 bytes, 43 caracteres), con **30
   segundos** de vida, **un solo uso** y atado a cuenta + Studio + dispositivo.
   Vive en memoria: si el relay reinicia, Field pide otro.
5. Field abre `wss://…/ws?ticket=<ticket>`.
6. El relay canjea el ticket (lo borra antes de mirarlo), obtiene cuenta y
   Studio, y **recién entonces** completa el handshake.

Por qué ahora sí el ticket puede ir en la URL:

- deja de ser un secreto reutilizable: 30 segundos, un uso;
- si alguien lo copia del log, cuando lo use probablemente ya venció o ya se
  consumió;
- el relay lo **redacta** antes de cualquier log (`redactTicket`), y no lo
  guarda en `--state-file`.

Lo que el ticket **no** resuelve: si el atacante lo usa antes que Field, gana la
carrera. Es inherente a cualquier credencial de un uso; mitiga la ventana (30 s,
no 1 h) y el hecho de que el canal es TLS. Si el canje falla, Field vuelve a
pedir otro ticket.

Implementado en `electron/phone/ticket.mjs` (emisión, canje, extracción en el
upgrade, redacción de logs) con 7 pruebas.

## 9. Arquitectura

```
   Atelier Studio (PC)                Relay + TURN (VPS)                Field (teléfono)
   ─────────────────────              ──────────────────                ────────────────
   1. Login OIDC (navegador)                                            1. Login OIDC (PKCE)
      PKCE, redirect fijo 45871                                             redirect exacto
   2. ID token → "soy ana"                                              2. ID token → "soy ana"

   3. HTTPS register + access token ──▶ 3. Valida access token
                                         (JWKS, iss, aud, exp, client_id)
                                         studia: ¿la cuenta tiene este Studio?
                                         sala = studioId (derivado, no del cliente)

                                                                         4. GET /studios (access token)
                                                                         ◀── [{studioId, name, online}]
                                                                             uno → conecta; varios → elige
                                                                         5. POST /ticket
                                                                         ◀── {ticket, expiresIn: 30}
                                                                         6. WS ?ticket=…
                                                                         7. relay canjea ticket,
                                                                            handshake, misma sala
   4. SDP/ICE (WebRTC) ◀──────────────────────────────────────────────▶ 8. SDP/ICE (WebRTC)
      video P2P o por TURN, cifrado DTLS-SRTP de punta a punta
```

Cambios respecto de hoy:

- la sala del relay deja de ser por instalación y pasa a ser por Studio,
  derivada del token y de la tabla del relay (no de lo que diga el cliente);
- el teléfono deja de entrar sin credencial: presenta ticket, que nació de un
  access token;
- la clave de instalación se mantiene como respaldo del host;
- el código/QR quedan como respaldo (§11).

## 10. Contrato propuesto a Field (v2) — propuesta, no compatibilidad

Field hoy implementa el contrato v1 (`hello` con `code`/`resume`, `welcome` con
`sessionId`+`token`, sesión en `sessionStorage`). **Nada de esto está probado
contra Field**; es la propuesta a coordinar, y solo se puede declarar
compatible después de probar los dos clientes reales.

### 10.1 Antes de conectar

```
GET /studios
Authorization: Bearer <access token>
→ 200 [{ "studioId": "st_…", "name": "Canal 1", "online": true, "lastSeenAt": "…" }]
```

- Un solo Studio → conexión directa, sin pantalla intermedia.
- Varios → lista con nombre y estado; recordar el elegido por cuenta.
- Si el recordado está offline → se muestra y se ofrece otro.

«En línea» sale del relay, no de InfiniHon.

### 10.2 Conexión

```
POST /ticket
Authorization: Bearer <access token>
{ "studioId": "st_…", "device": { "name": "iPhone de Ana" } }
→ 200 { "ticket": "…", "expiresIn": 30 }
```

```
new WebSocket(`${relay}/ws?ticket=${ticket}`)
```

Y después el `hello` v2 **sin credencial** (ya la llevó el ticket):

```json
{ "v": 2, "type": "hello", "studioId": "st_…", "device": { "name": "iPhone de Ana" } }
```

`welcome` conserva la forma actual (`sessionId`, `token`, `linkId`,
`iceServers`, `label`, `secure`). El `token` de `welcome` sigue siendo el de
reconexión de la **sesión**, no un token de identidad: no caduca a la hora y
muere con la sesión.

### 10.3 Reconexión

- Ticket vigente y sesión viva: se reconecta con `hello` + el `token` de
  `welcome` (como hoy con `resume`).
- Ticket de sesión perdido o relay reiniciado: pide uno nuevo con el access
  token.
- Access token vencido: refresco silencioso con el refresh token (PKCE, sin UI)
  y reintento.
- Sin proveedor disponible: la sesión sigue mientras dure el socket; si se cae
  y no hay forma de renovar, se avisa y se pide login al reabrir.

### 10.4 Cierre de sesión

- Field: borra tokens del dispositivo y llama al logout del proveedor.
- Studio: cierra el WebSocket, avisa al relay y libera la sala.

## 11. Qué pasa con el QR y los códigos

No se borran. Quedan como **respaldo** para:

- un teléfono sin cuenta;
- cuando el proveedor de identidad está caído y hay que salir al aire igual.

Es el mismo principio que ya se aplicó: la app no se queda sin camino. Pero el
camino principal pasa a ser la cuenta.

## 12. Riesgos que veo

| Riesgo | Impacto | Mitigación |
| --- | --- | --- |
| OAuth Server sigue en **beta** | Cambios de comportamiento sin aviso | Fijar el flujo, tener pruebas contra un proveedor de referencia y el código/QR como respaldo |
| El redirect exacto con puerto fijo choca con un firewall o un puerto ocupado | Login nativo falla | Error claro + puerto alternativo **registrado de antemano** (finjo dos, no 65 535) |
| Field está en `atelier-graphics.vercel.app`, no en un dominio de InfiniHon | La sesión web de InfiniHon no se comparte; obliga a flujo completo (ver §13) | Cliente público propio con redirect exacto |
| La pantalla de consentimiento la hacen ellos | Bloquea el flujo | Contrato claro de qué método llamar; se puede probar con un cliente de prueba |
| No puedo verificar el estado del OAuth Server desde acá | Diseño sobre una suposición | Marcado como dependencia #1; se confirma antes de implementar |
| Un `.exe` con refresh token de larga vida | Acceso a la cuenta | Almacenamiento del sistema (no en el `.exe`), rotación, revocación |
| Misma cuenta en dos PCs | Confusión de «cuál elijo» | Nombre por Studio + recordar el último |

## 13. El caso web de Field, con precisión

Field corre en `atelier-graphics.vercel.app`; InfiniHon en
`infinihon.vercel.app`. **No hay sesión web compartida**: Supabase (y el OAuth
Server) usan `localStorage` por origen, así que Field **no** puede leer la
sesión de InfiniHon aunque ambas sean del mismo proyecto.

Por eso:

- **Field siempre hace el flujo completo** (authorization code + PKCE) contra el
  OAuth Server, con su propio `client_id` público y un redirect exacto. No hay
  atajo por «ya estoy logueado en infinihon.vercel.app».
- El callback de Field procesa el `code` en la ruta de vuelta, canjea tokens y
  los guarda en el `sessionStorage`/`localStorage` que ya usa. Ese paso tiene
  que existir en Field antes de que el contrato funcione.
- Si algún día Field se sirve desde el mismo origen que el consentimiento, se
  puede revisar un `postMessage`; hoy no aplica y no se diseña sobre eso.

## 14. Plan por fases

| Fase | Qué | Depende de |
| --- | --- | --- |
| **0** | Este documento; contrato acordado con Field | Nada (esto) |
| **1** | Cliente OIDC nativo en Studio (hecho, contra proveedor de referencia) + almacenamiento seguro de tokens | #1, #3, #8 de §5 |
| **2** | Relay: validación de access token, tabla de Studios, `POST /ticket`, handshake por ticket | Fase 1 + decisiones de §7 |
| **3** | `GET /studios` y contrato v2 del WebSocket | Fase 2 |
| **4** | Field: login PKCE, descubrimiento, selector, reconexión | Fase 3 + equipo de Field |
| **5** | Respaldo por código y migración de instalaciones existentes | Fase 4 |

La prueba real recién en la 4/5, con un teléfono físico y los proyectos
desplegados. Hasta entonces todo es cliente de referencia y pruebas locales.

## 15. Lo que ya está implementado (y lo que no)

Implementado y probado **contra un proveedor de referencia local**, no contra
InfiniHon:

- `electron/phone/oidc.mjs`: discovery, login PKCE con redirect fijo, `state`,
  `nonce`, canje, verificación de ID token contra el JWKS, refresh,
  `verifyJwt` con distinción ID/access.
- `electron/phone/ticket.mjs`: emisión, canje de un solo uso, extracción en el
  upgrade y redacción de logs.
- `tests/oidc.test.mjs` (13) y `tests/ticket.test.mjs` (7).

Encontré y corregí dos errores reales de la librería al escribir estas pruebas:

1. `crypto.createPublicKey(jwk)` **no** interpreta un JWK sin
   `{ format: 'jwk' }`. Con JWKS reales, toda firma habría fallado.
2. el chequeo de `KeyObject` usaba `type === 'public'`, pero un KeyObject tiene
   `type: 'public' | 'private'`; mi propio parche lo rompió y la prueba lo
   detectó.

## 16. Lo que NO haré sin avisar

- No inventaré endpoints ni `client_id`s: el proveedor se lee del discovery.
- No declararé el flujo probado sin integrarlo contra el proveedor real y
  contra Field.
- No desplegaré ni fusionaré nada sin confirmación.
- No pediré un secreto en el `.exe`: si alguien propone `client_secret` para
  una app nativa, es un error de diseño.
