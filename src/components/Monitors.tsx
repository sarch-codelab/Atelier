import { useEffect, useRef, useState } from 'react';
import { engine } from '../engine/engine';
import { duplicateSource, getState, selectSource, updateSource, updateTransform } from '../state/store';
import { openContextMenu } from './ContextMenu';
import { useStore } from '../state/useStore';
import type { TransitionType } from '../types';

/** Lienzo que se redibuja solo, leyendo siempre el estado actual. */
function LiveTile({ sceneId, sourceId }: { sceneId?: string; sourceId?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let raf = 0;
    let last = 0;
    const loop = (time: number) => {
      raf = requestAnimationFrame(loop);
      if (time - last < 100) return;
      last = time;
      const canvas = ref.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const st = getState();
      if (sceneId) {
        engine.drawSceneTo(ctx, sceneId, canvas.width, canvas.height);
        return;
      }
      const scene = st.scenes.find((item) => item.id === st.activeSceneId);
      const live = scene?.sources.find((item) => item.id === sourceId);
      if (live) engine.drawSourceTo(ctx, live, canvas.width, canvas.height);
      else {
        ctx.fillStyle = '#0a0d0a';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [sceneId, sourceId]);

  return <canvas ref={ref} width={352} height={198} />;
}

export function Monitors({ onAddSource }: { onAddSource: () => void }) {
  const state = useStore();
  const programRef = useRef<HTMLCanvasElement>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const [transition, setTransition] = useState<TransitionType>('fade');
  const [duration, setDuration] = useState(400);
  const [editing, setEditing] = useState(true);
  const [clean, setClean] = useState(false);

  /*
   * Salida limpia: el lienzo del programa a pantalla completa, sin paneles ni
   * controles. Es lo que va a un monitor de confianza o a una segunda pantalla;
   * no agrega una decodificación nueva, se limita a ocultar la interfaz.
   */
  useEffect(() => {
    document.body.classList.toggle('is-clean-feed', clean);
    return () => document.body.classList.remove('is-clean-feed');
  }, [clean]);

  useEffect(() => {
    if (!clean) return;
    const onFullscreen = () => {
      if (!document.fullscreenElement) setClean(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setClean(false);
    };
    document.addEventListener('fullscreenchange', onFullscreen);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreen);
      window.removeEventListener('keydown', onKey);
    };
  }, [clean]);

  const toggleClean = () => {
    if (clean) {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      setClean(false);
      return;
    }
    setClean(true);
    void document.documentElement.requestFullscreen().catch(() => {});
  };

  useEffect(() => {
    if (programRef.current) engine.attach(programRef.current);
  }, []);

  useEffect(() => {
    let raf = 0;
    let last = 0;
    const loop = (time: number) => {
      raf = requestAnimationFrame(loop);
      if (time - last < 80) return;
      last = time;
      const canvas = previewRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const st = getState();
      engine.drawSceneTo(ctx, st.studioMode ? st.previewSceneId : st.activeSceneId, canvas.width, canvas.height);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  const scene = state.scenes.find((item) => item.id === state.activeSceneId);
  const previewScene = state.scenes.find((item) => item.id === state.previewSceneId);
  const selected = scene?.sources.find((item) => item.id === state.selectedSourceId);
  const previewWidth = 480;
  const previewHeight = Math.round((previewWidth * state.output.height) / Math.max(1, state.output.width));
  const sources = scene ? [...scene.sources].reverse() : [];

  const take = (type: TransitionType) => {
    if (!state.studioMode) return;
    const target = state.previewSceneId;
    if (!target) return;
    engine.transitionTo(target, type, type === 'cut' ? 0 : duration);
  };

  const startDrag = (event: React.PointerEvent, mode: 'move' | 'resize') => {
    if (!scene || !selected || !overlayRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = overlayRef.current.getBoundingClientRect();
    const origin = { x: event.clientX, y: event.clientY, t: { ...selected.transform } };
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - origin.x) / Math.max(1, rect.width);
      const dy = (ev.clientY - origin.y) / Math.max(1, rect.height);
      if (mode === 'move') {
        updateTransform(scene.id, selected.id, {
          x: Math.max(-1, Math.min(2, origin.t.x + dx)),
          y: Math.max(-1, Math.min(2, origin.t.y + dy)),
        });
      } else {
        updateTransform(scene.id, selected.id, {
          w: Math.max(0.05, Math.min(3, origin.t.w + dx)),
          h: Math.max(0.05, Math.min(3, origin.t.h + dy)),
        });
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  };

  return (
    <div className="monitors">
      {clean && (
        <button type="button" className="clean-exit" onClick={toggleClean}>
          Salir · Esc
        </button>
      )}
      <div className="monitor-grid">
        <section className="monitor monitor-program">
          <div className="monitor-head">
            <span className="badge badge-live">PROGRAMA · AL AIRE</span>
            <span className="monitor-meta">{scene?.name}</span>
            <span className="monitor-meta right">
              <em>{state.output.width}×{state.output.height}</em>
              <em>{state.output.fps} fps</em>
              <em>{state.output.bitrateKbps} kbps</em>
            </span>
          </div>
          <div
            className="canvas-wrap"
            ref={overlayRef}
            data-ctx={scene && selected ? '' : undefined}
            onContextMenu={(event) => {
              if (!scene || !selected) return;
              openContextMenu(
                event,
                [
                  {
                    label: 'Pantalla completa',
                    onSelect: () => updateTransform(scene.id, selected.id, { x: 0, y: 0, w: 1, h: 1, rotation: 0 }),
                  },
                  {
                    label: 'Encuadrar 80%',
                    onSelect: () => updateTransform(scene.id, selected.id, { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }),
                  },
                  { separator: true },
                  { label: 'Duplicar capa', onSelect: () => duplicateSource(scene.id, selected.id) },
                  {
                    label: selected.visible ? 'Ocultar capa' : 'Mostrar capa',
                    onSelect: () => updateSource(scene.id, selected.id, { visible: !selected.visible }),
                  },
                ],
                selected.name,
              );
            }}
          >
            <canvas ref={programRef} className="canvas" width={state.output.width} height={state.output.height} />
            {editing && selected && scene && !state.adRuntime.active && (
              <div
                className="layer-box"
                style={{
                  left: `${selected.transform.x * 100}%`,
                  top: `${selected.transform.y * 100}%`,
                  width: `${selected.transform.w * 100}%`,
                  height: `${selected.transform.h * 100}%`,
                }}
                onPointerDown={(event) => startDrag(event, 'move')}
                title="Arrastra para mover la capa"
              >
                <span className="layer-tag">{selected.name}</span>
                <span className="resize-handle" onPointerDown={(event) => startDrag(event, 'resize')} />
              </div>
            )}
          </div>
          <div className="monitor-foot">
            <button
              className={`btn btn-small ${editing ? 'btn-active' : ''}`}
              onClick={() => setEditing((value) => !value)}
            >
              {editing ? 'Edición de capas: activa' : 'Editar capas'}
            </button>
            <button
              className="btn btn-small"
              onClick={toggleClean}
              title="Salida limpia a pantalla completa: solo el programa, sin interfaz"
            >
              {clean ? 'Salir de la salida' : 'Salida limpia'}
            </button>
            <span className="hint">
              {state.adRuntime.active
                ? 'Tanda publicitaria al aire: el lienzo muestra los anuncios'
                : selected
                  ? `Capa seleccionada: ${selected.name}`
                  : 'Selecciona una fuente para moverla en el lienzo'}
            </span>
          </div>
        </section>

        <section className={`monitor monitor-preview ${state.studioMode ? '' : 'is-disabled'}`}>
          <div className="monitor-head">
            <span className="badge badge-pvw">PREVISUALIZACIÓN</span>
            <span className="monitor-meta">{state.studioMode ? previewScene?.name : 'Modo directo'}</span>
          </div>
          <div className="canvas-wrap small">
            <canvas ref={previewRef} className="canvas" width={previewWidth} height={previewHeight} />
          </div>
          <div className="transition-bar">
            <button className="btn btn-cut" onClick={() => take('cut')} disabled={!state.studioMode} title="Corte directo (tecla C)">
              CORTE <kbd>C</kbd>
            </button>
            <button className="btn btn-take" onClick={() => take(transition)} disabled={!state.studioMode} title="Transición con fundido (tecla T)">
              TRANSICIÓN <kbd>T</kbd>
            </button>
            <select
              className="select compact"
              value={transition}
              onChange={(event) => setTransition(event.target.value as TransitionType)}
            >
              <option value="fade">Fundido</option>
              <option value="slide">Deslizar</option>
              <option value="wipe">Barrido</option>
            </select>
            <input
              className="slider"
              type="range"
              min={100}
              max={2000}
              step={100}
              value={duration}
              onChange={(event) => setDuration(Number(event.target.value))}
            />
            <span className="mono">{(duration / 1000).toFixed(1)}s</span>
          </div>
        </section>
      </div>

      {state.output.showMultiview && (
        <section className="multiview">
          <div className="multiview-head">
            <h3>Multivista</h3>
            <span className="hint">
              Programa, previsualización y {scene?.sources.length || 0} fuentes de la escena activa
            </span>
            <button className="btn btn-small" onClick={onAddSource}>
              + Fuente
            </button>
          </div>
          <div className="mv-grid">
            <div className="mv-tile is-program">
              <LiveTile sceneId={state.activeSceneId} />
              <div className="mv-label">
                <span>{scene?.name || 'Programa'}</span>
                <em className="mv-badge is-live">PGM</em>
              </div>
            </div>
            {state.studioMode && state.previewSceneId && (
              <div className="mv-tile is-preview">
                <LiveTile sceneId={state.previewSceneId} />
                <div className="mv-label">
                  <span>{previewScene?.name || 'Previsualización'}</span>
                  <em className="mv-badge is-pvw">PVW</em>
                </div>
              </div>
            )}
            {sources.map((source) => (
              <div
                key={source.id}
                className={`mv-tile ${source.visible ? '' : 'is-hidden'} ${
                  state.selectedSourceId === source.id ? 'is-selected' : ''
                }`}
                onClick={() => selectSource(source.id)}
              >
                <LiveTile sourceId={source.id} />
                <div className="mv-label">
                  <span>{source.name}</span>
                  {!source.visible && <em>OCULTA</em>}
                </div>
              </div>
            ))}
            {sources.length === 0 && (
              <div className="empty-card">
                <p>Esta escena no tiene fuentes.</p>
                <button className="btn btn-small" onClick={onAddSource}>
                  Agregar la primera fuente
                </button>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
