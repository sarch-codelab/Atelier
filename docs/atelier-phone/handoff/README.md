# Entrega del cliente Phone (`c03c25c`) — para el repositorio Atelier-Phone

Este directorio existe **solo para transportar** el commit del cliente del teléfono hasta
`sarch-codelab/Atelier-Phone`, que es el repositorio desde el que Vercel compila
`atelier-graphics.vercel.app`.

## Qué hay aquí

| Archivo | Tamaño | SHA-256 |
| --- | --- | --- |
| `atelier-phone-c03c25c.patch` | 59 628 B | `b6e630b472af35c6fe20d7fb1d5bbf8757723af897510f6846c82f00e2ec70e5` |

Es un `git format-patch` del commit:

- SHA: `c03c25c`
- Mensaje: `Atelier Phone: cliente real del contrato v1 (WebRTC + vinculación)`
- Padre: `2424cd1` — es decir, **el tip actual** de `arena/a45a94df-atelier-phone`
  en `sarch-codelab/Atelier-Phone`.
- Contenido: `index.html`, `src/atelier.js`, `src/main.jsx`, `src/style.css`.

Comprobado en una copia local: aplica con `git am` sobre `2424cd1`, `npm run build`
termina con éxito y el bundle resultante (`dist/assets/index-LYx8Jg0N.js`, 271 951 B)
contiene el marcador `atelier.phone.session.v1`, que es el cliente real del contrato v1
(WebSocket de señalización + WebRTC, el teléfono solo responde ofertas).

## Lo que hay que hacer

Trabaja en el repositorio **`sarch-codelab/Atelier-Phone`** (no en `sarch-codelab/Atelier`).

```bash
git clone https://github.com/sarch-codelab/Atelier-Phone.git
cd Atelier-Phone
git checkout arena/a45a94df-atelier-phone
git pull --ff-only origin arena/a45a94df-atelier-phone

# Descarga el parche de este directorio (rama arena/b546bcd1-atelier del repo Atelier):
#   docs/atelier-phone/handoff/atelier-phone-c03c25c.patch
sha256sum atelier-phone-c03c25c.patch   # debe coincidir con la tabla de arriba

git am atelier-phone-c03c25c.patch
```

### Si `git am` responde «Patch is empty» o «no changes»

Significa que el commit ya está aplicado (el commit ya existe en la rama). En ese caso
**no hagas nada más** y avisa: el despliegue puede lanzarse igual. Para confirmarlo:

```bash
git log --oneline -3
git show --stat HEAD | head -20
```

Si ves `c03c25c` o un commit equivalente que toca `src/atelier.js`, ya está.

### Verificación antes de subir

```bash
npm ci
npm run build
grep -q 'atelier.phone.session.v1' dist/assets/*.js && echo "CLIENTE_PHONE_OK"
```

`npm run build` debe terminar sin errores y el `grep` debe imprimir `CLIENTE_PHONE_OK`.

### Subir

```bash
git push origin arena/a45a94df-atelier-phone
git rev-parse HEAD
```

Restricciones: no tocar `main`, no hacer `force-push`, no cambiar nada más que la
aplicación de este parche. Si hay conflictos que no sean triviales, **detente y reporta**
en vez de resolverlos a ciegas.

## Después del push

Con el nuevo tip publicado en GitHub, el despliegue de Vercel se puede relanzar desde el
otro lado (proyecto `atelier`, que clona esa rama, ejecuta `npm run build` y publica en
`atelier-graphics.vercel.app`). Solo hay que pasar el SHA resultante.
