/**
 * ATELIER — control remoto por cuenta.
 *
 * El control remoto de la PC es un servidor HTTP de red local con un token por
 * arranque. Eso sirve en el mismo WiFi; no sirve para prender la grabación
 * desde la calle. Este módulo abre el mismo control hacia el relay, con la
 * cuenta como única credencial:
 *
 *   PC ──(WSS saliente, sala inst-…~remote)── relay ◀── teléfono (join + cuenta)
 *
 * Por acá viajan solo comandos y estado (unos pocos bytes). Lo que se puede
 * hacer está en una lista blanca: nada de "ejecutá lo que llegue". El relay ya
 * validó el token de la cuenta al abrir el canal; aun así, cada comando se
 * vuelve a filtrar acá, que es donde se ejecuta.
 *
 * Reusa el puente de Field (`relay-bridge.mjs`), así el relay no necesita un
 * protocolo nuevo: los frames son opacos para él, igual que los de la cámara.
 */

import { createRelayBridge } from '../phone/relay-bridge.mjs';

const PROTOCOL = 1;

/**
 * Lista blanca de comandos. `scene` necesita un id; el resto no lleva datos.
 * Ni `quit`, ni rutas, ni configuración: el teléfono manda, la PC decide.
 */
export const REMOTE_COMMANDS = Object.freeze([
  'scene',
  'record-start',
  'record-stop',
  'ad-toggle',
  'stream-stop',
]);

/**
 * Valida un comando que llegó por el túnel.
 * @returns {string[]|null} el comando listo para el renderer, o null.
 */
export function normalizeRemoteCommand(input) {
  const parts = Array.isArray(input)
    ? input.filter((part) => typeof part === 'string').slice(0, 2)
    : [];
  if (!parts.length) return null;
  const name = parts[0];
  if (!REMOTE_COMMANDS.includes(name)) return null;
  if (name === 'scene') {
    const sceneId = String(parts[1] || '').trim().slice(0, 64);
    return sceneId ? ['scene', sceneId] : null;
  }
  return [name];
}

/**
 * @param {object} options
 * @param {string} options.url `wss://…/relay`
 * @param {string} [options.relayToken] token de esta instalación (autentica el host)
 * @param {object} [options.identity] identidad Ed25519, para renovar el token
 * @param {string} [options.accountToken] access token de la cuenta abierta
 * @param {string} [options.accountId] `sub` de esa cuenta (para trazas)
 * @param {(cmd:string[]) => void} [options.onCommand] ejecuta en la app
 * @param {() => object} [options.currentState] último estado publicado
 * @param {(level:string, text:string) => void} [options.logger]
 */
export function createRemoteBridge({
  url = '',
  relayToken = '',
  identity = null,
  accountToken = '',
  accountId = '',
  onCommand = () => {},
  currentState = () => ({}),
  logger = () => {},
} = {}) {
  let bridge = null;

  const stateMessage = () => JSON.stringify({ v: PROTOCOL, type: 'remote-state', state: currentState() || {} });

  const sendError = (remote, text) => {
    try {
      remote.ws.send(JSON.stringify({ v: PROTOCOL, type: 'remote-error', error: String(text).slice(0, 120) }));
    } catch {
      /* el canal se cayó mientras respondíamos */
    }
  };

  /** Un frame del teléfono: `{api:'state'}` o `{api:'cmd', cmd:[…]}`. */
  const handleFrame = (remote, raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!message || message.v !== PROTOCOL) return;

    if (message.api === 'state') {
      try {
        remote.ws.send(stateMessage());
      } catch {
        /* canal caído */
      }
      return;
    }

    if (message.api === 'cmd') {
      const cmd = normalizeRemoteCommand(message.cmd);
      if (!cmd) {
        logger('warn', 'Control remoto: comando no permitido');
        sendError(remote, 'comando no permitido');
        return;
      }
      try {
        onCommand(cmd);
      } catch (error) {
        logger('warn', `Control remoto: no se pudo ejecutar (${String((error && error.message) || error)})`);
        sendError(remote, 'no se pudo ejecutar');
        return;
      }
      // Se responde con el estado vigente: el teléfono no tiene que adivinar.
      try {
        remote.ws.send(stateMessage());
      } catch {
        /* canal caído */
      }
    }
  };

  return {
    start() {
      if (bridge) return bridge.status();
      if (!url) {
        logger('warn', 'Control remoto: no hay relay configurado; queda solo la red local');
        return { enabled: false, connected: false };
      }
      bridge = createRelayBridge({
        url,
        // Dos credenciales distintas y no intercambiables: el token de la
        // instalación autentica la PC en el relay; el de la cuenta dice a qué
        // cuenta pertenece la sala (y es lo que el teléfono presenta).
        token: relayToken,
        identity,
        accountToken,
        remote: true,
        logger,
        onRemoteOpen: (remote) => {
          remote.ws.on('message', (data) => handleFrame(remote, data));
          try {
            remote.ws.send(stateMessage());
          } catch {
            /* canal caído */
          }
          logger('info', 'Control remoto: teléfono conectado por cuenta');
        },
      });
      bridge.start();
      logger('info', `Control remoto: túnel hacia el relay${accountId ? ' de la cuenta abierta' : ' sin cuenta'}`);
      return bridge.status();
    },
    stop(reason = 'control remoto detenido') {
      if (bridge) bridge.stop(reason);
      bridge = null;
    },
    status: () => (bridge ? bridge.status() : { enabled: false, connected: false }),
  };
}
