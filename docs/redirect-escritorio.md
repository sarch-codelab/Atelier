# Redirect de vuelta para Atelier Studio (Electron, Windows)

Estado: **decidido y en uso**. Se eligió la opción B (loopback con puerto fijo
`127.0.0.1:45871`) y ese redirect está registrado en el cliente OAuth «Atelier
Graphics» del proyecto de InfiniHon, junto al de la web. Lo que sigue es el
razonamiento que llevó a esa decisión y lo que documenta el proveedor (Supabase
OAuth Server): redirects de **igualdad exacta**, sin comodines.

El problema: el login ocurre en el **navegador del sistema** (RFC 8252 exige
que sea externo, nunca un `BrowserWindow` embebido). Después de autenticar, el
proveedor tiene que devolver el control a la app de escritorio. Ese «volver» es
la pieza que Field pidió investigar.

El valor concreto **no es una suposición**: Studio muestra en **Ajustes →
Proyecto → Acceso con InfiniHon** el redirect que va a usar
(`http://127.0.0.1:45871/callback`), junto al emisor y el `client_id` nativo,
que se cargan ahí y quedan en la carpeta de datos de la app. Ese es el valor que
se registra en InfiniHon.

## Lo que dicen los estándares

- **RFC 8252 §7.3** (loopback): el cliente abre un servidor en `127.0.0.1` y el
  proveedor redirige ahí. El texto es explícito: *«The authorization server
  **MUST** allow any port to be specified at the time of the request for
  loopback IP redirect URIs»*. Es decir, el puerto efímero no es un capricho
  del cliente: es una obligación del servidor.
- **Windows** (RFC 8252 apéndice B.3): las apps «tradicionales» del escritorio
  usan **loopback** para recibir la respuesta. Los esquemas de URI propios
  (`app://`) existen para apps UWP mediante «URI Activation», con un límite de
  39 caracteres.
- Los esquemas de URI privados tienen un problema conocido: **cualquier app del
  sistema puede registrarse con el mismo esquema**. Windows no impone
  autoridad, así que dos programas pueden reclamar `atelier://`.

## Lo que documenta Supabase hoy

- `redirect_uris` de un cliente OAuth: **coincidencia exacta, completa**, sin
  comodines, sin prefijos y **con el puerto**.
- Hay un caso reportado de que esa validación estricta **no aplica la excepción
  de loopback** de RFC 8252: un cliente que se registra con
  `http://127.0.0.1/callback` no puede luego usar `http://127.0.0.1:54321/callback`
  porque el puerto no coincide.
- Está en **beta**: el comportamiento puede cambiar. Lo que hoy falla, mañana
  puede aceptarse, y al revés.

Y nuestro propio dato: el **discovery de su proyecto todavía muestra
`token_endpoint_auth_methods_supported` con `none`, pero no puedo confirmar**
que el canje de un cliente público con redirect loopback funcione, porque no
tengo acceso de red a ese dominio desde donde trabajo.

## Alternativas, con lo que sé y lo que falta

### A. Loopback con puerto efímero (lo que recomienda RFC 8252)

| | |
| --- | --- |
| Cómo funciona | La app abre un `http.Server` en `127.0.0.1:0`, el sistema da un puerto libre, y ese `redirect_uri` se manda al proveedor. |
| Ventaja | Es el estándar para escritorio; sin registro en el sistema operativo; sin riesgo de que otra app intercepte el esquema. |
| Problema | **Supabase exige coincidencia exacta**: habría que registrar 65 535 puertos. No es viable con el proveedor tal como está documentado. |
| Qué falta | Que Supabase acepte el puerto dinámico (lo que pide RFC 8252). Es un cambio de su lado; no depende de nosotros. |

### B. Loopback con puerto fijo (lo que propuse)

| | |
| --- | --- |
| Cómo funciona | La app siempre escucha en `127.0.0.1:45871`; ese único redirect se registra una vez. |
| Ventaja | Compatible con la comparación exacta de Supabase; sin registrar un esquema en Windows; si el puerto está ocupado, se falla con un mensaje claro en vez de mandar un redirect no registrado. |
| Problema | El puerto puede estar ocupado o bloqueado por un firewall corporativo. Y un proceso local malicioso podría escuchar ese puerto: en Windows, cualquier usuario puede abrirlo. Ese es el mismo riesgo que RFC 8252 acepta para loopback; lo mitiga PKCE (sin el `code_verifier`, el código interceptado no sirve) y el `state`. |
| Qué falta | Probar en staging que el canje con `token_endpoint_auth_method: none` funciona con ese redirect exacto. **Nada más**: el código ya está escrito con puerto fijo. |
| Mitigación | Registrar **dos** puertos fijos (por ejemplo 45871 y 45872) y que el cliente pruebe el primero y, si está ocupado, el segundo. Dos entradas, no 65 535. **Hoy Studio no configura alternativos**: usa 45871 y falla con el mensaje; el soporte existe en `oidc.mjs` (`redirectPorts`) pero no está expuesto en Ajustes. |

### C. Esquema de URI propio (`atelier://callback`)

| | |
| --- | --- |
| Cómo funciona | Se registra `atelier` en Windows con `setAsDefaultProtocolClient`; el sistema abre la app con la URL. |
| Ventaja | No depende de puertos ni de firewalls. |
| Problema | **Cualquier app puede registrar el mismo esquema** en Windows; el orden lo define el registro, no el usuario. Si otra app lo reclamó antes, recibe el `code` (PKCE impide canjearlo sin el verificador, pero el usuario ve un login que «no vuelve»). Además, si el instalador se ejecuta sin permisos, el registro queda por usuario y otro usuario de la misma PC no lo ve. |
| Qué falta | Confirmar que Supabase acepta un esquema distinto de `https`/`http` en `redirect_uris` de un cliente público. No lo pude verificar. |
| Cuándo tendría sentido | Como **respaldo** si el puerto fijo falla en el campo y el usuario no puede liberar el puerto. |

### D. `https` con dominio propio (App Links / Universal Links de escritorio)

| | |
| --- | --- |
| Cómo funciona | La app se registra como manejadora de `https://atelier.example/callback` a nivel del sistema operativo. |
| Ventaja | Teóricamente el más seguro: el dueño del dominio controla quién recibe. |
| Problema | **En Windows no es el mecanismo de iOS/Android.** No hay «Universal Links» de escritorio: se registra un handler de `https` y eso termina siendo, otra vez, una preferencia del sistema que otra app puede reclamar. En macOS hace falta un bundle firmado. En una app portable de Windows, sin instalador con firma, la experiencia es frágil. |
| Qué falta | Un dominio de Atelier, un instalador firmado y una prueba real de que Windows respeta el handler. Es bastante más trabajo que el resto. |
| Cuándo tendría sentido | Cuando haya dominio propio, instalador firmado y soporte de la plataforma. Ahora no. |

### E. Pegar el código a mano (lo último)

| | |
| --- | --- |
| Cómo funciona | El navegador muestra el `code` y el usuario lo pega en la app. |
| Ventaja | Funciona siempre, sin redirecciones ni puertos. |
| Problema | Mala experiencia y el código queda en el portapapeles. Pero es un respaldo real cuando todo lo demás falla, y no exige nada del proveedor. |

## Lo que puedo afirmar y lo que no

**Afirmo** (con fuente o con prueba):

- el puerto efímero no está confirmado y Supabase documenta coincidencia
  exacta, así que **no puedo asumir A**;
- el esquema propio en Windows es reclamable por otra app (riesgo documentado
  en RFC 8252 §8.1);
- en Windows no hay Universal Links: es un handler más;
- el código de la opción B **ya está implementado** y probado en local, con
  falla explícita si el puerto está ocupado, y Studio muestra en
  Ajustes → Proyecto el redirect exacto que hay que registrar.

**No afirmo** (falta staging):

- que el canje público (`none`) funcione con loopback en su servidor;
- que la comparación exacta acepte los dos puertos fijos que propongo;
- qué pasa con el `redirect_uri` si el usuario cancela en el navegador;
- el comportamiento real de la beta con un cliente de escritorio.

## Recomendación (a validar, no decidida)

1. **Probar B primero** en staging. Es el que menos depende de configuración
   del sistema operativo y ya está escrito.
2. **Si B falla**, pedirle a InfiniHon que habilite el puerto dinámico (A), que
   es lo que el estándar les exige. El cambio es de su lado.
3. **Dejar C como respaldo**, solo si el proveedor acepta el esquema `atelier://`
   y solo cuando haya instalador (para registrar el esquema de forma fiable).
4. **D descartada** hasta que exista dominio propio e instalador firmado.
5. **E siempre disponible** como último recurso, sin pedirle nada a nadie.

Nada de esto se decide acá: la prueba define.
