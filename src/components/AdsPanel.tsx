import { useState } from 'react';
import { engine } from '../engine/engine';
import { addLog, setAds } from '../state/store';
import { useStore } from '../state/useStore';

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

function mmss(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function AdsPanel() {
  const state = useStore();
  const ads = state.ads;
  const runtime = state.adRuntime;
  const [loading, setLoading] = useState(false);

  const scene = state.scenes.find((item) => item.id === state.activeSceneId);
  const programs = (scene?.sources || []).filter((source) => source.kind === 'media' || source.kind === 'playlist');

  const pickFolder = async () => {
    const dir = await window.atelier.dialog.openFolder({ title: 'Carpeta de publicidad' });
    if (!dir) return;
    setLoading(true);
    try {
      const result = await window.atelier.file.scan(dir, ['video']);
      if (!result.ok) {
        addLog('error', result.error || 'No se pudo leer la carpeta de publicidad');
        return;
      }
      setAds({ folder: dir, files: result.files.map((file) => file.path) });
      addLog(
        result.files.length ? 'ok' : 'warn',
        result.files.length
          ? `${result.files.length} anuncios cargados desde ${baseName(dir)}`
          : 'La carpeta no tiene videos compatibles',
      );
    } finally {
      setLoading(false);
    }
  };

  const rescan = async () => {
    if (!ads.folder) return;
    setLoading(true);
    try {
      const result = await window.atelier.file.scan(ads.folder, ['video']);
      if (result.ok) {
        setAds({ files: result.files.map((file) => file.path) });
        addLog('ok', `Biblioteca actualizada: ${result.files.length} anuncios`);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="ads-panel">
      <div className="section-head">
        <h3>Publicidad automática</h3>
        <span className={`badge ${runtime.active ? 'badge-live' : 'badge-neutral'}`}>
          {runtime.active ? 'TANDA AL AIRE' : 'EN ESPERA'}
        </span>
      </div>

      <label className="switch">
        <input type="checkbox" checked={ads.enabled} onChange={(event) => setAds({ enabled: event.target.checked })} />
        <span>Cortar a publicidad sin intervención</span>
      </label>
      <p className="hint">
        Pausa el programa, emite los anuncios de la carpeta y vuelve al video justo donde quedó. Todo automático.
      </p>

      <div className="field">
        <span>Carpeta de anuncios</span>
        <div className="row-actions">
          <button className="btn btn-small" onClick={pickFolder} disabled={loading}>
            {loading ? 'Leyendo…' : ads.folder ? 'Cambiar carpeta…' : 'Elegir carpeta…'}
          </button>
          {ads.folder && (
            <button className="btn btn-small btn-ghost" onClick={() => window.atelier.file.reveal(ads.folder)}>
              Abrir
            </button>
          )}
        </div>
        {ads.folder && (
          <span className="path-line" title={ads.folder}>
            {ads.folder}
          </span>
        )}
        <span className="hint">
          {ads.files.length} anuncios · se emiten en orden aleatorio en cada tanda
        </span>
        {ads.folder && (
          <button className="link" onClick={rescan} disabled={loading}>
            Volver a escanear la carpeta
          </button>
        )}
      </div>

      <label className="field">
        <span>Programa que se pausa</span>
        <select
          value={ads.programSourceId || ''}
          onChange={(event) => setAds({ programSourceId: event.target.value || null })}
        >
          <option value="">Automático (primer video al aire)</option>
          {programs.map((source) => (
            <option key={source.id} value={source.id}>
              {source.name}
            </option>
          ))}
        </select>
      </label>

      <div className="field-grid">
        <label className="field">
          <span>Tanda cada</span>
          <div className="field-input">
            <input
              type="number"
              min={1}
              max={180}
              value={ads.intervalMin}
              onChange={(event) => setAds({ intervalMin: Math.max(1, Number(event.target.value)) })}
            />
            <em>min</em>
          </div>
        </label>
        <label className="field">
          <span>Máximo por tanda</span>
          <div className="field-input">
            <input
              type="number"
              min={1}
              max={20}
              value={ads.maxPerBreak}
              onChange={(event) => setAds({ maxPerBreak: Math.max(1, Number(event.target.value)) })}
            />
            <em>spots</em>
          </div>
        </label>
        <label className="field">
          <span>Duración máxima</span>
          <div className="field-input">
            <input
              type="number"
              min={10}
              max={1800}
              step={10}
              value={ads.maxSeconds}
              onChange={(event) => setAds({ maxSeconds: Math.max(10, Number(event.target.value)) })}
            />
            <em>seg</em>
          </div>
        </label>
      </div>

      <label className="switch">
        <input type="checkbox" checked={ads.showBug} onChange={(event) => setAds({ showBug: event.target.checked })} />
        <span>Rótulo PUBLICIDAD sobre la tanda</span>
      </label>

      <div className="ad-status">
        {runtime.active ? (
          <>
            <div className="ad-now">
              <span className="micro-label">AL AIRE</span>
              <strong>{runtime.current || 'anuncio'}</strong>
            </div>
            <div className="ad-metrics">
              <span>
                spot {Math.max(1, runtime.index)}/{runtime.total || '—'}
              </span>
              <span className="mono">{mmss(runtime.remainingSec)}</span>
            </div>
          </>
        ) : (
          <div className="ad-metrics">
            <span>Próxima tanda</span>
            <span className="mono">{ads.enabled && ads.files.length ? mmss(runtime.nextInSec) : '—'}</span>
            <span className="hint">tandas emitidas: {runtime.breaks}</span>
          </div>
        )}
      </div>

      <div className="row-actions">
        <button className="btn btn-small btn-primary" onClick={() => void engine.startAdBreak()} disabled={!ads.files.length || runtime.active}>
          Tanda ahora
        </button>
        <button className="btn btn-small" onClick={() => engine.stopAdBreak()} disabled={!runtime.active}>
          Cortar tanda
        </button>
      </div>
      <p className="hint">
        El corte entra y sale del programa sin que el operador toque nada. Si estás grabando o transmitiendo, la tanda
        queda dentro de la señal.
      </p>
    </div>
  );
}
