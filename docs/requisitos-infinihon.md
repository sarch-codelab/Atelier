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
- Redirect **exacto**: `http://127.0.0.1:45871/callback`

**Por qué el puerto fijo:** su servidor compara `redirect_uri` por igualdad
exacta, **incluido el puerto**, y no aplica la excepción de puerto dinámico de
RFC 8252. Registrar 65 535 puertos no es serio, así que Atelier usa un puerto
fijo. Si está ocupado, el login falla y avisa; no manda un redirect no
registrado.

**Pregunta:** ¿confirman que aceptan un redirect loopback `http://127.0.0.1` con
puerto fijo y método `none`? Es lo que hay que probar con un cliente real.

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

### 6. Verificación de correo

Revisamos sus funciones: `verify-email-code` **no bloquea el inicio de sesión**,
solo escribe `profiles.email_verified_at`. Como `mailer_autoconfirm = true`,
para Supabase el correo está confirmado y el ID token saldría con
`email_verified: true` aunque la persona no haya pasado por su código.

Así que no podemos usar `email_verified` del token para decidir el acceso.

**Pregunta / pedido:** ¿pueden hacer que la pantalla de consentimiento OAuth
exija `profiles.email_verified_at` antes de aprobar? Es una condición de su UI,
no de nuestro código, y evita que un registro sin verificar llegue a un Studio.

**Pregunta:** ¿la verificación por código debe pasar antes o después del
consentimiento?

### 7. Renovación y cierre de sesión

**Preguntas:**

- ¿Cuánto tarda en dejar de valer un access token después de una revocación?
  (define si el relay puede cachear la validación o tiene que consultar).
- ¿El refresh token rota en cada uso? (asumimos que sí).
- ¿Qué endpoint usamos para cerrar sesión de verdad?

### 8. Compatibilidad del flujo nativo, en concreto

Pedimos confirmación de cuatro cosas:

1. `redirect_uri` loopback **con puerto fijo**.
2. `token_endpoint_auth_method: none` en el canje (cliente público + PKCE).
3. `code_challenge_methods_supported` incluye `S256` (sí, ya lo vimos).
4. El ID token lleva `nonce` cuando se pide (lo exige OIDC y lo validamos).

## Lo que NO necesitamos de ustedes

Para evitar trabajo de más:

- **No** agreguen la lista de Studios al token. Studios y «en línea» los lleva
  Atelier en su propio servicio; el token solo dice quién es la persona.
- **No** creen endpoints propios (ni `GET /studios`, ni tickets, ni nada
  parecido). Eso es del relay de Atelier.
- **No** implementen OIDC desde cero.
- **No** nos den un `client_secret`: no lo vamos a usar ni lo vamos a meter en
  el `.exe`.

## Qué pasa después

Con los dos `client_id` y el consentimiento publicado, Atelier implementa su
lado (relay y Field) y probamos el flujo completo con un teléfono real. Hasta
entonces, el contrato es una propuesta: no afirmamos compatibilidad con Field.
