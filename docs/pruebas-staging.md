# Guion de pruebas de staging (Atelier ↔ InfiniHon)

> **Estado:** borrador para que ejecute la IA de InfiniHon. **No hay staging
> todavía.** Nada de esto se da por bueno sin registrar el resultado real.
> Atelier no fusiona, no despliega ni declara la integración terminada hasta
> tener las respuestas de aquí.

## 0. Antes de empezar: qué hay que tener

| Necesito | Notas |
| --- | --- |
| Proyecto de Supabase de **staging** (no producción) | Con OAuth Server habilitado y una *authorization path* |
| Pantalla de consentimiento publicada en esa ruta | La pueden hacer mínima; tiene que llamar a `getAuthorizationDetails` / `approveAuthorization` |
| Cliente **público nativo** registrado | `token_endpoint_auth_method: none`; redirect `http://127.0.0.1:45871/callback`. Studio muestra el valor exacto en Ajustes → Proyecto |
| Cliente **público web** registrado | Para Field; redirect exacto a su callback |
| Un usuario de prueba **verificado** y otro **sin verificar** | Los dos con contraseña para poder entrar |
| Un segundo usuario verificado (otra cuenta) | Para la prueba de aislamiento |

**Lo que hay que mandarnos:** la URL del emisor (`iss`), los dos `client_id`,
y confirmación de que el redirect quedó registrado. Sin eso no podemos ejecutar
nuestro lado.

En Studio esos datos **no se pasan por variables de entorno**: se cargan en
**Ajustes → Proyecto → Acceso con InfiniHon** (emisor y `client_id` nativo) y
quedan en la carpeta de datos de la app. La misma tarjeta muestra el redirect a
registrar y lo copia, para que no haya que adivinarlo.

## 1. Cómo se registra un resultado

Cada prueba tiene **un solo** resultado esperado. Se apunta:

```
Prueba:       N
Fecha:        AAAA-MM-DD HH:MM (UTC)
Ejecutó:      quién
Resultado:    PASA / FALLA / NO EJECUTADA
Evidencia:    captura, código de error, mensaje exacto
Observación:  lo que no esté claro
```

Una prueba **no ejecutada** no es un pase. Y un «funcionó» sin evidencia no
cuenta.

---

## A. Login web (Field)

### A1. Flujo completo

1. Abrir la página de Field en staging.
2. Iniciar sesión → el navegador va al proveedor.
3. Autenticarse con el usuario **verificado**.
4. Consentir.
5. Volver a Field.

**Esperado:** Field recibe el `code`, lo canjea, y **muestra el correo del
usuario** obtenido del ID token. Sin errores en consola.

**Falla típica:** `redirect_uri_mismatch` (no está registrado exacto) o el
consentimiento no llama a `approveAuthorization`.

### A2. `state` incorrecto (web)

1. Iniciar el login y, antes de consentir, cambiar el `state` de la URL de
   vuelta por otro valor.
2. Completar el consentimiento.

**Esperado:** Field **rechaza** la respuesta y no canjea el código. Mensaje de
error, sin sesión.

### A3. `code_verifier` incorrecto (web)

1. Modificar el código de Field en staging (solo staging) para enviar un
   `code_verifier` distinto al del `code_challenge`.
2. Completar el login.

**Esperado:** el endpoint de token responde `invalid_grant`. Field muestra
error y **no** hay sesión.

### A4. Código reutilizado (web)

1. Capturar el `code` de la URL de vuelta **sin** dejar que Field lo canjee.
2. Canjearlo a mano una vez (debe funcionar).
3. Canjearlo otra vez.

**Esperado:** el segundo canje da `invalid_grant`. Un código no sirve dos veces.

---

## B. Login nativo (Atelier Studio)

### B0. Configuración desde Ajustes

1. Abrir **Ajustes → Proyecto → Acceso con InfiniHon**.
2. Pegar el emisor (`iss`) y el `client_id` nativo que mandó InfiniHon, y
   guardar.
3. Anotar el redirect que muestra la tarjeta.
4. Cerrar y volver a abrir la app: la tarjeta tiene que seguir con los mismos
   datos.
5. Ir a **Ajustes → Proyecto → Cerrar sesión y bloquear** para volver a la
   pantalla de acceso.

**Esperado:** la tarjeta muestra el redirect exacto a registrar
(`http://127.0.0.1:45871/callback`), el botón **Ingresar con InfiniHon**
aparece en la pantalla de acceso con los dos datos cargados, la configuración
sigue ahí después de reiniciar, y sin los dos datos (vaciando los campos) el
acceso de prueba sigue funcionando. Si se cambia el `client_id`, la sesión
abierta se cierra.

### B1. Flujo completo con puerto fijo

1. Ejecutar el cliente de escritorio de staging, con el emisor y el `client_id`
   ya cargados en Ajustes → Proyecto (ver B0).
2. Estar en la pantalla de acceso (si la app ya entró con el modo prueba,
   cerrar sesión desde Ajustes → Proyecto) e iniciar sesión: se abre el
   **navegador del sistema** (no una ventana embebida).
3. Autenticarse y consentir.
4. El navegador vuelve a `127.0.0.1:45871`.

**Esperado:** la app recibe el código, canjea, valida el ID token (firma,
`aud` = su `client_id`, `nonce`) y muestra el correo.

**Lo que se mide acá y no se puede suponer:**

- ¿el proveedor acepta el redirect `http://127.0.0.1:45871/callback`
  registrado exacto? → **sí/no**;
- ¿acepta el canje con `token_endpoint_auth_method: none`? → **sí/no**;
- ¿el ID token trae `nonce`? → **sí/no**.

### B2. Puerto ocupado

1. Ocupar el puerto 45871 con otro programa (por ejemplo
   `python -m http.server 45871` o un `nc -l 45871`).
2. Iniciar el login.

**Esperado:** la app **no** manda un redirect no registrado: falla con un
mensaje que dice qué puerto probó y por qué. Nunca queda colgada. Hoy Studio usa
**solo 45871** (el cliente soporta alternativos, pero la app no los configura),
así que el resultado esperado es ese error claro, no un reintento en otro puerto.

**Si quieren probar un alternativo**, hay que registrarlo y agregarlo a la
configuración del cliente; avisen qué puerto aceptó el proveedor.

### B3. Puerto dinámico (la pregunta de RFC 8252)

1. Registrar un cliente de prueba con el redirect `http://127.0.0.1/callback`
   (sin puerto).
2. Intentar el login con un cliente que escuche en un puerto **efímero**
   (`127.0.0.1:<aleatorio>`).

**Esperado (según el estándar):** **debería** funcionar. RFC 8252 §7.3 exige
que el servidor acepte cualquier puerto en loopback.

**Si falla:** anotar el error exacto. Eso decide si el login de escritorio
depende de un puerto fijo registrado ([`redirect-escritorio.md`](redirect-escritorio.md)).

---

## C. PKCE y `state` (servidor, sin UI)

### C1. Sin `code_challenge`

1. Pedir el `authorize` con la forma correcta pero **sin** `code_challenge`.

**Esperado:** el proveedor rechaza o el canje falla. Un cliente público sin
PKCE no debe poder entrar.

### C2. `code_challenge_method=plain`

1. Pedir el `authorize` con `code_challenge_method=plain`.

**Esperado:** se registra lo que hace el proveedor. Nuestro cliente **se niega**
a usar `plain` (hay prueba), pero necesitamos saber si el proveedor lo permite:
si lo permite, es un riesgo que hay que anotar.

### C3. Canje desde otra máquina

1. Abrir el `authorize` en la máquina A.
2. Copiar la URL de vuelta (con el `code`) y canjearla desde la máquina B, sin
   el `code_verifier`.

**Esperado:** falla. Es la prueba de que PKCE protege de verdad el código.

---

## D. ID token vs access token

### D1. Un ID token no abre el relay

1. Entregar a Atelier **solo el ID token** (no el access token) y pedir una
   sesión.

**Esperado:** el relay lo rechaza por audiencia (`aud` = `client_id`, no
`authenticated`) y por tipo.

### D2. Un access token de otra app no abre Atelier

1. Registrar un tercer cliente de prueba (cualquiera) y obtener un access token
   con él.
2. Presentarlo a Atelier.

**Esperado:** rechazado, porque su `client_id` no es uno de los dos de Atelier.

---

## E. Correo verificado — **es un bloqueo**

Estas son las cinco pruebas de §5.1 del diseño. **Sin estas no se integra
producción.**

| # | Prueba | Esperado |
| --- | --- | --- |
| E1 | Cuenta nueva **sin** pasar por el código intenta el consentimiento | se rechaza; no hay sesión de Atelier |
| E2 | Cuenta con `email_verified_at` nulo pero sesión válida pide `POST /atelier/session` | 403 `correo_sin_verificar` |
| E3 | La misma cuenta con `email_verified_at` puesto por su función | 200 |
| E4 | Intentar escribir `email_verified_at` desde el cliente (REST con el JWT del usuario) | la base no lo permite (trigger/RLS) |
| E5 | Revocar la verificación (volver a nulo) y renovar la sesión de Atelier | no se renueva |

**Pregunta abierta para InfiniHon:** ¿el bloqueo se aplica en el
**consentimiento** (no se aprueba sin verificar), en un **hook**, o dejamos que
Atelier consulte el campo con su credencial de servicio? Las tres sirven; hay
que elegir una y demostrarla.

**Ojo:** `email_verified` del token **no** sirve como prueba. Con
`mailer_autoconfirm = true`, el ID token sale con `email_verified: true`
aunque nadie haya pasado por el código.

---

## F. Fallo del verificador

1. Hacer que el endpoint de verificación de Atelier devuelva 500 (o cortar la
   red del relay hacia Supabase).
2. Intentar abrir sesión con una cuenta **verificada**.

**Esperado:** **no hay sesión** (`sin_respuesta`, 403). Falla cerrado: si no se
puede comprobar, no se permite. La cuenta verificada tampoco entra durante el
corte, y eso es correcto: la alternativa sería dejar entrar a cualquiera cuando
el verificador esté caído.

---

## G. Expiración y revocación

### G1. Expiración del access token

1. Obtener tokens y **esperar** a que venza el access token (1 hora, o forzar
   el `exp` en staging).
2. Pedir sesión a Atelier.

**Esperado:** 401. La sesión de Atelier caduca aparte (1 hora), pero el access
token no la renueva por sí solo.

### G2. Refresh

1. Tras G1, refrescar con el refresh token.
2. Pedir sesión de nuevo.

**Esperado:** 200. Y el refresh token **anterior ya no sirve** (rotación).

### G3. Revocación

1. Cerrar sesión en InfiniHon (o revocar desde su panel).
2. Intentar usar el access token que ya estaba emitido.

**Esperado:** se registra **cuánto tarda** en dejar de valer. Ese dato define si
el relay puede cachear la validación o tiene que consultar.

### G4. Cierre de sesión en Atelier

1. Cerrar sesión en Atelier.
2. Reusar el `sessionId` que ya no existe.

**Esperado:** 401 sin afectar a otras sesiones de la misma cuenta.

---

## H. Aislamiento entre cuentas

### H1. Dos cuentas, dos sesiones

1. Sesión de Atelier con la cuenta **Ana**.
2. Pedir un ticket para el Studio de **Luis** (otra cuenta), usando el
   `sessionId` de Ana.

**Esperado:** 403. Una sesión no puede pedir tickets para Studios de otra cuenta.

### H2. Ticket de otra cuenta no abre la sala

1. Ticket de Luis (su Studio) presentado en un socket que pide el Studio de Ana.

**Esperado:** rechazado; la sala sale del ticket, no de lo que pida el cliente.

### H3. Dos teléfonos, misma cuenta

1. Dos dispositivos con la misma cuenta abren sesión y conectan al mismo
   Studio.

**Esperado:** los dos funcionan simultáneamente y no se pisan entre sí.

### H4. Mismo `sessionId` desde dos dispositivos

1. Copiar el `sessionId` de un dispositivo a otro.
2. Escribir desde los dos.

**Esperado:** se documenta lo que pasa. **Riesgo conocido:** hoy el
`sessionId` no está atado al dispositivo; si se puede copiar y las dos
escrituras valen, hay que añadir algo (rotación más agresiva o binding al
dispositivo). No lo damos por bueno.

---

## I. El ticket: URL contra primera trama

### I1. Vía URL

1. Conectar con `wss://…/ws?ticket=<ticket>`.
2. Repetir con el mismo ticket.

**Esperado:** el primero abre; el segundo se cierra con 4401.

### I2. Vía primera trama

1. Abrir un socket **sin** ticket en la URL y esperar (no mandar nada).

**Esperado:** el relay lo cierra a los ~5 s con 4408. No queda abierto.

### I3. Flood antes de autenticar

1. Abrir un socket y mandar cuatro mensajes sin ticket.

**Esperado:** cierre con 4409 al cuarto.

### I4. Ticket con nonce

1. Ticket con `connectionNonce` presentado en la primera trama con el nonce
   correcto → abre.
2. El mismo ticket presentado con otro nonce → 4401.

**Esperado:** exactamente eso. Y que el ticket **no** quede en ningún log: buscar
el valor en los logs del relay.

---

## J. Logs

1. Ejecutar A1, B1, I1 e I3.
2. Buscar en los logs: el `code`, el `code_verifier`, el access token, el ID
   token, el ticket y el `sessionId`.

**Esperado:** ninguno aparece. El `studioId` y el host sí pueden aparecer.

---

## Resultados: tabla breve

Una línea por prueba. Se marca **PASA** solo con evidencia adjunta. Lo que no se
ejecutó queda como **pendiente**, no como pase.

| # | Prueba | Qué decide | Estado |
| --- | --- | --- | --- |
| A1 | Login web | que el cliente web y el consentimiento funcionan | pendiente |
| A2 | `state` incorrecto (web) | que el cliente rechaza respuestas cruzadas | pendiente |
| A3 | `code_verifier` incorrecto (web) | que el proveedor exige PKCE | pendiente |
| A4 | Código reutilizado | que un código es de un solo uso | pendiente |
| B0 | Configuración desde Ajustes | que emisor y `client_id` persisten y el redirect mostrado es el que se registra | pendiente |
| B1 | Login nativo | **acepta `127.0.0.1:45871` exacto y `token_endpoint_auth_method: none`** | pendiente |
| B2 | Puerto ocupado | que no se manda un redirect no registrado | pendiente |
| B3 | Puerto dinámico | **si el proveedor cumple RFC 8252 §7.3** — decide el redirect definitivo | pendiente |
| C1 | Autorizar sin PKCE | que un cliente público no entra sin PKCE | pendiente |
| C2 | `code_challenge_method=plain` | riesgo a documentar si el proveedor lo permite | pendiente |
| C3 | Canje desde otra máquina | que PKCE protege el código de verdad | pendiente |
| D1 | ID token contra el relay | que el relay solo acepta access tokens | pendiente |
| D2 | Access token de otra app | que el `client_id` se comprueba | pendiente |
| E1 | Consentimiento sin verificar | **bloqueo de correo, puerta de producción** | pendiente |
| E2 | `email_verified_at` nulo | 403 en el servidor, no en el `.exe` | pendiente |
| E3 | Cuenta verificada | 200 | pendiente |
| E4 | Escritura manual del campo | que el cliente no puede marcarse verificado | pendiente |
| E5 | Verificación revocada | que no se renueva la sesión | pendiente |
| F | Verificador caído | **falla cerrado**: sin verificación no hay sesión | pendiente |
| G1 | Access token vencido | 401 | pendiente |
| G2 | Refresh | 200 y rotación del refresh anterior | pendiente |
| G3 | Revocación | cuánto tarda en dejar de valer (define caché) | pendiente |
| G4 | Cierre en Atelier | 401 sin afectar otras sesiones | pendiente |
| H1 | Ticket de Studio ajeno | 403 | pendiente |
| H2 | Ticket cruzado entre cuentas | rechazado: la sala sale del ticket | pendiente |
| H3 | Dos teléfonos, misma cuenta | ambos vivos a la vez | pendiente |
| H4 | `sessionId` copiado | **riesgo conocido**: hoy no está atado al dispositivo | pendiente |
| I1 | Ticket por URL (plan B) | primero abre, segundo cierra 4401 | pendiente |
| I2 | Socket sin ticket | cierre 4408 a los ~5 s | pendiente |
| I3 | Flood pre-auth | cierre 4409 al cuarto mensaje | pendiente |
| I4 | Nonce | correcto abre; incorrecto **no quema** el ticket | pendiente |
| J | Logs | ni `code`, ni tokens, ni ticket, ni `sessionId` | pendiente |

Con eso, y solo con eso, Atelier decide el redirect definitivo y pasa de
propuesta a integración. **Nada de esto autoriza a fusionar ni desplegar**: este
guion mide el proveedor, no integra el relay.

### Lo que este guion no cubre

- **El relay real**: `scripts/relay-server.mjs` todavía no monta
  `relay/account/*`. I1–I4 prueban la compuerta como pieza, no el servidor
  desplegado.
- **El instalador en otra PC**: el `.exe` empaquetado sí se ejecutó con el smoke
  (`ATELIER_SMOKE=1`) y el instalador de Inno Setup compila; faltan el asistente
  de instalación en otro equipo y el login real desde ahí.
- **La consulta real de correo**: E1–E5 miden al proveedor; la función que
  consulta `email_verified_at` hay que escribirla y probarla contra el relay.
