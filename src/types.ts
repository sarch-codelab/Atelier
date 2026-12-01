export type SourceKind =
  | 'camera'
  | 'display'
  | 'media'
  | 'audio'
  | 'image'
  | 'text'
  | 'color'
  | 'mjpeg'
  | 'stream'
  | 'playlist'
  | 'phone';

export type TransitionType = 'cut' | 'fade' | 'slide' | 'wipe';

export interface LayerTransform {
  /** Posicion y tamano normalizados (0..1) sobre el lienzo de salida. */
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
  rotation: number;
}

export interface Source {
  id: string;
  name: string;
  kind: SourceKind;
  visible: boolean;
  muted: boolean;
  volume: number;
  transform: LayerTransform;
  fit: 'contain' | 'cover' | 'stretch';
  loop: boolean;
  /** Ruta de archivo local o URL http(s). */
  src?: string;
  /** Id de dispositivo de camara o de fuente de escritorio. */
  deviceId?: string;
  /** URL de una secuencia MJPEG (camaras IP). */
  url?: string;
  /** Enlace de Atelier Phone (id de la sesion vinculada). */
  phoneLinkId?: string;
  /** Formato de entrada para senales profesionales (RTSP, SRT, NDI...). */
  streamFormat?: 'auto' | 'rtsp' | 'srt' | 'http' | 'rtmp' | 'udp' | 'ndi' | 'decklink';
  /** Lista de archivos que se reproducen en secuencia (carpetas importadas). */
  playlist?: string[];
  text?: string;
  fontSize?: number;
  fontFamily?: string;
  color?: string;
  bgColor?: string;
  align?: 'left' | 'center' | 'right';
  bold?: boolean;
  scroll?: boolean;
  scrollSpeed?: number;
}

export interface Scene {
  id: string;
  name: string;
  sources: Source[];
}

export interface RundownItem {
  id: string;
  title: string;
  sceneId: string;
  duration: number;
}

export interface AdSettings {
  enabled: boolean;
  /** Carpeta de donde se leen los anuncios. */
  folder: string;
  /** Archivos de video encontrados en la carpeta. */
  files: string[];
  /** Cada cuantos minutos de programa entra una tanda. */
  intervalMin: number;
  /** Duracion maxima de una tanda, en segundos. */
  maxSeconds: number;
  /** Maximo de anuncios por tanda. */
  maxPerBreak: number;
  /** Fuente de video que se pausa durante la tanda (la pelicula). */
  programSourceId: string | null;
  /** Muestra el rotulo PUBLICIDAD sobre la tanda. */
  showBug: boolean;
}

export interface AdRuntime {
  active: boolean;
  current: string;
  index: number;
  total: number;
  remainingSec: number;
  nextInSec: number;
  breaks: number;
}

export interface ScanFile {
  path: string;
  name: string;
  kind: 'video' | 'image' | 'audio';
  size: number;
  ext: string;
}

export interface ScanResult {
  ok: boolean;
  folder?: string;
  files: ScanFile[];
  truncated?: boolean;
  error?: string;
}

export interface OutputSettings {
  profile: 'legacy' | 'standard' | 'hd';
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  showMultiview: boolean;
  monitorAudio: boolean;
  /** Limitador de picos en el master. */
  limiter: boolean;
  /** Nivelación automática de volumen entre programa y tanda. */
  normalizeAudio: boolean;
  /** Codificador para la ruta de recodificación. */
  videoEncoder: 'auto' | 'x264' | 'nvenc' | 'qsv' | 'amf';
  /** Recodifica siempre en CBR en vez de copiar el flujo del navegador. */
  forceTranscode: boolean;
}

export interface StreamSettings {
  url: string;
  key: string;
}

export type PhoneStatus = 'off' | 'starting' | 'running' | 'error';

/**
 * Estado en vivo de Atelier Phone dentro del proyecto. Los enlaces y las
 * metricas NO se persisten: se reconstruyen al iniciar el servicio.
 */
export interface PhoneState {
  status: PhoneStatus;
  enabled: boolean;
  port: number | null;
  secure: boolean;
  signalUrl: string;
  localUrls: string[];
  publicSignalUrl: string;
  appUrl: string;
  turn: boolean;
  /** Túnel público para teléfonos fuera de la LAN (viene embebido). */
  relay?: PhoneRelayInfo;
  /** Cuenta del estudio: con ella Field entra desde cualquier red. */
  account?: PhoneAccountInfo;
  warnings: string[];
  links: PhoneLink[];
  error: string | null;
  /** Codigo vigente y QR que muestra el modal (no se guarda en disco). */
  pairing: PhonePairing | null;
  /** Ultima vez que el servicio entrego un snapshot. */
  updatedAt: number;
}

export interface AppState {
  scenes: Scene[];
  activeSceneId: string;
  previewSceneId: string;
  selectedSourceId: string | null;
  studioMode: boolean;
  output: OutputSettings;
  stream: StreamSettings;
  rundown: RundownItem[];
  rundownRunning: boolean;
  rundownIndex: number;
  rundownRemaining: number;
  ads: AdSettings;
  adRuntime: AdRuntime;
  phone: PhoneState;
}

export interface SystemInfo {
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCount: number;
  memGB: number;
  electron: string;
  chrome: string;
  recordingsDir: string;
  configPath: string;
  /** Archivo CSV de registro de emisión del día. */
  asrunPath: string;
}

export interface SystemStats {
  cpuPercent: number;
  appMemMB: number;
  systemMemPercent: number;
  totalMemGB: number;
}

export interface EncoderProbe {
  available: boolean;
  path: string;
  version: string | null;
  error: string | null;
  /** Encoders H.264 que ofrece este ffmpeg. */
  encoders: string[];
  /** Protocolos de red disponibles (rtsp, srt, rtmp, http...). */
  protocols: string[];
  /** Este ffmpeg trae entrada NDI. */
  ndi: boolean;
  /** Este ffmpeg trae entrada DeckLink (SDI/HDMI profesional). */
  decklink: boolean;
}

export interface RemoteInfo {
  running: boolean;
  url: string | null;
  token: string | null;
  port: number | null;
  error?: string;
}

export interface DesktopSource {
  id: string;
  name: string;
  display: string;
  thumbnail: string;
}

export interface LogEntry {
  id: string;
  kind: 'info' | 'ok' | 'warn' | 'error';
  text: string;
  at: number;
}

/* ---------------------------------------------------------------- */
/* Atelier Phone                                                    */
/* ---------------------------------------------------------------- */

export type PhoneLinkState = 'esperando' | 'conectando' | 'conectado' | 'reconectando' | 'desconectado';

export interface PhonePeer {
  name: string;
  platform: string;
  app: string;
}

/** Metricas reales del receptor WebRTC (PC). Los valores ausentes no se inventan. */
export interface PhoneMetrics {
  at?: number;
  fps?: number;
  bitrateKbps?: number;
  rttMs?: number;
  jitterMs?: number;
  lossPercent?: number;
  packetsLost?: number;
  framesDropped?: number;
  freezeCount?: number;
  freezeSeconds?: number;
  width?: number;
  height?: number;
  audioLevel?: number;
  codec?: string;
}

/** Metricas que reporta el telefono (lado emisor). */
export interface PhoneSenderStats {
  fps?: number;
  bitrateKbps?: number;
  rttMs?: number;
  jitterMs?: number;
  framesSent?: number;
  framesDropped?: number;
  packetsSent?: number;
  lossPercent?: number;
  width?: number;
  height?: number;
  batteryPercent?: number;
  codec?: string;
}

export interface PhoneLink {
  v: number;
  id: string;
  label: string;
  state: PhoneLinkState;
  stateSince: number;
  detail: string;
  ws: boolean;
  everConnected: boolean;
  attached: boolean;
  pgm: { onAir: boolean; scene: string };
  peer: PhonePeer | null;
  metrics: PhoneMetrics | null;
  phoneStats: PhoneSenderStats | null;
  createdAt: number;
  lastSeenAt: number;
  revoked: boolean;
  revokeReason: string;
  graceRemainingMs: number;
}

export interface PhoneIceServerInfo {
  urls: string;
  turn: boolean;
  hasCredential: boolean;
}

export interface PhoneInfo {
  v: number;
  enabled: boolean;
  running: boolean;
  phase: 'idle' | 'starting' | 'running' | 'error';
  port: number | null;
  secure: boolean;
  startedAt: number;
  publicSignalUrl: string;
  appUrl: string;
  signalUrl: string;
  localUrls: string[];
  pairing: { code: string; displayCode: string } | null;
  links: PhoneLink[];
  iceServers: PhoneIceServerInfo[];
  turn: boolean;
  /** Túnel público: lo que permite vincular un teléfono en otra red. */
  relay?: PhoneRelayInfo;
  /** Cuenta del estudio y su servicio. */
  account?: PhoneAccountInfo;
  warnings: string[];
}

/**
 * Cuenta del estudio. `loggedIn` significa que Studio tiene un token válido
 * guardado; el token en sí nunca llega al renderer.
 */
export interface PhoneAccountInfo {
  loggedIn: boolean;
  email: string;
  name: string;
  id: string;
  /** Base de la API de cuentas (https://…). */
  apiUrl: string;
  /** WebSocket público que se usa para el túnel. */
  relayUrl: string;
}

/**
 * Estado del relay embebido. No expone secretos: solo si está configurado,
 * si la PC logró conectarse y cuántos teléfonos remotos hay.
 */
export interface PhoneRelayInfo {
  enabled: boolean;
  connected?: boolean;
  url?: string;
  secured?: boolean;
  attempts?: number;
  connectedAt?: number;
  phones?: number;
  lastError?: string;
}

export interface PhonePairing {
  ok: boolean;
  error?: string;
  code: string;
  displayCode: string;
  label: string;
  expiresAt: number;
  expiresInSec: number;
  ttlMs: number;
  wsUrl: string;
  localLink: string;
  localUrls: string[];
  appLink: string;
  appUrl: string;
  qrSvg: string;
  qrTarget: string;
  turn: boolean;
  iceServers: RTCIceServer[];
  warnings: string[];
}

export interface PhoneConfig {
  version: number;
  enabled: boolean;
  publicSignalUrl: string;
  appUrl: string;
  port: number | null;
  pairingTtlMinutes: number;
  graceSeconds: number;
  iceServers: RTCIceServer[];
  turnUrls: string[];
  turnSecret: string;
  turnTtlSeconds: number;
  turnUsername: string;
  tlsCert: string;
  tlsKey: string;
  allowLocalProxy: boolean;
  allowInsecureLocal: boolean;
  relayUrl?: string;
  relayRoom?: string;
  accountApiUrl?: string;
  accountEmail?: string;
  accountName?: string;
  accountId?: string;
}

export interface PhoneConfigView {
  config: PhoneConfig;
  info: PhoneInfo;
}
