import type {
  AdRuntime,
  AdSettings,
  AppState,
  LogEntry,
  OutputSettings,
  PhoneLink,
  PhonePairing,
  PhoneState,
  RundownItem,
  Scene,
  Source,
  SourceKind,
} from '../types';

/** Atelier Field sin servicio: no se abre ningún puerto al iniciar la app. */
export const INITIAL_PHONE_STATE: PhoneState = {
  status: 'off',
  enabled: false,
  port: null,
  secure: false,
  signalUrl: '',
  localUrls: [],
  publicSignalUrl: '',
  appUrl: '',
  turn: false,
  relay: { enabled: false },
  warnings: [],
  links: [],
  error: null,
  pairing: null,
  updatedAt: 0,
};

export const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);

export const PROFILES: Record<
  OutputSettings['profile'],
  { label: string; detail: string; width: number; height: number; fps: number; bitrateKbps: number }
> = {
  legacy: {
    label: 'Legado',
    detail: '480p · 24 fps · pensado para CPU antiguas',
    width: 854,
    height: 480,
    fps: 24,
    bitrateKbps: 1100,
  },
  standard: {
    label: 'Estándar',
    detail: '720p · 30 fps · equilibrio calidad / consumo',
    width: 1280,
    height: 720,
    fps: 30,
    bitrateKbps: 2800,
  },
  hd: {
    label: 'Alta definición',
    detail: '1080p · 30 fps · equipos con GPU',
    width: 1920,
    height: 1080,
    fps: 30,
    bitrateKbps: 5000,
  },
};

const fullFrame = () => ({ x: 0, y: 0, w: 1, h: 1, opacity: 1, rotation: 0 });

export function createSource(kind: SourceKind, patch: Partial<Source> = {}): Source {
  const base: Source = {
    id: uid(),
    name: kindLabel(kind),
    kind,
    visible: true,
    muted: false,
    volume: 1,
    solo: false,
    key: { mode: 'none', color: '#00ff3c', tolerance: 0.3, softness: 0.12 },
    transform: fullFrame(),
    fit: 'contain',
    loop: true,
  };
  if (kind === 'text') {
    Object.assign(base, {
      text: 'Texto en pantalla',
      fontSize: 48,
      fontFamily: 'Inter, Segoe UI, Arial, sans-serif',
      color: '#ffffff',
      bgColor: 'transparent',
      align: 'center',
      bold: true,
      scroll: false,
      scrollSpeed: 140,
      transform: { x: 0.06, y: 0.4, w: 0.88, h: 0.2, opacity: 1, rotation: 0 },
    });
  }
  if (kind === 'color') {
    Object.assign(base, { color: '#111512' });
  }
  if (kind === 'playlist') {
    Object.assign(base, { playlist: [], loop: true });
  }
  return { ...base, ...patch };
}

export function kindLabel(kind: SourceKind): string {
  switch (kind) {
    case 'camera':
      return 'Cámara';
    case 'display':
      return 'Pantalla';
    case 'media':
      return 'Video';
    case 'audio':
      return 'Audio';
    case 'image':
      return 'Imagen';
    case 'text':
      return 'Texto';
    case 'color':
      return 'Color';
    case 'mjpeg':
      return 'Secuencia IP';
    case 'stream':
      return 'Señal de red';
    case 'playlist':
      return 'Lista';
    case 'phone':
      return 'Atelier Field';
    default:
      return 'Fuente';
  }
}

function seedScenes(): Scene[] {
  const live: Scene = {
    id: uid(),
    name: 'EN VIVO',
    sources: [
      createSource('color', { name: 'Fondo estudio', color: '#111512' }),
      createSource('text', {
        name: 'Marca',
        text: 'ATELIER',
        fontSize: 104,
        bold: true,
        color: '#f7f9fc',
        transform: { x: 0.08, y: 0.26, w: 0.7, h: 0.2, opacity: 1, rotation: 0 },
      }),
      createSource('text', {
        name: 'Bajada',
        text: 'SUITE DE EMISIÓN · BAJO CONSUMO',
        fontSize: 30,
        color: '#ffb27a',
        align: 'left',
        transform: { x: 0.09, y: 0.47, w: 0.7, h: 0.08, opacity: 1, rotation: 0 },
      }),
      createSource('text', {
        name: 'Cintillo',
        text: 'ATELIER · TRANSMISIÓN EN VIVO · CALIDAD PROFESIONAL SIN RENOVAR EQUIPOS · ',
        fontSize: 30,
        bold: true,
        color: '#ffffff',
        bgColor: '#c8102e',
        align: 'left',
        scroll: true,
        scrollSpeed: 150,
        transform: { x: 0, y: 0.9, w: 1, h: 0.1, opacity: 1, rotation: 0 },
      }),
    ],
  };

  const standby: Scene = {
    id: uid(),
    name: 'ESPERA',
    sources: [
      createSource('color', { name: 'Fondo', color: '#080b10' }),
      createSource('text', {
        name: 'Aviso',
        text: 'VOLVEMOS EN BREVE',
        fontSize: 72,
        bold: true,
        color: '#f7f9fc',
        transform: { x: 0.1, y: 0.42, w: 0.8, h: 0.16, opacity: 1, rotation: 0 },
      }),
    ],
  };

  const credits: Scene = {
    id: uid(),
    name: 'CRÉDITOS',
    sources: [
      createSource('color', { name: 'Fondo', color: '#101820' }),
      createSource('text', {
        name: 'Créditos',
        text: 'REALIZACIÓN\nEQUIPO ATELIER',
        fontSize: 46,
        color: '#e7edf5',
        transform: { x: 0.2, y: 0.35, w: 0.6, h: 0.3, opacity: 1, rotation: 0 },
      }),
    ],
  };

  return [live, standby, credits];
}

export function defaultState(): AppState {
  const scenes = seedScenes();
  return {
    scenes,
    activeSceneId: scenes[0].id,
    previewSceneId: scenes[1].id,
    selectedSourceId: null,
    studioMode: true,
    output: {
      profile: 'legacy',
      width: PROFILES.legacy.width,
      height: PROFILES.legacy.height,
      fps: PROFILES.legacy.fps,
      bitrateKbps: PROFILES.legacy.bitrateKbps,
      showMultiview: true,
      monitorAudio: true,
      masterVolume: 1,
      limiter: true,
      normalizeAudio: false,
      videoEncoder: 'auto',
      forceTranscode: false,
    },
    stream: { url: '', key: '' },
    rundown: [],
    rundownRunning: false,
    rundownIndex: 0,
    rundownRemaining: 0,
    rundownStartAt: null,
    ads: {
      enabled: false,
      folder: '',
      files: [],
      intervalMin: 12,
      maxSeconds: 120,
      maxPerBreak: 4,
      programSourceId: null,
      showBug: true,
    },
    adRuntime: { active: false, current: '', index: 0, total: 0, remainingSec: 0, nextInSec: 0, breaks: 0 },
    phone: INITIAL_PHONE_STATE,
  };
}

let state: AppState = defaultState();
let logs: LogEntry[] = [];
const listeners = new Set<() => void>();

export function getState(): AppState {
  return state;
}

export function getLogs(): LogEntry[] {
  return logs;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit() {
  listeners.forEach((listener) => listener());
}

function persistable(s: AppState): Partial<AppState> {
  return {
    scenes: s.scenes,
    activeSceneId: s.activeSceneId,
    previewSceneId: s.previewSceneId,
    studioMode: s.studioMode,
    output: s.output,
    stream: s.stream,
    rundown: s.rundown,
    ads: s.ads,
  };
}

let persistTimer: number | undefined;
function schedulePersist() {
  if (typeof window === 'undefined' || !window.atelier) return;
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    window.atelier.config.save(persistable(state));
  }, 500);
}

export function setState(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
  const next = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...next };
  emit();
  schedulePersist();
}

export function initState(loaded: Partial<AppState> | null, system?: { cpuCount: number; memGB: number }) {
  if (loaded && Array.isArray(loaded.scenes) && loaded.scenes.length) {
    const scenes = loaded.scenes.map((scene) => ({
      ...scene,
      sources: (scene.sources || []).map((source) => ({
        ...createSource(source.kind),
        ...source,
        // El fondo por defecto viejo era azul marino (#0b1622), ajeno a la
        // paleta del sitio. Se migra al verde de la familia al cargar; solo ese
        // valor exacto, para no tocar un color elegido a mano.
        color:
          source.kind === 'color' && /^#0b1622$/i.test(String(source.color || ''))
            ? '#111512'
            : source.color,
        transform: { ...fullFrame(), ...(source.transform || {}) },
      })),
    }));
    const output: OutputSettings = { ...defaultState().output, ...(loaded.output || {}) };
    state = {
      ...defaultState(),
      ...loaded,
      scenes,
      output: {
        ...output,
        width: Math.round(output.width / 2) * 2,
        height: Math.round(output.height / 2) * 2,
      },
      activeSceneId: scenes.some((s) => s.id === loaded.activeSceneId) ? loaded.activeSceneId! : scenes[0].id,
      previewSceneId: scenes.some((s) => s.id === loaded.previewSceneId)
        ? loaded.previewSceneId!
        : scenes[Math.min(1, scenes.length - 1)].id,
      rundown: Array.isArray(loaded.rundown) ? loaded.rundown : [],
      ads: {
        ...defaultState().ads,
        ...(loaded.ads || {}),
        files: Array.isArray(loaded.ads?.files) ? loaded.ads!.files : [],
      },
      adRuntime: defaultState().adRuntime,
      phone: INITIAL_PHONE_STATE,
    };
  } else if (system) {
    const lowEnd = system.cpuCount <= 2 || system.memGB <= 4;
    const strong = system.cpuCount >= 8 && system.memGB >= 12;
    if (lowEnd || strong) {
      const profile = strong ? 'hd' : 'legacy';
      state = {
        ...state,
        output: {
          ...state.output,
          profile,
          width: PROFILES[profile].width,
          height: PROFILES[profile].height,
          fps: PROFILES[profile].fps,
          bitrateKbps: PROFILES[profile].bitrateKbps,
        },
      };
    }
  }
  state = { ...state, rundownRunning: false, rundownStartAt: null };
  emit();
  schedulePersist();
}

export function addLog(kind: LogEntry['kind'], text: string) {
  logs = [{ id: uid(), kind, text, at: Date.now() }, ...logs].slice(0, 60);
  emit();
}

export function clearLogs() {
  logs = [];
  emit();
}

export function activeScene(): Scene | undefined {
  return state.scenes.find((scene) => scene.id === state.activeSceneId);
}

export function sceneById(id: string): Scene | undefined {
  return state.scenes.find((scene) => scene.id === id);
}

/* ---------------------------------------------------------------- */
/* escenas                                                           */
/* ---------------------------------------------------------------- */

export function setActiveScene(id: string) {
  setState({ activeSceneId: id });
}

export function setPreviewScene(id: string) {
  setState({ previewSceneId: id });
}

export function setStudioMode(value: boolean) {
  setState({ studioMode: value });
}

export function selectSource(id: string | null) {
  setState({ selectedSourceId: id });
}

export function addScene(name?: string) {
  const scene: Scene = {
    id: uid(),
    name: name || `Escena ${state.scenes.length + 1}`,
    sources: [createSource('color', { name: 'Fondo', color: '#111512' })],
  };
  setState({ scenes: [...state.scenes, scene], activeSceneId: scene.id, selectedSourceId: null });
  return scene.id;
}

export function renameScene(id: string, name: string) {
  setState({ scenes: state.scenes.map((scene) => (scene.id === id ? { ...scene, name } : scene)) });
}

export function duplicateScene(id: string) {
  const scene = sceneById(id);
  if (!scene) return;
  const copy: Scene = {
    ...scene,
    id: uid(),
    name: `${scene.name} (copia)`,
    sources: scene.sources.map((source) => ({ ...source, id: uid(), transform: { ...source.transform } })),
  };
  setState({ scenes: [...state.scenes, copy] });
}

export function removeScene(id: string) {
  if (state.scenes.length <= 1) {
    addLog('warn', 'Debe quedar al menos una escena');
    return;
  }
  const scenes = state.scenes.filter((scene) => scene.id !== id);
  setState({
    scenes,
    activeSceneId: state.activeSceneId === id ? scenes[0].id : state.activeSceneId,
    previewSceneId: state.previewSceneId === id ? scenes[0].id : state.previewSceneId,
    selectedSourceId: null,
    rundown: state.rundown.filter((item) => item.sceneId !== id),
  });
}

/* ---------------------------------------------------------------- */
/* fuentes                                                           */
/* ---------------------------------------------------------------- */

function updateSceneSources(sceneId: string, updater: (sources: Source[]) => Source[]) {
  setState({
    scenes: state.scenes.map((scene) => (scene.id === sceneId ? { ...scene, sources: updater(scene.sources) } : scene)),
  });
}

export function addSource(sceneId: string, source: Source) {
  updateSceneSources(sceneId, (sources) => [...sources, source]);
  setState({ selectedSourceId: source.id });
}

/** Agrega muchas fuentes de una vez (importacion de carpetas). */
export function addSources(sceneId: string, incoming: Source[]) {
  if (!incoming.length) return;
  updateSceneSources(sceneId, (sources) => [...sources, ...incoming]);
  setState({ selectedSourceId: incoming[incoming.length - 1].id });
  addLog('ok', `${incoming.length} fuentes agregadas a la escena`);
}

export function updateSource(sceneId: string, sourceId: string, patch: Partial<Source>) {
  updateSceneSources(sceneId, (sources) =>
    sources.map((source) => (source.id === sourceId ? { ...source, ...patch } : source)),
  );
}

export function updateTransform(sceneId: string, sourceId: string, patch: Partial<Source['transform']>) {
  const scene = sceneById(sceneId);
  const source = scene?.sources.find((s) => s.id === sourceId);
  if (!source) return;
  updateSource(sceneId, sourceId, { transform: { ...source.transform, ...patch } });
}

export function removeSource(sceneId: string, sourceId: string) {
  updateSceneSources(sceneId, (sources) => sources.filter((source) => source.id !== sourceId));
  if (state.selectedSourceId === sourceId) setState({ selectedSourceId: null });
}

export function duplicateSource(sceneId: string, sourceId: string) {
  const scene = sceneById(sceneId);
  const source = scene?.sources.find((s) => s.id === sourceId);
  if (!source) return;
  const copy: Source = { ...source, id: uid(), name: `${source.name} (copia)`, transform: { ...source.transform } };
  addSource(sceneId, copy);
}

export function moveSource(sceneId: string, sourceId: string, direction: -1 | 1) {
  const scene = sceneById(sceneId);
  if (!scene) return;
  const index = scene.sources.findIndex((s) => s.id === sourceId);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= scene.sources.length) return;
  const sources = [...scene.sources];
  const [item] = sources.splice(index, 1);
  sources.splice(target, 0, item);
  updateSceneSources(sceneId, () => sources);
}

/* ---------------------------------------------------------------- */
/* salida y emisión                                                  */
/* ---------------------------------------------------------------- */

export function setOutput(patch: Partial<OutputSettings>) {
  setState({ output: { ...state.output, ...patch } });
}

export function applyProfile(profile: OutputSettings['profile']) {
  const preset = PROFILES[profile];
  setOutput({
    profile,
    width: preset.width,
    height: preset.height,
    fps: preset.fps,
    bitrateKbps: preset.bitrateKbps,
  });
}

export function setStream(patch: Partial<AppState['stream']>) {
  setState({ stream: { ...state.stream, ...patch } });
}

/* ---------------------------------------------------------------- */
/* parrilla                                                          */
/* ---------------------------------------------------------------- */

export function addRundownItem(item: Omit<RundownItem, 'id'>) {
  setState({ rundown: [...state.rundown, { ...item, id: uid() }] });
}

export function removeRundownItem(id: string) {
  setState({ rundown: state.rundown.filter((item) => item.id !== id) });
}

export function updateRundownItem(id: string, patch: Partial<RundownItem>) {
  setState({ rundown: state.rundown.map((item) => (item.id === id ? { ...item, ...patch } : item)) });
}

export function setRundownRunning(value: boolean) {
  setState({ rundownRunning: value });
}

export function setRundownIndex(index: number) {
  setState({ rundownIndex: index });
}

/* ---------------------------------------------------------------- */
/* anuncios                                                         */
/* ---------------------------------------------------------------- */

export function setAds(patch: Partial<AdSettings>) {
  setState({ ads: { ...state.ads, ...patch } });
}

/* ---------------------------------------------------------------- */
/* atelier phone                                                     */
/* ---------------------------------------------------------------- */

export const PHONE_STATE_LABEL: Record<PhoneLink['state'], string> = {
  esperando: 'En espera',
  conectando: 'Conectando',
  conectado: 'Conectado',
  reconectando: 'Reconectando',
  desconectado: 'Desconectado',
};

/** Fusiona el estado del servicio sin pisar los enlaces locales ni el QR. */
export function setPhoneStatus(patch: Partial<PhoneState>) {
  setState({ phone: { ...state.phone, ...patch, updatedAt: Date.now() } });
}

export function setPhoneLinks(links: PhoneLink[]) {
  const current = state.phone.links;
  const same =
    current.length === links.length &&
    links.every((link) => {
      const before = current.find((item) => item.id === link.id);
      return !!before && before.state === link.state && before.pgm.onAir === link.pgm.onAir;
    });
  setState({ phone: { ...state.phone, links, updatedAt: Date.now() } });
  if (same) return;
  for (const link of links) {
    const before = current.find((item) => item.id === link.id);
    if (before && before.state !== link.state) {
      addLog(link.state === 'conectado' ? 'ok' : link.state === 'desconectado' ? 'warn' : 'info',
        `${link.label}: ${PHONE_STATE_LABEL[link.state] || link.state}${link.detail ? ` · ${link.detail}` : ''}`);
    }
  }
}

export function setPhonePairing(pairing: PhonePairing | null) {
  setState({ phone: { ...state.phone, pairing } });
}

/** Estado de la tanda: cambia cada segundo, no se persiste en disco. */
export function setAdRuntime(patch: Partial<AdRuntime>) {
  const changed = (Object.keys(patch) as (keyof AdRuntime)[]).some(
    (key) => state.adRuntime[key] !== patch[key],
  );
  if (!changed) return;
  state = { ...state, adRuntime: { ...state.adRuntime, ...patch } };
  emit();
}

export function resetProject() {
  setState(defaultState());
  addLog('warn', 'Proyecto restablecido a los valores de fábrica');
}
