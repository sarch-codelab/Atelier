/**
 * ATELIER PHONE — cliente de referencia servido por ATELIER.
 *
 * Esta página es la implementación mínima del contrato (`docs/atelier-phone.md`).
 * Se sirve desde el mismo servidor de señalización (HTTPS/WSS o LAN), así que
 * funciona en Safari (iOS 15+) y Chrome/Android sin instalar nada.
 *
 * En producción, Atelier Phone (la app de Vercel) debe implementar el mismo
 * contrato y usar un servicio de señalización accesible por internet.
 */

export function phonePageHtml() {
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="theme-color" content="#0b0d10" />
<title>ATELIER Phone</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  body { margin:0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background:#080b0f; color:#e9eff7; padding:18px 16px 40px; }
  header { display:flex; align-items:center; gap:10px; margin-bottom:16px; }
  .mark { width:30px; height:30px; border-radius:7px; background:linear-gradient(140deg,#ffb06a,#ff6a2a); color:#1a0f04; display:grid; place-items:center; font-weight:800; }
  h1 { font-size:14px; letter-spacing:.14em; margin:0; }
  .sub { font-size:10px; color:#8494a6; letter-spacing:.08em; text-transform:uppercase; }
  .card { background:#0e141b; border:1px solid #212b37; border-radius:12px; padding:14px; margin-bottom:12px; }
  label { display:block; font-size:11px; letter-spacing:.08em; text-transform:uppercase; color:#8494a6; margin-bottom:6px; }
  input { width:100%; font-size:20px; letter-spacing:.22em; text-align:center; text-transform:uppercase; background:#070b10; border:1px solid #263140; border-radius:9px; padding:13px 10px; color:#fff; font-family:ui-monospace, Consolas, monospace; }
  button { width:100%; font:inherit; font-weight:700; border:0; border-radius:10px; padding:15px; background:#1f2c3b; color:#e9eff7; margin-top:10px; }
  button.primary { background:linear-gradient(180deg,#ff9a52,#f2731f); color:#1c1005; }
  button.danger { background:rgba(255,59,48,.15); color:#ffb4a8; border:1px solid rgba(255,59,48,.4); }
  button:disabled { opacity:.45; }
  .state { display:flex; align-items:center; gap:8px; font-size:13px; font-weight:700; letter-spacing:.08em; }
  .dot { width:9px; height:9px; border-radius:50%; background:#4b5b6b; }
  .dot.ok { background:#37d39b; box-shadow:0 0 10px #37d39b; }
  .dot.wait { background:#ffc247; animation:pulse 1.2s infinite; }
  .dot.bad { background:#ff3b30; box-shadow:0 0 10px #ff3b30; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.35} }
  .tally { border-radius:12px; padding:20px 14px; text-align:center; font-weight:800; letter-spacing:.16em; font-size:20px; background:#101720; border:1px solid #212b37; margin-bottom:12px; }
  .tally.on { background:#c8102e; border-color:#ff5c5c; box-shadow:0 0 26px rgba(255,59,48,.45); color:#fff; }
  .tally.pvw { background:#16345c; border-color:#3d8bff; color:#cfe4ff; }
  .tally small { display:block; font-size:10px; letter-spacing:.14em; margin-top:6px; font-weight:600; opacity:.82; }
  .metrics { display:grid; grid-template-columns:1fr 1fr; gap:8px; font-size:11px; color:#8494a6; }
  .metrics strong { display:block; color:#e9eff7; font-size:15px; font-variant-numeric:tabular-nums; }
  .msg { font-size:12px; margin-top:8px; min-height:16px; }
  .msg.err { color:#ffb4a8; }
  .msg.ok { color:#9bf0cd; }
  .preview { width:100%; border-radius:10px; background:#000; aspect-ratio:16/9; object-fit:contain; margin-bottom:10px; }
  .hint { font-size:11px; color:#8494a6; line-height:1.5; }
  .hidden { display:none !important; }
</style>
</head>
<body>
<header>
  <div class="mark">A</div>
  <div><h1>ATELIER PHONE</h1><div class="sub" id="sub">Cámara y micrófono para el aire</div></div>
</header>

<div id="pairStep">
  <div class="card">
    <label for="code">Código de vinculación</label>
    <input id="code" inputmode="text" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="ABCD-EFGH" />
    <button class="primary" id="pairBtn">Conectar con ATELIER</button>
    <div class="msg" id="pairMsg"></div>
    <p class="hint">Abrí esta página con el QR que muestra ATELIER en la PC. El código vence a los 5 minutos y se usa una sola vez.</p>
    <p class="hint" id="wsHint"></p>
  </div>
</div>

<div id="liveStep" class="hidden">
  <div class="tally" id="tally">EN ESPERA<small>ATELIER</small></div>
  <video class="preview" id="localPreview" autoplay playsinline muted></video>
  <div class="card">
    <div class="state"><span class="dot wait" id="stateDot"></span><span id="stateText">Esperando…</span></div>
    <div class="msg" id="liveMsg"></div>
    <button class="primary" id="camBtn">Activar cámara y micrófono</button>
    <button class="danger" id="byeBtn">Desconectar</button>
  </div>
  <div class="card metrics">
    <div>Estado de red<strong id="mNet">—</strong></div>
    <div>Latencia<strong id="mRtt">—</strong></div>
    <div>FPS enviados<strong id="mFps">—</strong></div>
    <div>Bitrate<strong id="mBitrate">—</strong></div>
    <div>Pérdida<strong id="mLoss">—</strong></div>
    <div>Resolución<strong id="mRes">—</strong></div>
  </div>
  <p class="hint">Los valores vienen del WebRTC de este teléfono (getStats). Si algo no existe, se muestra «—».</p>
</div>

<script>
(function () {
  'use strict';
  // Códigos de cierre que significan "esta sesión no vuelve" (CLOSE en
  // server.mjs). Reintentar con resume después de uno de estos era el bucle
  // infinito: el servidor responde resume_failed y el teléfono vuelve a
  // intentar. 4403 = EXPIRED (venció la sesión), 4404 = RESUME_FAILED,
  // 4410 = REPLACED (otro teléfono tomó el enlace).
  //
  // No están aquí: 4409 CAPACITY (el enlace sigue vivo, solo no hay cupo para
  // otra sesión) ni 4412 SLOW (insistencia; reconectar más tarde es válido).
  var SESSION_DEAD = {
    4401: 'No vinculado',
    4403: 'Sesión vencida',
    4404: 'Sesión vencida',
    4410: 'Otra sesión tomó el enlace',
  };
  var MAX_RETRIES = 5;
  var $ = function (id) { return document.getElementById(id); };
  var state = {
    ws: null, pc: null, local: null, linkId: null, sessionId: null, token: null,
    wsUrl: '', code: '', room: '', pcId: '', pendingPcId: '', lastPingId: 0, pingAt: 0,
    lastOfferAt: 0, offerCount: 0, retry: 0, retryTimer: 0, closedByUser: false,
    candidates: [], ice: [], statsTimer: 0, lastSent: { frames: 0, bytes: 0, at: 0 },
  };
  document.documentElement.style.setProperty('--dummy', '0');

  function currentWs() {
    var p = new URLSearchParams(location.search);
    var qs = p.get('ws');
    if (qs && /^wss?:\\/\\//i.test(qs)) return qs;
    var fromHash = location.hash.match(/[#&]ws=([^&]+)/);
    if (fromHash) { try { return decodeURIComponent(fromHash[1]); } catch (e) {} }
    var fromToken = tokenField('ws');
    if (/^wss?:\\/\\//i.test(fromToken)) return fromToken;
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + location.host + '/signal';
  }
  function currentCode() {
    var p = new URLSearchParams(location.search);
    var c = p.get('c') || (location.hash.match(/[#&]c=([A-Za-z0-9]+)/) || [])[1] || tokenField('code');
    return c.replace(/[\\s\\-]/g, '').toUpperCase();
  }

  /**
   * El QR trae un token en el hash pt=: base64url de {v, ws, code, label, room}.
   *
   * Antes el teléfono **no lo leía**. El enlace del QR funcionaba de casualidad
   * porque ws y code también viajaban en la query, pero room se perdía: el
   * hello caía en la sala por defecto mientras la PC esperaba en la suya. Con
   * una sola instalación no se notaba; con dos, el teléfono entraba a la sala
   * equivocada (o a ninguna).
   *
   * atob está en todas partes y no agrega dependencias. El token es de
   * lectura: si está roto, se sigue con la query como antes.
   */
  function pairingToken() {
    var match = location.hash.match(/[#&]pt=([A-Za-z0-9_-]+)/);
    if (!match) return null;
    var b64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    try {
      var json = decodeURIComponent(escape(atob(b64)));
      var data = JSON.parse(json);
      return data && typeof data === 'object' ? data : null;
    } catch (e) { return null; }
  }

  /** Sala del QR. Vacía si el enlace es anterior a que existiera la sala. */
  function currentRoom() {
    var token = pairingToken();
    var fromToken = token && typeof token.room === 'string' ? token.room : '';
    if (fromToken) return fromToken.trim().slice(0, 64);
    var p = new URLSearchParams(location.search);
    var qs = (p.get('room') || '').trim();
    if (qs) return qs.slice(0, 64);
    return (location.hash.match(/[#&]room=([^&]+)/) || [])[1] || '';
  }

  /** El token también puede traer ws y code; la query manda si existe. */
  function tokenField(name) {
    var token = pairingToken();
    var value = token && typeof token[name] === 'string' ? token[name] : '';
    return value;
  }

  function netLabel() {
    var c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!c) return '—';
    return (c.effectiveType || c.type || '—').toUpperCase();
  }
  function say(el, text, kind) {
    var node = $(el);
    if (!node) return;
    node.textContent = text || '';
    node.className = 'msg' + (kind ? ' ' + kind : '');
  }
  /**
   * Diagnóstico del navegador para esta página.
   *
   * Dos bloqueos reales, y el segundo es el que arruina el respaldo en iPhone:
   *  1. desde una página HTTPS no se puede abrir un ws:// (contenido mixto);
   *  2. el navegador solo da cámara en contexto seguro. En iOS, un http:// de
   *     una IP de LAN no lo es: la API de cámara ni existe.
   *
   * Se avisa al usuario con un mensaje concreto en vez de dejarlo en
   * «No vinculado» sin saber por qué.
   */
  function environmentIssue() {
    var secure = window.isSecureContext === true;
    var hasDevices = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    if (!secure || !hasDevices) {
      return {
        code: 'insecure',
        title: 'Este navegador no va a dar cámara acá',
        text:
          'Abrí ATELIER desde la app del teléfono (HTTPS). Por una dirección de red local el navegador bloquea la cámara, y en iPhone ni siquiera la ofrece.',
      };
    }
    return null;
  }

  function mixedContentIssue(url) {
    if (window.location.protocol !== 'https:') return null;
    if (!/^ws:\\/\\//i.test(String(url || ''))) return null;
    return {
      code: 'mixed-content',
      title: 'Señalización bloqueada',
      text:
        'Esta página es segura (HTTPS) y la PC pide una conexión sin cifrar (ws://). El navegador no la permite. Abrí la página del teléfono desde la PC por HTTPS, o usá el enlace de ATELIER.',
    };
  }

  function showBlocked(issue) {
    setState('bad', issue.title);
    say('pairMsg', issue.text, 'err');
    showPair();
    var button = $('connectBtn');
    if (button) button.disabled = true;
  }

  function setState(kind, text) {
    $('stateDot').className = 'dot ' + kind;
    $('stateText').textContent = text;
  }
  function tally(onAir, scene) {
    var node = $('tally');
    node.className = 'tally' + (onAir ? ' on' : '');
    node.innerHTML = (onAir ? 'EN EL AIRE' : 'EN ESPERA') + '<small>' + (onAir ? String(scene || 'PROGRAMA').toUpperCase() : 'ATELIER') + '</small>';
  }
  function metric(id, value) { $(id).textContent = value; }

  function showLive() {
    $('pairStep').classList.add('hidden');
    $('liveStep').classList.remove('hidden');
  }
  function showPair() {
    $('pairStep').classList.remove('hidden');
    $('liveStep').classList.add('hidden');
  }

  function send(payload) {
    if (!state.ws || state.ws.readyState !== 1) return false;
    payload.v = 1;
    try { state.ws.send(JSON.stringify(payload)); return true; } catch (e) { return false; }
  }

  function wsUrlWithSession() {
    return state.wsUrl.split('#')[0];
  }

  function connect(hello) {
    clearTimeout(state.retryTimer);
    state.closedByUser = false;
    var url = wsUrlWithSession();
    // Antes de intentar: si el navegador va a bloquear, decirlo claro.
    var blocked = environmentIssue() || mixedContentIssue(url);
    if (blocked) {
      showBlocked(blocked);
      return;
    }
    var ws;
    try { ws = new WebSocket(url); } catch (e) {
      setState('bad', 'No se pudo abrir la señalización');
      return;
    }
    state.ws = ws;
    setState('wait', 'Conectando con ATELIER…');
    ws.onopen = function () {
      state.retry = 0;
      send(hello);
    };
    ws.onmessage = function (event) {
      var msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      onMessage(msg);
    };
    ws.onclose = function (event) {
      if (state.closedByUser) { setState('bad', 'Desconectado'); return; }
      // Se cayó antes de tener sesión: no hay nada que reanudar. Antes se
      // reintentaba con un resume vacío en bucle infinito, y el servidor
      // respondía resume_failed para siempre sin que nadie se enterara.
      if (!state.sessionId) {
        setState('bad', 'No vinculado');
        say('pairMsg', event.reason || 'No se pudo vincular', 'err');
        showPair();
        return;
      }
      // La sesión ya no sirve: reintentar no la va a revivir. Se deja de
      // reintentar, se limpia y se pide un código nuevo. Los códigos de cierre
      // son los de CLOSE en server.mjs.
      if (SESSION_DEAD[event.code]) {
        state.sessionId = null; state.token = null;
        setState('bad', SESSION_DEAD[event.code]);
        say('liveMsg', event.reason || 'La sesión venció', 'err');
        showPair();
        return;
      }
      setState('wait', 'Reconectando…');
      state.retry += 1;
      // Tope de reintentos: si el servicio no vuelve, insistir cada ocho
      // segundos toda la tarde no arregla nada y gasta batería. Se avisa y se
      // ofrece el botón de reconectar.
      if (state.retry > MAX_RETRIES) {
        setState('bad', 'Sin conexión');
        say('liveMsg', 'No se pudo reconectar. Revisá la red y tocá Reintentar.', 'err');
        return;
      }
      var delay = Math.min(8000, 800 * state.retry);
      state.retryTimer = setTimeout(function () {
        var again = { v: 1, type: 'hello', resume: state.sessionId + '.' + state.token, device: device() };
        if (state.room) again.room = state.room;
        connect(again);
      }, delay);
    };
  }

  function device() {
    return {
      name: /iphone|ipad/i.test(navigator.userAgent) ? 'iPhone' : /android/i.test(navigator.userAgent) ? 'Android' : 'Teléfono',
      platform: navigator.platform || '',
      app: 'atelier-phone-ref',
    };
  }

  function onMessage(msg) {
    if (!msg || msg.v !== 1) return;
    if (msg.type === 'welcome') {
      state.linkId = msg.linkId; state.sessionId = msg.sessionId; state.token = msg.token;
      state.ice = Array.isArray(msg.iceServers) ? msg.iceServers : [];
      showLive();
      setState('wait', 'Vinculado. Activá la cámara.');
      say('liveMsg', 'ATELIER te vinculó. Tocá «Activar cámara y micrófono».', 'ok');
      tally(false, '');
      return;
    }
    if (msg.type === 'offer') {
      if (state.pendingPcId && state.pendingPcId !== msg.pcId) return;
      if (Date.now() - state.lastOfferAt < 1500 && state.pc && state.pc.signalingState === 'stable') return;
      state.lastOfferAt = Date.now();
      state.offerCount += 1;
      answer(msg);
      return;
    }
    if (msg.type === 'candidate') {
      if (!state.pc || (state.pendingPcId && state.pendingPcId !== msg.pcId)) return;
      try { Promise.resolve(state.pc.addIceCandidate(msg.candidate || {})).catch(function () {}); } catch (e) {}
      return;
    }
    if (msg.type === 'pgm') {
      tally(!!msg.onAir, msg.scene);
      setState(!!msg.onAir ? 'ok' : 'wait', msg.onAir ? 'EN EL AIRE' : 'En espera');
      return;
    }
    if (msg.type === 'restart') {
      setState('wait', 'ATELIER pidió reconectar');
      requestRestart();
      return;
    }
    if (msg.type === 'close') {
      say('liveMsg', msg.reason || 'ATELIER cerró la sesión', 'err');
      state.closedByUser = true;
      if (state.ws) try { state.ws.close(1000, 'close'); } catch (e) {}
      setState('bad', 'Desconectado por ATELIER');
      state.sessionId = null;
      showPair();
      return;
    }
    if (msg.type === 'error') {
      say('liveMsg', msg.message || 'Error de ATELIER', 'err');
      setState('bad', msg.code === 'resume_failed' ? 'Sesión vencida' : 'Error');
      if (msg.code === 'resume_failed') {
        state.sessionId = null; showPair();
      }
      return;
    }
    if (msg.type === 'pong' && msg.id === state.lastPingId) {
      var rtt = Date.now() - state.pingAt;
      metric('mRtt', rtt + ' ms');
    }
  }

  function newPc() {
    var config = { iceServers: state.ice.length ? state.ice : [{ urls: 'stun:stun.l.google.com:19302' }] };
    var pc = new RTCPeerConnection(config);
    pc.onicecandidate = function (event) {
      if (!event.candidate || !state.pcId) return;
      send({ type: 'signal', kind: 'candidate', pcId: state.pcId, candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate });
    };
    pc.onconnectionstatechange = function () {
      var s = pc.connectionState;
      if (s === 'connected') { state.retry = 0; setState('ok', 'Conectado'); }
      else if (s === 'connecting') setState('wait', 'Conectando video…');
      else if (s === 'disconnected') setState('wait', 'Reconectando…');
      else if (s === 'failed') { setState('bad', 'Enlace caído'); try { pc.restartIce(); } catch (e) {} }
    };
    return pc;
  }

  async function attachMedia(pc) {
    if (!state.local) return false;
    state.local.getTracks().forEach(function (track) { pc.addTrack(track, state.local); });
    return true;
  }

  async function answer(offer) {
    if (state.pc && state.pc.signalingState !== 'stable') return;
    if (!state.local) {
      say('liveMsg', 'Activá primero la cámara y el micrófono', 'err');
      send({ type: 'signal', kind: 'restart', pcId: offer.pcId, reason: 'camara_inactiva' });
      return;
    }
    if (state.pc) { try { state.pc.close(); } catch (e) {} }
    state.pc = newPc();
    state.pcId = offer.pcId || 'pc-1';
    state.pendingPcId = state.pcId;
    attachMedia(state.pc);
    try {
      await state.pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      var answerDesc = await state.pc.createAnswer();
      await state.pc.setLocalDescription(answerDesc);
      send({ type: 'signal', kind: 'answer', pcId: state.pcId, sdp: answerDesc.sdp });
      setState('wait', 'Conectando video…');
      say('liveMsg', '', '');
      startStats();
    } catch (err) {
      say('liveMsg', 'WebRTC: ' + (err && err.message ? err.message : err), 'err');
    }
  }

  async function startCamera() {
    if (state.local) return true;
    var constraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
    };
    try {
      state.local = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      try { state.local = await navigator.mediaDevices.getUserMedia({ audio: true, video: true }); }
      catch (err2) {
        say('liveMsg', 'Permiso denegado o cámara ocupada: ' + (err2 && err2.message ? err2.message : err2), 'err');
        return false;
      }
    }
    $('localPreview').srcObject = state.local;
    $('camBtn').textContent = 'Cámara activa';
    $('camBtn').disabled = true;
    return true;
  }

  function replaceMedia() {
    if (!state.pc || !state.local) return;
    var senders = state.pc.getSenders();
    state.local.getTracks().forEach(function (track) {
      var sender = null;
      for (var i = 0; i < senders.length; i += 1) {
        if (senders[i].track && senders[i].track.kind === track.kind) { sender = senders[i]; break; }
      }
      if (sender) { sender.replaceTrack(track).catch(function () {}); }
      else { state.pc.addTrack(track, state.local); }
    });
  }

  /**
   * En el contrato el PC siempre es el oferente: el teléfono no crea ofertas.
   * Para renegociar (ICE fallido, cámara nueva) se le pide al PC que rehaga su
   * oferta. El PC mantiene el orden de renegociación.
   */
  function requestRestart() {
    send({ type: 'signal', kind: 'restart', pcId: state.pcId || 'pc-1', reason: 'telefono_reconecta' });
  }

  function startStats() {
    clearInterval(state.statsTimer);
    state.statsTimer = setInterval(function () { collectStats(); }, 2000);
  }

  function collectStats() {
    if (!state.pc) return;
    state.lastPingId = Date.now() % 1000000000;
    state.pingAt = Date.now();
    send({ type: 'ping', id: state.lastPingId });
    state.pc.getStats(null).then(function (report) {
      report.forEach(function (s) {
        if (s.type === 'outbound-rtp' && s.kind === 'video') {
          if (s.framesPerSecond != null) metric('mFps', String(Math.round(s.framesPerSecond)));
          if (s.frameWidth && s.frameHeight) metric('mRes', s.frameWidth + '×' + s.frameHeight);
          var now = s.timestamp || Date.now();
          if (state.lastSent.at && s.bytesSent != null) {
            var kbps = Math.round(((s.bytesSent - state.lastSent.bytes) * 8) / Math.max(1, now - state.lastSent.at));
            if (kbps >= 0) metric('mBitrate', kbps + ' kbps');
          }
          state.lastSent = { frames: s.framesSent || 0, bytes: s.bytesSent || 0, at: now };
          if (s.qualityLimitationReason && s.qualityLimitationReason !== 'none') {
            metric('mNet', s.qualityLimitationReason === 'bandwidth' ? 'ANCHO DE BANDA' : s.qualityLimitationReason.toUpperCase());
          } else {
            metric('mNet', netLabel());
          }
          var lost = 0, sent = s.packetsSent || 0;
          var total = sent + lost;
          metric('mLoss', total ? '0%' : '—');
        }
        if (s.type === 'remote-inbound-rtp' && s.kind === 'video') {
          if (s.packetsLost != null) {
            var sentCount = s.packetsSent || 0;
            var loss = sentCount > 0 ? Math.max(0, Math.round(((s.packetsLost || 0) * 1000) / sentCount) / 10) : null;
            metric('mLoss', loss == null ? '—' : loss + '%');
          }
          if (s.roundTripTime != null) metric('mRtt', Math.round(s.roundTripTime * 1000) + ' ms');
        }
        if (s.type === 'transport') {
          if (s.dtlsState && s.dtlsState !== 'connected') metric('mNet', s.dtlsState.toUpperCase());
        }
      });
    }).catch(function () {});
  }

  async function pair() {
    var code = ($('code').value || '').replace(/[\\s\\-]/g, '').toUpperCase();
    if (code.length !== 8) { say('pairMsg', 'El código tiene 8 caracteres', 'err'); return; }
    state.code = code;
    $('pairBtn').disabled = true;
    say('pairMsg', 'Pidiendo permiso de cámara…');
    var ok = await startCamera();
    if (!ok) { $('pairBtn').disabled = false; return; }
    state.wsUrl = currentWs();
    state.room = currentRoom();
    // La sala va en el primer hello. El servidor la usa cuando no hay ticket
    // de cuenta: sin ella, el teléfono cae en la sala por defecto y la PC no
    // lo ve. Los QR anteriores a la sala no la traen y el servidor resuelve
    // como siempre.
    var hello = { v: 1, type: 'hello', code: code, device: device() };
    if (state.room) hello.room = state.room;
    state.sessionId = null;
    connect(hello);
    showLive();
    setState('wait', 'Vinculando…');
  }

  function bye() {
    state.closedByUser = true;
    send({ type: 'bye', reason: 'operador telefono' });
    if (state.ws) try { state.ws.close(1000, 'bye'); } catch (e) {}
    if (state.pc) { try { state.pc.close(); } catch (e) {} state.pc = null; }
    if (state.local) { state.local.getTracks().forEach(function (t) { t.stop(); }); state.local = null; }
    $('localPreview').srcObject = null;
    $('camBtn').disabled = false;
    $('camBtn').textContent = 'Activar cámara y micrófono';
    state.sessionId = null; state.token = null;
    showPair();
    setState('bad', 'Desconectado');
    $('pairBtn').disabled = false;
    say('pairMsg', 'Desconectado. Podés vincularte otra vez con un código nuevo.', '');
  }

  if (window.isSecureContext === false) {
    say('pairMsg', 'Esta página necesita HTTPS o localhost para acceder a cámara y micrófono.', 'err');
  }
  var initialCode = currentCode();
  if (initialCode) $('code').value = initialCode;
  $('wsHint').textContent = 'Señalización: ' + currentWs();
  $('pairBtn').onclick = pair;
  $('camBtn').onclick = function () {
    if (!state.ws) { pair(); return; }
    startCamera().then(function (ok) {
      if (!ok) return;
      replaceMedia();
      // El PC es el oferente: se le pide una oferta nueva para que reciba la cámara.
      requestRestart();
    });
  };
  $('byeBtn').onclick = bye;
  // La pantalla se mantiene encendida mientras está vinculado (si el navegador lo permite).
  if ('wakeLock' in navigator) {
    try { navigator.wakeLock.request('screen').catch(function () {}); } catch (e) {}
  }
})();
</script>
</body>
</html>`;
}
