# Guía del operador

Atelier Field es la cámara y el micrófono del teléfono. En el teléfono **no se
instala nada** y no hay que configurar servidores, túneles ni direcciones: eso
lo deja listo quien publica Atelier.

## Antes de salir

- La PC con **Atelier Studio** abierto y con internet.
- El teléfono con datos móviles (4G/5G) o Wi-Fi.
- **La misma cuenta** en la PC y en el teléfono.

## En la PC

1. Abrí Atelier Studio.
2. Entrá a **Atelier Field** (Ajustes → Atelier Field, o + Fuente → Atelier Field).
3. Si no hay sesión, escribí **correo y contraseña** y tocá *Iniciar sesión*.
4. Dejá el servicio **Activo**. La pantalla muestra «Fuera de la LAN listo».

## En el teléfono

1. Abrí `https://atelier-graphics.vercel.app/auth`.
2. Entrá con la misma cuenta.
3. Tocá *Abrir Atelier Field* y después *Conectar con mi cuenta*.
4. Permití cámara y micrófono cuando el navegador lo pida.

Cuando el teléfono entra, aparece en Studio como una fuente más: se puede poner
en PVW/PGM y el tally se enciende en el teléfono.

## Si algo no funciona

| Qué ves | Qué hacer |
| --- | --- |
| «Tu Atelier Studio no está conectado» | La PC está cerrada o con otra cuenta. Abrí Studio y verificá el correo. |
| «No se pudo conectar con el servicio» | Revisá el internet de la PC y del teléfono. |
| «Sesión no válida» | Volvé a iniciar sesión; alguien pudo haber revocado los accesos. |
| Conecta pero no llega video | Probá cambiar de red (Wi-Fi ↔ datos). Si sigue, hace falta TURN: avisá a soporte. |
| El teléfono no aparece en Studio | Esperá 10 segundos; si no, cerrá y volvé a abrir Field. |

## Lo que no tiene que hacer el operador

- No instala Cloudflare ni ningún túnel.
- No escribe direcciones de servidores.
- No abre puertos en la PC.
- No crea cuentas en InfiniHon: la cuenta es de Atelier.
