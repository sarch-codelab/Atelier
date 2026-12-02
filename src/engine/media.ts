export function mediaUrl(path: string): string {
  if (!path) return '';
  if (/^(https?|data|blob):/i.test(path)) return path;
  const normalized = path.replace(/\\/g, '/');
  return `atelier-media://local/${encodeURIComponent(normalized)}`;
}

export interface RecorderFormat {
  mime: string;
  codec: 'h264' | 'vp8';
  inputFormat: 'webm' | 'matroska';
  ext: 'mp4' | 'webm' | 'mkv';
}

const CANDIDATES: RecorderFormat[] = [
  { mime: 'video/webm;codecs=h264,opus', codec: 'h264', inputFormat: 'webm', ext: 'mp4' },
  { mime: 'video/x-matroska;codecs=avc1,opus', codec: 'h264', inputFormat: 'matroska', ext: 'mkv' },
  { mime: 'video/webm;codecs=vp8,opus', codec: 'vp8', inputFormat: 'webm', ext: 'webm' },
  { mime: 'video/webm;codecs=vp9,opus', codec: 'vp8', inputFormat: 'webm', ext: 'webm' },
  { mime: 'video/webm', codec: 'vp8', inputFormat: 'webm', ext: 'webm' },
];

export function pickRecorderFormat(preferMp4 = true): RecorderFormat {
  const list = preferMp4 ? CANDIDATES : CANDIDATES.filter((c) => c.codec === 'vp8');
  for (const candidate of list) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate.mime)) {
      return candidate;
    }
  }
  return CANDIDATES[CANDIDATES.length - 1];
}

export function buildRtmpUrl(url: string, key: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  const cleanKey = key.trim();
  if (!cleanKey) return trimmed;
  const scheme = (trimmed.match(/^([a-z0-9+.-]+):/i) || [])[1]?.toLowerCase() || '';
  // SRT y UDP llevan la identificación dentro de la URL (streamid), no como
  // segmento de ruta: agregar la clave la corrompe.
  if (scheme === 'srt' || scheme === 'udp') return trimmed;
  // Si la URL trae query (p. ej. token), la clave va antes de la query.
  const qIndex = trimmed.indexOf('?');
  if (qIndex >= 0) {
    return `${trimmed.slice(0, qIndex)}/${cleanKey}${trimmed.slice(qIndex)}`;
  }
  return `${trimmed}/${cleanKey}`;
}

/** Espera de reintento de transmisión (ms), con backoff exponencial y tope. */
export function streamRetryDelay(attempt: number): number {
  const n = Number.isFinite(attempt) && attempt > 0 ? attempt : 1;
  return Math.min(3000 * 2 ** (n - 1), 30000);
}

export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function fileStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
