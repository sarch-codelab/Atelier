#!/usr/bin/env bash
#
# Puesta en marcha del relay de ATELIER Phone en un VPS limpio (Ubuntu/Debian).
#
# Uso, desde el repo en el servidor:
#   sudo bash deploy/relay/setup.sh relay.atelier.tv tu@correo.com
#
# Instala Docker, genera los secretos, abre el firewall y levanta relay + TURN +
# TLS. Al final imprime el comando exacto para generar el .exe. Es idempotente:
# se puede volver a correr sin romper nada.
#
set -euo pipefail

DOMAIN="${1:-}"
EMAIL="${2:-}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -z "$DOMAIN" ]]; then
  echo "Falta el dominio. Uso: sudo bash deploy/relay/setup.sh relay.atelier.tv tu@correo.com" >&2
  exit 1
fi

say() { printf '\n\033[1m▸ %s\033[0m\n' "$1"; }

say "1/7 Comprobando el sistema"
if ! command -v apt-get >/dev/null; then
  echo "Este script es para Ubuntu/Debian. En otro sistema, seguir docs/relay-despliegue.md." >&2
  exit 1
fi
if [[ "$(id -u)" -ne 0 ]]; then
  echo "Hay que correrlo con sudo." >&2
  exit 1
fi

say "2/7 Instalando Docker (si falta)"
if ! command -v docker >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin >/dev/null
fi
docker compose version >/dev/null

say "3/7 Abriendo el firewall"
# Los puertos que importan: TLS, STUN/TURN y el rango de medios.
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 443/udp >/dev/null
  ufw allow 3478/tcp >/dev/null
  ufw allow 3478/udp >/dev/null
  ufw allow 5349/tcp >/dev/null
  ufw allow 5349/udp >/dev/null
  ufw allow 49160:49200/udp >/dev/null
  echo "ufw: reglas aplicadas"
else
  echo "ufw no está activo; revisar el firewall del proveedor (Security Group):"
  echo "  TCP 80, 443, 3478, 5349 | UDP 443, 3478, 5349, 49160-49200"
fi

say "4/7 Generando secretos"
cd "$HERE"
if [[ -f .env ]]; then
  echo ".env ya existe: se conservan los secretos actuales"
  # El dominio puede haber cambiado: se actualiza sin tocar los secretos.
  if grep -q '^PHONE_PUBLIC_HOST=' .env; then
    sed -i "s/^PHONE_PUBLIC_HOST=.*/PHONE_PUBLIC_HOST=${DOMAIN}/" .env
  else
    echo "PHONE_PUBLIC_HOST=${DOMAIN}" >> .env
  fi
else
  umask 077
  {
    echo "PHONE_RELAY_SECRET=$(openssl rand -base64 36 | tr -d '\n')"
    echo "PHONE_PUBLIC_HOST=${DOMAIN}"
    echo "PHONE_ALLOWED_ORIGINS=https://atelier-graphics.vercel.app"
    echo "TURN_SECRET=$(openssl rand -base64 36 | tr -d '\n')"
    echo "TURN_REALM=${DOMAIN}"
    echo "TURN_EXTRA_ARGS="
  } > .env
  echo "Escritos .env (permisos 600)"
fi

# El Caddyfile y el compose llevan el dominio; se ajustan sin editar a mano.
if ! grep -q "^${DOMAIN} {" Caddyfile 2>/dev/null; then
  sed -i "s/^[a-zA-Z0-9.-]* {/${DOMAIN} {/" Caddyfile
  echo "Dominio aplicado al Caddyfile: ${DOMAIN}"
fi

say "5/7 Levantando los servicios"
docker compose up -d --build 2>&1 | tail -5

say "6/7 Esperando el certificado y comprobando salud"
for attempt in $(seq 1 30); do
  if curl -fsS "https://${DOMAIN}/healthz" >/dev/null 2>&1; then
    echo "Relay vivo: $(curl -fsS "https://${DOMAIN}/healthz")"
    break
  fi
  sleep 2
  if [[ "$attempt" -eq 30 ]]; then
    echo "Aún no responde https://${DOMAIN}/healthz" >&2
    echo "Revisar: docker compose logs proxy relay" >&2
    exit 1
  fi
done

say "7/7 Listo"
HOST_SECRET="$(grep '^PHONE_RELAY_SECRET=' .env | cut -d= -f2-)"
TURN_SECRET="$(grep '^TURN_SECRET=' .env | cut -d= -f2-)"
cat <<EOF

El relay está en marcha. Para compilar el .exe, en la máquina que empaqueta:

  PHONE_RELAY_SECRET='${HOST_SECRET}' \\
  node scripts/embed-phone-config.mjs \\
    --relay wss://${DOMAIN}/relay \\
    --turn turn:${DOMAIN}:3478 \\
    --turn turns:${DOMAIN}:5349 \\
    --turn-secret '${TURN_SECRET}' \\
    --app https://atelier-graphics.vercel.app/

  npm run pack

Copia ese bloque ahora: los secretos no se vuelven a mostrar y no están en git.
Después, guardarlo en el gestor de contraseñas del canal.

Cuentas (opcional, recomendado): el relay ya expone la API en
https://${DOMAIN}/api. En Atelier Studio → Atelier Field → «Cuenta de Atelier»
usá:

  Servicio de cuentas   https://${DOMAIN}
  Correo / contraseña   (la cuenta que elija el canal)

En Atelier Field (/auth) se usa la misma cuenta y el mismo servicio. Con eso
Studio y Field se encuentran desde cualquier red, sin códigos.

Para compilar Field con el servicio ya cargado:

  VITE_ATELIER_API=https://${DOMAIN} npm run build

Estado:   docker compose ps
Registros: docker compose logs -f relay
Salud:    curl https://${DOMAIN}/healthz
EOF
