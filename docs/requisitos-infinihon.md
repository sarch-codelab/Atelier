# Requisitos para InfiniHon (Atelier / integración de cuentas)

> **Para la IA de InfiniHon.** Esto es lo que Atelier necesita de su proveedor
> de identidad. No estamos pidiendo que construyan un OIDC desde cero: su
> proyecto de Supabase **ya publica un servidor OAuth 2.1 con OIDC**. Lo que
> falta es habilitarlo, escribir la pantalla de consentimiento y registrar dos
> clientes.

## Lo que vimos (para que no nos repitan lo que ya sabemos)

En `elsanchez-ok/infinihon` (commit `f7313b4`):

- Supabase Auth en `jcizfmpagprxyhvzuymx.supabase.co`, con verificación propia
  por código de 6 dígitos y Google ID token.
- `mailer_autoconfirm = true`.
- JWKS público con clave **ES256**.

Y el discovery de su proyecto responde:

```
GET https://jcizfmpagprxyhvzuymx.supabase.co/auth/v1/.well-known/openid-configuration
```

con `code_challenge_methods_supported: ["S256","plain"]` y
`token_endpoint_auth_methods_supported: [... , "none"]`.

**Pero no pudimos comprobar que el servidor OAuth esté habilitado**: no tenemos
acceso de red a ese dominio desde donde trabajamos. Es la primera pregunta.

## Lo que necesitamos (y por qué)

### 1. Habilitar OAuth Server

`Authentication → OAuth Server`, con una *authorization path* (por ejemplo
`/oauth/consent`). Es un interruptor; el servidor ya está en su proyecto.

**Pregunta:** ¿está habilitado hoy? Si no, ¿lo pueden habilitar?

### 2. Pantalla de consentimiento

En la ruta configurada, usar `supabase.auth.oauth.getAuthorizationDetails(id)`
y `approveAuthorization(id)` / `denyAuthorization(id)`. Es la única pieza de
frontend que depende de ustedes: sin ella, el flujo no termina.

**Pregunta:** ¿la van a construir en el sitio de InfiniHon? ¿Nos avisan cuando
exista para probarla?

### 3. Cliente público nativo (Atelier Studio, la app de escritorio)

- `client_type: public`
- `token_endpoint_auth_method: none`
- **Sin client_secret** (no se puede guardar en un `.exe`)
- Redirect **exacto**. **Todavía no sabemos cuál**: el puerto loopback
  efímero (lo que RFC 8252 §7.3 les exige: debe aceptar cualquier puerto) no
  está confirmado en su servidor, y el esquema propio en Windows lo puede
  reclamar otra app.

Mientras tanto, dos candidatos para registrar y probar:
`http://127.0.0.1:45871/callback` y `http://127.0.0.1:45872/callback`.

**Pregunta clave:** ¿su servidor acepta el **puerto dinámico** en un redirect
loopback? Se lo pregunto porque el estándar lo exige y su documentación describe
coincidencia exacta. Si no lo acepta, el login de escritorio depende de un
puerto fijo, con el costo de que puede estar ocupado o bloqueado.

### 4. Cliente público web (Field, el teléfono)

- `client_type: public`, `token_endpoint_auth_method: none`
- Redirect exacto a la página de callback de Field.

**Importante:** Field vive en `atelier-graphics.vercel.app`, **no** en
`infinihon.vercel.app`. No hay sesión compartida entre orígenes y no la vamos a
fingir: Field hace el flujo completo con su propio `client_id`.

**Pregunta:** ¿nos pasan los dos `client_id` cuando estén registrados?

### 5. Emisor y discovery canónicos

Hoy: `https://jcizfmpagprxyhvzuymx.supabase.co/auth/v1`.

**Pregunta:** ¿ese es el emisor definitivo? Si algún día usan dominio propio, el
`iss` cambia y hay que actualizarlo en todos los clientes y en el relay. Si va a
cambiar, mejor saberlo ahora.

### 6. Verificación de correo — **es un bloqueo**

Revisamos sus funciones: `verify-email-code` **no bloquea el inicio de sesión**,
solo escribe `profiles.email_verified_at`. Como `mailer_autoconfirm = true`,
para Supabase el correo está confirmado y el ID token saldría con
`email_verified: true` aunque la persona no haya pasado por su código.

Así que no podemos usar `email_verified` del token para decidir el acceso, y
**no vamos a integrar producción hasta que esto se demuestre del lado del
servidor, fallando cerrado**.

Lo que necesitamos que demuestren, con el flujo real:

| # | Prueba | Esperado |
| --- | --- | --- |
| 1 | Cuenta nueva sin pasar por el código intenta el consentimiento | se rechaza |
| 2 | Sesión válida con `email_verified_at` nulo | sin acceso a Atelier |
| 3 | Con `email_verified_at` puesto por su función | acceso |
| 4 | Intentar poner `email_verified_at` a mano desde el cliente | la base no lo permite |
| 5 | Revocar la verificación | el acceso no se renueva |

Opciones, en orden de preferencia:

1. que el **consentimiento** exija `profiles.email_verified_at` antes de
   aprobar (es su UI);
2. que un **hook** de Supabase impida emitir tokens a cuentas sin verificar;
3. que nosotros consultemos `profiles.email_verified_at` con una credencial de
   servicio (nunca en el `.exe`).

**Pregunta:** ¿cuál pueden demostrar y cuándo?

### 7. Renovación y cierre de sesión

**Preguntas:**

- ¿Cuánto tarda en dejar de valer un access token después de una revocación?
  (define si el relay puede cachear la validación o tiene que consultar).
- ¿El refresh token rota en cada uso? (asumimos que sí).
- ¿Qué endpoint usamos para cerrar sesión de verdad?

### 8. Compatibilidad del flujo nativo, en concreto

Pedimos confirmación de cuatro cosas, y **la primera es la que más nos
cambia el diseño**:

1. ¿Aceptan un `redirect_uri` loopback con **puerto dinámico** (cualquier
   puerto en `127.0.0.1`)? RFC 8252 §7.3 lo exige para apps de escritorio. Su
   documentación de clientes OAuth dice coincidencia exacta, puerto incluido;
   si eso también aplica a loopback, hay que fijar el puerto.
2. `token_endpoint_auth_method: none` en el canje (cliente público + PKCE).
3. `code_challenge_methods_supported` incluye `S256` (sí, ya lo vimos).
4. El ID token lleva `nonce` cuando se pide (lo exige OIDC y lo validamos).

Nada de esto lo damos por cierto hasta probarlo en **staging** con un cliente
real: hoy no hay staging ni endpoints definitivos, y no vamos a afirmar
compatibilidad sin esa prueba.

## Lo que NO necesitamos de ustedes

Para evitar trabajo de más:

- **No** agreguen la lista de Studios al token. Studios y «en línea» los lleva
  Atelier en su propio servicio; el token solo dice quién es la persona.
- **No** creen endpoints propios (ni `GET /studios`, ni tickets, ni nada
  parecido). Eso es del relay de Atelier.
- **No** implementen OIDC desde cero.
- **No** nos den un `client_secret`: no lo vamos a usar ni lo vamos a meter en
  el `.exe`.
- **No** hagan falta sesiones propias para Atelier: el relay emite su propia
  sesión (y sus tickets de 30 segundos para el WebSocket) a partir del access
  token. Su trabajo termina en emitir tokens correctos y en negarse a emitirlos
  cuando el correo no está verificado.

## Qué pasa después

Con los dos `client_id` y el consentimiento publicado, Atelier implementa su
lado (relay y Field) y probamos el flujo completo con un teléfono real. Hasta
entonces, el contrato es una propuesta: no afirmamos compatibilidad con Field.
