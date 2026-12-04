import type { Scene, Source, SourceKind, TransitionType } from '../types';
import { addLog, getState, setActiveScene, setAdRuntime, setPreviewScene, subscribe } from '../state/store';
import { phoneBridge } from '../phone/bridge';
import { describeStream } from '../phone/retry';
import { buildRtmpUrl, fileStamp, mediaUrl, pickRecorderFormat, type RecorderFormat } from './media';
import { StreamRetryController } from './stream-retry';
import { clipsFloat, peakOfBytes } from './metering';

/** Fuente de Atelier Field sin teléfono vinculado: no se crea decodificador. */
function phoneUnlinked(source: Source): boolean {
  return source.kind === 'phone' && !source.phoneLinkId;
}

interface Handle {
  key: string;
  source: Source;
  video?: HTMLVideoElement;
  audioEl?: HTMLAudioElement;
  image?: HTMLImageElement;
  stream?: MediaStream;
  gain?: GainNode;
  analyser?: AnalyserNode;
  buf?: Uint8Array<ArrayBuffer>;
  node?: AudioNode;
  error?: string;
  /** Posicion actual dentro de una lista de reproduccion. */
  index?: number;
  files?: string[];
  destroy: () => void;
}

/** Color hexadecimal a componentes 0–255, para la clave de croma. */
function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = String(hex || '').replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((part) => part + part).join('') : clean.padEnd(6, '0').slice(0, 6);
  const value = Number.parseInt(full, 16);
  if (!Number.isFinite(value)) return { r: 0, g: 255, b: 0 };
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

function sourceKey(source: Source): string {
  return [
    source.kind,
    source.src || '',
    source.deviceId || '',
    source.url || '',
    source.streamFormat || '',
    source.phoneLinkId || '',
    source.playlist ? `${source.playlist.length}:${source.playlist[0] || ''}` : '',
  ].join('|');
}

function drawable(el: HTMLVideoElement | HTMLImageElement | undefined) {
  if (!el) return false;
  if (el instanceof HTMLVideoElement) return el.readyState >= 2 && el.videoWidth > 0;
  return el.complete && el.naturalWidth > 0;
}

const VISUAL_KINDS: SourceKind[] = ['media', 'playlist', 'image', 'camera', 'display', 'mjpeg', 'stream', 'phone'];

/** Limitador de picos: umbral fijo, ratio alto y ataque rapido. */
function applyLimiter(node: DynamicsCompressorNode, enabled: boolean) {
  node.threshold.value = enabled ? -3 : 0;
  node.knee.value = 0;
  node.ratio.value = enabled ? 20 : 1;
  node.attack.value = 0.003;
  node.release.value = 0.25;
}

class StudioEngine {
  program: HTMLCanvasElement | null = null;
  fps = 0;
  dropped = 0;

  recording = false;
  streaming = false;
  recordStartedAt = 0;
  streamStartedAt = 0;
  recordPath: string | null = null;
  lastError: string | null = null;
  /** Última línea de ffmpeg que explica por qué se cayó la transmisión. */
  lastCutReason: string | null = null;

  private ctx: CanvasRenderingContext2D | null = null;
  private handles = new Map<string, Handle>();
  /** Última marca de «en uso» publicada por enlace de Atelier Field. */
  private phoneAttached = new Map<string, boolean>();
  /** Enlaces de Atelier Field que alguna fuente uso: el tally debe limpiarse al quitarlas. */
  private phoneLinkHints = new Map<string, number>();
  private creating = new Set<string>();
  private failed = new Map<string, number>();
  private meters = new Map<string, number>();
  /**
   * Pico retenido por canal. El medidor se lee cada cuadro, pero el panel lo
   * dibuja cada 110 ms: sin retención, un pico breve podía caer entre dos
   * dibujos y no verse nunca. Sube al instante y baja despacio.
   */
  private peaks = new Map<string, number>();
  /**
   * Saturación **real del master**: se enciende cuando una muestra entregada
   * tiene magnitud exactamente 1.0 (o más). No se apaga sola: un pico de 2 ms
   * no se ve mirando el medidor, así que queda enganchado hasta que el operador
   * lo limpie. Indica que **hubo** una muestra al límite, no cuándo ni en qué
   * canal: es un aviso de recorte probable, no una medición exacta. La
   * ausencia tampoco lo descarta (se mira por ventanas).
   *
   * Ojo, y esto es intencionado: con el limitador encendido (umbral -3 dB,
   * 20:1) la salida no llega a 1.0, así que `SAT` normalmente **no** se
   * enciende. Eso no es un fallo del indicador: significa que el limitador
   * está haciendo su trabajo. Se enciende si el limitador está apagado o si
   * la señal lo desborda.
   */
  private masterSaturated = false;
  private audio: AudioContext | null = null;
  private master: GainNode | null = null;
  private monitor: GainNode | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private masterAnalyser: AnalyserNode | null = null;
  private masterBuf: Uint8Array<ArrayBuffer> | null = null;
  /**
   * Analizador en punto flotante, **solo** para detectar saturación real: con
   * bytes no se puede distinguir 0.99 de 1.0, y decir "satura" con eso sería
   * una indicación engañosa.
   */
  private masterFloat: AnalyserNode | null = null;
  private masterFloatBuf: Float32Array<ArrayBuffer> | null = null;
  private masterMeter = 0;
  private limiter: DynamicsCompressorNode | null = null;
  private normalizer: GainNode | null = null;
  private normTicker: number | undefined;
  /** Marca la ultima vez que una fuente visual del programa tuvo imagen. */
  private lastSignalAt = 0;
  private snapshot: HTMLCanvasElement | null = null;
  /**
   * Cuadros ya recortados con clave de color, por fuente. Se guardan 33 ms: el
   * programa, la previa y el multivista dibujan el mismo instante, y recalcular
   * la clave tres veces por cuadro sería tirar CPU a la basura.
   */
  private keyCache = new Map<string, { canvas: HTMLCanvasElement; at: number; signature: string }>();

  private transition: { start: number; duration: number; type: TransitionType } | null = null;
  private raf = 0;
  private lastFrameTime = 0;
  private frameCount = 0;
  private fpsWindow = 0;
  private unsubscribe: (() => void) | null = null;

  private recorder: MediaRecorder | null = null;
  private streamer: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  private recordFormat: RecorderFormat | null = null;
  private recordUsesFfmpeg = false;
  private streamFormat: RecorderFormat | null = null;
  private recordStream: MediaStream | null = null;
  private streamStream: MediaStream | null = null;
  private streamMonitor: number | undefined;
  private streamBytes = 0;
  private streamKbpsValue = 0;
  private retry = new StreamRetryController((cb, d) => window.setTimeout(cb, d), (h) => window.clearTimeout(h));
  private encoderExitBound = false;

  /* tanda publicitaria automatica */
  private adTicker: number | undefined;
  private adPlaying = false;
  private adClock = 0;
  private adBreakStartedAt = 0;
  private adQueue: string[] = [];
  private adIndex = 0;
  private adVideo: HTMLVideoElement | null = null;
  private adGain: GainNode | null = null;
  private pausedProgram: { sourceId: string; sceneId: string; video: HTMLVideoElement } | null = null;
  /** Marca de tiempo del anuncio actual, para detectar los que no abren. */
  private adItemStartedAt = 0;
  /** Evita que el detector de anuncios trabados avance dos veces a la vez. */
  private adSwitching = false;
  private adFailures = 0;

  /* -------------------------------------------------------------- */
  /* ciclo de vida                                                  */
  /* -------------------------------------------------------------- */

  attach(canvas: HTMLCanvasElement) {
    if (this.program === canvas) return;
    this.program = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.ensureAudio();
    this.applyResolution();
    if (!this.unsubscribe) {
      this.unsubscribe = subscribe(() => this.sync());
      window.addEventListener('pointerdown', this.resumeAudio, true);
    }
    this.lastSignalAt = performance.now();
    this.sync();
    this.startLoop();
    this.startAdTicker();
    this.startNormalizer();
    this.bindEncoderExit();
  }

  detach() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.stopAdTicker();
    this.stopNormalizer();
    this.stopStreamMonitor();
    this.retry.cancel();
    this.adPlaying = false;
    this.adSwitching = false;
    this.pausedProgram = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const [id, handle] of [...this.handles]) this.destroyHandle(id, handle);
    this.program = null;
    this.ctx = null;
  }

  private applyResolution() {
    const { width, height } = getState().output;
    if (!this.program) return;
    if (this.program.width !== width) this.program.width = width;
    if (this.program.height !== height) this.program.height = height;
    if (!this.snapshot) this.snapshot = document.createElement('canvas');
    this.snapshot.width = width;
    this.snapshot.height = height;
  }

  /* -------------------------------------------------------------- */
  /* audio                                                          */
  /* -------------------------------------------------------------- */

  private ensureAudio(): AudioContext | null {
    if (this.audio) return this.audio;
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const audio = new Ctx({ latencyHint: 'interactive' });
      this.audio = audio;
      this.master = audio.createGain();
      this.masterAnalyser = audio.createAnalyser();
      this.masterAnalyser.fftSize = 512;
      this.masterBuf = new Uint8Array(new ArrayBuffer(this.masterAnalyser.fftSize));
      this.masterFloat = audio.createAnalyser();
      this.masterFloat.fftSize = 2048;
      this.masterFloatBuf = new Float32Array(new ArrayBuffer(this.masterFloat.fftSize * 4));
      this.monitor = audio.createGain();
      this.dest = audio.createMediaStreamDestination();
      this.normalizer = audio.createGain();
      this.limiter = audio.createDynamicsCompressor();
      applyLimiter(this.limiter, getState().output.limiter);
      // master -> nivelador -> limitador -> medidor/parlantes/salida
      this.master.connect(this.normalizer);
      this.normalizer.connect(this.limiter);
      // El medidor de bytes y el detector de saturación van **después del
      // limitador**: ahí la muestra ya está recortada a 1.0, que es justo lo
      // que hay que detectar. Un analizador antes del limitador vería picos
      // que la salida nunca entrega.
      //
      // Van **en serie** (limitador → float → bytes → salidas) y no en
      // paralelo: un `AnalyserNode` colgado sin camino hasta un destino no
      // tiene garantizado que el navegador lo procese, y el detector leería
      // silencio para siempre. Un analizador es pasante: no toca el audio.
      this.limiter.connect(this.masterFloat);
      this.masterFloat.connect(this.masterAnalyser);
      this.masterAnalyser.connect(this.monitor);
      this.monitor.connect(audio.destination);
      this.masterAnalyser.connect(this.dest);
      this.monitor.gain.value = getState().output.monitorAudio ? 1 : 0;
      return audio;
    } catch (err) {
      addLog('error', `No se pudo iniciar el motor de audio: ${String(err)}`);
      return null;
    }
  }

  resumeAudio = () => {
    if (this.audio && this.audio.state === 'suspended') {
      void this.audio.resume();
    }
  };

  private connectNode(handle: Handle, node: AudioNode) {
    if (!this.audio || !this.master) return;
    const gain = this.audio.createGain();
    const analyser = this.audio.createAnalyser();
    analyser.fftSize = 256;
    gain.gain.value = this.targetGain(handle.source);
    node.connect(gain);
    gain.connect(analyser);
    analyser.connect(this.master);
    handle.node = node;
    handle.gain = gain;
    handle.analyser = analyser;
    handle.buf = new Uint8Array(new ArrayBuffer(analyser.fftSize));
  }

  private attachStreamAudio(handle: Handle, stream: MediaStream) {
    if (!stream.getAudioTracks().length) return;
    const audio = this.ensureAudio();
    if (!audio) return;
    try {
      this.connectNode(handle, audio.createMediaStreamSource(stream));
    } catch {
      /* sin audio disponible */
    }
  }

  private attachElementAudio(handle: Handle, el: HTMLMediaElement) {
    const audio = this.ensureAudio();
    if (!audio) return;
    try {
      el.volume = 1;
      this.connectNode(handle, audio.createMediaElementSource(el));
    } catch {
      /* ya conectado */
    }
  }

  /** Pico retenido del canal: engancha los picos entre dos dibujos del medidor. */
  meterPeak(id: string): number {
    return this.peaks.get(id) || 0;
  }

  /**
   * ¿Hay algún canal en solo en la escena al aire?
   *
   * Cuenta solo el programa: un solo guardado en una escena que no está
   * cargada no puede silenciar lo que se está emitiendo.
   */
  private soloActive(): boolean {
    const st = getState();
    const scene = st.scenes.find((item) => item.id === st.activeSceneId);
    return !!scene && scene.sources.some((source) => source.solo);
  }

  /**
   * Ganancia que le corresponde a una fuente: fader, silencio y solo.
   *
   * El solo no es un mute encubierto: mientras dura, decide qué llega al
   * master, pero no escribe nada en el estado de los demás canales. Al
   * sacarlo, cada canal vuelve a sonar como estaba.
   */
  private targetGain(source: Source): number {
    if (source.muted) return 0;
    if (!source.solo && this.soloActive()) return 0;
    return source.volume;
  }

  meter(id: string): number {
    return this.meters.get(id) || 0;
  }

  getMasterMeter(): number {
    return this.masterMeter;
  }

  /** ¿El master entregó alguna muestra al límite desde el último reinicio? */
  hasMasterSaturated(): boolean {
    return this.masterSaturated;
  }

  /** Limpia el aviso de saturación (el operador ya vio el pico). */
  clearMasterSaturation(): void {
    this.masterSaturated = false;
  }

  private readMeters() {
    for (const [id, handle] of this.handles) {
      if (!handle.analyser || !handle.buf) continue;
      handle.analyser.getByteTimeDomainData(handle.buf);
      const level = peakOfBytes(handle.buf);
      this.meters.set(id, level);
      this.peaks.set(id, Math.max(level, (this.peaks.get(id) || 0) - 0.012));
    }
    if (this.masterAnalyser && this.masterBuf) {
      this.masterAnalyser.getByteTimeDomainData(this.masterBuf);
      this.masterMeter = peakOfBytes(this.masterBuf);
      // 127/128 es el mayor valor que puede devolver un byte de 8 bits: es el
      // borde de la escala, no prueba de recorte. Se deja como umbral visible
      // (`ALTO`), no como saturación.
      //
      // La saturación real se mide con un analizador de punto flotante, donde
      // 1.0 significa exactamente "no entra más". Con el byte no se puede
      // distinguir 0.99 de 1.0, y afirmar "satura" con eso sería mentir.
      if (this.masterFloat && this.masterFloatBuf) {
        this.masterFloat.getFloatTimeDomainData(this.masterFloatBuf);
        // Enganchado: una vez encendido no se apaga solo (ver clearMasterSaturation).
        if (clipsFloat(this.masterFloatBuf)) this.masterSaturated = true;
      }
    }
  }

  /* -------------------------------------------------------------- */
  /* fuentes                                                        */
  /* -------------------------------------------------------------- */

  /** Fuentes ocultas con decodificador de video no se cargan (ahorra CPU y RAM). */
  private wantsDecoding(source: Source): boolean {
    if (phoneUnlinked(source)) return false;
    const visual = ['media', 'playlist', 'image', 'camera', 'display', 'mjpeg', 'stream', 'phone'];
    return source.visible || !visual.includes(source.kind);
  }

  private isNeeded(id: string): boolean {
    const st = getState();
    const sceneIds = new Set<string>([st.activeSceneId]);
    if (st.studioMode && st.previewSceneId) sceneIds.add(st.previewSceneId);
    return st.scenes.some(
      (scene) => sceneIds.has(scene.id) && scene.sources.some((s) => s.id === id && this.wantsDecoding(s)),
    );
  }

  private destroyHandle(id: string, handle: Handle) {
    try {
      handle.destroy();
    } catch {
      /* ignore */
    }
    this.handles.delete(id);
    this.meters.delete(id);
    this.peaks.delete(id);
    this.keyCache.delete(id);
    if (handle.source.kind === 'phone' && handle.source.phoneLinkId) {
      this.phoneLinkHints.set(handle.source.phoneLinkId, Date.now());
      this.syncPhoneAttached(handle.source.phoneLinkId);
    }
  }

  /** Informa al servicio si el enlace sigue en uso por alguna fuente viva. */
  private syncPhoneAttached(linkId: string) {
    const inUse = [...this.handles.values()].some(
      (handle) => handle.source.kind === 'phone' && handle.source.phoneLinkId === linkId,
    );
    if (this.phoneAttached.get(linkId) === inUse) return;
    this.phoneAttached.set(linkId, inUse);
    phoneBridge.setAttached(linkId, inUse);
  }

  /**
   * Enlaces de Atelier Field que el renderer debe mantener como «sin PGM» en
   * el tally, aunque la fuente ya no esté en la escena (por ejemplo al
   * eliminar la fuente mientras el teléfono mostraba EN EL AIRE).
   */
  phoneTallyHints(): string[] {
    const st = getState();
    const inUse = new Set<string>();
    for (const scene of st.scenes) {
      for (const source of scene.sources) {
        if (source.kind === 'phone' && source.phoneLinkId) inUse.add(source.phoneLinkId);
      }
    }
    const at = Date.now();
    return [...this.phoneLinkHints.entries()]
      .filter(([linkId, last]) => !inUse.has(linkId) && at - last < 120_000)
      .map(([linkId]) => linkId);
  }

  private sync() {
    const st = getState();
    const sceneIds = new Set<string>([st.activeSceneId]);
    if (st.studioMode && st.previewSceneId) sceneIds.add(st.previewSceneId);

    const wanted: Source[] = [];
    for (const scene of st.scenes) {
      if (sceneIds.has(scene.id)) wanted.push(...scene.sources.filter((source) => this.wantsDecoding(source)));
    }
    const wantedIds = new Set(wanted.map((s) => s.id));

    for (const [id, handle] of [...this.handles]) {
      if (!wantedIds.has(id)) this.destroyHandle(id, handle);
    }

    for (const source of wanted) {
      const key = sourceKey(source);
      const existing = this.handles.get(source.id);
      if (existing && existing.key !== key) this.destroyHandle(source.id, existing);
      const handle = this.handles.get(source.id);
      if (!handle) {
        if (this.creating.has(source.id)) continue;
        const failedAt = this.failed.get(source.id);
        if (failedAt && Date.now() - failedAt < 8000) continue;
        void this.createFor(source, key);
        continue;
      }
      handle.source = source;
      const target = this.targetGain(source);
      if (handle.gain && Math.abs(handle.gain.gain.value - target) > 0.004) {
        handle.gain.gain.value = target;
      }
      if (handle.video && source.kind === 'media') {
        handle.video.loop = source.loop;
      }
      if (source.kind === 'phone') phoneBridge.setMuted(source.phoneLinkId || '', source.muted);
      if (handle.audioEl) handle.audioEl.loop = source.loop;
    }

    if (this.monitor && this.audio) {
      const want = st.output.monitorAudio ? 1 : 0;
      if (Math.abs(this.monitor.gain.value - want) > 0.01) this.monitor.gain.value = want;
    }
    if (this.master) {
      // Fader de salida. No se permite pasar de unidad: el master suma canales
      // y amplificar ahí solo garantiza recorte.
      const want = Math.max(0, Math.min(1, st.output.masterVolume ?? 1));
      if (Math.abs(this.master.gain.value - want) > 0.004) this.master.gain.value = want;
    }
    if (this.limiter) applyLimiter(this.limiter, st.output.limiter);
  }

  private async createFor(source: Source, key: string) {
    this.creating.add(source.id);
    try {
      const handle = await this.build(source, key);
      if (!this.isNeeded(source.id)) {
        handle.destroy();
        return;
      }
      this.handles.set(source.id, handle);
      this.failed.delete(source.id);
      if (handle.error) addLog('warn', `${source.name}: ${handle.error}`);
    } catch (err) {
      this.failed.set(source.id, Date.now());
      const message = err instanceof Error ? err.message : String(err);
      addLog('error', `${source.name}: ${message}`);
    } finally {
      this.creating.delete(source.id);
    }
  }

  private async build(source: Source, key: string): Promise<Handle> {
    const handle: Handle = { key, source, destroy: () => {} };

    switch (source.kind) {
      case 'camera': {
        const videoConstraints: MediaTrackConstraints = source.deviceId
          ? { deviceId: { exact: source.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { width: { ideal: 1280 }, height: { ideal: 720 } };
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: videoConstraints });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraints });
        }
        const video = document.createElement('video');
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.srcObject = stream;
        await video.play().catch(() => {});
        handle.video = video;
        handle.stream = stream;
        handle.destroy = () => {
          stream.getTracks().forEach((track) => track.stop());
          video.srcObject = null;
          handle.gain?.disconnect();
        };
        this.attachStreamAudio(handle, stream);
        return handle;
      }

      case 'display': {
        await window.atelier.desktop.select(source.deviceId || '');
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
        } catch {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 } });
        }
        const video = document.createElement('video');
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.srcObject = stream;
        await video.play().catch(() => {});
        handle.video = video;
        handle.stream = stream;
        handle.destroy = () => {
          stream.getTracks().forEach((track) => track.stop());
          video.srcObject = null;
          handle.gain?.disconnect();
        };
        this.attachStreamAudio(handle, stream);
        return handle;
      }

      case 'media': {
        const video = document.createElement('video');
        video.crossOrigin = 'anonymous';
        video.src = mediaUrl(source.src || '');
        video.loop = source.loop;
        video.muted = false;
        video.autoplay = true;
        video.playsInline = true;
        video.preload = 'auto';
        await this.waitForElement(video);
        await video.play().catch(() => {});
        handle.video = video;
        if (!drawable(video)) handle.error = 'No se pudo abrir el archivo';
        handle.destroy = () => {
          video.pause();
          video.removeAttribute('src');
          video.load();
          handle.gain?.disconnect();
        };
        this.attachElementAudio(handle, video);
        return handle;
      }

      case 'playlist': {
        const files = (source.playlist || []).filter(Boolean);
        if (!files.length) {
          handle.error = 'Lista vacía';
          return handle;
        }
        const video = document.createElement('video');
        video.crossOrigin = 'anonymous';
        video.playsInline = true;
        video.preload = 'auto';
        video.muted = false;
        video.autoplay = true;
        handle.files = files;
        handle.index = 0;
        const playIndex = (index: number) => {
          handle.index = index;
          video.src = mediaUrl(files[index]);
          void video.play().catch(() => {});
        };
        const advance = () => {
          const next = (handle.index ?? 0) + 1;
          if (next < files.length) {
            playIndex(next);
            return;
          }
          if (handle.source.loop) playIndex(0);
        };
        video.addEventListener('ended', advance);
        playIndex(0);
        await this.waitForElement(video);
        await video.play().catch(() => {});
        handle.video = video;
        if (!drawable(video)) handle.error = 'No se pudo abrir el primer archivo';
        handle.destroy = () => {
          video.removeEventListener('ended', advance);
          video.pause();
          video.removeAttribute('src');
          video.load();
          handle.gain?.disconnect();
        };
        this.attachElementAudio(handle, video);
        return handle;
      }

      case 'audio': {
        const el = document.createElement('audio');
        el.crossOrigin = 'anonymous';
        el.src = mediaUrl(source.src || '');
        el.loop = source.loop;
        el.autoplay = true;
        await this.waitForElement(el);
        await el.play().catch(() => {});
        handle.audioEl = el;
        handle.destroy = () => {
          el.pause();
          el.removeAttribute('src');
          handle.gain?.disconnect();
        };
        this.attachElementAudio(handle, el);
        return handle;
      }

      case 'image': {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.decoding = 'async';
        img.src = mediaUrl(source.src || '');
        await img.decode().catch(() => {});
        handle.image = img;
        handle.destroy = () => {
          img.src = '';
        };
        return handle;
      }

      case 'mjpeg': {
        const img = new Image();
        if (source.url) {
          img.src = source.url;
        }
        handle.image = img;
        handle.destroy = () => {
          img.src = '';
        };
        return handle;
      }

      case 'stream': {
        const started = await window.atelier.stream.start({
          url: source.url || '',
          format: source.streamFormat || 'auto',
        });
        if (!started.ok || !started.url) {
          handle.error = started.error || 'No se pudo abrir la señal';
          return handle;
        }
        const liveId = started.id;
        const video = document.createElement('video');
        video.crossOrigin = 'anonymous';
        video.src = started.url;
        video.autoplay = true;
        video.muted = false;
        video.playsInline = true;
        video.preload = 'auto';
        await this.waitForElement(video, 8000);
        await video.play().catch(() => {});
        handle.video = video;
        if (!drawable(video)) handle.error = 'La señal no entrega imagen';
        handle.destroy = () => {
          video.pause();
          video.removeAttribute('src');
          video.load();
          handle.gain?.disconnect();
          if (liveId) void window.atelier.stream.stop(liveId);
        };
        this.attachElementAudio(handle, video);
        return handle;
      }

      case 'phone': {
        const linkId = source.phoneLinkId || '';
        if (!linkId) {
          handle.error = 'Sin teléfono vinculado';
          return handle;
        }
        // El stream lo mantiene el receptor del renderer; aqui solo se dibuja.
        phoneBridge.ensureLink({ id: linkId } as never);
        const stream = phoneBridge.stream(linkId);
        if (!stream) {
          handle.error = 'El teléfono todavía no entregó audio ni video';
          return handle;
        }
        const video = document.createElement('video');
        video.muted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.srcObject = stream;
        await video.play().catch(() => {});
        handle.video = video;
        handle.stream = stream;
        handle.destroy = () => {
          video.pause();
          video.srcObject = null;
          handle.gain?.disconnect();
        };
        // Audio del telefono: entra al mezclador con fader y medidor como el resto.
        if (stream.getAudioTracks().length) this.attachStreamAudio(handle, stream);
        phoneBridge.setMuted(linkId, source.muted);
        this.syncPhoneAttached(linkId);
        return handle;
      }

      default:
        return handle;
    }
  }

  /** Stream recibido de Atelier Field (tambien se copia en la miniatura). */
  phoneStream(linkId: string): MediaStream | null {
    return phoneBridge.stream(linkId);
  }

  /** Ultimas metricas reales del receptor para un enlace. */
  phoneMetrics(linkId: string) {
    return linkId ? phoneBridge.metrics(linkId) : null;
  }

  /** Posicion de una lista de reproduccion, para la interfaz. */
  playlistState(id: string): { index: number; total: number } | null {
    const handle = this.handles.get(id);
    if (!handle || handle.source.kind !== 'playlist' || !handle.files?.length) return null;
    return { index: handle.index ?? 0, total: handle.files.length };
  }

  /** Salta al siguiente o anterior archivo de una lista de reproduccion. */
  playlistSkip(id: string, direction: 1 | -1) {
    const handle = this.handles.get(id);
    const files = handle?.files;
    const video = handle?.video;
    if (!handle || !files?.length || !video) return;
    let next = (handle.index ?? 0) + direction;
    if (next < 0) next = files.length - 1;
    if (next >= files.length) next = 0;
    handle.index = next;
    video.src = mediaUrl(files[next]);
    void video.play().catch(() => {});
  }

  private waitForElement(el: HTMLMediaElement, timeout = 5000): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      el.addEventListener('loadeddata', done, { once: true });
      el.addEventListener('error', done, { once: true });
      setTimeout(done, timeout);
    });
  }

  /* -------------------------------------------------------------- */
  /* dibujo                                                         */
  /* -------------------------------------------------------------- */

  private drawSource(ctx: CanvasRenderingContext2D, source: Source, now: number, w: number, h: number) {
    const t = source.transform;
    const dx = t.x * w;
    const dy = t.y * h;
    const dw = Math.max(1, t.w * w);
    const dh = Math.max(1, t.h * h);

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, t.opacity));
    if (t.rotation) {
      ctx.translate(dx + dw / 2, dy + dh / 2);
      ctx.rotate((t.rotation * Math.PI) / 180);
      ctx.translate(-(dx + dw / 2), -(dy + dh / 2));
    }

    if (source.kind === 'text') {
      this.drawText(ctx, source, dx, dy, dw, dh);
      ctx.restore();
      return;
    }

    if (source.kind === 'color') {
      ctx.fillStyle = source.color || '#000000';
      ctx.fillRect(dx, dy, dw, dh);
      ctx.restore();
      return;
    }

    const handle = this.handles.get(source.id);
    const element = handle?.video || handle?.image;
    if (source.kind === 'phone' && (!handle || !drawable(element))) {
      this.drawPhonePlaceholder(ctx, source, dx, dy, dw, dh, handle?.error);
    } else if (drawable(element)) {
      if (source.key && source.key.mode !== 'none') {
        this.drawKeyed(ctx, element as HTMLVideoElement | HTMLImageElement, source, dx, dy, dw, dh);
      } else {
        this.drawContained(ctx, element as HTMLVideoElement | HTMLImageElement, source.fit, dx, dy, dw, dh);
      }
    } else {
      this.drawPlaceholder(ctx, source, dx, dy, dw, dh, handle?.error);
    }
    ctx.restore();
  }

  private drawContained(
    ctx: CanvasRenderingContext2D,
    el: HTMLVideoElement | HTMLImageElement,
    fit: Source['fit'],
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ) {
    const sw = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
    const sh = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
    if (!sw || !sh) return;
    if (fit === 'stretch') {
      ctx.drawImage(el, dx, dy, dw, dh);
      return;
    }
    const scale = fit === 'cover' ? Math.max(dw / sw, dh / sh) : Math.min(dw / sw, dh / sh);
    const w2 = sw * scale;
    const h2 = sh * scale;
    const x2 = dx + (dw - w2) / 2;
    const y2 = dy + (dh - h2) / 2;
    ctx.save();
    ctx.beginPath();
    ctx.rect(dx, dy, dw, dh);
    ctx.clip();
    ctx.drawImage(el, x2, y2, w2, h2);
    ctx.restore();
  }

  /**
   * Cuadro recortado por clave de color, listo para dibujar.
   *
   * Trabaja a resolución acotada (máx. 1280 px de ancho): la clave cuesta CPU
   * por píxel y a 1080p se comería el margen que el motor necesita para
   * decodificar. El resultado se escala al rectángulo de destino, así que la
   * posición en el lienzo no cambia.
   */
  private keyedFrame(el: HTMLVideoElement | HTMLImageElement, source: Source): HTMLCanvasElement | null {
    const key = source.key;
    if (!key || key.mode === 'none') return null;
    const sw = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
    const sh = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
    if (!sw || !sh) return null;

    const signature = `${key.mode}|${key.color}|${key.tolerance}|${key.softness}|${sw}x${sh}`;
    const now = performance.now();
    const cached = this.keyCache.get(source.id);
    if (cached && cached.signature === signature && now - cached.at < 33) return cached.canvas;

    const scale = Math.min(1, 1280 / sw);
    const kw = Math.max(2, Math.round(sw * scale));
    const kh = Math.max(2, Math.round(sh * scale));
    const canvas = cached?.canvas || document.createElement('canvas');
    if (canvas.width !== kw) canvas.width = kw;
    if (canvas.height !== kh) canvas.height = kh;
    const kctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!kctx) return null;
    kctx.clearRect(0, 0, kw, kh);
    kctx.drawImage(el, 0, 0, kw, kh);

    let frame: ImageData;
    try {
      frame = kctx.getImageData(0, 0, kw, kh);
    } catch {
      // Un origen sin permiso de lectura no se puede recortar: se deja tal cual.
      return null;
    }

    const data = frame.data;
    const tolerance = Math.max(0, Math.min(1, key.tolerance));
    const softness = Math.max(0.001, Math.min(1, key.softness));
    const target = hexToRgb(key.color);
    const luma = key.mode === 'luma';
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      let distance: number;
      if (luma) {
        // Luminancia: se descarta el fondo oscuro (lo que está bajo el umbral).
        distance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      } else {
        const dr = r - target.r;
        const dg = g - target.g;
        const db = b - target.b;
        distance = Math.sqrt(dr * dr + dg * dg + db * db) / 441.67;
      }
      if (distance <= tolerance) data[i + 3] = 0;
      else if (distance < tolerance + softness) {
        data[i + 3] = Math.round(data[i + 3] * ((distance - tolerance) / softness));
      }
    }
    kctx.putImageData(frame, 0, 0);

    if (this.keyCache.size > 8) {
      let oldestId = '';
      let oldestAt = Infinity;
      for (const [id, entry] of this.keyCache) {
        if (entry.at < oldestAt) {
          oldestAt = entry.at;
          oldestId = id;
        }
      }
      if (oldestId && oldestId !== source.id) this.keyCache.delete(oldestId);
    }
    this.keyCache.set(source.id, { canvas, at: now, signature });
    return canvas;
  }

  /** Dibuja una fuente con clave de color aplicada, con el mismo ajuste que sin clave. */
  private drawKeyed(
    ctx: CanvasRenderingContext2D,
    el: HTMLVideoElement | HTMLImageElement,
    source: Source,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ) {
    const frame = this.keyedFrame(el, source);
    if (!frame) {
      this.drawContained(ctx, el, source.fit, dx, dy, dw, dh);
      return;
    }
    const kw = frame.width;
    const kh = frame.height;
    if (source.fit === 'stretch') {
      ctx.drawImage(frame, dx, dy, dw, dh);
      return;
    }
    const scale = source.fit === 'cover' ? Math.max(dw / kw, dh / kh) : Math.min(dw / kw, dh / kh);
    const w2 = kw * scale;
    const h2 = kh * scale;
    const x2 = dx + (dw - w2) / 2;
    const y2 = dy + (dh - h2) / 2;
    ctx.save();
    ctx.beginPath();
    ctx.rect(dx, dy, dw, dh);
    ctx.clip();
    ctx.drawImage(frame, x2, y2, w2, h2);
    ctx.restore();
  }

  private drawPlaceholder(
    ctx: CanvasRenderingContext2D,
    source: Source,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
    error?: string,
  ) {
    ctx.fillStyle = 'rgba(18, 24, 32, 0.92)';
    ctx.fillRect(dx, dy, dw, dh);
    ctx.save();
    ctx.strokeStyle = error ? 'rgba(255, 92, 92, 0.55)' : 'rgba(255, 178, 122, 0.35)';
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 2;
    ctx.strokeRect(dx + 1, dy + 1, dw - 2, dh - 2);
    ctx.restore();
    const size = Math.max(11, Math.min(22, dh * 0.09));
    ctx.fillStyle = error ? '#ff8b8b' : '#a7b2a4';
    ctx.font = `600 ${size}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = error ? `${source.name} · sin señal` : `${source.name} · en espera`;
    if (dw > 80) ctx.fillText(label, dx + dw / 2, dy + dh / 2, dw * 0.9);
  }

  /**
   * Fuente de Atelier Field sin imagen: se muestra el estado real del enlace
   * (esperando, conectando, reconectando, sin teléfono), nunca una imagen falsa.
   */
  private drawPhonePlaceholder(
    ctx: CanvasRenderingContext2D,
    source: Source,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
    error?: string,
  ) {
    ctx.fillStyle = 'rgba(12, 18, 26, 0.94)';
    ctx.fillRect(dx, dy, dw, dh);
    ctx.save();
    ctx.strokeStyle = error ? 'rgba(255, 92, 92, 0.55)' : 'rgba(61, 139, 255, 0.4)';
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 2;
    ctx.strokeRect(dx + 1, dy + 1, dw - 2, dh - 2);
    ctx.restore();
    const link = getState().phone.links.find((item) => item.id === source.phoneLinkId);
    const labels: Record<string, string> = {
      esperando: 'esperando al teléfono',
      conectando: 'conectando',
      reconectado: 'reconectado',
      reconectando: 'reconectando',
      desconectado: 'desconectado',
    };
    const detail = source.phoneLinkId
      ? link
        ? labels[link.state] || link.state
        : 'sin teléfono vinculado'
      : 'vinculá un teléfono';
    const size = Math.max(11, Math.min(22, dh * 0.085));
    ctx.font = `600 ${size}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = error ? '#ff8b8b' : '#a7b2a4';
    ctx.fillText(`${source.name} · Atelier Field`, dx + dw / 2, dy + dh / 2 - size * 0.75, dw * 0.9);
    ctx.fillStyle = '#849182';
    ctx.font = `500 ${Math.max(10, size * 0.72)}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.fillText(detail.toUpperCase(), dx + dw / 2, dy + dh / 2 + size * 0.7, dw * 0.9);
  }

  private drawText(ctx: CanvasRenderingContext2D, source: Source, dx: number, dy: number, dw: number, dh: number) {
    const size = Math.max(8, source.fontSize || 48);
    ctx.font = `${source.bold ? '700' : '500'} ${size}px ${source.fontFamily || 'Inter, Segoe UI, Arial, sans-serif'}`;
    ctx.textBaseline = 'middle';

    if (source.bgColor && source.bgColor !== 'transparent') {
      ctx.fillStyle = source.bgColor;
      ctx.fillRect(dx, dy, dw, dh);
    }

    ctx.fillStyle = source.color || '#ffffff';
    ctx.save();
    ctx.beginPath();
    ctx.rect(dx, dy, dw, dh);
    ctx.clip();

    const lines = (source.text || '').split('\n');
    if (source.scroll) {
      const text = lines.join('   ·   ');
      const textWidth = ctx.measureText(text).width;
      const span = textWidth + dw * 0.12;
      const offset = ((Date.now() / 1000) * (source.scrollSpeed || 140)) % span;
      ctx.textAlign = 'left';
      const x = dx + dw - offset;
      const y = dy + dh / 2;
      ctx.fillText(text, x, y);
      ctx.fillText(text, x + span, y);
    } else {
      ctx.textAlign = source.align || 'center';
      const x = source.align === 'left' ? dx + dw * 0.02 : source.align === 'right' ? dx + dw * 0.98 : dx + dw / 2;
      const lineHeight = size * 1.22;
      const startY = dy + dh / 2 - ((lines.length - 1) * lineHeight) / 2;
      lines.forEach((line, index) => {
        ctx.fillText(line, x, startY + index * lineHeight, dw * 0.98);
      });
    }
    ctx.restore();
  }

  private startLoop() {
    if (this.raf) return;
    const loop = (time: number) => {
      this.raf = requestAnimationFrame(loop);
      const st = getState();
      const interval = 1000 / Math.max(1, st.output.fps);
      if (time - this.lastFrameTime < interval - 1.5) return;
      if (time - this.lastFrameTime > interval * 2.5) this.dropped++;
      this.lastFrameTime = time;
      if (time - this.fpsWindow >= 1000) {
        this.fps = Math.round((this.frameCount * 1000) / (time - this.fpsWindow || 1000));
        this.frameCount = 0;
        this.fpsWindow = time;
      }
      this.render(time);
      this.frameCount++;
      this.readMeters();
    };
    this.raf = requestAnimationFrame(loop);
  }

  private render(now: number) {
    const ctx = this.ctx;
    const canvas = this.program;
    if (!ctx || !canvas) return;
    const st = getState();
    const out = st.output;
    if (canvas.width !== out.width || canvas.height !== out.height) this.applyResolution();
    const w = canvas.width;
    const h = canvas.height;

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, w, h);

    const scene = st.scenes.find((item) => item.id === st.activeSceneId);
    if (scene) {
      for (const source of scene.sources) {
        if (source.visible) this.drawSource(ctx, source, now, w, h);
      }
    }

    // Sin imagen al aire: se muestra un cartel en vez de negro (respaldo de senal).
    const visual = (scene?.sources || []).filter(
      (source) => source.visible && VISUAL_KINDS.includes(source.kind),
    );
    const hasSignal = visual.some((source) => this.hasSignal(source));
    if (hasSignal && visual.length > 0) this.lastSignalAt = now;
    if (!this.adPlaying && visual.length > 0 && !hasSignal && now - this.lastSignalAt > 2500) {
      this.drawSlate(ctx, w, h, scene?.name || 'PROGRAMA');
    }

    if (this.transition && this.snapshot) {
      const p = Math.min(1, (now - this.transition.start) / Math.max(1, this.transition.duration));
      const ease = p * p * (3 - 2 * p);
      ctx.save();
      if (this.transition.type === 'slide') {
        ctx.drawImage(this.snapshot, -ease * w, 0, w, h);
      } else if (this.transition.type === 'wipe') {
        ctx.beginPath();
        ctx.rect(w * (1 - ease), 0, w * ease, h);
        ctx.clip();
        ctx.drawImage(this.snapshot, 0, 0, w, h);
      } else {
        ctx.globalAlpha = 1 - ease;
        ctx.drawImage(this.snapshot, 0, 0, w, h);
      }
      ctx.restore();
      if (p >= 1) this.transition = null;
    }

    this.drawAdLayer(ctx, w, h);
  }

  /** Dibuja una escena en otro lienzo (previsualizacion, multivista). */
  drawSceneTo(ctx: CanvasRenderingContext2D, sceneId: string, w: number, h: number) {
    ctx.fillStyle = '#0a0d0a';
    ctx.fillRect(0, 0, w, h);
    const st = getState();
    const scene = st.scenes.find((item) => item.id === sceneId);
    if (!scene) return;
    this.drawScaled(ctx, w, h, () => {
      const now = performance.now();
      for (const source of scene.sources) {
        if (source.visible) this.drawSource(ctx, source, now, st.output.width, st.output.height);
      }
      // El multivista del programa tambien muestra la tanda publicitaria.
      if (sceneId === st.activeSceneId && this.adPlaying) {
        this.drawAdLayer(ctx, st.output.width, st.output.height);
      }
    });
  }

  /** Dibuja una fuente sobre el lienzo de salida, escalada a la miniatura. */
  drawSourceTo(ctx: CanvasRenderingContext2D, source: Source, w: number, h: number) {
    ctx.fillStyle = '#0a0d0a';
    ctx.fillRect(0, 0, w, h);
    const st = getState();
    this.drawScaled(ctx, w, h, () => {
      this.drawSource(ctx, source, performance.now(), st.output.width, st.output.height);
    });
  }

  /** Ejecuta el dibujo en coordenadas de salida y lo ajusta al lienzo destino. */
  private drawScaled(ctx: CanvasRenderingContext2D, w: number, h: number, paint: () => void) {
    const st = getState();
    const vw = Math.max(1, st.output.width);
    const vh = Math.max(1, st.output.height);
    const scale = Math.min(w / vw, h / vh);
    ctx.save();
    ctx.translate((w - vw * scale) / 2, (h - vh * scale) / 2);
    ctx.scale(scale, scale);
    ctx.beginPath();
    ctx.rect(0, 0, vw, vh);
    ctx.clip();
    paint();
    ctx.restore();
  }

  /* -------------------------------------------------------------- */
  /* tanda publicitaria automatica                                  */
  /* -------------------------------------------------------------- */

  isAdOnAir(): boolean {
    return this.adPlaying;
  }

  private startAdTicker() {
    if (this.adTicker) return;
    this.adTicker = window.setInterval(() => this.tickAds(), 1000);
  }

  private stopAdTicker() {
    if (this.adTicker) window.clearInterval(this.adTicker);
    this.adTicker = undefined;
  }

  /** Fuente de video que hace de "programa" (la pelicula que se pausa). */
  private programHandle(): Handle | undefined {
    const st = getState();
    const scene = st.scenes.find((item) => item.id === st.activeSceneId);
    if (!scene) return undefined;
    const chosen = st.ads.programSourceId
      ? scene.sources.find((item) => item.id === st.ads.programSourceId)
      : undefined;
    const fallback = scene.sources.find(
      (item) => (item.kind === 'media' || item.kind === 'playlist') && item.visible,
    );
    const source = chosen || fallback;
    return source ? this.handles.get(source.id) : undefined;
  }

  private tickAds() {
    const st = getState();
    if (this.adPlaying) {
      this.checkPausedProgram();
      const elapsed = (Date.now() - this.adBreakStartedAt) / 1000;
      const remaining = Math.max(0, st.ads.maxSeconds - elapsed);
      if (Math.round(remaining) !== st.adRuntime.remainingSec) setAdRuntime({ remainingSec: Math.round(remaining) });
      if (remaining <= 0) {
        this.stopAdBreak('duracion maxima alcanzada');
        return;
      }
      this.checkStuckAd();
      return;
    }

    if (!st.ads.enabled || st.ads.files.length === 0) {
      if (this.adClock !== 0) {
        this.adClock = 0;
        setAdRuntime({ nextInSec: 0 });
      }
      return;
    }

    const program = this.programHandle();
    const playing = program?.video ? !program.video.paused && !program.video.ended && program.video.readyState >= 2 : false;
    const until = Math.max(0, Math.round(st.ads.intervalMin * 60 - this.adClock));
    if (!playing) {
      if (until !== st.adRuntime.nextInSec) setAdRuntime({ nextInSec: until });
      return;
    }

    this.adClock += 1;
    const left = Math.max(0, Math.round(st.ads.intervalMin * 60 - this.adClock));
    if (left !== st.adRuntime.nextInSec) setAdRuntime({ nextInSec: left });
    if (left <= 0) void this.startAdBreak();
  }

  /**
   * Si la escena cambió durante la tanda, la fuente del programa pausado puede
   * haberse destruido. En ese caso dejamos de intentar reanudarla.
   */
  private checkPausedProgram() {
    const paused = this.pausedProgram;
    if (!paused) return;
    const handle = this.handles.get(paused.sourceId);
    if (!handle || handle.video !== paused.video || !this.isNeeded(paused.sourceId)) {
      this.pausedProgram = null;
      addLog('info', 'La escena cambió durante la tanda: el programa anterior no se reanuda');
    }
  }

  /** Si un anuncio no abre (archivo roto, codec o disco lento) pasa al siguiente. */
  private checkStuckAd() {
    if (!this.adPlaying || this.adSwitching) return;
    if (Date.now() - this.adItemStartedAt < 5000) return;
    const video = this.adVideo;
    if (video && !video.paused && video.readyState >= 2) return;
    this.adFailures += 1;
    addLog('warn', `El anuncio no abrió: ${this.adLabel(this.adQueue[this.adIndex] || 'anuncio')}`);
    if (this.adFailures >= Math.min(3, Math.max(1, this.adQueue.length))) {
      this.stopAdBreak('no se pudo abrir ningún anuncio');
      return;
    }
    void this.advanceAd(true);
  }

  /** Emite una tanda con los anuncios configurados (o con los archivos indicados). */
  async startAdBreak(files?: string[]): Promise<{ ok: boolean; error?: string }> {
    const st = getState();
    const pool = (files && files.length ? files : st.ads.files).filter(Boolean);
    if (!pool.length) {
      addLog('warn', 'No hay anuncios cargados: elige una carpeta de publicidad');
      return { ok: false, error: 'No hay anuncios cargados' };
    }
    if (this.adPlaying) return { ok: false, error: 'Ya hay una tanda al aire' };

    const shuffled = [...pool];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    this.adQueue = shuffled.slice(0, Math.max(1, Math.min(20, st.ads.maxPerBreak)));
    this.adIndex = 0;
    this.adPlaying = true;
    this.adSwitching = false;
    this.adFailures = 0;
    this.adBreakStartedAt = Date.now();
    this.adItemStartedAt = Date.now();
    this.adClock = 0;

    const program = this.programHandle();
    this.pausedProgram = null;
    if (program?.video && program.source) {
      this.pausedProgram = {
        sourceId: program.source.id,
        sceneId: st.activeSceneId,
        video: program.video,
      };
      try {
        program.video.pause();
      } catch {
        /* ignore */
      }
    }

    try {
      await this.playAd(this.adQueue[0]);
    } catch (err) {
      this.stopAdBreak('no se pudo abrir el primer anuncio');
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    setAdRuntime({
      active: true,
      index: 1,
      total: this.adQueue.length,
      remainingSec: Math.round(st.ads.maxSeconds),
      nextInSec: 0,
      breaks: st.adRuntime.breaks + 1,
    });
    addLog('ok', `Tanda publicitaria al aire: ${this.adQueue.length} anuncios`);
    this.asrun('TANDA', `inicio · ${this.adQueue.length} spot(s)`);
    return { ok: true };
  }

  private adLabel(path: string): string {
    const clean = path.replace(/\\/g, '/');
    return decodeURIComponent(clean.split('/').pop() || clean);
  }

  private async playAd(path: string) {
    const audio = this.ensureAudio();
    let video = this.adVideo;
    if (!video) {
      video = document.createElement('video');
      video.crossOrigin = 'anonymous';
      video.playsInline = true;
      video.preload = 'auto';
      video.muted = false;
      this.adVideo = video;
      if (audio && this.master) {
        try {
          const source = audio.createMediaElementSource(video);
          const gain = audio.createGain();
          gain.gain.value = 1;
          source.connect(gain);
          gain.connect(this.master);
          this.adGain = gain;
        } catch {
          /* sin audio para anuncios */
        }
      }
      video.addEventListener('ended', () => void this.advanceAd());
      video.addEventListener('error', () => void this.advanceAd());
    }
    this.adItemStartedAt = Date.now();
    try {
      video.pause();
      video.currentTime = 0;
    } catch {
      /* un archivo que aún no cargó no permite buscar */
    }
    video.src = mediaUrl(path);
    setAdRuntime({ current: this.adLabel(path) });
    this.asrun('SPOT', this.adLabel(path));
    try {
      await video.play();
      this.adFailures = 0;
    } catch {
      /* el vigilante de la tanda decide si pasa al siguiente anuncio */
    }
  }

  private async advanceAd(skip = false) {
    if (!this.adPlaying || this.adSwitching) return;
    this.adSwitching = true;
    try {
      const st = getState();
      if ((Date.now() - this.adBreakStartedAt) / 1000 >= st.ads.maxSeconds) {
        this.stopAdBreak('duracion maxima alcanzada');
        return;
      }
      this.adIndex += 1;
      if (this.adIndex >= this.adQueue.length) {
        this.stopAdBreak(skip ? 'no quedan anuncios disponibles' : 'tanda completa');
        return;
      }
      setAdRuntime({ index: this.adIndex + 1 });
      await this.playAd(this.adQueue[this.adIndex]);
    } finally {
      this.adSwitching = false;
    }
  }

  /** Corta la tanda y devuelve el programa al aire donde estaba. */
  stopAdBreak(reason = 'corte manual'): { ok: boolean } {
    if (!this.adPlaying) return { ok: false };
    this.adPlaying = false;
    this.adSwitching = false;
    this.adFailures = 0;
    this.adItemStartedAt = 0;
    if (this.adVideo) {
      try {
        this.adVideo.pause();
        this.adVideo.removeAttribute('src');
        this.adVideo.load();
      } catch {
        /* el anuncio ya estaba cerrado */
      }
    }
    const paused = this.pausedProgram;
    this.pausedProgram = null;
    if (paused) {
      const handle = this.handles.get(paused.sourceId);
      if (handle && handle.video === paused.video) {
        void paused.video.play().catch(() => {});
      } else {
        addLog('info', 'El programa pausado ya no está en escena: sigue la escena actual');
      }
    }
    this.adClock = 0;
    this.adQueue = [];
    this.adIndex = 0;
    setAdRuntime({
      active: false,
      current: '',
      index: 0,
      total: 0,
      remainingSec: 0,
      nextInSec: Math.round(getState().ads.intervalMin * 60),
    });
    addLog('info', `Tanda publicitaria finalizada (${reason})`);
    this.asrun('TANDA', `fin (${reason})`);
    return { ok: true };
  }

  private drawAdLayer(ctx: CanvasRenderingContext2D, w: number, h: number) {
    const st = getState();
    if (!this.adPlaying) return;
    const video = this.adVideo;
    if (video && drawable(video)) {
      this.drawContained(ctx, video, 'cover', 0, 0, w, h);
    } else {
      ctx.fillStyle = '#0a0d0a';
      ctx.fillRect(0, 0, w, h);
    }
    if (!st.ads.showBug) return;
    const total = Math.max(1, this.adQueue.length);
    const label = `PUBLICIDAD · ${Math.min(this.adIndex + 1, total)}/${total}`;
    const size = Math.max(12, Math.round(h * 0.026));
    ctx.save();
    ctx.font = `700 ${size}px Inter, Segoe UI, Arial, sans-serif`;
    const textWidth = ctx.measureText(label).width;
    const pad = size * 0.6;
    const boxH = size * 1.9;
    ctx.fillStyle = 'rgba(200, 16, 46, 0.94)';
    ctx.fillRect(w * 0.028, h * 0.045, textWidth + pad * 2, boxH);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, w * 0.028 + pad, h * 0.045 + boxH / 2 + 1);
    ctx.restore();
  }

  /* -------------------------------------------------------------- */
  /* respaldo de senal, diagnostico y registro de emision           */
  /* -------------------------------------------------------------- */

  streamBitrateKbps(): number {
    return this.streamKbpsValue;
  }

  isStreamRetrying(): boolean {
    return this.retry.wanted && !this.streaming;
  }

  cancelStreamRetry() {
    this.retry.cancel();
  }

  private hasSignal(source: Source): boolean {
    const handle = this.handles.get(source.id);
    if (!handle) return false;
    if (handle.video) return drawable(handle.video);
    if (handle.image) return drawable(handle.image);
    return !!handle.stream;
  }

  /** Cartel de respaldo cuando ninguna fuente visual del programa tiene imagen. */
  private drawSlate(ctx: CanvasRenderingContext2D, w: number, h: number, sceneName: string) {
    ctx.save();
    ctx.fillStyle = '#0a0d0a';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#c8102e';
    ctx.fillRect(0, h * 0.2, w, Math.max(6, Math.round(h * 0.012)));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#edf2e9';
    ctx.font = `800 ${Math.round(h * 0.085)}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.fillText('SIN SEÑAL', w / 2, h * 0.46);
    ctx.fillStyle = '#a7b2a4';
    ctx.font = `500 ${Math.round(h * 0.028)}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.fillText(sceneName.toUpperCase(), w / 2, h * 0.56);
    ctx.font = `500 ${Math.round(h * 0.022)}px Inter, Segoe UI, Arial, sans-serif`;
    ctx.fillText('ATELIER · comprobá la fuente al aire', w / 2, h * 0.63);
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, '0');
    ctx.textAlign = 'right';
    ctx.fillStyle = '#6e7d6a';
    ctx.fillText(
      `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
      w - w * 0.03,
      h - h * 0.05,
    );
    ctx.restore();
  }

  /** Agrega una linea al CSV de registro de emision. */
  private asrun(type: string, detail = '') {
    try {
      void window.atelier?.asrun?.append({ type, detail }).catch(() => {});
    } catch {
      /* la app puede correr sin registro */
    }
  }

  /** Nivelacion lenta del master hacia un nivel de referencia. */
  private startNormalizer() {
    if (this.normTicker) return;
    this.normTicker = window.setInterval(() => {
      const gain = this.normalizer?.gain;
      if (!this.normalizer || !gain || !this.audio) return;
      if (!getState().output.normalizeAudio) {
        if (Math.abs(gain.value - 1) > 0.01) gain.value = 1;
        return;
      }
      const level = this.masterMeter;
      if (level < 0.02) return;
      const target = 0.55;
      let next = gain.value;
      if (level > target * 1.25) next *= 0.97;
      else if (level < target * 0.55) next *= 1.02;
      next = Math.max(0.25, Math.min(3, next));
      if (Math.abs(next - gain.value) > 0.001) gain.value = next;
    }, 500);
  }

  private stopNormalizer() {
    if (this.normTicker) window.clearInterval(this.normTicker);
    this.normTicker = undefined;
  }

  private bindEncoderExit() {
    if (this.encoderExitBound) return;
    const api = window.atelier?.encoder;
    if (!api || typeof api.onExit !== 'function') return;
    this.encoderExitBound = true;
    api.onExit((payload) => this.handleEncoderExit(payload));
  }

  private handleEncoderExit(payload: { target: 'record' | 'stream'; code: number; detail?: string }) {
    // El proceso principal manda la última línea de ffmpeg: es lo que explica
    // el corte en el registro (clave rechazada, red, etc.).
    const detail = String(payload.detail || '').trim();
    const why = detail ? `: ${detail}` : '';
    if (payload.target === 'record') {
      if (!this.recording) return;
      this.recording = false;
      const path = this.recordPath;
      this.recordPath = null;
      this.teardownRecorder();
      addLog('error', `La grabación se interrumpió (ffmpeg ${payload.code})${why}. Puede quedar truncada.`);
      this.asrun('GRABACION', `interrumpida (ffmpeg ${payload.code})${detail ? ` · ${detail}` : ''}${path ? ` · ${path}` : ''}`);
      return;
    }
    if (!this.streaming) return;
    this.streaming = false;
    this.stopStreamMonitor();
    this.teardownStreamer();
    this.lastCutReason = detail || null;
    addLog('error', `Se cortó la transmisión (ffmpeg ${payload.code})${why}`);
    this.asrun('TRANSMISION', `corte inesperado (ffmpeg ${payload.code})${detail ? ` · ${detail}` : ''}`);
    this.scheduleStreamRetry();
  }

  private teardownRecorder() {
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      try {
        recorder.stop();
      } catch {
        /* ya detenido */
      }
    }
    this.stopVideo(this.recordStream);
    this.recordStream = null;
  }

  private teardownStreamer() {
    const recorder = this.streamer;
    this.streamer = null;
    if (recorder) {
      try {
        recorder.stop();
      } catch {
        /* ya detenido */
      }
    }
    this.stopVideo(this.streamStream);
    this.streamStream = null;
  }

  private scheduleStreamRetry() {
    const outcome = this.retry.onLost(
      () => this.streaming,
      () => void this.startStreaming(true),
    );
    if (outcome.exhausted) {
      addLog('error', 'No se pudo reconectar la transmisión después de 3 intentos');
      this.asrun('TRANSMISION', 'reconexión agotada');
      return;
    }
    if (!outcome.retry) return;
    addLog('warn', `Reintentando transmisión en ${outcome.delay / 1000}s (intento ${this.retry.attempt}/3)`);
  }

  private startStreamMonitor() {
    this.stopStreamMonitor();
    let lastBytes = this.streamBytes;
    let lastAt = Date.now();
    this.streamMonitor = window.setInterval(() => {
      const now = Date.now();
      const elapsed = Math.max(1, now - lastAt);
      this.streamKbpsValue = Math.max(0, Math.round(((this.streamBytes - lastBytes) * 8) / elapsed));
      lastBytes = this.streamBytes;
      lastAt = now;
    }, 1000);
  }

  private stopStreamMonitor() {
    if (this.streamMonitor) window.clearInterval(this.streamMonitor);
    this.streamMonitor = undefined;
    this.streamKbpsValue = 0;
  }

  /* -------------------------------------------------------------- */
  /* transiciones                                                   */
  /* -------------------------------------------------------------- */

  transitionTo(sceneId: string, type: TransitionType = 'fade', duration = 400) {
    const st = getState();
    if (sceneId === st.activeSceneId || !this.program) return;
    if (type !== 'cut' && duration > 0 && this.ctx && this.snapshot) {
      const sctx = this.snapshot.getContext('2d');
      if (sctx) {
        sctx.clearRect(0, 0, this.snapshot.width, this.snapshot.height);
        sctx.drawImage(this.program, 0, 0);
        this.transition = { start: performance.now(), duration, type };
      }
    } else {
      this.transition = null;
    }
    const previous = st.activeSceneId;
    setActiveScene(sceneId);
    if (st.studioMode) setPreviewScene(previous);
    const next = getState().scenes.find((scene) => scene.id === sceneId);
    this.asrun('ESCENA', `al aire: ${next?.name || sceneId}`);
  }

  /* -------------------------------------------------------------- */
  /* salidas                                                        */
  /* -------------------------------------------------------------- */

  private buildOutputStream(): MediaStream | null {
    if (!this.program || !this.dest) return null;
    const captured = this.program.captureStream(getState().output.fps);
    const tracks: MediaStreamTrack[] = [...captured.getVideoTracks()];
    const audioTrack = this.dest.stream.getAudioTracks()[0];
    if (audioTrack) tracks.push(audioTrack);
    return new MediaStream(tracks);
  }

  private stopVideo(stream: MediaStream | null) {
    stream?.getVideoTracks().forEach((track) => track.stop());
  }

  recordElapsed(): number {
    return this.recording ? Date.now() - this.recordStartedAt : 0;
  }

  streamElapsed(): number {
    return this.streaming ? Date.now() - this.streamStartedAt : 0;
  }

  private makeRecorder(stream: MediaStream, format: RecorderFormat, bitrateKbps: number): MediaRecorder {
    const options: any = {
      mimeType: format.mime,
      videoBitsPerSecond: Math.max(300, bitrateKbps) * 1000,
      audioBitsPerSecond: 160000,
      videoKeyframeIntervalDuration: 2000,
    };
    try {
      return new MediaRecorder(stream, options);
    } catch {
      return new MediaRecorder(stream, { mimeType: format.mime });
    }
  }

  /** `automatic` evita el diálogo y guarda con nombre automático (control remoto). */
  async startRecording(automatic = false): Promise<{ ok: boolean; error?: string }> {
    if (this.recording) return { ok: false, error: 'Ya se está grabando' };
    this.ensureAudio();
    if (!this.dest) return { ok: false, error: 'El motor de audio no está disponible' };
    const st = getState();
    const probe = await window.atelier.encoder.probe();
    const format = pickRecorderFormat(probe.available);
    const suggested = `atelier-${fileStamp()}.${probe.available ? format.ext : 'webm'}`;
    const target = automatic
      ? await window.atelier.recording.autoPath(suggested)
      : await window.atelier.dialog.saveRecording(suggested);
    if (!target) return { ok: false, error: 'cancelado' };

    const stream = this.buildOutputStream();
    if (!stream || !stream.getVideoTracks().length) {
      return { ok: false, error: 'No se pudo capturar la salida de video' };
    }

    if (probe.available) {
      const res = await window.atelier.encoder.start({
        target: 'record',
        codec: format.codec,
        inputFormat: format.inputFormat,
        outputPath: target,
        bitrateKbps: st.output.bitrateKbps,
        videoEncoder: st.output.videoEncoder,
        forceTranscode: st.output.forceTranscode,
      });
      if (!res.ok) {
        this.stopVideo(stream);
        return { ok: false, error: res.error || 'ffmpeg no pudo iniciar' };
      }
      this.recordUsesFfmpeg = true;
    } else {
      if (format.ext !== 'webm') {
        addLog('warn', 'ffmpeg no está disponible: se grabará en WebM sin recodificar');
      }
      this.recordUsesFfmpeg = false;
      this.chunks = [];
    }

    this.recordStream = stream;
    const recorder = this.makeRecorder(stream, format, st.output.bitrateKbps);
    recorder.ondataavailable = async (event) => {
      if (!event.data.size) return;
      if (this.recordUsesFfmpeg) {
        window.atelier.encoder.write('record', await event.data.arrayBuffer());
      } else {
        this.chunks.push(event.data);
      }
    };
    recorder.start(1000);

    this.recorder = recorder;
    this.recordFormat = format;
    this.recordPath = target;
    this.recording = true;
    this.recordStartedAt = Date.now();
    this.lastError = null;
    addLog('ok', `Grabando en ${target}`);
    this.asrun('GRABACION', `inicio · ${target}`);
    return { ok: true };
  }

  async stopRecording(): Promise<{ ok: boolean; path?: string; error?: string }> {
    const recorder = this.recorder;
    if (!recorder) return { ok: false, error: 'No se está grabando' };
    const path = this.recordPath;
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      recorder.onstop = done;
      setTimeout(done, 3000);
      try {
        recorder.stop();
      } catch {
        done();
      }
    });
    this.recorder = null;
    this.recording = false;
    await new Promise((resolve) => setTimeout(resolve, 400));

    if (this.recordUsesFfmpeg) {
      const result = await window.atelier.encoder.stop('record');
      this.stopVideo(this.recordStream);
      this.recordStream = null;
      if (result.ok) {
        addLog('ok', `Grabación guardada: ${path}`);
        this.asrun('GRABACION', `fin · ${path || ''}`);
        return { ok: true, path: path || undefined };
      }
      addLog('error', `ffmpeg terminó con código ${result.code}. ${result.stderr.slice(-240)}`);
      return { ok: false, path: path || undefined, error: result.stderr.slice(-240) };
    }

    this.stopVideo(this.recordStream);
    this.recordStream = null;
    if (!path) return { ok: false, error: 'Sin ruta de destino' };
    const blob = new Blob(this.chunks, { type: 'video/webm' });
    this.chunks = [];
    const buffer = await blob.arrayBuffer();
    const result = await window.atelier.file.write(path, buffer);
    if (result.ok) {
      addLog('ok', `Grabación guardada: ${path}`);
      this.asrun('GRABACION', `fin · ${path}`);
      return { ok: true, path };
    }
    addLog('error', `No se pudo guardar: ${result.error}`);
    return { ok: false, error: result.error };
  }

    async startStreaming(reconnect = false): Promise<{ ok: boolean; error?: string }> {
    if (this.streaming) return { ok: false, error: 'Ya se está transmitiendo' };
    if (!reconnect) this.retry.start();

    const st = getState();
    if (!st.stream.url.trim()) {
      this.retry.cancel();
      return { ok: false, error: 'Configurá el destino RTMP o SRT en Ajustes' };
    }
    const probe = await window.atelier.encoder.probe();
    if (!probe.available) {
      this.retry.cancel();
      return { ok: false, error: 'Se requiere ffmpeg para transmitir. Revisa Ajustes → Diagnóstico.' };
    }
    this.ensureAudio();
    if (!this.dest) {
      this.retry.cancel();
      return { ok: false, error: 'El motor de audio no está disponible' };
    }
    const format = pickRecorderFormat(true);
    const rtmpUrl = buildRtmpUrl(st.stream.url, st.stream.key);

    const started = await window.atelier.encoder.start({
      target: 'stream',
      codec: format.codec,
      inputFormat: format.inputFormat,
      rtmpUrl,
      bitrateKbps: st.output.bitrateKbps,
      videoEncoder: st.output.videoEncoder,
      forceTranscode: st.output.forceTranscode,
    });
    if (!started.ok) {
      if (reconnect) this.scheduleStreamRetry();
      else this.retry.cancel();
      return { ok: false, error: started.error || 'ffmpeg no pudo iniciar' };
    }

    const stream = this.buildOutputStream();
    if (!stream || !stream.getVideoTracks().length) {
      await window.atelier.encoder.stop('stream');
      this.retry.cancel();
      return { ok: false, error: 'No se pudo capturar la salida de video' };
    }

    this.streamStream = stream;
    const recorder = this.makeRecorder(stream, format, st.output.bitrateKbps);
    recorder.ondataavailable = async (event) => {
      if (!event.data.size) return;
      this.streamBytes += event.data.size;
      window.atelier.encoder.write('stream', await event.data.arrayBuffer());
    };
    recorder.start(1000);

    this.streamer = recorder;
    this.streamFormat = format;
    this.streaming = true;
    this.streamStartedAt = Date.now();
    this.lastError = null;
    this.lastCutReason = null;
    this.retry.onSuccess();
    this.startStreamMonitor();
    addLog('ok', `Transmitiendo a ${rtmpUrl.replace(/\/[^/]+$/, '/•••')} (${format.codec.toUpperCase()})`);
    this.asrun('TRANSMISION', `inicio · ${rtmpUrl.replace(/\/[^/]+$/, '/•••')}`);
    return { ok: true };
  }

  async stopStreaming(): Promise<{ ok: boolean; error?: string }> {
    this.retry.cancel();
    const recorder = this.streamer;
    if (!recorder) return { ok: false, error: 'No se está transmitiendo' };
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      recorder.onstop = done;
      setTimeout(done, 3000);
      try {
        recorder.stop();
      } catch {
        done();
      }
    });
    this.streamer = null;
    this.streaming = false;
    this.lastCutReason = null;
    this.stopStreamMonitor();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const result = await window.atelier.encoder.stop('stream');
    this.stopVideo(this.streamStream);
    this.streamStream = null;
    this.asrun('TRANSMISION', 'fin');
    if (result.ok) {
      addLog('ok', 'Transmisión finalizada');
      return { ok: true };
    }
    addLog('warn', `ffmpeg terminó con código ${result.code}. ${result.stderr.slice(-240)}`);
    return { ok: false, error: result.stderr.slice(-240) };
  }
}

export const engine = new StudioEngine();
export { StudioEngine };
