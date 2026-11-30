# Proxy de señalización para Atelier Phone en Vercel (opcional)

> **Advertencia:** este proxy está documentado y es un ejemplo funcional en
> Node, pero **no se probó desde la sesión en la que se implementó Atelier
> Phone**: requiere desplegar en Vercel, un dominio propio y una PC alcanzable.
> No asumas que funciona en producción sin probarlo.

## Por qué

Atelier Phone se sirve por HTTPS. Una página HTTPS no puede abrir
`ws://192.168.x.x/signal` (contenido mixto). Si querés que el reportero use la
app de Vercel **sin** desplegar tu propio servidor de señalización, Vercel puede
hacer de puente WSS → túnel hacia la PC.

Flujo:

```text
Teléfono (HTTPS)  ──wss──▶  Vercel /api/phone-signal  ──wss──▶  túnel (Cloudflare/Ngrok)
                                                                     │
                                                               Atelier Phone
                                                               (PC de aire)
```

## Cuándo NO usarlo

- Si podés desplegar `scripts/phone-server.mjs` en una VPS con TLS, hacelo: es
  más simple, no depende de un túnel y no expone la PC.
- Si los reporteros están en la LAN y pueden abrir `https://<pc>:<puerto>/phone`
  con un certificado válido.

## Archivos

- `signal.mjs` — handler Node puro (testeable) que reenvía el WebSocket con
  una verificación de token de relay y lista de orígenes permitidos.
- `api/phone-signal.mjs` — envuelve el handler para la ruta de Vercel.
- `.env.example` — variables necesarias.

## Variables

| Variable | Ejemplo | Para qué |
| --- | --- | --- |
| `PHONE_UPSTREAM` | `wss://atelier-pc.túnel.midominio.com/signal` | WebSocket real de la PC (a través del túnel). |
| `PHONE_RELAY_SECRET` | `cadena-aleatoria-larga` | Token que la PC exige en el query. **Nunca** en el frontend. |
| `PHONE_ALLOWED_ORIGINS` | `https://atelier-graphics.vercel.app` | Orígenes autorizados (separados por coma). |

Configurá en Atelier Phone (PC) la URL pública con el token y el mismo secreto:

```json
{
  "publicSignalUrl": "wss://tu-app.vercel.app/api/phone-signal",
  "relaySecret": "<secreto>",
  "appUrl": "https://atelier-graphics.vercel.app/",
  "tlsCert": "C:/certs/fullchain.pem",
  "tlsKey": "C:/certs/privkey.pem"
}
```

El servicio de la PC rechaza cualquier WebSocket remoto sin `?rt=<secreto>` y solo
acepta los orígenes de `appUrl` y de la propia página (pruebas en
`tests/phone-server.test.mjs`). El proxy agrega el token al reenviar; el teléfono
no lo conoce. Sin proxy, `relaySecret` queda vacío y la URL pública no lleva
`rt=`.

La página `/phone` y `/api/pair` también se pueden proxear con `vercel.json`
(`rewrites`). Para el QR, generá el enlace apuntando a Vercel:

```text
https://atelier-graphics.vercel.app/#pt=<token con ws=wss://tu-app.vercel.app/api/phone-signal>
```

## Riesgos

- Un túnel público expone la señalización de la PC a internet: el código de un
  solo uso sigue siendo la autenticación. No agregues rutas adicionales.
- Vercel serverless tiene límites de tiempo; un WebSocket largo puede cortarse.
  Para un canal en producción, usar un servidor propio (sección 9.3 del
  documento principal).
