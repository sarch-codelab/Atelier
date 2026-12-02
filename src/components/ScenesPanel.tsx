import { useState } from 'react';
import { engine } from '../engine/engine';
import { useStore } from '../state/useStore';
import {
  addScene,
  duplicateScene,
  duplicateSource,
  moveSource,
  removeScene,
  removeSource,
  renameScene,
  selectSource,
  setPreviewScene,
  setStudioMode,
  updateSource,
} from '../state/store';
import { kindLabel } from '../state/store';
import { openContextMenu } from './ContextMenu';

const KIND_ICON: Record<string, string> = {
  camera: '◉',
  display: '▣',
  media: '▶',
  audio: '♪',
  image: '▤',
  text: 'T',
  color: '■',
  mjpeg: '≈',
  stream: '⇄',
  phone: '☎',
};

export function ScenesPanel({ onAddSource }: { onAddSource: () => void }) {
  const state = useStore();
  const scene = state.scenes.find((item) => item.id === state.activeSceneId);
  const [renaming, setRenaming] = useState<string | null>(null);

  const pickScene = (id: string) => {
    if (state.studioMode) setPreviewScene(id);
    else engine.transitionTo(id, 'cut', 0);
  };

  return (
    <div className="panel scenes-panel">
      <div className="panel-head">
        <h2>
          Escenas <span className="head-count">{state.scenes.length}</span>
        </h2>
        <div className="panel-head-actions">
          <button className="icon-btn" title="Nueva escena" onClick={() => addScene()}>
            +
          </button>
          <button
            className="icon-btn"
            title="Duplicar escena"
            onClick={() => scene && duplicateScene(scene.id)}
            disabled={!scene}
          >
            ⧉
          </button>
          <button
            className="icon-btn"
            title="Eliminar escena"
            onClick={() => scene && removeScene(scene.id)}
            disabled={!scene}
          >
            ✕
          </button>
        </div>
      </div>

      <div className="scene-list">
        {state.scenes.map((item, index) => {
          const isProgram = item.id === state.activeSceneId;
          const isPreview = state.studioMode && item.id === state.previewSceneId;
          return (
            <div
              key={item.id}
              className={`scene-row ${isProgram ? 'is-pgm' : ''} ${isPreview ? 'is-pvw' : ''}`}
              data-ctx
              onContextMenu={(event) =>
                openContextMenu(
                  event,
                  [
                    { label: 'Enviar al aire', shortcut: 'Corte', onSelect: () => engine.transitionTo(item.id, 'cut', 0) },
                    {
                      label: 'Enviar a previsualización',
                      disabled: !state.studioMode,
                      onSelect: () => setPreviewScene(item.id),
                    },
                    { separator: true },
                    { label: 'Renombrar', onSelect: () => setRenaming(item.id) },
                    { label: 'Duplicar escena', onSelect: () => duplicateScene(item.id) },
                    { separator: true },
                    { label: 'Eliminar escena', danger: true, onSelect: () => removeScene(item.id) },
                  ],
                  item.name,
                )
              }
            >
              <button className="scene-main" onClick={() => pickScene(item.id)} title="Enviar a previsualización">
                <span className="scene-index">{index + 1}</span>
                {renaming === item.id ? (
                  <input
                    className="scene-rename"
                    autoFocus
                    defaultValue={item.name}
                    onBlur={(event) => {
                      renameScene(item.id, event.target.value.trim() || item.name);
                      setRenaming(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
                      if (event.key === 'Escape') setRenaming(null);
                    }}
                  />
                ) : (
                  <span
                    className="scene-name"
                    onDoubleClick={(event) => {
                      event.stopPropagation();
                      setRenaming(item.id);
                    }}
                  >
                    {item.name}
                  </span>
                )}
                {isProgram && <span className="tag tag-live">PGM</span>}
                {isPreview && <span className="tag tag-pvw">PVW</span>}
              </button>
              <button
                className="scene-take"
                title="Cortar al aire"
                onClick={() => engine.transitionTo(item.id, 'cut', 0)}
              >
                AIRE
              </button>
            </div>
          );
        })}
      </div>

      <div className="panel-head sub-head">
        <h2>
          Fuentes <span className="head-count">{scene?.sources.length ?? 0}</span>
        </h2>
        <button className="btn btn-small" onClick={onAddSource}>
          + Fuente
        </button>
      </div>

      <div className="source-list">
        {!scene && <p className="empty">Selecciona una escena</p>}
        {scene &&
          [...scene.sources].reverse().map((source) => {
            const selected = source.id === state.selectedSourceId;
            return (
              <div
                key={source.id}
                className={`source-row ${selected ? 'is-selected' : ''}`}
                data-ctx
                onClick={() => selectSource(source.id)}
                onContextMenu={(event) =>
                  openContextMenu(
                    event,
                    [
                      {
                        label: source.visible ? 'Ocultar en el aire' : 'Mostrar en el aire',
                        onSelect: () => updateSource(scene.id, source.id, { visible: !source.visible }),
                      },
                      {
                        label: source.muted ? 'Activar audio' : 'Silenciar audio',
                        onSelect: () => updateSource(scene.id, source.id, { muted: !source.muted }),
                      },
                      {
                        label: source.solo ? 'Quitar solo' : 'Escuchar solo este canal',
                        onSelect: () => updateSource(scene.id, source.id, { solo: !source.solo }),
                      },
                      { separator: true },
                      { label: 'Subir capa', onSelect: () => moveSource(scene.id, source.id, 1) },
                      { label: 'Bajar capa', onSelect: () => moveSource(scene.id, source.id, -1) },
                      { label: 'Duplicar fuente', onSelect: () => duplicateSource(scene.id, source.id) },
                      { separator: true },
                      { label: 'Eliminar fuente', danger: true, onSelect: () => removeSource(scene.id, source.id) },
                    ],
                    source.name,
                  )
                }
              >
                <button
                  className={`mini-toggle ${source.visible ? 'on' : ''}`}
                  title={source.visible ? 'Ocultar' : 'Mostrar'}
                  onClick={(event) => {
                    event.stopPropagation();
                    updateSource(scene.id, source.id, { visible: !source.visible });
                  }}
                >
                  {source.visible ? '◉' : '○'}
                </button>
                <button
                  className={`mini-toggle ${source.muted ? '' : 'on'}`}
                  title={source.muted ? 'Activar audio' : 'Silenciar'}
                  onClick={(event) => {
                    event.stopPropagation();
                    updateSource(scene.id, source.id, { muted: !source.muted });
                  }}
                >
                  ♪
                </button>
                <span className="source-icon">{KIND_ICON[source.kind] || '•'}</span>
                <span className="source-name" title={source.name}>
                  {source.name}
                </span>
                <span className="source-kind">{kindLabel(source.kind)}</span>
                {selected && (
                  <span className="source-tools">
                    <button
                      className="icon-btn tiny"
                      title="Subir capa"
                      onClick={(event) => {
                        event.stopPropagation();
                        moveSource(scene.id, source.id, 1);
                      }}
                    >
                      ▲
                    </button>
                    <button
                      className="icon-btn tiny"
                      title="Bajar capa"
                      onClick={(event) => {
                        event.stopPropagation();
                        moveSource(scene.id, source.id, -1);
                      }}
                    >
                      ▼
                    </button>
                    <button
                      className="icon-btn tiny"
                      title="Duplicar"
                      onClick={(event) => {
                        event.stopPropagation();
                        duplicateSource(scene.id, source.id);
                      }}
                    >
                      ⧉
                    </button>
                    <button
                      className="icon-btn tiny"
                      title="Eliminar"
                      onClick={(event) => {
                        event.stopPropagation();
                        removeSource(scene.id, source.id);
                      }}
                    >
                      ✕
                    </button>
                  </span>
                )}
              </div>
            );
          })}
      </div>

      <div className="panel-foot">
        <label className="switch">
          <input
            type="checkbox"
            checked={state.studioMode}
            onChange={(event) => setStudioMode(event.target.checked)}
          />
          <span>Modo estudio (PVW / PGM)</span>
        </label>
      </div>
    </div>
  );
}
