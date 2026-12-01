#!/usr/bin/env node
/**
 * ATELIER · verificación de un relay ya desplegado.
 *
 * Recorre por la red el camino de Studio y Field:
 *   1. GET  /healthz                        salud y protocolo v1
 *   2. POST /api/accounts/register          alta de cuenta
 *   3. POST /api/accounts/login             login y token
 *   4. GET  /api/accounts/me + /api/studio  sala acc:<id> y URL wss://
 *   5. WSS  /relay → register               Studio como host
 *   6. GET  /api/studio                     el relay lo ve en línea
 *   7. WSS  /relay → join                   Field como teléfono
 *   8. frame host → teléfono                hello y welcome
 *
 * Un fallo detiene la corrida y nombra el paso, con el código HTTP o el cierre
 * del WebSocket, la URL y una pista concreta.
 *
 * Uso: node scripts/verify-relay.mjs --url https://relay.tudominio.com
 *
 *   --url <https://…>     Relay desplegado (obligatorio; http solo loopback).
 *   --origin <https://…>  Origen de Field permitido (por defecto, el de Vercel).
 *   --email / --password  Usar una cuenta existente en vez de crear una.
 *   --ws-url <wss://…>    Forzar el WebSocket si el proxy usa otra ruta.
 *   --timeout <ms>        Espera por paso (12000 por defecto).
 *   --verbose             Ver cada mensaje de los sockets.
 *
 * Sale con 0 si pasan los 8 pasos y 1 en el primer fallo. Sin --email crea
 * `verificacion-…@atelier.test`, que queda en el relay: no hay borrado de
 * cuentas; para no acumularlas, pasá una cuenta del canal.
 */

import { WebSocket } from 'ws';

const args = process.argv.slice(2);
const option = (name, fallback = '') => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const verbose = args.includes('--verbose');
const timeout = Math.max(1000, Number(option('timeout', '12000')) || 12000);
const origin = option('origin', 'https://atelier-graphics.vercel.app');

class VerifyError extends Error {
  constructor(message, { hint = '', details = '' } = {}) {
    super(message);
    this.hint = hint;
    this.details = details;
  }
}

const trace = (label, text) => {
  if (verbose) console.log(`      ${new Date().toISOString().slice(11, 19)} ${label} ${text}`);
};

/* Entrada: URL del relay y credenciales. */

function readBaseUrl() {
  const raw = option('url', process.env.ATELIER_RELAY_URL || '');
  if (!raw) {
    throw new VerifyError('Falta --url del relay desplegado', {
      hint: 'Ejemplo: node scripts/verify-relay.mjs --url https://relay.tudominio.com',
    });
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new VerifyError(`La URL no es válida: ${raw}`, {
      hint: 'Tiene que ser una URL absoluta, por ejemplo https://relay.tudominio.com',
    });
  }
  const loopback = /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new VerifyError(`El relay debe usar HTTPS (${url.origin})`, {
      hint: 'Una dirección http:// remota manda la contraseña en claro. Usá https:// o http://127.0.0.1 para pruebas locales.',
    });
  }
  if (url.pathname !== '/') {
    throw new VerifyError('La URL debe ser solo el origen del relay', {
      hint: `Usá ${url.origin} y dejá que el script agregue /healthz, /api y /relay.`,
    });
  }
  return url.origin;
}

/** Credenciales: existentes, o una cuenta de verificación nueva. */
function readCredentials() {
  const email = option('email').trim();
  const password = option('password');
  if (email && !password) {
    throw new VerifyError('Pasaste --email sin --password', {
      hint: 'Para usar una cuenta existente hacen falta las dos.',
    });
  }
  if (email) return { email, password, generated: false };
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return { email: `verificacion-${id}@atelier.test`, password: `Verif-${id}-segura`, generated: true };
}

/* HTTP de la API de cuentas. */

async function api(pathname, { method = 'GET', body, token } = {}) {
  const url = `${base}${pathname}`;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
      redirect: 'manual',
    });
  } catch (error) {
    const cause = error?.cause?.code || error?.code || error?.name || 'sin detalle';
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    throw new VerifyError(`No se pudo conectar con ${url}`, {
      details: `Causa: ${cause}`,
      hint: timedOut
        ? `El servidor no respondió en ${timeout} ms. Revisá que el relay esté corriendo y el proxy escuchando.`
        : `Revisá DNS, certificado TLS y que el proxy enrute /healthz y /api. Probá: curl -v ${base}/healthz`,
    });
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* respuesta sin JSON */
  }
  trace('←', `${method} ${pathname} → ${response.status}`);
  return { status: response.status, data };
}

/* WebSocket del relay. */

const CLOSE_HINTS = {
  1000: 'El relay cerró normalmente.',
  1003: 'El relay rechazó el mensaje (JSON o tamaño inválido).',
  1008: 'Credencial rechazada o sala ocupada; revisá el token/cuenta.',
  1013: 'La PC no está conectada en esa sala.',
};

/**
 * Un socket con cola de mensajes y esperas por tipo. Un `error` del relay o un
 * cierre antes de lo esperado corta la espera con su motivo.
 */
function openPeer(url, { headers = {}, label = 'socket', browserOrigin = '' } = {}) {
  return new Promise((resolveOpen, rejectOpen) => {
    let ws;
    try {
      ws = new WebSocket(url, {
        headers,
        // El Studio es un cliente nativo: no manda Origin. Field sí, porque es
        // un navegador; así el paso 7 comprueba el origen permitido de verdad.
        ...(browserOrigin ? { origin: browserOrigin } : {}),
        handshakeTimeout: timeout,
        maxPayload: 256 * 1024,
      });
    } catch (error) {
      rejectOpen(
        new VerifyError(`${label}: no se pudo abrir ${url}`, {
          details: String(error?.message || error),
          hint: 'Revisá que la URL sea wss:// y que el proxy permita Upgrade.',
        }),
      );
      return;
    }

    const queue = [];
    const waiters = new Set();
    let ready = false;
    let closed = null;
    let protocolError = null;

    const rejectWaiters = (error) => {
      for (const waiter of [...waiters]) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.reject(error);
      }
    };
    // Antes de abrir rechaza la apertura; después, la espera en curso.
    const fail = (error) => (ready ? rejectWaiters(error) : rejectOpen(error));

    const closeError = (code, reason) =>
      new VerifyError(`${label}: la conexión se cerró antes de completar el paso`, {
        details: `Cierre ${code}${reason ? ` (${reason})` : ''}`,
        hint: CLOSE_HINTS[code] || 'El relay cerró la conexión; revisá sus registros (docker compose logs relay).',
      });

    const settle = (message) => {
      if (message?.type === 'error') {
        protocolError = new VerifyError(`${label}: el relay rechazó la operación`, {
            details: `Mensaje del relay: ${message.message || '(sin texto)'}`,
            hint: /cuenta|cuenta inválida/i.test(message.message || '')
              ? 'El token no es válido o venció. Volvé a iniciar sesión en Studio/Field.'
              : /no está conectada|host ausente/i.test(message.message || '')
                ? 'El Studio no aparece registrado en el relay. Revisá el paso 5 y la conexión saliente de la PC.'
                : 'Revisá los pasos anteriores; el relay cortó por un error de protocolo.',
        });
        rejectWaiters(protocolError);
        return;
      }
      const waiter = [...waiters].find((item) => item.type === message?.type);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(message);
      } else if (queue.length < 50) {
        // Un mensaje que llega antes de que alguien lo espere (por ejemplo
        // `phone-joined`) no se pierde: queda para el paso siguiente.
        queue.push(message);
      }
    };

    ws.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      trace(label, `← ${message.type || 'mensaje'}${message.channel ? ` ${message.channel}` : ''}`);
      settle(message);
    });

    ws.on('unexpected-response', (_request, response) => {
      const status = response.statusCode;
      response.resume?.();
      try {
        ws.terminate();
      } catch {
        /* ya cerrado */
      }
      fail(
        new VerifyError(`${label}: el relay rechazó el WebSocket (HTTP ${status})`, {
          hint:
            status === 403
              ? `Origen no permitido: agregá ${origin} a PHONE_ALLOWED_ORIGINS (o pasá --origin con el dominio real de Field).`
              : status === 404
                ? 'El proxy no enruta /relay hacia el relay.'
                : 'Revisá el proxy TLS y la ruta /relay.',
        }),
      );
    });

    ws.on('error', (error) => {
      fail(
        new VerifyError(`${label}: error de conexión`, {
          details: String(error?.message || error),
          hint: 'Puede ser TLS, DNS, firewall o un proxy que no permite WebSockets.',
        }),
      );
    });

    ws.on('close', (code, reason) => {
      closed = { code, reason: String(reason || '') };
      if (ready) rejectWaiters(closeError(code, reason));
      else rejectOpen(closeError(code, reason));
    });

    ws.once('open', () => {
      ready = true;
      resolveOpen({
        send(payload) {
          trace(label, `→ ${payload.type}${payload.channel ? ` ${payload.channel}` : ''}`);
          ws.send(JSON.stringify({ v: 1, ...payload }));
        },
        /** Espera un mensaje por tipo. Falla si el relay manda `error` o cierra. */
        waitFor(type) {
          // Un error que llegó antes de que alguien lo esperara no se pierde.
          if (protocolError) return Promise.reject(protocolError);
          const index = queue.findIndex((message) => message.type === type);
          if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
          if (closed) return Promise.reject(closeError(closed.code, closed.reason));
          return new Promise((resolve, reject) => {
            const waiter = { type, resolve, reject, timer: null };
            waiter.timer = setTimeout(() => {
              waiters.delete(waiter);
              reject(
                new VerifyError(`${label}: no llegó "${type}" en ${timeout} ms`, {
                  details: queue.length
                    ? `Mensajes recibidos: ${queue.map((message) => message.type).join(', ')}`
                    : 'No llegó ningún mensaje antes del tiempo límite.',
                  hint:
                    type === 'welcome'
                      ? 'El relay no entregó el frame al teléfono. Revisá que el host haya abierto el canal (channel-ready) y los registros del relay.'
                      : 'El relay no respondió lo esperado. Revisá sus registros y que la versión desplegada sea la del repo.',
                }),
              );
            }, timeout);
            waiters.add(waiter);
          });
        },
        close() {
          try {
            ws.close(1000, 'fin de la verificación');
          } catch {
            /* ya cerrado */
          }
        },
      });
    });
  });
}

/* Pasos. */

const STEPS = [
  'Salud del relay',
  'Alta de cuenta',
  'Inicio de sesión',
  'Sala privada de la cuenta',
  'Studio registrado como host (WSS)',
  'El relay ve el Studio en línea',
  'Field entra a la sala (join por WSS)',
  'Field recibe el welcome de Studio',
];

const state = { token: '', account: null, ws: '', host: null, phone: null };
const peers = [];

let current = 0;
async function step(run) {
  const title = STEPS[current];
  current += 1;
  const started = Date.now();
  process.stdout.write(`[${current}/${STEPS.length}] ${title} … `);
  try {
    const detail = await run();
    console.log(`OK${detail ? ` — ${detail}` : ''} (${Date.now() - started} ms)`);
  } catch (error) {
    console.log('FALLÓ');
    const failure = error instanceof VerifyError ? error : new VerifyError(String(error?.message || error));
    console.log('');
    console.log(`✖ Falló el paso ${current} de ${STEPS.length}: ${title}`);
    console.log(`  Motivo: ${failure.message}`);
    if (failure.details) console.log(`  Detalle: ${failure.details}`);
    if (failure.hint) console.log(`  Pista: ${failure.hint}`);
    console.log(`  Relay: ${base}`);
    console.log('  Guía: docs/cuentas-y-remoto.md');
    failure.reported = true;
    throw failure;
  }
}

let base = '';
let credentials = null;

async function main() {
  console.log(`Verificando ${base} (origen Field: ${origin})`);
  console.log('');

  await step(async () => {
    const { status, data } = await api('/healthz');
    if (status !== 200) {
      throw new VerifyError(`/healthz respondió HTTP ${status}`, {
        details: data ? JSON.stringify(data) : '',
        hint:
          status === 404
            ? 'El proxy no enruta /healthz. Revisá deploy/relay/Caddyfile.'
            : 'El relay está desplegado pero no sano; revisá docker compose logs relay.',
      });
    }
    if (!data || data.ok !== true) {
      throw new VerifyError('/healthz no confirmó ok', {
        details: data ? JSON.stringify(data) : 'respuesta vacía',
        hint: 'El servicio no está listo o la URL apunta a otro sitio (¿la página de Vercel?).',
      });
    }
    if (Number(data.v) !== 1) {
      throw new VerifyError(`El relay habla el protocolo v${data.v ?? '?'} y el cliente espera v1`, {
        hint: 'Actualizá el relay desplegado con la versión del repo.',
      });
    }
    return data.rooms != null ? `${data.rooms} sala(s) activa(s)` : '';
  });

  await step(async () => {
    const result = await api('/api/accounts/register', {
      method: 'POST',
      body: { email: credentials.email, password: credentials.password, name: 'Verificación Atelier' },
    });
    if (result.status === 200 && result.data?.ok) return `cuenta creada: ${credentials.email}`;
    const message = result.data?.error || `HTTP ${result.status}`;
    if (/ya tiene una cuenta/i.test(message)) return 'la cuenta ya existía; se omite el alta';
    if (result.status === 403) {
      throw new VerifyError('El relay rechazó el alta: cupo de cuentas alcanzado', {
        hint: 'El relay tiene --max-accounts lleno. Liberá cuentas o subí el cupo.',
      });
    }
    if (result.status === 429) {
      throw new VerifyError('Demasiados intentos desde tu IP', {
        hint: 'Esperá 10 minutos o probá desde otra red.',
      });
    }
    if (result.status === 404) {
      throw new VerifyError('La API de cuentas no existe en el relay', {
        hint: 'El proxy no enruta /api o el relay desplegado es anterior a las cuentas. Actualizá y volvé a desplegar.',
      });
    }
    throw new VerifyError(`El alta falló: ${message}`, {
      hint: 'Revisá el cuerpo del error; si es de validación, probá con otro correo/contraseña.',
    });
  });

  await step(async () => {
    const result = await api('/api/accounts/login', {
      method: 'POST',
      body: { email: credentials.email, password: credentials.password },
    });
    if (result.status !== 200 || !result.data?.ok || !result.data.token) {
      throw new VerifyError(`El login respondió HTTP ${result.status}: ${result.data?.error || 'sin token'}`, {
        hint: 'Si usaste --email/--password, verificá que sean de una cuenta existente en este relay.',
      });
    }
    state.token = result.data.token;
    state.account = result.data.account || null;
    if (!state.account?.id) {
      throw new VerifyError('El login no devolvió una cuenta con id', {
        hint: 'El relay desplegado no es compatible con esta versión del cliente.',
      });
    }
    return `${state.account.email} (${state.account.id})`;
  });

  await step(async () => {
    const me = await api('/api/accounts/me', { token: state.token });
    if (me.status !== 200 || me.data?.account?.id !== state.account.id) {
      throw new VerifyError(`/api/accounts/me respondió HTTP ${me.status}`, {
        hint: 'El token no sirve para leer la cuenta; revisá que el relay use el mismo secreto de firma.',
      });
    }
    const studio = await api('/api/studio', { token: state.token });
    if (studio.status !== 200 || !studio.data?.ok) {
      throw new VerifyError(`/api/studio respondió HTTP ${studio.status}`, {
        hint: 'La sesión no es válida para el relay. Volvé a iniciar sesión.',
      });
    }
    const expectedRoom = `acc:${state.account.id}`;
    if (studio.data.room !== expectedRoom) {
      throw new VerifyError(`El relay devolvió la sala "${studio.data.room}" en lugar de "${expectedRoom}"`, {
        hint: 'El relay desplegado no calcula la sala a partir de la cuenta. Actualizalo.',
      });
    }
    if (studio.data.online === true) {
      throw new VerifyError('Ya hay un Studio conectado con esta cuenta', {
        hint: 'El relay admite un host por sala. Cerrá ese Studio o usá otra cuenta (--email/--password).',
      });
    }
    const ws = option('ws-url') || String(studio.data.ws || '');
    if (!/^wss?:\/\//i.test(ws)) {
      throw new VerifyError(`El relay devolvió una URL de WebSocket inválida: "${ws || '(vacía)'}"`, {
        hint: 'Configurá --public-url / PHONE_PUBLIC_HOST con el dominio real del relay.',
      });
    }
    if (base.startsWith('https:') && new URL(ws).protocol !== 'wss:') {
      throw new VerifyError(`El relay devolvió "${ws}" (sin TLS) para un despliegue HTTPS`, {
        hint: 'Field bloquearía ws:// desde una página HTTPS. Revisá PHONE_PUBLIC_HOST / --public-url y que el proxy use TLS.',
      });
    }
    state.ws = ws;
    return `sala ${expectedRoom} · ${ws}`;
  });

  await step(async () => {
    state.host = await openPeer(state.ws, {
      label: 'studio',
      headers: { authorization: `Bearer ${state.token}` },
    });
    peers.push(state.host);
    state.host.send({ type: 'register', role: 'host' });
    const registered = await state.host.waitFor('registered');
    if (registered.room !== `acc:${state.account.id}`) {
      throw new VerifyError(`El relay registró la PC en la sala "${registered.room}"`, {
        hint: 'El registro por cuenta debe asignar acc:<id>. Revisá que el relay validó el token.',
      });
    }
    if (registered.account && registered.account !== state.account.id) {
      throw new VerifyError(`El relay asoció la PC a otra cuenta (${registered.account})`, {
        hint: 'Token de otra cuenta o relay con estado inconsistente.',
      });
    }
    return `sala ${registered.room}`;
  });

  await step(async () => {
    const studio = await api('/api/studio', { token: state.token });
    if (studio.data?.online !== true) {
      throw new VerifyError('El relay todavía no ve el Studio en línea', {
        hint: 'El registro WSS del paso 5 se aceptó pero no quedó en la sala. Revisá los registros del relay.',
      });
    }
    return `teléfonos: ${studio.data.phones ?? 0}`;
  });

  await step(async () => {
    state.phone = await openPeer(state.ws, { label: 'field', browserOrigin: origin });
    peers.push(state.phone);
    state.phone.send({ type: 'join', token: state.token });
    const joined = await state.phone.waitFor('joined');
    if (joined.room !== `acc:${state.account.id}`) {
      throw new VerifyError(`Field entró a la sala "${joined.room}"`, {
        hint: 'El relay no asignó la sala de la cuenta al join.',
      });
    }
    return joined.channel || 'canal asignado';
  });

  await step(async () => {
    const { host, phone } = state;

    // El relay avisa al host cuando entra un teléfono. Se abre el canal antes
    // de que el teléfono mande el hello: si no, el frame queda en cola.
    const channel = (await host.waitFor('phone-joined')).channel;
    host.send({ type: 'channel-ready', channel });

    phone.send({
      type: 'hello',
      account: state.account.id,
      device: { name: 'Verificación Atelier', platform: 'script', app: 'verify-relay/1.0' },
    });

    const frame = await host.waitFor('frame');
    if (frame.channel !== channel) {
      throw new VerifyError('El frame llegó por otro canal', {
        details: `esperado ${channel}, recibido ${frame.channel}`,
        hint: 'El relay mezcló canales; revisá la versión desplegada.',
      });
    }
    let hello;
    try {
      hello = JSON.parse(String(frame.data));
    } catch {
      throw new VerifyError('El hello del teléfono no llegó como JSON', {
        hint: 'El relay alteró el frame. Debe reenviarlo tal cual.',
      });
    }
    if (hello.type !== 'hello' || hello.account !== state.account.id) {
      throw new VerifyError('El hello recibido no es el de la cuenta', {
        details: JSON.stringify(hello),
        hint: 'El relay entregó otro frame o modificó el contenido.',
      });
    }

    // Studio responde como en la app: welcome por el mismo canal.
    host.send({
      type: 'frame',
      channel,
      data: JSON.stringify({
        v: 1,
        type: 'welcome',
        linkId: 'verificacion',
        sessionId: 'se-verificacion',
        token: 'token-de-verificacion',
        label: 'Verificación Atelier',
      }),
    });

    const received = await phone.waitFor('welcome');
    if (!received.sessionId || !received.token) {
      throw new VerifyError('El welcome llegó incompleto', {
        hint: 'El relay truncó el frame; revisá MAX_FRAME_BYTES y el proxy.',
      });
    }
    return `sesión ${received.sessionId} · canal ${channel}`;
  });

  console.log('');
  console.log(`✔ Verificación completa: ${STEPS.length}/${STEPS.length} pasos OK`);
  console.log(`  Relay: ${base}`);
  console.log(`  Cuenta: ${credentials.email}${credentials.generated ? ' (creada para esta verificación)' : ''}`);
  console.log('  El tramo de video (WebRTC/TURN) no se prueba acá: requiere un teléfono real.');
}

try {
  base = readBaseUrl();
  credentials = readCredentials();
  await main();
} catch (error) {
  console.log('');
  if (error?.reported) {
    console.log('La verificación se detuvo en el primer fallo.');
  } else {
    // Error de configuración (--url, --email): no hay paso que numerar.
    const failure = error instanceof VerifyError ? error : new VerifyError(String(error?.message || error));
    console.log(`✖ ${failure.message}`);
    if (failure.details) console.log(`  Detalle: ${failure.details}`);
    if (failure.hint) console.log(`  Pista: ${failure.hint}`);
  }
  process.exitCode = 1;
} finally {
  for (const peer of peers) peer.close();
}
// Se da un instante al cierre de los sockets y se termina con código claro.
setTimeout(() => process.exit(process.exitCode ?? 0), 150);
