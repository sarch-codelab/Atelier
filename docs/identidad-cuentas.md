# Cuentas InfiniHon: diseño sin QR ni códigos

**Estado: diseño. Nada de esto está integrado ni probado contra los proyectos
reales.** El proveedor de identidad todavía no existe (ver «Qué depende de
InfiniHon»), y Field sigue en el contrato v1 con códigos. Este documento fija el
contrato que las tres partes tienen que cumplir.

---

## 1. El problema

Hoy la vinculación es: la PC genera un código de 8 caracteres → el teléfono lo
escanea o lo tipea → se crea la sesión. Funciona, pero tiene tres costos:

1. **Pasos manuales** en el peor momento: alguien en exteriores escaneando un QR
   mientras hay que salir al aire.
2. **El vínculo es efímero**: la PC no «recuerda» al teléfono. Cada jornada
   empieza de cero.
3. **No hay noción de quién es quién**: si dos personas del canal usan la misma
   máquina, no se distingue.

Con una cuenta, el teléfono abre y ya sabe a qué Studios puede conectarse. El
código deja de ser el mecanismo principal.

**Lo que la cuenta NO reemplaza**, y conviene decirlo desde el principio: el
relay (WSS) sigue siendo necesario para cruzar redes, TURN para el video detrás
de NAT móvil, y WebRTC para el video en sí. La cuenta dice *quién sos y a qué
Studio podés entrar*; no transporta video ni evita bloqueos de red.

---

## 2. Vocabulario

| Término | Significado |
| --- | --- |
| **Cuenta InfiniHon** | Identidad de la persona (el usuario OIDC). |
| **Studio** | Una instancia de Atelier (la PC de emisión). Pertenece a una cuenta. |
| **Dispositivo** | Un teléfono con Field, autorizado a conectarse a los Studios de su cuenta. |
| **Sesión** | Un vínculo activo teléfono↔Studio. Sigue siendo lo que hoy llama `link`. |

Relación: una cuenta tiene **N Studios** y **M dispositivos**. Un dispositivo ve
todos los Studios de su cuenta (esto es lo que hoy se pide: solo misma cuenta;
las invitaciones entre cuentas quedan para después).

---

## 3. Depende de InfiniHon (bloqueante)

Nada de esto se puede implementar de verdad hasta tener:

| # | Qué necesito | Por qué bloquea |
| --- | --- | --- |
| 1 | **URL del emisor OIDC** (`https://…`) | Define `issuer`, `authorization_endpoint`, `token_endpoint`, `jwks_uri`. No los invento. |
| 2 | **Discovery** `/.well-known/openid-configuration` | Evita hardcodear endpoints: se leen de ahí. |
| 3 | **`client_id` de app nativa** (Atelier Studio) | Con **redirect URI loopback** (`http://127.0.0.1:<puerto>/callback`) y **PKCE obligatorio**. |
| 4 | **`client_id` de app pública web** (Field, SPA) | Flujo **Authorization Code + PKCE** sin secreto (una SPA no puede guardar uno). |
| 5 | **Scopes**: al menos `openid profile email`, y uno propio tipo `atelier` | El token tiene que poder decir «esta cuenta tiene Studios». |
| 6 | **Formato del claim de Studios** | ¿`studios: ["id1","id2"]` en el ID token? ¿O se consulta aparte? Cambia el diseño del descubrimiento. |
| 7 | **Cómo se crea un Studio** | Alguien tiene que registrar la PC como Studio de la cuenta. ¿Desde la web de InfiniHon? ¿Desde Atelier? |
| 8 | **Vida y rotación del token** | Define cada cuánto se renueva y qué pasa sin internet. |
| 9 | **Revocación / logout** | `end_session_endpoint` o equivalente, para cerrar sesión de verdad. |
| 10 | **Si hay soporte sin conexión** | Un canal puede quedarse sin internet. ¿El token se cachea y dura cuánto? |

**Lo que ya está decidido y no depende de InfiniHon**, porque son restricciones
de seguridad de OAuth/OIDC y no del proveedor:

- app nativa → **Authorization Code + PKCE + navegador del sistema**, redirect a
  `127.0.0.1` en un puerto efímero. Nunca cliente confidencial (no se puede
  guardar un secreto en un `.exe`).
- app web → **Authorization Code + PKCE**, sin secreto, con `state` y
  `code_verifier` en memoria/`sessionStorage`.
- el relay **valida el JWT en el servidor** en cada conexión, no confía en lo que
  diga el cliente.
- **ningún secreto maestro en el `.exe`**: ni `client_secret`, ni clave de relay,
  ni secreto de TURN. Igual que ya se hizo con la autenticación por instalación.

---

## 4. Arquitectura propuesta

```
   Atelier Studio (PC)                 Relay + TURN (VPS)              Field (teléfono)
   ─────────────────────               ───────────────────              ────────────────
   1. Login OIDC (navegador)                                            1. Login OIDC
      PKCE → access token          2. Valida JWT en cada WS               PKCE → access token
                                    (firma JWKS, iss, aud, exp)
   3. WS: register + JWT  ◀──────────▶  Habitación por cuenta  ◀─────────  3. WS: hello + JWT
      sala = cuenta:studio               (no por instalación)              discover → studios
                                                                          elige/conecta
   4. SDP/ICE (WebRTC)  ◀───────────────────────────────────────────────▶  4. SDP/ICE (WebRTC)
      video: P2P o por TURN (cifrado DTLS-SRTP de punta a punta)
```

Cambios respecto de hoy:

- **La sala del relay deja de ser por instalación y pasa a ser por Studio**,
  derivada del JWT (no de lo que diga el cliente). Dos PCs de la misma cuenta
  son dos Studios distintos y no se pisan.
- **El relay verifica el JWT antes de aceptar el host o el teléfono.** Hoy el
  host se autentica con su clave y el teléfono entra sin credencial; con cuentas,
  el teléfono también presenta token.
- **Se mantiene la clave de instalación** como respaldo del host: permite que la
  PC se registre si el proveedor de identidad no responde. Es la red de
  seguridad que ya funciona y está probada.

---

## 5. Contrato que hay que coordinar con Field

Field **hoy no soporta nada de esto**. Implementa el contrato v1: `hello` con
`code` o `resume`, y `welcome` con `sessionId`+`token`. Para cuentas hace falta:

### 5.1 Descubrimiento

Field pide la lista de Studios de la cuenta. Dos opciones, a elegir cuando se
sepa el punto 6 de la sección 3:

- **A**: el relay expone `GET /studios` con el access token → devuelve
  `[{ studioId, name, online, lastSeenAt }]`. `online` sale de si hay un host
  registrado en esa sala.
- **B**: se lee del JWT (solo IDs) y la «en línea» se descubre al intentar.

Recomiendo **A**: funciona igual si el proveedor cambia el formato del token, y
da `online` sin intentos fallidos.

### 5.2 Conexión

Nuevo `hello` con cuenta (v2 del contrato):

```json
{ "v": 2, "type": "hello", "studioId": "st_…", "device": { "name": "iPhone" } }
```

El token va en la **cabecera** del WebSocket (nunca en el mensaje ni en la URL,
para que no quede en registros). El `welcome` conserva `sessionId` y `token` para
la reconexión: así el protocolo de sesión actual no cambia.

### 5.3 Reconexión

- Con token vigente: reconectar y `hello` de nuevo. Igual que hoy con `resume`.
- Token vencido: renovar con refresh silencioso (PKCE, sin UI) y reintentar.
- Sin proveedor disponible: la sesión sigue **mientras dure el socket**; si se
  cae y no se puede renovar, se avisa y se pide login al volver a abrir.

### 5.4 Varios Studios

Field recibe N Studios. Reglas a acordar:

- uno solo → conecta directo, sin pantalla intermedia;
- varios → lista con nombre y estado; el elegido se recuerda por cuenta en el
  dispositivo;
- si el recordado está offline, se muestra y se ofrece elegir otro.

### 5.5 Cierre de sesión

- En Field: borra tokens del dispositivo y llama al endpoint de logout del
  proveedor.
- En Studio: cierra el WebSocket, avisa al relay y libera la sala.

---

## 6. Qué pasa con el QR y los códigos

No se borran. Quedan como **código de respaldo** para:

- un teléfono de alguien que no tiene cuenta en el momento;
- cuando el proveedor de identidad está caído y hay que salir al aire igual.

Es el mismo principio que ya se aplicó: la app no se queda sin camino. Pero el
camino principal pasa a ser la cuenta.

---

## 7. Plan de trabajo por fases

| Fase | Qué | Depende de |
| --- | --- | --- |
| **0** | Este documento; contrato acordado con Field | Nada (esto) |
| **1** | Cliente OIDC nativo en Studio: PKCE, navegador del sistema, almacenamiento seguro | Puntos 1–5 de §3 |
| **2** | Validación de JWT en el relay; salas por cuenta/Studio | Puntos 2, 6 de §3 |
| **3** | `/studios` y contrato v2 en el relay | Fase 2 |
| **4** | Field: login PKCE, descubrimiento, selector, reconexión | Fase 3 + equipos de Field |
| **5** | Código de respaldo y migración de instalaciones existentes | Fase 4 |

Cada fase con pruebas, y la prueba real recién en la 4/5 con un teléfono físico y
los proyectos desplegados.

---

## 8. Riesgos que veo

| Riesgo | Impacto | Mitigación |
| --- | --- | --- |
| El proveedor define endpoints distintos a los esperados | Retrasa fase 1 | Leer discovery, no hardcodear |
| El token no distingue Studios (solo dice quién sos) | Fase 2 se complica | Pedir el claim; si no, tabla propia en el relay |
| Studio sin internet en el momento del login | No se puede emitir | Respaldo por código + token cacheado con vida larga |
| Un `.exe` extraído con token viejo | Acceso a la cuenta ajena | Vida corta + refresh + revocación en el proveedor |
| Field no puede cambiar el contrato del servidor solo | Bloquea fase 4 | Fases 3 y 4 en el mismo cambio coordinado |
| Misma cuenta en dos PCs (dos Studios) | Confusión de «cuál elijo» | Nombre claro por Studio y recordar el último |

---

## 9. Lo que NO haré sin avisar

- No inventaré endpoints ni `client_id`s.
- No declararé el flujo probado sin integrarlo contra el proveedor real y
  contra Field.
- No desplegaré ni fusionaré nada sin confirmación.
- No meteré secretos en el `.exe`: si el proveedor exige un cliente
  confidencial para una app nativa, es un error de diseño que hay que discutir,
  no un requisito a cumplir.
