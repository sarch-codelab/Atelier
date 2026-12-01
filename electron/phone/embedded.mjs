/**
 * ATELIER PHONE — valores embebidos en el paquete.
 *
 * Este archivo es lo que hace que el `.exe` funcione «en caliente»: la URL del
 * relay, el secreto de host, los servidores STUN/TURN y el secreto compartido
 * de TURN vienen escritos acá, se compilan dentro del ejecutable y el operador
 * no configura nada. Instala, abre Atelier Field, escanea el QR y ya.
 *
 * Cómo se rellenan para una compilación de distribución:
 *   1. `scripts/embed-phone-config.mjs` escribe `electron/phone/embedded.config.json`
 *      con los valores de producción (o de las variables de entorno `ATELIER_PHONE_*`);
 *   2. se corre `npm run pack`;
 *   3. el JSON viaja dentro del asar. Nadie ve un archivo de configuración.
 *
 * Orden de precedencia (de menor a mayor):
 *   valores por defecto de este archivo < `embedded.config.json` del paquete
 *   < variables de entorno `ATELIER_PHONE_*` (para pruebas y soporte)
 *   < lo que el operador haya guardado en `atelier-config.json`.
 *
 * Seguridad: esto NO es un secreto criptográfico de usuario final. Es un token
 * de servicio compartido por todos los clientes, igual que una clave de API
 * dentro de una app. Su función es que nadie registre un host falso en el
 * relay. El acceso de cada teléfono sigue dependiendo del código de un solo
 * uso que solo existe en la pantalla de la PC.
 */

import fs from 'node:fs';

/** Valores de fábrica. En una compilación de distribución se sobreescriben. */
const FACTORY = Object.freeze({
  /** Relay público de señalización (`wss://…/relay`). Vacío = solo LAN. */
  relayUrl: '',
  /** Secreto de host que el relay exige en `authorization: Bearer`. */
  relaySecret: '',
  /** Sala del relay. Fija: el teléfono no necesita saberla. */
  relayRoom: 'atelier-phone',
  /** Servidores ICE que se reparten al teléfono (STUN y TURN). */
  iceServers: [],
  /**
   * El TURN se descubre en tiempo de ejecución: la PC le pide al relay su URL y
   * sus credenciales temporales. Así el instalador no lleva el secreto de
   * coturn —que es un maestro y daría TURN gratis a cualquiera que lo extraiga.
   * `turnUrls` queda solo para instalaciones con un TURN propio y fijo.
   */
  turnUrls: [],
  turnSecret: '',
  turnUsername: 'atelier',
  turnTtlSeconds: 3600,
  /** Página del cliente Phone. */
  appUrl: 'https://atelier-graphics.vercel.app/',
});

/**
 * Lee `embedded.config.json` si existe junto a este módulo. Se tolera que no
 * esté (desarrollo, pruebas): en ese caso quedan los valores de fábrica.
 */
function readEmbeddedFile() {
  // `import.meta.url` funciona dentro del asar de Electron (Electron parchea
  // `fs` para leer el archivo empaquetado). El respaldo por ruta relativa cubre
  // el caso de correr desde `dist/` sin empaquetar.
  const candidates = [new URL('./embedded.config.json', import.meta.url), 'electron/phone/embedded.config.json'];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      /* se prueba el siguiente */
    }
  }
  return {};
}

const clean = (value, max = 300) =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

const cleanList = (value) =>
  Array.isArray(value)
    ? value
        .map((item) => (typeof item === 'string' ? item.trim() : ''))
        .filter(Boolean)
        .slice(0, 8)
    : [];

/** Variables de entorno para pruebas y soporte (nunca requeridas). */
function fromEnv(env) {
  return {
    relayUrl: clean(env.ATELIER_PHONE_RELAY_URL),
    relaySecret: clean(env.ATELIER_PHONE_RELAY_SECRET, 256),
    relayRoom: clean(env.ATELIER_PHONE_RELAY_ROOM, 64),
    iceServers: [],
    turnUrls: cleanList(String(env.ATELIER_PHONE_TURN_URLS || '').split(',')),
    turnSecret: clean(env.ATELIER_PHONE_TURN_SECRET, 256),
    turnUsername: clean(env.ATELIER_PHONE_TURN_USER, 64),
    turnTtlSeconds: Number(env.ATELIER_PHONE_TURN_TTL) || 0,
    appUrl: clean(env.ATELIER_PHONE_APP_URL),
  };
}

/**
 * Valores embebidos efectivos. `env` e `readFile` se inyectan en las pruebas.
 */
export function loadEmbeddedPhoneConfig({ env = process.env, readFile = readEmbeddedFile } = {}) {
  const file = readFile() || {};
  const fromProcess = fromEnv(env || {});
  const pick = (key, fallback, max) => {
    // El archivo manda sobre la fábrica; el entorno manda sobre el archivo.
    const fileValue = typeof file[key] === 'string' ? file[key] : '';
    const picked = fromProcess[key] || fileValue || fallback;
    return max ? clean(picked, max) : picked;
  };

  const turnUrls = fromProcess.turnUrls.length
    ? fromProcess.turnUrls
    : cleanList(file.turnUrls).length
      ? cleanList(file.turnUrls)
      : FACTORY.turnUrls;

  const iceServers = Array.isArray(file.iceServers) ? file.iceServers : FACTORY.iceServers;

  return {
    relayUrl: pick('relayUrl', FACTORY.relayUrl, 400),
    relaySecret: pick('relaySecret', FACTORY.relaySecret, 256),
    relayRoom: pick('relayRoom', FACTORY.relayRoom, 64),
    iceServers,
    turnUrls,
    turnSecret: pick('turnSecret', FACTORY.turnSecret, 256),
    turnUsername: pick('turnUsername', FACTORY.turnUsername, 64),
    turnTtlSeconds: Number(fromProcess.turnTtlSeconds) || Number(file.turnTtlSeconds) || FACTORY.turnTtlSeconds,
    appUrl: pick('appUrl', FACTORY.appUrl, 400),
    /** true si el paquete trae relay: el QR remoto funcionará sin configurar. */
    relayConfigured: false,
  };
}

/** Versión ya resuelta, con el indicador de «listo para usar». */
export function embeddedPhoneConfig(options) {
  const config = loadEmbeddedPhoneConfig(options);
  config.relayConfigured = !!config.relayUrl && !!config.relaySecret;
  return config;
}

export { FACTORY as PHONE_FACTORY_DEFAULTS };
