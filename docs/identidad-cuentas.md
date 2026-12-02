# Cuentas InfiniHon: diseño sin QR ni códigos

> **Estado: propuesta, no integración.** No hay staging, no hay endpoints
> definitivos, y no hay nada probado contra InfiniHon ni contra Field. Lo único
> probado es el código de este repositorio contra un proveedor de referencia
> **local** y un cliente de prueba. No fusionar ni desplegar como si
> funcionara; este documento describe qué depende de quién y qué queda fijo por
> estándar.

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
| 3 | **Cliente público nativo** para Atelier Studio: `client_type: public`, `token_endpoint_auth_method: none`, y el redirect que salga de la prueba de [`redirect-escritorio.md`](redirect-escritorio.md). Hoy hay **dos** candidatos registrados (`http://127.0.0.1:45871/callback` y `:45872`) | El redirect no admite comodines e incluye el puerto. Cuál se usa se decide en staging, no acá; Studio muestra el que va a usar en Ajustes → Proyecto (`http://127.0.0.1:45871/callback`), para registrarlo tal cual. |
| 4 | **Cliente público web** para Field: `public`, `none`, redirect exacto a la página de callback de Field | Mismo motivo. |
| 5 | **Confirmar el emisor canónico** (`https://<ref>.supabase.co/auth/v1`) y que el discovery sea el de producción | Si más adelante ponen dominio propio, el `iss` cambia: en Studio se cambia desde Ajustes → Proyecto (sin recompilar) y en el relay hay que actualizarlo. |
| 6 | **Demostrar que su verificación de correo falla cerrado del lado servidor** (ver §5.1). Es un **bloqueo de producción**, no una pregunta. | Hoy `email_verified` no significa nada y un registro sin verificar podría llegar a un Studio. |
| 7 | **Revocación / cierre de sesión**: cuánto tarda en invalidarse un access token revocado | Define si el relay puede cachear la validación o debe consultar `userinfo`/sesión. |
| 8 | **Confirmar compatibilidad del flujo nativo**: `token_endpoint_auth_method: none` y qué redirects loopback aceptan | Es lo que hay que probar en staging con un cliente real; hoy no lo puedo afirmar, y el puerto efímero **no** está confirmado. |

### 5.1 El correo verificado es un BLOQUEO, no una pregunta

Lo que hay hoy, revisado en su repo:

- `verify-email-code` escribe `profiles.email_verified_at`. No toca
  `auth.users` ni bloquea nada.
- `mailer_autoconfirm = true`: Supabase considera el correo confirmado y el ID
  token saldría con `email_verified: true` **aunque nadie haya pasado por su
  código**.
- La función hace el trabajo con la **clave de servicio** y verifica el código
  contra un hash con pepper. Eso está bien hecho: el problema no es cómo
  valida, es **dónde aplica** el resultado.

Consecuencia: `email_verified` del token **no significa nada** para Atelier, y
no hay forma de que el relay lo use para decidir.

**No integro producción hasta que InfiniHon demuestre, del lado del servidor y
fallando cerrado, que su verificación propia se aplica.** El criterio de
aceptación es este, y se comprueba con el flujo real, no por inspección:

| # | Prueba | Resultado esperado |
| --- | --- | --- |
| 1 | Cuenta nueva, sin pasar por el código, intenta el consentimiento OAuth | se rechaza; no hay sesión de Atelier |
| 2 | La misma cuenta con `email_verified_at` nulo pero sesión válida, intenta `POST /atelier/session` | 403 |
| 3 | Con `email_verified_at` puesto por su función, el mismo intento | 200 |
| 4 | Con `email_verified_at` puesto a mano en la base por un usuario no admin | la base no lo permite (trigger/RLS) |
| 5 | Revocar la verificación | la sesión de Atelier no se renueva |

De las cinco, Atelier puede comprobar la #2 por su lado. Las demás dependen de
InfiniHon y son la evidencia que falta.

**Opciones** que le dejo a InfiniHon, en orden de preferencia:

1. que el **consentimiento** exija `profiles.email_verified_at` antes de aprobar
   (es su UI; no toca nuestro código);
2. que un **hook** de Supabase impida emitir tokens a cuentas sin verificar;
3. que el relay consulte `profiles.email_verified_at` en cada apertura de
   sesión, con una credencial de servicio que **nunca** viaja al `.exe`.

Si ninguna se puede demostrar, el camino es el respaldo por código y no se
declara integrada la cuenta.

## 6. Decisiones fijas por estándar (no dependen de nadie)

- **App nativa → Authorization Code + PKCE con navegador del sistema**, cliente
  público, **sin `client_secret`**. Un `.exe` no puede guardar un secreto.
- **Nunca un `BrowserWindow` embebido para el login**: RFC 8252 §8.12 lo
  prohíbe y el usuario pierde la barra de direcciones para verificar a quién le
  escribe la contraseña.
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
- **Los tokens nunca en la URL**: ni access token, ni ID token, ni refresh
  token. La única credencial que puede ir en una URL es el ticket de §8, y solo
  porque es de un uso y 30 segundos.

### 6.1 El redirect de vuelta: todavía **no** elegido

El puerto loopback **efímero** (lo que RFC 8252 §7.3 exige al servidor: *debe
aceptar cualquier puerto*) **no está confirmado** en Supabase, que documenta
coincidencia exacta **con el puerto**. Y en Windows el esquema de URI propio
(`atelier://`) es reclamable por otra app: no hay «Universal Links» de
escritorio.

Por eso la decisión queda abierta hasta probar en staging. La comparación
completa, con ventajas, riesgos y lo que falta de cada alternativa, está en
[`redirect-escritorio.md`](redirect-escritorio.md). Lo implementado hoy usa
**puerto fijo `45871`** con falla explícita si está ocupado; es una de las
opciones, no la decisión final. Ese valor, junto con el emisor y el
`client_id`, se muestra en Ajustes → Proyecto para registrarlo sin adivinar.

## 7. Tres sesiones distintas (no una)

Es la separación que pidió Field. Hay **tres** sesiones y ninguna reemplaza a
otra:

| # | Sesión | Dueño | Qué prueba | Vida |
| --- | --- | --- | --- | --- |
| 1 | **Sesión InfiniHon** | InfiniHon (Supabase) | que la persona es quien dice | 1 h el access token, refresh token para renovar |
| 2 | **Sesión Atelier** | **el relay** | que esa persona puede usar **este** sistema | 1 h, revocable desde Atelier |
| 3 | **Sesión de Studio** | el proceso de Studio | que este teléfono puede hablar con **esta PC** | lo que dure el WebSocket |

La #2 es la que faltaba y la que resuelve la autorización. **El ID token solo
sirve para la #1**: dice quién entró en el navegador. No es una credencial
genérica del sistema.

### 7.1 ID token ≠ access token

| | **ID token** | **Access token** |
| --- | --- | --- |
| Dice | *quién* es el usuario | *a qué* puede acceder |
| `aud` | el `client_id` que lo pidió | `authenticated` (rol de Postgres) |
| `typ` | `JWT` | `at+jwt` |
| Quién lo acepta | el cliente que lo pidió, para abrir sesión | el relay y los servicios |
| Vida | 1 hora | 1 hora (`expires_in: 3600`) |
| Se manda a | nadie (queda en el cliente) | `POST /atelier/session` del relay |

Reglas:

1. **Studio y Field usan el ID token solo para saber quién entró.** Verifican
   firma, `aud = su client_id` y `nonce`. No lo mandan a ningún lado y no
   reemplazan con él la sesión de Atelier.
2. **El relay solo acepta access tokens** en `POST /atelier/session`, y además
   comprueba que el `client_id` sea uno de los dos clientes registrados de
   Atelier. Un access token emitido para otra aplicación de InfiniHon no abre
   sesión de Atelier, aunque sea válido.
3. **Un token válido para login no autoriza el relay.** Que alguien pueda
   iniciar sesión no significa que tenga un Studio. Eso lo decide la tabla de
   Studios.
4. **No hay scopes personalizados** (Supabase solo documenta `openid`, `email`,
   `profile`, `phone`). La autorización fina vive en la tabla del relay, no en
   el token.
5. El relay **no** lee permisos de un claim. Así, revocar un Studio no espera a
   que venza un JWT.

Implementado en `electron/account/oidc.mjs`: `verifyJwt({ audience, kind })` rechaza
`kind: 'access'` cuando el `typ` es de ID token y viceversa, y exige `exp` (un
token sin vencimiento no pasa). Hay pruebas de que un ID token no vale como
access token y al revés.

### 7.2 Cómo el relay establece la sesión de Atelier

```
POST /atelier/session
Authorization: Bearer <access token de InfiniHon>
{ "device": { "name": "iPhone de Ana" } }
→ 200 { "sessionId": "…", "expiresIn": 3600, "accountId": "sub-de-infiniihon" }
```

El relay hace, en este orden, y **si algo falla no hay sesión**:

1. Verifica el access token: firma (JWKS), `iss`, `exp`, `aud =
   authenticated`, tipo access.
2. Comprueba que el `client_id` del token sea de Atelier. Un token emitido para
   otra app de InfiniHon se rechaza.
3. Busca la cuenta por `sub` en **su** tabla de cuentas. Si es la primera vez,
   crea el registro de la cuenta; no hay ningún nombre ni dato de negocio que
   venga del token.
4. Emite un `sessionId` propio (32 caracteres aleatorios), de 1 hora.
   **No es un JWT**: es una referencia opaca a una fila del relay, así que se
   revoca borrándola y no queda un token válido dando vueltas hasta que venza.
5. Devuelve `sessionId`. El cliente lo guarda; nunca se manda como única
   credencial de una escritura (§8).

La sesión de Atelier **no hereda** la vida del access token: si el access token
vence, la sesión de Atelier sigue hasta su hora. Para renovarla no se pide otro
access token en cada reconexión: se usa `POST /atelier/session/refresh` con el
`sessionId` vigente, que devuelve uno nuevo (con rotación) y descarta el
anterior.

`sessionId` se regenera en cada refresh. Si llega un `sessionId` que ya fue
rotado, el relay responde 401 y **no** cierra la sesión nueva por eso: un
mensaje atrasado no debe poder tumbar a quien lo está usando.

## 8. Autenticar el WebSocket: ticket atado a la sesión

La API `WebSocket` del navegador **no permite mandar cabeceras**: solo acepta
URL y subprotocolos. Por eso no se puede usar `Authorization` en el WebSocket
desde Field.

Vías evaluadas:

| Vía | Veredicto |
| --- | --- |
| `?token=<access token>` en la URL | **Descartada.** Termina en logs de acceso, `Referer`, historial y proxies, y es reutilizable durante una hora. |
| Cookie `HttpOnly` para el WebSocket | **Descartada.** Field vive en `atelier-graphics.vercel.app` y el relay en otro origen: la cookie sería de terceros. **Safari en iOS bloquea todo cookie de terceros**, así que el respaldo en teléfono dejaría de funcionar. |
| Subprotocolo `['bearer', token]` | **Descartada.** Viaja en `Sec-WebSocket-Protocol`, que varios proxies registran; los servidores lo reflejan por diseño. |
| Primer mensaje después de abrir | **Elegida**, con las defensas de abajo. Su costo real —un socket anónimo durante milisegundos— se paga con la compuerta: 5 s, 3 mensajes, pre-auth descartados y cupo por IP. |

**Diseño: ticket de 30 segundos, un solo uso, atado a la sesión.**

**La vía principal es la primera trama.** La URL se conserva como plan B para
clientes que no puedan mandar el primer mensaje, y no está activada por defecto.

| | **Primera trama** (principal) | **URL** (plan B) |
| --- | --- | --- |
| Cómo viaja | `{type:'auth', ticket, connectionNonce}` como primer mensaje | Query del handshake |
| La URL | Limpia: nada reutilizable ni identificable | Lleva el ticket |
| Riesgo | El socket existe anónimo unos milisegundos | La URL queda en logs, `Referer` e historial |
| Defensa | Compuerta: 5 s, 3 mensajes, pre-auth descartados, cupo por IP | `redactTicket` + 30 s de vida |
| Nonce | **Obligatorio** (un nonce ausente cuenta como vacío y falla) | No aplica |

Por qué el nonce es obligatorio en la vía mensaje: el ticket igual viaja en la
URL del handshake, así que quien la lea podría conectar antes. Con nonce, ve la
URL pero no el nonce. Un campo **ausente** se trata como nonce vacío, no como
«no comprobar»: si no, bastaría con omitirlo para saltarse la comprobación
(bug que introduje y que ahora cubre una prueba).

Por qué la comprobación y el canje son **una sola operación**
(`store.redeemIfMatch`): si se canjeara primero y se mirara el nonce después,
un nonce equivocado **quemaría un ticket válido**. El atacante habría logrado
una denegación de servicio con un mensaje. Ahora, con nonce incorrecto el ticket
no se gasta y su dueño entra normalmente. Hay dos pruebas, y comprobé que
fallan si se reintroduce el orden antiguo.

Sobre la cola de pendientes: **no se cierra el más viejo**. Un atacante que
llena la cola podría expulsar al cliente que entró justo antes que él. En su
lugar: cupo por IP (8), al llegar al tope se rechaza **el nuevo** (4429), y solo
se reciclan los pendientes que ya están muertos por edad (2× el tiempo de
autenticación). Ocho pruebas de abuso lo cubren.

Pasos, en la vía principal:

1. El cliente tiene `sessionId` de §7.2.
2. `POST /atelier/ticket` con el `sessionId` **y el access token otra vez**. El
   relay revalida el token y comprueba que la cuenta sea dueña de la sesión y
   del Studio.
3. Ticket opaco (32 bytes), 30 segundos, un uso, atado a
   `cuenta + studio + dispositivo + sessionId + connectionNonce`.
4. El cliente abre el WebSocket con la URL limpia y manda el `auth`.
5. El relay canjea y comprueba el nonce en una operación atómica. Si falla, el
   ticket sigue vivo para su dueño.

**Lo que el ticket no resuelve**: la carrera. Si el atacante canjea *antes* que
el cliente legítimo y acierta el nonce, gana el socket. La ventana es de 30
segundos y el canal es TLS; por eso el daño se acota con §8.1.

### 8.1 El ticket solo abre el socket; no autoriza escrituras

Un WebSocket con ticket no es una sesión autenticada por sí mismo. Los mensajes
que importan (`offer`, `answer`, `ice`, `bye`) llevan `sessionId` y el relay
comprueba:

- que el `sessionId` esté vivo;
- que su cuenta sea la misma del ticket;
- que el `studioId` sea el mismo del ticket.

Así, un atacante que gane la carrera del ticket **no puede escribir en la
sesión de la víctima**: no tiene el `sessionId` (viaja en el cuerpo, nunca en la
URL ni en un log). El peor caso es un socket de lectura muda que el relay
cierra al no ver mensajes válidos.

### 8.2 Anti-replay, en capas

| Capa | Qué frena | Qué no frena |
| --- | --- | --- |
| PKCE + `state` + `nonce` | Código de autorización interceptado, respuesta cruzada, ID token replicado | Nada después del canje |
| Access token con `exp`, `aud`, `client_id` | Token de otra app o vencido | Uso repetido dentro de la hora |
| `sessionId` rotado en cada refresh | Sesión vieja | Copia del `sessionId` vigente |
| Ticket 30 s, un uso, atado a sesión | Replay del ticket | La carrera de los 30 s |
| `sessionId` en el cuerpo para escribir | Escrituras con solo el ticket | Lectura pasiva del socket |

Ninguna capa es suficiente sola, y no afirmo que el conjunto esté probado: el
relay todavía no implementa esto.

### 8.3 Metas de log (obligatorio, todavía no aplicado)

Todo lo que se registre pasa por `redactTicket`, que ya cubre:

- query strings y formularios (`ticket`, `code`, `code_verifier`, `token`,
  `access_token`, `refresh_token`, `id_token`, `client_secret`, `password`,
  `state`, `nonce`);
- cabeceras `Authorization: Bearer …` y `x-atelier-ticket`;
- JWTs completos.

Falta que el relay (que aún no tiene esta parte) use esa función en **todos** sus
puntos de log y que no registre el cuerpo de los mensajes.

## 9. Arquitectura

```
   Atelier Studio (PC)                Relay + TURN (VPS)                Field (teléfono)
   ─────────────────────              ──────────────────                ────────────────
   1. Login OIDC (navegador del                                         1. Login OIDC (PKCE)
      sistema, PKCE, redirect ────┐                                        redirect exacto
       aún sin decidir, §6.1)     │                                     2. ID token → "soy ana"
   2. ID token → "soy ana"        │                                        (solo local)
                                  │
   3. POST /atelier/session ──────▶ 3. Valida access token
      (access token)                 (JWKS, iss, aud, exp, client_id)
                                     comprueba correo verificado (§5.1)
                                     crea/lee su cuenta; abre sesión Atelier
                                  ◀── {sessionId}
                                                                         4. POST /atelier/session
                                  ▶── {sessionId}
                                                                         5. GET /studios
                                  ◀── [{studioId, name, online}]
                                                                             uno → conecta; varios → elige
                                                                         6. POST /atelier/ticket
                                  ▶── {ticket: 30 s, un uso,
                                       atado a cuenta+studio+dispositivo+sesión}
                                                                         7. WS ?ticket=…
                                  ▶── canjea (borra primero), handshake
                                                                         8. hello {sessionId, studioId} sin credencial
                                                                         Cada mensaje que importa lleva sessionId
   4. SDP/ICE (WebRTC) ◀──────────────────────────────────────────────▶ 9. SDP/ICE (WebRTC)
      video P2P o por TURN, cifrado DTLS-SRTP de punta a punta
```

Tres sesiones, tres dueños (§7):

- la de **InfiniHon** dice quién es la persona y vive en el cliente;
- la de **Atelier** dice que puede usar el sistema y vive en el relay;
- la de **Studio** dice que este teléfono habla con esta PC y vive en el socket.

Cambios respecto de hoy:

- la sala del relay deja de ser por instalación y pasa a ser por Studio,
  derivada del token y de la tabla del relay (no de lo que diga el cliente);
- el teléfono deja de entrar sin credencial: presenta ticket, que nació de una
  sesión de Atelier, que nació de un access token;
- la clave de instalación se mantiene como respaldo del host;
- el código/QR quedan como respaldo (§11).

## 10. Contrato propuesto a Field (v2) — propuesta, no compatibilidad

Field hoy implementa el contrato v1 (`hello` con `code`/`resume`, `welcome` con
`sessionId`+`token`, sesión en `sessionStorage`). **Nada de esto está probado
contra Field** y no afirmo que sea compatible: se coordina y se prueba con los
dos clientes reales.

Hay **dos pasos nuevos** antes del WebSocket: la sesión de Atelier (§7.2) y el
ticket (§8). El `hello` sigue existiendo, pero ya no lleva credencial.

### 10.1 Login (lo que Field ya tiene que hacer)

1. Authorization Code + PKCE contra InfiniHon, con su propio `client_id`
   público y redirect exacto.
2. Al volver, **verifica el ID token** (firma, `aud = su client_id`, `nonce`) y
   lo usa solo para saber quién entró.
3. Guarda el **access token** y el refresh token. El ID token no se manda a
   ningún lado.

### 10.2 Sesión de Atelier

```
POST /atelier/session
Authorization: Bearer <access token>
{ "device": { "name": "iPhone de Ana" } }
→ 200 { "sessionId": "…", "expiresIn": 3600 }
```

- 401 si el token no es válido **o si es de otra app de InfiniHon**.
- 403 si la cuenta no está verificada (§5.1).

El `sessionId` no se usa solo para escribir (§8.1): va acompañado del ticket en
el WebSocket y se repite dentro de cada mensaje que importa.

### 10.3 Antes de conectar

```
GET /studios
Authorization: Bearer <access token>
→ 200 [{ "studioId": "st_…", "name": "Canal 1", "online": true, "lastSeenAt": "…" }]
```

- Un solo Studio → conexión directa, sin pantalla intermedia.
- Varios → lista con nombre y estado; recordar el elegido **por cuenta** en el
  dispositivo.
- Si el recordado está offline → se muestra y se ofrece otro.

«En línea» sale del relay, no de InfiniHon.

### 10.4 Conexión

```
POST /atelier/ticket
Authorization: Bearer <access token>
{ "sessionId": "…", "studioId": "st_…" }
→ 200 { "ticket": "…", "expiresIn": 30 }
```

```
new WebSocket(`${relay}/ws?ticket=${ticket}`)
```

Y después el `hello` v2 **sin credencial**:

```json
{ "v": 2, "type": "hello", "sessionId": "…", "studioId": "st_…", "device": { "name": "iPhone de Ana" } }
```

`welcome` conserva la forma actual (`sessionId`, `token`, `linkId`,
`iceServers`, `label`, `secure`). **Ojo:** el campo `sessionId` de `welcome` es
el de la **sesión de Studio** del contrato v1, no el de la sesión de Atelier.
Son cosas distintas y hay que renombrar uno de los dos al implementar, o nadie
va a saber cuál es cuál. Propongo `welcome.sessionId` → `studioSessionId`.

El `token` de `welcome` sigue siendo el de reconexión de la **sesión de
Studio**, no un token de identidad: no caduca a la hora y muere con la sesión.

### 10.5 Reconexión

- Se cayó el socket: pide un ticket nuevo con `POST /atelier/ticket` (la sesión
  de Atelier sigue viva) y reconecta con `hello` + `studioSessionId`.
- La sesión de Atelier venció (1 h): `POST /atelier/session/refresh` con el
  `sessionId`; circula un `sessionId` nuevo y el anterior deja de servir.
- El access token venció durante el refresh: refresco silencioso con PKCE, sin
  UI, y reintento.
- Sin proveedor disponible: la **sesión de Studio** sigue mientras dure el
  socket; si se cae y no hay forma de renovar, se avisa y se pide login al
  reabrir. El video no depende de esto.
- El relay cuenta los tickets por sesión: máximo 10 por hora. Más que eso es un
  bucle, no un fallo; el relay corta y avisa.

### 10.6 Cierre de sesión

- Field: borra tokens del dispositivo, llama a `DELETE /atelier/session`,
  y llama al logout del proveedor.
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
| El correo verificado no bloquea nada hoy (§5.1) | Un registro sin verificar llega a un Studio | **Bloqueo de producción**: no se integra hasta demostrar las cinco pruebas |
| El `sessionId` de `welcome` (v1) y el de Atelier (v2) se llaman igual | Confusión al implementar; Field manda el equivocado | Renombrar el de v1 a `studioSessionId` en el mismo cambio |
| Un ticket robado y usado primero | Socket ajeno de 30 s | No autoriza escrituras: cada mensaje lleva `sessionId` (§8.1) |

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
| **0** | Este documento y la comparación de redirects; contrato acordado con Field | Nada (esto) |
| **0.5** | **Staging del proveedor** + elegir el redirect del escritorio con una prueba real. El guion está en [`pruebas-staging.md`](pruebas-staging.md) | #1, #2, #3, #8 de §5 y [`redirect-escritorio.md`](redirect-escritorio.md) |
| **1** | Cliente OIDC nativo en Studio (hecho, contra proveedor de referencia) + almacenamiento seguro de tokens | Fase 0.5 |
| **2** | Relay: `POST /atelier/session`, validación de access token, tabla de cuentas y Studios | Fase 1 |
| **3** | Ticket atado a sesión, handshake por ticket, `GET /studios`, contrato v2 | Fase 2 |
| **4** | Field: login PKCE, sesión de Atelier, ticket, descubrimiento, selector, reconexión | Fase 3 + equipo de Field |
| **5** | Respaldo por código y migración de instalaciones existentes | Fase 4 |

**Puerta de producción** (no es una fase, es una condición): las cinco pruebas
de §5.1 tienen que estar demostradas. Si no, el camino sigue siendo el respaldo
por código.

La prueba real recién en la 4/5, con un teléfono físico y los proyectos
desplegados. Hasta entonces todo es cliente de referencia y pruebas locales.

## 15. Lo que ya está implementado (y lo que no)

Todo probado **contra un proveedor de referencia local**, no contra InfiniHon.

| Módulo | Qué hace | Pruebas |
| --- | --- | --- |
| `electron/account/oidc.mjs` | discovery, login PKCE con redirect fijo, `state`, `nonce`, canje, verificación del ID token contra el JWKS, refresh, puertos alternativos | 12 |
| `electron/account/service.mjs` + `tests/account-config.test.mjs` | configuración del proveedor desde Ajustes (emisor y `client_id` en la carpeta de datos), validación, persistencia y cierre de la sesión al cambiar de cliente | 10 |
| `relay/account/verify.mjs` | validación de tokens: firma, `iss`, `aud`, `exp`, `typ`; distinción ID/access | 9 |
| `relay/account/ticket.mjs` | sesión de Atelier con `sessionId` rotado, tickets de un uso atados a sesión, **nonce obligatorio**, canje atómico (`peek`/`redeemIfMatch`), redacción de logs | 29 |
| `relay/account/policy.mjs` | correo verificado consultado del lado del relay, **falla cerrado** en ocho situaciones | 9 |
| `relay/account/gate.mjs` | compuerta del WebSocket: nada antes del ticket, cierre por tiempo, flood, cupo por IP y pruebas de abuso | 22 |
| `relay/account/client-ip.mjs` | IP real detrás de un proxy de confianza; cabecera ignorada sin él; validación de forma | 11 |
| `relay/relay/identity.mjs` | la bandera: qué socket entra a la compuerta y cuál sigue el camino de siempre | 13 |
| `tests/relay-gate-e2e.test.mjs` | el relay real con WebSockets reales: nada antes del `auth`, timeout, nonce, reuso, capacidad | 15 |
| `tests/identity-isolation.test.mjs` | una identidad no elige cuenta, Studio ni sala; el endpoint provisional no se enciende solo | 9 |
| `tests/package.test.mjs` | qué viaja en el `.exe`, que el relay no viaje, que el staging se ejecute, y el icono | 10 |

Total: **149 pruebas** en cuentas y empaquetado, todas contra el código real (las de relay levantan el servidor).

### 15.1 Qué corre dónde (y por qué importa)

La regla: **si el cliente pudiera saltarse la comprobación editando el código de
su máquina, la comprobación está en el lugar equivocado.**

| Módulo | Dónde corre | En el `.exe` | Qué decide |
| --- | --- | --- | --- |
| `electron/account/oidc.mjs` | PC del usuario | **sí** | cómo hablar con el proveedor: PKCE, redirect, validar el ID token |
| `electron/account/service.mjs` | PC del usuario | **sí** | dónde se guardan emisor, `client_id` y sesión; cuándo habilitar el login |
| `relay/account/verify.mjs` | VPS | no | si el token es válido y de qué tipo |
| `relay/account/policy.mjs` | VPS | no | si la cuenta tiene el correo verificado |
| `relay/account/ticket.mjs` | VPS | no | qué sesión existe y qué ticket se emite |
| `relay/account/gate.mjs` | VPS | no | si un WebSocket puede hablar |

Los tres últimos **no pueden viajar en el `.exe`**: llevan la política y las
decisiones. El cliente solo lleva lo que necesita para autenticarse, y lo que
trae del servidor es un `sessionId` y un ticket, no un permiso.

`tests/package.test.mjs` lo comprueba contra `build.files`: falla si `relay/`
aparece en el paquete, y falla si `oidc.mjs` deja de estar.

### 15.1.1 El paquete: lo que se probó de verdad

Antes solo se comprobaba la configuración. Ahora hay dos pruebas más:

1. **Staging ejecutable**: se copian a un directorio aislado exactamente los
   archivos que `build.files` incluye, y se **ejecuta el login desde ahí**. Es
   lo que rompe en la app instalada: rutas relativas y dependencias que no
   viajaron. Hay una prueba que corre `oidc.mjs` desde ese directorio.
2. **`.asar` real, a mano**: se generó un `app.asar` con el staging, se extrajo
   y se ejecutó **un login completo desde el contenido extraído**: proveedor de
   referencia local, redirect en `127.0.0.1:45871`, PKCE, validación del ID
   token con `nonce`, `verifyJwt` del access token. Resultado: `ok`, proceso
   con salida 0. `relay/` **no** estaba dentro del `.asar`.

**Lo que queda sin probarse:** el asistente de instalación ejecutado en otra PC.
El `.exe` empaquetado por `electron-builder --dir` sí se ejecutó en Windows con
`ATELIER_SMOKE=1` (ver §15.5) y el instalador se compila con Inno Setup. El
`.asar` sigue siendo la prueba del contenido y de la resolución de rutas.

### 15.1.2 La configuración del proveedor se carga desde la app

Una PC instalada no hereda variables de entorno, así que el emisor y el
`client_id` nativo se cargan en **Ajustes → Proyecto → Acceso con InfiniHon**:

| Qué | Dónde queda |
| --- | --- |
| Emisor y `client_id` | `userData/atelier-account-config.json` (modo `0600`) |
| Sesión (access token, refresh token, perfil) | `userData/atelier-account.json`, cifrada con el almacén del sistema (DPAPI en Windows) |

Reglas que aplica `electron/account/service.mjs`:

- **Lo guardado en la app manda.** `ATELIER_OIDC_ISSUER` / `ATELIER_OIDC_CLIENT_ID`
  solo completan lo que falte: son el atajo de desarrollo, no el camino de la PC
  instalada. `ATELIER_OIDC_REDIRECT_PORT` fija el puerto (45871 por defecto) y
  cambia el redirect que hay que registrar;
- se exigen los dos campos, el emisor tiene que ser una URL `https` (se acepta
  `http` solo en loopback) y se guarda sin barra final;
- **cambiar el emisor o el `client_id` cierra la sesión y borra sus tokens**: eran
  de otro cliente;
- vaciar los dos campos borra el archivo y vuelve al acceso de prueba;
- la tarjeta muestra el redirect exacto a registrar
  (`http://127.0.0.1:45871/callback`) y lo copia al portapapeles.

Sin configuración, `account.status().configured` es `false`, el botón de
InfiniHon no aparece y la pantalla de acceso sigue con el modo prueba.

La sesión **no se renueva todavía**: `oidc.mjs` expone `refresh`, pero Studio aún
no lo llama, así que un access token vencido no cierra la sesión local.

### 15.2 El ticket: vía principal y vía de compatibilidad

**La vía principal ya no usa la URL.** El socket se abre limpio y el ticket llega
en la primera trama. El socket no tiene identidad hasta que el relay lo valida,
y los mensajes que llegan antes **se descartan, no se guardan para después**.

| | Primera trama | URL (plan B) |
| --- | --- | --- |
| Se activa por defecto | sí | **no** |
| La URL lleva algo | no | el ticket, 30 s |
| Lo que acota el riesgo | compuerta: 5 s, 3 mensajes, cupo por IP, nonce obligatorio | `redactTicket`, forma validada, un solo uso |

Tres detalles que costaron una corrección cada uno:

1. **El nonce ausente no es «no comprobar».** Un `connectionNonce` que falta se
   trata como vacío y falla. Si se tratara como ausente, bastaba omitir el campo
   para saltarse la comprobación.
2. **El orden canje/comprobación.** Antes se canjeaba y luego se comparaba el
   nonce: un nonce equivocado quemaba un ticket válido (denegación gratuita para
   el atacante). Ahora es una sola operación, `redeemIfMatch`.
3. **El tope no expulsa a los legítimos.** El registro ya no cierra «el más
   viejo»: rechaza al nuevo y aplica cupo por IP, para que nadie use la cola
   como forma de expulsar a un cliente real.

En la vía URL el valor se valida por forma (base64url de 20–64) antes de tocar
el almacén; cuenta, Studio y dispositivo salen del canje, nunca de la query.

### 15.3 El callback de puerto fijo

Verificado sobre el valor real, no sobre el código:

- el `redirect_uri` del canje es **idéntico** al del `authorize`;
- tiene la forma exacta que se registra (`http://127.0.0.1:<puerto>/callback`,
  sin barra final ni query);
- si el puerto está ocupado, el cliente puede usar un alternativo **registrado**
  (Studio hoy no configura alternativos: usa 45871); si ninguno está libre, el
  error **dice cuáles se probaron**;
- el puerto se libera al terminar el login (un login posterior no falla por un
  servidor que quedó escuchando).

Lo que **no** está probado: que el proveedor acepte ese redirect, y el puerto
fijo no es la decisión final ([`redirect-escritorio.md`](redirect-escritorio.md)).

### 15.4 El correo verificado: se aplica en el servidor, no en el `.exe`

`relay/account/policy.mjs` corre en el **relay**. Es deliberado: si la
comprobación viviera en el `.exe`, cualquiera podría editarlo y saltarla; el
cliente solo recibiría el `sessionId` **después** de que el servidor dijo que
sí.

Ocho situaciones se rechazan con código estable (`sin_politica`,
`sin_respuesta`, `correo_sin_verificar`); una sola pasa: fecha válida, en el
pasado, con holgura de cinco minutos por deriva de reloj. Sin verificador
configurado **no hay sesión** — «no pude comprobar» nunca se convierte en «sí».

Esto es la parte de Atelier. **No reemplaza la prueba de §5.1 ni las E1–E5 del
guion**: sigue pendiente que InfiniHon demuestre que una cuenta sin verificar no
puede llegar a `email_verified_at`, y que ese campo no se escribe desde el
cliente.

### 15.5 Estado real: piezas probadas, integración no

La compuerta ya está **montada en `scripts/relay-server.mjs`** detrás de la
bandera `ATELIER_ACCOUNT_GATE`, apagada por defecto: ver
[`compuerta-relay.md`](compuerta-relay.md). Eso mueve la línea, pero no la
borra. Seis cosas siguen pendientes y ninguna prueba local las reemplaza:

**InfiniHon real**
1. No hay staging ni `client_id` definitivos ni redirect decidido.
2. `relay/account/verify.mjs` nunca se probó contra el emisor real.
3. `POST /atelier/ticket` se autentica con el **secreto de desarrollo** que este
   relay ya acepta; todavía no con un access token de InfiniHon.

**Correo verificado**
4. La consulta real a `profiles.email_verified_at` **no existe**. La política
   está probada con datos inyectados; sin esa función, en el servidor **no se
   aplica**.

**Field**
5. No manda `auth` ni tiene login. Sigue funcionando por `/signal` con la
   bandera apagada **y** encendida (probado en las dos).

**`.exe`**
6. El `.exe` empaquetado se ejecutó con `ATELIER_SMOKE=1` (arranque, grabación,
   tanda, puente fMP4, Field y control remoto en verde) y el instalador de Inno
   Setup se compila; falta ejecutar el asistente en otra PC, la firma de código y
   el login real.

### 15.6 Errores reales corregidos al escribir estas pruebas

1. `crypto.createPublicKey(jwk)` **no** interpreta un JWK sin
   `{ format: 'jwk' }`. Con JWKS reales, toda firma habría fallado.
2. el chequeo de `KeyObject` usaba `type === 'public'`; el valor es
   `instanceof KeyObject`.
3. el JWKS se cacheaba para siempre: con rotación de claves la sesión moría.
4. el servidor loopback dejaba el proceso vivo (keep-alive) y el temporizador de
   cinco minutos del callback nunca se limpiaba: fuga en cada login fallido.
5. una excepción del navegador saltaba el cierre del servidor.
6. los módulos de cuenta estaban fuera del paquete que se instala (§15.1).

## 16. Lo que NO haré sin avisar

- No inventaré endpoints ni `client_id`s: el proveedor se lee del discovery.
- No declararé el flujo probado sin integrarlo contra el proveedor real y
  contra Field.
- No desplegaré ni fusionaré nada sin confirmación.
- No pediré un secreto en el `.exe`: si alguien propone `client_secret` para
  una app nativa, es un error de diseño.
