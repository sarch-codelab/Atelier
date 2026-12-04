'use strict';

function maskStreamUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return raw;
  let out = raw.replace(/\/[^/?#]+(?=[?#]|$)/, '/•••');
  out = out.replace(/([?&]streamid=)[^&#]*/i, '$1•••');
  return out;
}

function redactStreamText(text, url) {
  const raw = String(url || '').trim();
  if (!raw) return String(text || '');
  return String(text || '').split(raw).join(maskStreamUrl(raw));
}

function classifyStreamError(detail, url) {
  const text = String(detail || '').toLowerCase();
  if (/connection refused|could not connect|cannot open connection|network is unreachable|name or service not known|no route to host|timed ?out/i.test(text)) {
    return 'No se pudo conectar al servidor. Revisá la dirección y la red.';
  }
  if (/i\/o error|error opening output|broken pipe|connection reset/i.test(text)) {
    return 'El servidor cerró la conexión al publicar (clave o URL incorrecta, o red inestable).';
  }
  if (/tls|certificate|handshake/i.test(text)) {
    return 'Error de TLS al conectar (certificado o puerto incorrecto).';
  }
  const clean = String(detail || '').trim();
  return clean ? clean.slice(-240) : 'No se pudo conectar al destino';
}

/*
 * Solo estos avisos de ffmpeg justifican cortar el proceso antes de que salga
 * solo: fallas de conexion con el destino o de escritura del muxer. Cualquier
 * otra linea con la palabra "error" (por ejemplo "Error while decoding"
 * mientras se lee el WebM que el navegador esta escribiendo) es un aviso y
 * cortar ahi tumbaba transmisiones sanas.
 */
const FATAL_ENCODER_LINE =
  /broken pipe|connection reset|connection refused|connection timed out|could not connect|failed to connect|cannot open connection|no route to host|network is unreachable|name or service not known|i\/o ?error|error opening output|error closing file|failed to (open|write) (the )?output|av_interleaved_write_frame|error muxing|rtmp[^\n]*(error|failed)|server error/i;

function isFatalEncoderLine(text) {
  return FATAL_ENCODER_LINE.test(String(text || ''));
}

module.exports = { maskStreamUrl, redactStreamText, classifyStreamError, isFatalEncoderLine };
