# La compuerta de cuentas dentro del relay

> **Estado:** implementada y probada **como pieza**, con la bandera **apagada
> por defecto**. No está fusionada, no está desplegada, y no es la integración
> con InfiniHon: ver «Lo que sigue pendiente», al final, que es lo que manda.

## 1. La bandera

| Variable / argumento | Efecto | Por defecto |
| --- | --- | --- |
| `ATELIER_ACCOUNT_GATE=1` o `--account-gate` | enciende el protocolo de cuentas en `/account` | **apagada** |
| `ATELIER_ACCOUNT_URL_TICKET=1` o `--account-url-ticket` | permite leer el ticket de la URL | **apagada** |
| `ATELIER_TRUSTED_PROXIES` | IPs o CIDR de proxies de confianza | vacío |
| `ATELIER_DEV_TICKET_ENDPOINT=1` | habilita `POST /atelier/ticket`, **provisional** | **apagada** |
| `ATELIER_DEV_STUDIOS` | Studios que la cuenta de desarrollo puede usar | vacío |
| `ATELIER_AUTH_RESPONSE=1` | contesta `{v:2,type:'authenticated'}` tras el canje | **apagada** |

Solo `1` enciende: `true`, `yes` u `0` **no**. Es a propósito: una variable mal
escrita no debe abrir una puerta.

**Con la bandera apagada no cambia nada.** El relay responde `/account` con 404,
`/atelier/ticket` con 404, y los sockets de `/signal` y `/relay` siguen el
camino de siempre. Lo prueban `tests/relay.test.mjs`, `relay-bridge`,
`relay-auth` y `relay-token`, que corren sin la bandera y siguen verdes.

## 2. Cómo entra un socket a la compuerta

Por la **ruta**, no por la credencial:

| Ruta | Qué habla | Qué pasa |
| --- | --- | --- |
| `/signal`, `/relay` | protocolo de siempre (v1) | sin cambios |
| `/account` | protocolo de cuentas: manda `auth` como primera trama | compuerta cerrada hasta el canje |

Esa separación resuelve el problema de la compatibilidad: si la compuerta se
aplicara a todos los teléfonos, encender la bandera habría que hacerlo con
Field ya mandando `auth`, y hoy **no lo manda**.

### Clientes compatibles

| Cliente | Manda `auth` | Qué pasa con la bandera encendida |
| --- | --- | --- |
| **Field** (`atelier-phone` 1.0.0) | **no** | sigue por `/signal`, funciona igual. **No se bloquea.** |
| Atelier Studio (PC) como host | no | sigue por `/signal` con su token de instalación |
| Cliente con cuentas (futuro) | sí | `/account`, compuerta obligatoria |

> **`/signal` no aplica la autorización por cuenta.** Con la bandera encendida,
> esa ruta sigue como siempre: token de instalación o secreto de desarrollo, y
> el teléfono entra con `hello` + código. La compuerta **no la mira**. Se
> mantiene así por compatibilidad con Field; no es la vía de producción con
> cuentas. Ver [`contrato-field.md`](contrato-field.md) §7, donde además está
> medido el riesgo de la sala pública.

Un caso que la ruta deja explícito y hay que decidir antes de producción: la PC
y el teléfono de una **misma** sesión de cuentas terminan en caminos distintos
(host en `/signal`, teléfono en `/account`). Hoy eso funciona porque el relay
enlaza por sala; cuando la sesión del servicio sea la fuente de verdad, el host
también debería ir por `/account`. Está anotado como pendiente, no resuelto.

## 3. Qué se procesa antes de autenticar: **nada**

Con la compuerta, cada mensaje pasa por ella antes de tocar el relay:

- si el socket no tiene identidad, el mensaje se **cuenta y se descarta**;
- **no** hay `hello`, ni `offer`, ni `ice`, ni `register` antes del canje;
- un binario o un JSON inválido antes de autenticar cierra el socket (1008);
- al cuarto mensaje sin credencial: cierre **4409**;
- a los 5 segundos sin `auth`: cierre **4408**;
- la trama `auth` **no se reenvía**: hizo su trabajo.

Esto está probado contra el servidor real, con WebSockets reales
(`tests/relay-gate-e2e.test.mjs`), no solo contra el módulo.

## 4. El nonce: obligatorio, y sin excepciones silenciosas

**Un ticket sin `connectionNonce` no se emite.** `store.issue()` lanza. La
forma también se valida: 32 caracteres base64url.

Por qué es obligatorio y no opcional: el ticket viaja en la URL del handshake en
las dos vías. Si no exige nonce, quien lea esa URL puede conectar antes que su
dueño. Emitir sin nonce sería abrir el agujero por configuración.

La **única** excepción es la vía URL, que se pide a propósito
(`allowMissingNonce: true`) y está apagada por defecto. En la vía mensaje, un
nonce **ausente** cuenta como vacío y falla: no hay forma de omitir el campo
para saltarse la comprobación.

## 5. IP detrás de un proxy, y redes móviles

`relay/account/client-ip.mjs`, con 11 pruebas:

- sin `ATELIER_TRUSTED_PROXIES`, **`X-Forwarded-For` se ignora**: nadie elige su
  propia IP;
- con proxies de confianza, se recorre la cadena **de derecha a izquierda** y se
  toma el primer salto no confiable. Se descarta lo de la izquierda porque lo
  escribió el cliente;
- **solo se aceptan valores con forma de IP**. Sin eso, `X-Forwarded-For:
  basura1`, `basura2`, … daría un cubo distinto por conexión y el cupo sería
  decorativo. Era un agujero real: lo encontró la prueba de la cabecera basura;
- IPv4, IPv6, CIDR y `::ffff:` normalizados.

**Redes móviles**: miles de teléfonos comparten una IP de operador (CGNAT). El
cupo por IP los agrupa. Por eso el cupo es de **pendientes** (un dispositivo
autenticado no ocupa lugar), es de 8 frente a un global de 256, y el rechazo es
inmediato y visible, no un cuelgue.

**Lo que este cupo no hace**: parar un ataque **distribuido**. Muchas IPs, 8
sockets cada una, llenan el global. Contra eso hacen falta el tope global (que
existe), la cuota por cuenta autenticada (no existe) y un WAF en el borde (no
está desplegado). Decirlo es parte de no vender humo.

## 6. Capacidad: rechazar al nuevo, nunca desalojar

| Situación | Qué hace |
| --- | --- |
| La IP llena sus 8 pendientes | rechaza el nuevo con **HTTP 429**; no toca a los que esperan |
| El global llega a 256 | rechaza el nuevo con **HTTP 429** |
| Un pendiente supera 2× el tiempo de autenticación | su cupo se recicla: estaba muerto igual |

Nunca se cierra a un socket que ya estaba esperando para hacerle lugar a uno
nuevo: eso dejaría que un atacante elija a quién expulsar.

## 7. Lo que sigue pendiente — separado, y sin adornos

Estas cuatro cosas **no** están hechas. Ninguna prueba local las reemplaza.

### El enlace de salas de Field (nuevo, prioridad alta)
- El QR público lleva la sala de la instalación, pero la página del teléfono no
  lee ese token: manda `hello` sin `room` y el relay lo manda a la sala pública.
  Con un host con token de instalación, no se encuentran. Ver
  [`contrato-field.md`](contrato-field.md) §0.
- Un socket sin credencial entra hoy a la sala pública y el host recibe
  `phone-joined`. Medido, no supuesto.

### La confirmación `authenticated`
- Hecha, con su bandera. No lleva `sessionId` ni `expiresIn` a propósito: el
  endpoint provisional acepta un `sessionId` del cliente sin demostrar que la
  sesión exista, y no hay sesión real cuya duración prometer.
- Cuando exista `POST /atelier/session`, se podrá añadir el `sessionId` del
  servidor y su vencimiento.

### InfiniHon real
- No hay staging. No hay `client_id` definitivos, ni redirect decidido.
- `relay/account/verify.mjs` valida tokens **como pieza**; nunca se probó contra
  el emisor real, con sus claves y sus audiencias.
- El endpoint de ticket usa **el secreto de desarrollo**, no un access token de
  InfiniHon. Es el mismo secreto que este relay ya acepta como acceso total en
  desarrollo: no añade privilegio, pero tampoco es la autenticación final.

### Correo verificado
- `relay/account/policy.mjs` está probado con datos inyectados.
- **La consulta real a `profiles.email_verified_at` no existe.** Es una función
  que hay que escribir con credencial de servicio y probar contra el proyecto
  real. Hoy, sin esa función, la política **no se aplica** en el servidor.

### Field
- Field no manda `auth` ni tiene login de cuentas.
- Con la bandera apagada o encendida, Field sigue funcionando por `/signal`:
  eso está probado, en las dos configuraciones.
- Falta el contrato: ruta, `auth`, y qué hace Field si le cierran con 4401,
  4408 o 4409.

### `.exe`
- El portable real no se probó (no hay binario de Electron en este entorno).
- Lo probado es el contenido del `.asar` y un login ejecutado desde él.

## 8. Cómo se ejecuta lo que sí está probado

```bash
# sin bandera: comportamiento actual (Field, hosts, teléfonos)
node scripts/relay-server.mjs --port 8787

# con bandera: /account y /atelier/ticket, y /signal intacto
ATELIER_ACCOUNT_GATE=1 PHONE_RELAY_SECRET=<secreto-largo> \
  node scripts/relay-server.mjs --port 8787 --verbose

# detrás de un proxy: declarar quién es de confianza
ATELIER_TRUSTED_PROXIES=10.0.0.2,10.0.0.0/24
```

El endpoint de ticket es **provisional** y está marcado como tal en el código.
