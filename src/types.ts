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
  | 'playlist';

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
