import { useState } from 'react';
import { addRundownItem, removeRundownItem, updateRundownItem } from '../state/store';
import { useStore } from '../state/useStore';
import { resetRundown, skipRundownItem, startRundown, stopRundown } from '../state/rundown';

function formatSeconds(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function Rundown() {
  const state = useStore();
  const [title, setTitle] = useState('');
  const [sceneId, setSceneId] = useState(state.scenes[0]?.id || '');
  const [duration, setDuration] = useState(60);

  const add = () => {
    if (!sceneId) return;
    addRundownItem({ title: title.trim() || 'Bloque', sceneId, duration: Math.max(3, duration) });
    setTitle('');
  };

  return (
    <div className="rundown">
      <div className="section-head">
        <h3>Parrilla automática</h3>
        <span className="badge badge-neutral">{state.rundown.length} bloques</span>
      </div>

      <div className="rundown-form">
        <input
          type="text"
          placeholder="Título del bloque"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <select value={sceneId} onChange={(event) => setSceneId(event.target.value)}>
          {state.scenes.map((scene) => (
            <option key={scene.id} value={scene.id}>
              {scene.name}
            </option>
          ))}
        </select>
        <div className="inline">
          <input
            type="number"
            min={3}
            step={5}
            value={duration}
            onChange={(event) => setDuration(Number(event.target.value))}
          />
          <span className="hint">seg</span>
          <button className="btn btn-small btn-primary" onClick={add}>
            Agregar
          </button>
        </div>
      </div>

      <div className="rundown-list">
        {state.rundown.length === 0 && <p className="empty">Agrega bloques para automatizar la emisión.</p>}
        {state.rundown.map((item, index) => {
          const scene = state.scenes.find((s) => s.id === item.sceneId);
          const isCurrent = state.rundownRunning && index === state.rundownIndex;
          return (
            <div key={item.id} className={`rundown-item ${isCurrent ? 'is-current' : ''}`}>
              <span className="rundown-index">{index + 1}</span>
              <div className="rundown-body">
                <input
                  className="rundown-title"
                  value={item.title}
                  onChange={(event) => updateRundownItem(item.id, { title: event.target.value })}
                />
                <div className="rundown-meta">
                  <span>{scene?.name || 'escena eliminada'}</span>
                  <span className="mono">{formatSeconds(item.duration)}</span>
                  <input
                    className="mini-number"
                    type="number"
                    min={3}
                    step={5}
                    value={item.duration}
                    onChange={(event) => updateRundownItem(item.id, { duration: Math.max(3, Number(event.target.value)) })}
                  />
                </div>
              </div>
              {isCurrent ? (
                <span className="countdown">{formatSeconds(state.rundownRemaining)}</span>
              ) : (
                <button className="icon-btn tiny" onClick={() => removeRundownItem(item.id)} title="Quitar">
                  ✕
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="row-actions">
        {state.rundownRunning ? (
          <button className="btn btn-small btn-danger" onClick={stopRundown}>
            Detener parrilla
          </button>
        ) : (
          <button className="btn btn-small btn-primary" onClick={startRundown} disabled={!state.rundown.length}>
            Iniciar parrilla
          </button>
        )}
        <button className="btn btn-small" onClick={skipRundownItem} disabled={!state.rundown.length}>
          Siguiente
        </button>
        <button className="btn btn-small" onClick={resetRundown} disabled={!state.rundown.length}>
          Reiniciar
        </button>
      </div>
      <p className="hint">
        La parrilla envía cada escena al programa con fundido al terminar su duración. Ideal para tandas, continuidad y
        emisión desatendida.
      </p>
    </div>
  );
}
