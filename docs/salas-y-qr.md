# Salas y QR: el arreglo para los dos clientes

> **Propuesta.** No se tocó ni Studio ni Field. Nada de esto está implementado
> en los clientes; del lado del relay ya hay pruebas que fijan el
> comportamiento que sí importa (§6).

## 1. El problema, medido

Hay dos clientes que escanean el QR y los dos terminan en la misma situación:

| Paso | Qué pasa hoy |
| --- | --- |
| 1 | La PC genera el QR con `room: bridgeStatus().room` → `inst-xxxx` |
| 2 | El teléfono abre la página; **ninguno de los dos clientes lee el token del QR** |
| 3 | Studio (`page.mjs`) usa `?c=` y `?ws=`; Field no manda `room` en el `hello` |
| 4 | El relay, sin `room`, usa `DEFAULT_ROOM = 'atelier-phone'` |
| 5 | El host está en `inst-xxxx` |

**Resultado**: no se encuentran, salvo en modo desarrollo (donde el host también
cae en la sala pública).

El `room` del QR se genera y se descarta. Es trabajo hecho dos veces: alguien lo
escribió, nadie lo lee.

## 2. Lo que NO cambia: el código sigue siendo obligatorio

Esto va primero porque es la tentación más fácil de caer:

> **Entrar a una sala en `/signal` no equivale a estar autorizado por cuenta.**

El código de vinculación de 8 caracteres, que valida **la PC**, sigue siendo
necesario. La sala solo decide **a qué host se le entrega la señalización**; no
prueba quién es el teléfono, ni que su dueño sea el de la cuenta de la PC. Una
sala adivinada no debe dar acceso: el código es la segunda barrera y no se
retira en ningún camino.

Con cuentas (ruta `/account`) la autorización **sí** viene del ticket — y aun así
el código sigue siendo útil como confirmación humana de que el operador escaneó
el QR correcto. Las dos cosas conviven.

## 3. El cambio en los dos clientes

### 3.1 Leer el QR

El token llega como `#pt=<base64url>` (`buildPairingUrl`). Contiene
`{v, ws, code, label, room}`.

| Cliente | Hoy | Propuesto |
| --- | --- | --- |
| Studio (`page.mjs`) | lee `?c=` y `?ws=` del query | además, si hay `#pt=`, usa `parsePairingToken()` |
| Field | no lee el token | igual: `#pt=` → `parsePairingToken()` |

Regla: **el hash gana** sobre el query cuando los dos existen (el hash es el que
genera la PC con la sala). Si el hash no se puede leer, se sigue con el query
como hoy: nunca romper por un token raro.

### 3.2 Mandar la sala en el `hello`

```json
{ "v": 1, "type": "hello", "code": "ABCD1234", "room": "inst-xxxx", "device": {...} }
```

`room` es opcional en el protocolo: si falta, el relay usa la sala pública como
hoy. Un cliente viejo sigue funcionando.

### 3.3 Reconectar: la sala tiene que sobrevivir

Este es el caso que se olvida. Hoy la reconexión arma:

```js
connect({ v: 1, type: 'hello', resume: sessionId + '.' + token, device: device() });
```

**Sin `room`.** Si el `hello` inicial llevaba la sala correcta, la reconexión
vuelve a la pública y el teléfono queda huérfano justo cuando la red se cae, que
es cuando importa.

Propuesta: guardar `room` al leer el QR y repetirlo en **todos** los `hello`,
incluido el de `resume`. Es un campo que ya se tiene; no hay que pedirlo de
nuevo.

## 4. Compatibilidad con QR antiguos

Un QR impreso, una captura o un enlace guardado no se actualizan solos.

| Caso | Qué hace el cliente nuevo |
| --- | --- |
| QR con `room` | usa esa sala (lo correcto) |
| QR **sin** `room` (formato viejo) | manda `hello` sin `room`; el relay usa la sala pública |
| Hash ilegible o `v` desconocido | cae al query `?c=` como hoy |

El QR viejo **no se rompe**: sigue funcionando en modo desarrollo, que es donde
la sala pública tiene host. Lo que no puede es encontrar un host de producción,
porque ya no podía.

**Lo que no se debe hacer**: inventar la sala a partir del código, o probar salas
hasta acertar. Eso convierte el QR en una credencial de fuerza bruta y anula la
separación por instalación.

## 5. Aislamiento entre dos instalaciones

Lo que hay que ver cuando lo probemos juntos:

| Prueba | Esperado |
| --- | --- |
| Dos PCs, dos QR | cada teléfono entra a la sala de su QR |
| Teléfono de A escanea el QR de B | cae en la sala de B; el código de A lo rechaza la PC de B |
| Teléfono de A con sala de B pero código de B | **entra**: es el QR de B; el aislamiento es por QR+código, no por quién escaneó |
| Reconexión después de caerse la red | vuelve a la **misma** sala, no a la pública |
| Dos teléfonos, misma sala | conviven, canales distintos |
| Sin `room` (QR viejo) | sala pública; sin host ahí, «la PC no está conectada» |

La tercera fila es la que suele sorprender: quien tiene el QR y el código **está**
autorizado. La sala no es un secreto de seguridad; el código sí (y con cuentas, el
ticket).

## 6. Lo que el relay ya garantiza (probado)

Independiente de los clientes, el relay ya cumple esto y está cubierto por
pruebas con WebSockets reales:

- un socket **con identidad** solo entra a la sala de su ticket: si pide otra,
  cierre **4403** y el host ajeno no recibe nada;
- un socket **sin identidad** (`/signal`) sigue tomando la sala del `hello`, que
  es el camino compatible;
- un socket de cuentas **no** puede usar `register` ni `channel-ready`, que eran
  dos formas de elegir sala por la puerta de atrás.

Lo que **no** garantiza: que la sala pública de `/signal` esté vacía de extraños.
Hoy cualquiera puede mandar `hello` a esa sala y el host recibe `phone-joined`
(medido). Mientras `/signal` siga siendo compatible, esa sala necesita un límite
de intentos propio. Está pendiente y anotado.

## 7. Orden propuesto

1. **Relay**: límite de intentos en `/signal` para la sala pública (sin cambiar
   el protocolo).
2. **Los dos clientes**: leer `#pt=`, mandar `room` en el `hello`, repetirlo al
   reconectar. Es el mismo cambio en ambos.
3. **Probar juntos** lo de §5, con dos instalaciones de verdad y un QR viejo.
4. **Recién después**, el contrato de cuentas de
   [`contrato-field.md`](contrato-field.md).

El paso 4 depende del 2: no tiene sentido atar salas a cuentas si el cliente
todavía no manda la sala.
