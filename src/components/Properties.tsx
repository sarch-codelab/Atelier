import { useEffect, useState } from 'react';
import { engine } from '../engine/engine';
import {
  PHONE_STATE_LABEL,
  duplicateSource,
  kindLabel,
  removeSource,
  updateSource,
  updateTransform,
} from '../state/store';
import { useStore } from '../state/useStore';
import type { ColorKey, PhoneLink, PhoneMetrics, Source } from '../types';

function MetricRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="diag-row">
      <span>{label}</span>
      <strong className="mono">{value}</strong>
    </div>
  );
}

const fmt = (value: number | undefined, suffix = '', decimals = 0) =>
  typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(decimals)}${suffix}` : '—';

function PhoneSourcePanel({ source, links }: { source: Source; links: PhoneLink[] }) {
  const link = links.find((item) => item.id === source.phoneLinkId) || null;
  const metrics: PhoneMetrics | null = link?.metrics || engine.phoneMetrics(source.phoneLinkId || '');
  return (
    <>
      <div className="section-head">
        <h3>Atelier Field</h3>
        <span className={`phone-pill ${link?.state || 'desconectado'}`}>
          {link ? PHONE_STATE_LABEL[link.state] || link.state : 'Sin teléfono'}
        </span>
      </div>
      {!source.phoneLinkId && (
        <p className="hint">
          Esta fuente está esperando un teléfono. Vinculá uno desde <strong>+ Fuente → Atelier Field</strong> o desde
          Ajustes → Atelier Field.
        </p>
      )}
      {link && (
        <>
          <p className="hint">
            {link.label}
            {link.peer?.name ? ` · ${link.peer.name}` : ''}
            {link.detail ? ` · ${link.detail}` : ''}
          </p>
          <div className="diag">
            <MetricRow label="Latencia (RTT)" value={fmt(metrics?.rttMs, ' ms')} />
            <MetricRow label="FPS recibidos" value={fmt(metrics?.fps, '', 1)} />
            <MetricRow label="Bitrate" value={fmt(metrics?.bitrateKbps, ' kbps')} />
            <MetricRow label="Pérdida de paquetes" value={fmt(metrics?.lossPercent, ' %', 2)} />
            <MetricRow label="Cuadros descartados" value={fmt(metrics?.framesDropped)} />
            <MetricRow label="Jitter" value={fmt(metrics?.jitterMs, ' ms', 1)} />
            <MetricRow
              label="Resolución"
              value={metrics?.width && metrics?.height ? `${metrics.width}×${metrics.height}` : '—'}
            />
            <MetricRow label="Códec" value={metrics?.codec || '—'} />
          </div>
          <p className="hint">
            Son métricas del receptor en esta PC (getStats de WebRTC). Si el teléfono no reporta un valor, se muestra
            «—»: ATELIER no estima ni inventa números.
          </p>
        </>
      )}
    </>
  );
}

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

const MEDIA_FILTERS: Record<string, { name: string; extensions: string[] }[]> = {
  media: [
    { name: 'Video', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'ts', 'mxf'] },
    { name: 'Todos', extensions: ['*'] },
  ],
  audio: [
    { name: 'Audio', extensions: ['mp3', 'wav', 'aac', 'm4a', 'ogg', 'flac'] },
    { name: 'Todos', extensions: ['*'] },
  ],
  image: [
    { name: 'Imagen', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] },
    { name: 'Todos', extensions: ['*'] },
  ],
};

function NumberField({
  label,
  value,
  onChange,
  step = 1,
  min,
  max,
  suffix,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  step?: number;
  min?: number;
  max?: number;
  suffix?: string;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <div className="field-input">
        <input
          type="number"
          value={Number.isFinite(value) ? Math.round(value * 100) / 100 : 0}
          step={step}
          min={min}
          max={max}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        {suffix && <em>{suffix}</em>}
      </div>
    </label>
  );
}

function Card({
  title,
  meta,
  open = true,
  children,
}: {
  title: string;
  meta?: string;
  open?: boolean;
  children: React.ReactNode;
}) {
  return (
    <details className="prop-card" open={open}>
      <summary>
        <span className="prop-card-title">{title}</span>
        {meta && <span className="prop-card-meta">{meta}</span>}
      </summary>
      <div className="prop-card-body">{children}</div>
    </details>
  );
}

export function Properties() {
  const state = useStore();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const scene = state.scenes.find((item) => item.id === state.activeSceneId);
  const source = scene?.sources.find((item) => item.id === state.selectedSourceId);

  useEffect(() => {
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((list) => setDevices(list.filter((device) => device.kind === 'videoinput')))
      .catch(() => setDevices([]));
  }, [state.selectedSourceId]);

  if (!scene || !source) {
    return (
      <div className="empty-state">
        <span className="empty-icon">▤</span>
        <strong>Sin fuente seleccionada</strong>
        <p className="hint">Elegí una fuente de la escena para editar su contenido, posición y tamaño.</p>
        <p className="hint">También podés moverla y redimensionarla sobre el monitor de programa.</p>
      </div>
    );
  }

  const set = (patch: Partial<Source>) => updateSource(scene.id, source.id, patch);
  const setT = (patch: Partial<Source['transform']>) => updateTransform(scene.id, source.id, patch);
  const hasFile = ['media', 'audio', 'image'].includes(source.kind);
  const hasFit = ['camera', 'display', 'media', 'image', 'mjpeg', 'stream', 'playlist', 'phone'].includes(source.kind);
  const colorKey: ColorKey = source.key || { mode: 'none', color: '#00ff3c', tolerance: 0.3, softness: 0.12 };
  const setKey = (patch: Partial<ColorKey>) => set({ key: { ...colorKey, ...patch } });
  const playlistPos = source.kind === 'playlist' ? engine.playlistState(source.id) : null;
  const playlistFiles = source.playlist || [];

  const replaceFile = async () => {
    const path = await window.atelier.dialog.open({
      title: 'Seleccionar archivo',
      filters: MEDIA_FILTERS[source.kind] || MEDIA_FILTERS.media,
    });
    if (path && typeof path === 'string') set({ src: path, name: baseName(path) });
  };

  return (
    <div className="properties">
      <div className="prop-hero">
        <div className="prop-hero-text">
          <span>Fuente seleccionada</span>
          <strong title={source.name}>{source.name || 'Sin nombre'}</strong>
        </div>
        <span className="badge badge-neutral">{kindLabel(source.kind)}</span>
      </div>

      <Card title="Contenido" meta={kindLabel(source.kind)}>
        <label className="field">
          <span>Nombre</span>
          <input type="text" value={source.name} onChange={(event) => set({ name: event.target.value })} />
        </label>

        {hasFile && (
          <div className="row-actions">
            <button className="btn btn-small" onClick={replaceFile}>
              Reemplazar archivo
            </button>
            <span className="hint file-name" title={source.src}>
              {source.src ? baseName(source.src) : 'sin archivo'}
            </span>
          </div>
        )}

        {source.kind === 'camera' && (
          <label className="field">
            <span>Dispositivo</span>
            <select value={source.deviceId || ''} onChange={(event) => set({ deviceId: event.target.value || undefined })}>
              <option value="">Cámara predeterminada</option>
              {devices.map((device, index) => (
                <option key={device.deviceId} value={device.deviceId}>
                  {device.label || `Cámara ${index + 1}`}
                </option>
              ))}
            </select>
          </label>
        )}

        {source.kind === 'phone' && <PhoneSourcePanel source={source} links={state.phone.links} />}

        {source.kind === 'mjpeg' && (
          <label className="field">
            <span>URL de la secuencia</span>
            <input
              type="text"
              placeholder="http://192.168.0.10/video.mjpg"
              value={source.url || ''}
              onChange={(event) => set({ url: event.target.value })}
            />
          </label>
        )}

        {source.kind === 'stream' && (
          <>
            <label className="field">
              <span>Dirección de la señal</span>
              <input
                type="text"
                placeholder="rtsp://192.168.0.20:554/cam1"
                value={source.url || ''}
                onChange={(event) => set({ url: event.target.value })}
              />
            </label>
            <label className="field">
              <span>Formato de entrada</span>
              <select
                value={source.streamFormat || 'auto'}
                onChange={(event) => set({ streamFormat: event.target.value as Source['streamFormat'] })}
              >
                <option value="auto">Detectar automáticamente</option>
                <option value="rtsp">RTSP (cámaras IP)</option>
                <option value="srt">SRT (enlace de contribución)</option>
                <option value="http">HTTP / HLS</option>
                <option value="rtmp">RTMP</option>
                <option value="udp">UDP / MPEG-TS</option>
                <option value="ndi">NDI</option>
                <option value="decklink">SDI/HDMI DeckLink</option>
              </select>
            </label>
            <p className="hint">
              La señal se recodifica a H.264 para el motor; al cambiar la dirección la fuente se reconecta sola.
            </p>
          </>
        )}

        {(source.kind === 'media' || source.kind === 'audio' || source.kind === 'playlist') && (
          <label className="switch small">
            <input type="checkbox" checked={source.loop} onChange={(event) => set({ loop: event.target.checked })} />
            <span>Repetir en bucle</span>
          </label>
        )}

        {source.kind === 'playlist' && (
          <div className="field">
            <span>Lista de reproducción</span>
            <div className="playlist-bar">
              <button className="btn btn-small" onClick={() => engine.playlistSkip(source.id, -1)}>
                ◀ Anterior
              </button>
              <span className="mono playlist-counter">
                {playlistPos ? `${playlistPos.index + 1} / ${playlistPos.total}` : `${playlistFiles.length} archivos`}
              </span>
              <button className="btn btn-small" onClick={() => engine.playlistSkip(source.id, 1)}>
                Siguiente ▶
              </button>
            </div>
            <div className="file-list compact">
              {playlistFiles.slice(0, 40).map((file, index) => (
                <div key={`${file}-${index}`} className={`file-row ${playlistPos?.index === index ? 'is-current' : ''}`}>
                  <span className="file-name">{baseName(file)}</span>
                </div>
              ))}
              {playlistFiles.length > 40 && <p className="hint">… y {playlistFiles.length - 40} más</p>}
            </div>
          </div>
        )}

        {source.kind === 'audio' && (
          <label className="switch small">
            <input
              type="checkbox"
              checked={!source.muted}
              onChange={(event) => set({ muted: !event.target.checked })}
            />
            <span>Audio activo</span>
          </label>
        )}

        {source.kind === 'color' && (
          <label className="field">
            <span>Color</span>
            <div className="color-row">
              <input type="color" value={source.color || '#111512'} onChange={(event) => set({ color: event.target.value })} />
              <input type="text" value={source.color || ''} onChange={(event) => set({ color: event.target.value })} />
            </div>
          </label>
        )}

        {source.kind === 'text' && (
          <>
            <label className="field">
              <span>Texto</span>
              <textarea rows={3} value={source.text || ''} onChange={(event) => set({ text: event.target.value })} />
            </label>
            <div className="field-grid">
              <NumberField label="Tamaño" value={source.fontSize || 48} onChange={(value) => set({ fontSize: value })} suffix="px" />
              <label className="field">
                <span>Alineación</span>
                <select value={source.align || 'center'} onChange={(event) => set({ align: event.target.value as Source['align'] })}>
                  <option value="left">Izquierda</option>
                  <option value="center">Centro</option>
                  <option value="right">Derecha</option>
                </select>
              </label>
            </div>
            <div className="field-grid">
              <label className="field">
                <span>Color de texto</span>
                <input type="color" value={source.color || '#ffffff'} onChange={(event) => set({ color: event.target.value })} />
              </label>
              <label className="field">
                <span>Fondo</span>
                <div className="color-row">
                  <input
                    type="color"
                    value={source.bgColor && source.bgColor !== 'transparent' ? source.bgColor : '#000000'}
                    onChange={(event) => set({ bgColor: event.target.value })}
                  />
                  <button className="btn btn-small" onClick={() => set({ bgColor: 'transparent' })}>
                    Sin fondo
                  </button>
                </div>
              </label>
            </div>
            <label className="switch small">
              <input type="checkbox" checked={!!source.bold} onChange={(event) => set({ bold: event.target.checked })} />
              <span>Negrita</span>
            </label>
            <label className="switch small">
              <input type="checkbox" checked={!!source.scroll} onChange={(event) => set({ scroll: event.target.checked })} />
              <span>Cintillo deslizante</span>
            </label>
            {source.scroll && (
              <NumberField
                label="Velocidad"
                value={source.scrollSpeed || 140}
                onChange={(value) => set({ scrollSpeed: value })}
                suffix="px/s"
                step={10}
                min={20}
              />
            )}
          </>
        )}
      </Card>

      <Card
        title="Posición y tamaño"
        meta={`${Math.round(source.transform.w * 100)}% × ${Math.round(source.transform.h * 100)}%`}
      >
        <div className="field-grid">
          <NumberField label="X" value={source.transform.x * 100} onChange={(value) => setT({ x: value / 100 })} suffix="%" step={0.5} />
          <NumberField label="Y" value={source.transform.y * 100} onChange={(value) => setT({ y: value / 100 })} suffix="%" step={0.5} />
        </div>
        <div className="field-grid">
          <NumberField label="Ancho" value={source.transform.w * 100} onChange={(value) => setT({ w: Math.max(0.01, value / 100) })} suffix="%" step={0.5} />
          <NumberField label="Alto" value={source.transform.h * 100} onChange={(value) => setT({ h: Math.max(0.01, value / 100) })} suffix="%" step={0.5} />
        </div>

        <label className="field">
          <span>Opacidad · {Math.round(source.transform.opacity * 100)}%</span>
          <input
            className="slider"
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={source.transform.opacity}
            onChange={(event) => setT({ opacity: Number(event.target.value) })}
          />
        </label>

        <NumberField
          label="Rotación"
          value={source.transform.rotation}
          onChange={(value) => setT({ rotation: value })}
          suffix="°"
          step={1}
          min={-180}
          max={180}
        />

        {hasFit && (
          <label className="field">
            <span>Ajuste de imagen</span>
            <select value={source.fit} onChange={(event) => set({ fit: event.target.value as Source['fit'] })}>
              <option value="contain">Contener (barras)</option>
              <option value="cover">Cubrir (recortar)</option>
              <option value="stretch">Estirar</option>
            </select>
          </label>
        )}

        <div className="row-actions">
          <button className="btn btn-small" onClick={() => setT({ x: 0, y: 0, w: 1, h: 1, rotation: 0 })}>
            Pantalla completa
          </button>
          <button className="btn btn-small" onClick={() => setT({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 })}>
            Encuadrar 80%
          </button>
        </div>
        <div className="row-actions">
          <button className="btn btn-small" onClick={() => setT({ x: 0.68, y: 0.04, w: 0.28, h: 0.28 })}>
            PiP arriba
          </button>
          <button className="btn btn-small" onClick={() => setT({ x: 0, y: 0, w: 0.5, h: 1 })}>
            Mitad izquierda
          </button>
          <button className="btn btn-small" onClick={() => setT({ x: 0.5, y: 0, w: 0.5, h: 1 })}>
            Mitad derecha
          </button>
          <button className="btn btn-small" onClick={() => setT({ x: 0, y: 0.72, w: 1, h: 0.28 })}>
            Franja inferior
          </button>
        </div>
        <p className="hint">
          Los encuadres rápidos son la base de una composición: poné una capa como PiP o en una mitad y sumale otra
          fuente debajo para hacer picture-in-picture o pantalla dividida.
        </p>
      </Card>

      {hasFit && (
        <Card
          title="Clave de color"
          meta={colorKey.mode === 'none' ? 'sin clave' : colorKey.mode === 'chroma' ? 'croma' : 'luminancia'}
          open={colorKey.mode !== 'none'}
        >
          <label className="field">
            <span>Modo</span>
            <select value={colorKey.mode} onChange={(event) => setKey({ mode: event.target.value as ColorKey['mode'] })}>
              <option value="none">Sin clave (imagen completa)</option>
              <option value="chroma">Croma (fondo verde o azul)</option>
              <option value="luma">Luminancia (fondo oscuro)</option>
            </select>
          </label>

          {colorKey.mode === 'chroma' && (
            <label className="field">
              <span>Color a quitar</span>
              <div className="color-row">
                <input type="color" value={colorKey.color} onChange={(event) => setKey({ color: event.target.value })} />
                <input type="text" value={colorKey.color} onChange={(event) => setKey({ color: event.target.value })} />
              </div>
            </label>
          )}

          {colorKey.mode !== 'none' && (
            <>
              <label className="field">
                <span>Tolerancia · {Math.round(colorKey.tolerance * 100)}%</span>
                <input
                  className="slider"
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={colorKey.tolerance}
                  onChange={(event) => setKey({ tolerance: Number(event.target.value) })}
                />
              </label>
              <label className="field">
                <span>Suavizado del borde · {Math.round(colorKey.softness * 100)}%</span>
                <input
                  className="slider"
                  type="range"
                  min={0}
                  max={0.5}
                  step={0.01}
                  value={colorKey.softness}
                  onChange={(event) => setKey({ softness: Number(event.target.value) })}
                />
              </label>
              <p className="hint">
                La clave trabaja a 1280 px de ancho y se escala al encuadre: cuesta CPU solo en las fuentes que la
                tienen activa. Si la imagen no se puede leer (una URL que no autoriza el lienzo) se muestra sin
                recortar, en vez de quedar en negro.
              </p>
            </>
          )}
        </Card>
      )}

      <div className="prop-actions">
        <button className="btn btn-small" onClick={() => duplicateSource(scene.id, source.id)}>
          Duplicar
        </button>
        <button className="btn btn-small btn-danger" onClick={() => removeSource(scene.id, source.id)}>
          Eliminar fuente
        </button>
      </div>
    </div>
  );
}
