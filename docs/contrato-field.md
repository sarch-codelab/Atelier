# Contrato Field ↔ relay (propuesta)

> **Estado: propuesta.** No está acordado con Field, no está implementado en
> Field y no cambia nada en Field. Lo que se presenta acá está probado **del
> lado del relay**; del lado del cliente no existe.
>
> Antes de aplicar nada de esto hay que revisarlo juntos y probar el flujo
> completo. No hay fusión ni despliegue hasta entonces.

## 0. El hallazgo que cambia el orden de las cosas

Antes de la autorización por cuenta hay un problema **de hoy**, sin cuentas de
por medio:

1. El QR público se construye con `room: server.bridgeStatus().room`, o sea la
   sala de la instalación (`inst-xxxx`).
2. Pero la página del teléfono (`electron/phone/page.mjs`) **no lee ese token**:
   usa `?c=` y `?ws=` y nunca `parsePairingToken`. El `room` del QR se descarta.
3. Su `hello` sale así: `{ v: 1, type: 'hello', code, device }`. Sin `room`.
4. El relay, sin `room`, cae en `DEFAULT_ROOM = 'atelier-phone'`.
5. El host real se registra en `auth.installId` → sala `inst-xxxx`.

**Resultado**: el teléfono busca `atelier-phone` y el host está en `inst-xxxx`.
No se encuentran, salvo que el host esté en modo desarrollo (que también cae en
`atelier-phone`).

Esto no lo introduce la compuerta: ya estaba. Pero **no puedo proponer un
contrato de cuentas encima de un enlace de salas que hoy no cierra**. Y hay un
segundo efecto: una sala pública compartida por todos los hosts de desarrollo
es justo lo que la autorización por cuenta tiene que eliminar.

**Decisión propuesta para revisar juntos**: arreglarlo primero, como cambio
propio de Field (sin cuentas), y recién después el contrato de cuentas. No es
algo que el relay pueda arreglar solo: el cliente tiene que mandar a qué sala va.

## 1. Ruta

| Campo | Valor |
| --- | --- |
| URL | `wss://<relay>/account` |
| `?ticket=` | **no se usa** (la vía URL está apagada por defecto) |
| Cabeceras | ninguna: el navegador no puede mandarlas en un WebSocket |

`/signal` sigue existiendo y **no aplica la autorización por cuenta** (ver §7).

## 2. Primera trama: `auth`

El socket se abre sin credencial. **El primer mensaje tiene que ser `auth`**, en
menos de 5 segundos y antes de tres mensajes anteriores. Cualquier otra cosa se
descarta; no se guarda para después.

```json
{ "type": "auth", "ticket": "<43 caracteres base64url>", "connectionNonce": "<32 caracteres>" }
```

- `ticket` y `connectionNonce` vienen juntos de `POST /atelier/ticket`.
- `connectionNonce` es **obligatorio**. Omitirlo no es «no comprobar»: se trata
  como vacío y falla.
- El relay **no reenvía** el mensaje `auth`: hizo su trabajo y termina ahí.

## 3. Respuesta de autenticación

Implementada del lado del relay, detrás de `ATELIER_AUTH_RESPONSE` (apagada por
defecto). Tras un canje válido llega **una sola** respuesta:

```json
{ "v": 2, "type": "authenticated" }
```

**Y no lleva nada más.** En particular:

- **no lleva `sessionId`**: el endpoint provisional acepta un `sessionId` del
  cliente sin haber demostrado que exista una sesión validada. Devolverlo haría
  que un dato del cliente pareciera confirmado por el servidor;
- **no lleva `expiresIn`**: no hay sesión real que dure nada todavía, así que
  prometer `3600` sería inventar;
- no lleva `accountId`, ni `studioId`, ni el ticket, ni el nonce.

Llega **solo** tras un canje correcto: ni con ticket inválido, ni con nonce
incorrecto, ni reusando un ticket. Está probado con WebSockets reales, incluida
una prueba que falla si se agrega cualquiera de esos campos.

Cuando exista `POST /atelier/session`, la confirmación podrá llevar el
`sessionId` **emitido por el servidor** y su vencimiento real. Hasta entonces
dice solo lo que el ticket prueba: **esta conexión está autorizada para el
Studio del ticket**.

## 4. Selección de Studio

| Situación | Cómo se resuelve |
| --- | --- |
| Una cuenta, un Studio | `POST /atelier/ticket` sin `studioId`; el relay elige el único |
| Una cuenta, varios Studios | el cliente recibe la lista **antes** de conectar (HTTP, no WebSocket) y pide el ticket para el elegido |
| Un Studio que no es de la cuenta | **403 al pedir el ticket**, nunca un ticket que falle después |

La sala **no** se elige en el WebSocket. Ya está implementado y probado: si un
socket autenticado manda `hello` con una sala distinta de la de su ticket, se
cierra con **4403** y el host ajeno no recibe nada.

Por qué en HTTP y no en el socket: elegir Studio es una decisión con interfaz de
usuario. Hacerlo en el WebSocket obligaría a mantener un socket abierto mientras
el usuario decide, y a inventar un estado intermedio. En HTTP es una petición y
una respuesta.

**Falta definir**: la forma exacta de esa lista (`GET /atelier/studios`), que hoy
no existe.

## 5. Reconexión

El problema: un ticket vive 30 segundos y se usa una vez. Cuando se corta la red
en el campo, el teléfono **no** puede reconectar con el ticket viejo.

| Situación | Qué hace el cliente | Qué hace el relay |
| --- | --- | --- |
| Corte de red, sesión de Atelier viva | pide **un ticket nuevo** con su `sessionId` y reintenta `/account` | canje normal |
| Corte largo, sesión vencida (1 h) | renueva con el refresh token y **vuelve a abrir sesión** | 401 |
| El relay reinició | tickets perdidos (viven en memoria): pide otro | — |

Reglas para el cliente:

- reintento con espera creciente, **tope** de 8 s como hoy;
- un solo ticket en vuelo a la vez (el cupo de la sesión es de 10 tickets; un
  bucle lo agota);
- no reintentar con el mismo ticket: el segundo canje siempre falla.

**Lo que el relay tiene que añadir**: hoy `issueForSession` existe pero
**no hay endpoint** que lo use. La reconexión real depende de eso.

## 6. Códigos de cierre: recuperables y no recuperables

La distinción que importa: ¿el cliente puede reintentar solo, o tiene que volver
a autenticarse con el proveedor?

### Recuperables — reintentar, pidiendo ticket nuevo

| Código | Cuándo | Qué hace el cliente |
| --- | --- | --- |
| **4408** | no mandó `auth` a tiempo | reconecta y manda `auth` de inmediato |
| **4409** | más de 3 mensajes sin autenticar | **no** reenviar ese mensaje antes del `auth`; reconectar |
| **4429** | relay o IP a tope | espera más larga antes de reintentar; **no** martillar |
| **1001 / 1006** | red caída, proceso muerto | reintento normal con espera creciente |

### Recuperables solo renovando la sesión

| Código | Cuándo | Qué hace el cliente |
| --- | --- | --- |
| **4401** | ticket inválido, vencido, reusado o nonce incorrecto | **nunca** reintentar el mismo ticket; pedir uno nuevo. Si el 4401 se repite dos veces, la sesión de Atelier está muerta: refrescar el access token |
| **1013** (host ausente) | la PC no está conectada | reintentar más tarde; no es un problema de credencial |

### No recuperables — volver a iniciar sesión

| Código | Cuándo | Qué hace el cliente |
| --- | --- | --- |
| **4403** | intentó una sala o un rol que su ticket no autoriza | **no reintentar**: es un fallo de programación del cliente o un ataque. Volver a login |
| **1008** (política) | mensaje binario o JSON inválido antes de `auth` | corregir el cliente |
| **401** de `POST /atelier/ticket` | access token vencido o revocado | refrescar; si el refresh falla, login |

**Regla general**: 44xx de credencial (4401) se resuelve pidiendo ticket; 4403
nunca se resuelve reintentando.

## 7. `/signal`: compatible, pero sin autorización por cuenta

Esto hay que decirlo fuerte, y está en el código:

> **`/signal` (y `/relay`) no aplican la nueva autorización por cuenta.**

Con la bandera encendida, un socket de `/signal` sigue el camino de siempre: se
identifica con el token de instalación o con el secreto de desarrollo, y el
teléfono entra con `hello` + código de un solo uso. La compuerta **no lo mira**.

Consecuencias, dichas sin adornos:

- un teléfono por `/signal` **no** está atado a ninguna cuenta;
- el control real es el código de un solo uso, que valida la PC;
- la sala de `/signal` sale del `hello`, y un cliente puede pedir la que quiera
  (si el host está ahí, entra). **Esto es el fallo de §0.**

Por eso `/signal` se mantiene **solo por compatibilidad** mientras Field no
mande `auth`. No es la vía para producción con cuentas.

### Verificado, no supuesto

Lo probé contra el relay real: un socket **sin ninguna credencial** se conecta a
`/signal`, manda `hello` con `room: "atelier-phone"` y el host de esa sala
**recibe `phone-joined`**. Es decir, hoy cualquiera puede ocupar un canal de la
sala pública; lo único que separa a un observador de la señalización es que la
PC valide el código de un solo uso, y el canal ya quedó abierto con
`phone-joined` antes de eso.

En modo desarrollo esa sala es la que usa el host, así que es explotable tal
cual. Con un host con token de instalación la sala pública queda vacía, y el
efecto es ruido en la cola, no acceso. Pero es la razón por la que **el modo
desarrollo del relay no debe exponerse en internet**, y por la que `/signal`
necesita un límite de intentos propio aunque se mantenga compatible.

Eso **no lo arreglo ahora**: toca el camino de Field y necesita su propia
decisión. Queda anotado como pendiente con prioridad, no como resuelto.

## 8. Lo que el relay todavía no tiene

| Falta | Dónde |
| --- | --- |
| mensaje `authenticated` | §3 — **hecho**, con la bandera `ATELIER_AUTH_RESPONSE` |
| `GET /atelier/studios` | §4 — no existe |
| endpoint de reconexión (`issueForSession`) | §5 — la función existe, el endpoint no |
| validación real del access token | el endpoint usa el secreto de desarrollo |
| consulta de correo verificado | `policy.mjs` existe, la consulta no |

## 9. Lo que hay que decidir antes de escribir código en Field

> El arreglo de salas para los dos clientes (leer `#pt=`, mandar `room`,
> conservarlo al reconectar) está en [`salas-y-qr.md`](salas-y-qr.md), y va
> **antes** que este contrato.

1. **Primero el enlace de salas de §0.** ¿Se arregla con `room` en el `hello`
   (cambio mínimo) o con un `hello` que no lleve sala y la tome del ticket
   (camino de cuentas)? Mi recomendación: las dos, en ese orden.
2. **El mensaje `authenticated`** de §3: ¿nombre y campos? Propuse `v:2` porque
   el `hello` de hoy es `v:1` y no quiero romperlo.
3. **La lista de Studios** de §4: forma y si Field la guarda o la pide cada vez.
4. **§6**: confirmar que los códigos se pueden implementar en Field (algunos
   entornos móviles no exponen el código de cierre del WebSocket).
